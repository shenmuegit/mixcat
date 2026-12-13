import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ComfyStore } from '../../../src/core/comfy-store.js';
import { ComfyRuns } from '../../../src/core/comfy-runs.js';
import { ComfyBroker } from '../../../tests/fixtures/legacy-desktop/comfy-broker.js';

const [_mode, directory] = process.argv.slice(2);
const root = join(directory, 'typescript'); mkdirSync(root, { recursive: true });
const vendor = createServer((_request, response) => { posts++; response.end(JSON.stringify({ choices: [{ message: { content: 'through broker' } }] })); });
let posts = 0;
await new Promise<void>(done => vendor.listen(0, '127.0.0.1', done));
const address = vendor.address(); if (!address || typeof address === 'string') throw Error('Missing fixture server');
const profile = { id: 'connection', name: 'Test', protocol: 'ark' as const, baseUrl: `http://127.0.0.1:${address.port}`, revision: 1, credentialRevision: 1, configured: true, models: { text: 'text-model', image: 'image-model', video: 'video-model' } };
const observation = { projectId: 'p', instanceId: 'i', workflowId: 'w', tabId: 't', revision: 'r' };
const payload = { client_id: 'native', prompt: { '1': { class_type: 'MixcatAPIText', inputs: { connection: 'connection@1', model: 'text-model', prompt: 'hello', parameters: '{}' } } }, extra_data: { comfy_usage_source: 'comfyui-frontend' as const, extra_pnginfo: { workflow: { nodes: [] } } } };
const store = new ComfyStore(root, 'p'); store.beginOperation('queue', 'queue');
const submission = store.stageRun('queue', observation, payload, { kind: 'user' });
store.finishSubmission('queue', { status: 200, body: { prompt_id: submission.run.promptId } });
const credentials = { list: () => [profile], withCredential: async <T>(_id: string, _revision: number, action: (connection: any) => Promise<T>) => action({ profile, key: 'fake-only-key' }) };
const runs = new ComfyRuns(store, credentials), broker = new ComfyBroker(runs, 'i');
const descriptor = await broker.start();
const markers = new Map<string, string>([[descriptor.token, '$TOKEN'], [submission.run.promptId!, '$PROMPT'], [root, '$ROOT']]);
const otherPrompts: Record<string, string> = {};
for (const [name, instanceId] of [['peer', 'i'], ['foreign-instance', 'foreign']]) {
  store.beginOperation(name, name);
  const staged = store.stageRun(name, { ...observation, instanceId }, payload, { kind: 'user' });
  store.finishSubmission(name, { status: 200, body: { prompt_id: staged.run.promptId } });
  otherPrompts[name] = staged.run.promptId!; markers.set(staged.run.promptId!, name === 'peer' ? '$PEER' : '$FOREIGN');
}
const normalize = (value: any): any => typeof value === 'string' ? [...markers].reduce((text, [from, to]) => text.replaceAll(from, to), value) : Array.isArray(value) ? value.map(normalize) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, normalize(item)])) : value;
const headers = { Authorization: `Bearer ${descriptor.token}`, 'X-Mixcat-Instance': 'i', 'X-Mixcat-Prompt': submission.run.promptId!, 'Content-Type': 'application/json' };
const steps: any[] = [];
async function request(path: string, options: { method?: string; headers?: any; body?: any; raw?: string; drain?: boolean; tamper?: boolean; recordData?: string } = {}, marker?: string) {
  if (options.drain) await runs.drain();
  if (options.tamper) writeFileSync(join(root, '.mixcat/comfy/data/input/reference.png'), 'changed');
  if (options.recordData) store.saveRuntimeRecords({ 'instance-data:i': options.recordData });
  const response = await fetch(descriptor.origin + path, { method: options.method ?? 'GET', headers: options.headers ?? headers, ...(options.body !== undefined || options.raw !== undefined ? { body: options.raw ?? JSON.stringify(options.body) } : {}) });
  const type = response.headers.get('content-type')!;
  const body = type.startsWith('application/json') ? await response.json() as any : Buffer.from(await response.arrayBuffer()).toString('base64');
  if (marker) markers.set(marker === '$JOB' ? body.jobId : body.id, marker);
  steps.push(normalize({ path, ...options, headers: options.headers ?? headers, expected: { status: response.status, type, cache: response.headers.get('cache-control'), body } }));
  return body;
}
try {
  await request('/v1/connections', { headers: {} });
  await request('/v1/connections', { headers: { ...headers, Authorization: 'Bearer wrong' } });
  await request('/v1/connections', { headers: { ...headers, 'X-Mixcat-Instance': 'foreign' } });
  await request('/v1/connections', { headers: { ...headers, Origin: 'https://renderer.invalid' } });
  await request('/v1/connections', { headers: { Authorization: headers.Authorization, 'X-Mixcat-Instance': 'i' } });
  const input = { instanceId: 'i', promptId: submission.run.promptId!, nodeId: '1', sequence: 0, connectionId: 'connection', connectionRevision: 1, kind: 'text', model: 'text-model', mode: 'text', prompt: 'hello', parameters: {} };
  await request('/v1/jobs', { method: 'POST', body: { ...input, promptId: 'foreign' } });
  const accepted = await request('/v1/jobs', { method: 'POST', body: input }, '$JOB');
  await request('/v1/jobs/' + accepted.jobId, { drain: true });
  await request('/v1/jobs/' + accepted.jobId, { headers: { ...headers, 'X-Mixcat-Prompt': 'foreign' } });
  await request('/v1/jobs/' + accepted.jobId, { headers: { ...headers, 'X-Mixcat-Prompt': otherPrompts.peer } });
  await request('/v1/jobs/' + accepted.jobId, { headers: { ...headers, 'X-Mixcat-Prompt': otherPrompts['foreign-instance'] } });
  await request('/v1/jobs/' + accepted.jobId + '/stop', { method: 'POST', headers: { ...headers, 'X-Mixcat-Prompt': otherPrompts.peer }, body: { action: 'stop_waiting' } });
  await request('/v1/jobs/' + accepted.jobId + '/stop', { method: 'POST', body: { action: 'invented' } });
  await request('/v1/jobs/' + accepted.jobId + '/stop', { method: 'POST', body: { action: 'stop_waiting' } });
  await request('/v1/not-found');
  await request('/v1/jobs', { method: 'POST', raw: '{' });
  await request('/v1/jobs', { method: 'POST', raw: ' '.repeat(1024 * 1024) + '{}' });
  const reference = join(root, '.mixcat/comfy/data/input/reference.png'); mkdirSync(join(root, '.mixcat/comfy/data/input'), { recursive: true }); writeFileSync(reference, Buffer.from('89504e470d0a1a0a', 'hex'));
  for (const relativePath of ['../outside.png', reference, '.mixcat/comfy/state.sqlite']) await request('/v1/artifacts', { method: 'POST', body: { relativePath } });
  await request('/v1/artifacts', { method: 'POST', body: { relativePath: '.mixcat/comfy/data/input/reference.png', extra: true } });
  const artifact = await request('/v1/artifacts', { method: 'POST', body: { relativePath: '.mixcat/comfy/data/input/reference.png' } }, '$ARTIFACT');
  await request('/v1/artifacts/' + artifact.id);
  await request('/v1/artifacts/' + artifact.id, { headers: { ...headers, 'X-Mixcat-Prompt': otherPrompts.peer } });
  await request('/v1/artifacts/' + artifact.id, { tamper: true });
  const generation = '.mixcat/comfy/generations/current/data';
  mkdirSync(join(root, generation, 'input'), { recursive: true }); writeFileSync(join(root, generation, 'input/reference.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  await request('/v1/artifacts', { method: 'POST', body: { relativePath: '.mixcat/comfy/data/input/reference.png' }, recordData: generation });
  const generationArtifact = await request('/v1/artifacts', { method: 'POST', body: { relativePath: generation + '/input/reference.png' } }, '$GENARTIFACT');
  await request('/v1/artifacts/' + generationArtifact.id);
  process.stdout.write(JSON.stringify({ steps, posts, observation, payload, profile: { ...profile, baseUrl: '$VENDOR' } }));
} finally { await broker.close(); await runs.close(); store.close(); vendor.closeAllConnections(); await new Promise<void>(done => vendor.close(() => done())); }
