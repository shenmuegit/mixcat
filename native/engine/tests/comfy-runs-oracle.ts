import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { ComfyStore } from '../../../src/core/comfy-store.js';
import { ComfyRuns } from '../../../src/core/comfy-runs.js';
import type { ProviderProfile } from '../../../src/shared/comfy.js';

const [mode, directory] = process.argv.slice(2);
const root = resolve(directory);
let store = new ComfyStore(root, 'p');
const kind = mode === 'recovery' || mode === 'cancel' || mode === 'delete' ? 'video' : mode === 'image-source' ? 'image' : 'text';
const observation = { projectId: 'p', instanceId: 'i', workflowId: 'w', tabId: 't', revision: 'r' };
store.beginOperation('queue', 'queue');
const staged = store.stageRun('queue', observation, {
  client_id: 'native', prompt: { '1': { class_type: kind === 'video' ? 'MixcatAPIVideo' : kind === 'image' ? 'MixcatAPIImage' : 'MixcatAPIText', inputs: { connection: 'connection@1', model: `${kind}-model`, prompt: 'hello', parameters: '{}', ...(kind === 'video' ? { mode: 'text' } : {}) } } },
  extra_data: { comfy_usage_source: 'comfyui-frontend', extra_pnginfo: { workflow: { nodes: [] } } },
}, { kind: 'user' });
store.finishSubmission('queue', { status: 200, body: { prompt_id: staged.run.promptId } });
const profile: ProviderProfile = { id: 'connection', name: 'Test', protocol: 'ark', baseUrl: 'http://127.0.0.1', revision: 1, credentialRevision: 1, configured: true, models: { text: 'text-model', image: 'image-model', video: 'video-model' } };
const credentials = { list: () => [profile], withCredential: async <T>(_id: string, _revision: number, fn: (value: { profile: ProviderProfile; key: string }) => Promise<T>) => fn({ profile, key: 'fake-only-key' }) };
const input: Parameters<ComfyRuns['submit']>[0] = { instanceId: 'i', promptId: staged.run.promptId!, nodeId: '1', sequence: 0, connectionId: profile.id, connectionRevision: 1, kind, model: `${kind}-model`, mode: 'text' as const, prompt: 'hello', parameters: {} };
let posts = 0, queries = 0, transfers = 0, cancellations = 0, available = false;
let clock = Date.now(); const originalNow = Date.now; if (mode === 'image-source') Date.now = () => clock;
const server = createServer((request, response) => {
  request.resume(); response.setHeader('Content-Type', 'application/json');
  if (mode === 'image-source') {
    if (request.method === 'POST') { posts++; response.end(JSON.stringify({ data: [{ url: profile.baseUrl + '/image.png' }] })); }
    else { transfers++; if (available) response.end(Buffer.from('89504e470d0a1a0a', 'hex')); else { response.writeHead(503); response.end(); } }
  } else if (mode === 'uncertain') { posts++; request.socket.destroy(); }
  else if (mode === 'cancel' || mode === 'delete') {
    if (request.url?.endsWith('/cancel') || request.method === 'DELETE') { cancellations++; response.end(JSON.stringify(mode === 'delete' ? { action: 'deleted' } : {})); }
    else if (request.method === 'POST') { posts++; response.end(JSON.stringify({ task_id: 'cancel-known', id: 'cancel-known', base_resp: { status_code: 0 } })); }
    else { queries++; response.end(JSON.stringify({ task: { status: 'queued' }, base_resp: { status_code: 0 } })); }
  } else { if (request.method === 'POST') posts++; else queries++; response.end(JSON.stringify(mode === 'recovery' ? { id: 'known-video', status: 'running' } : { choices: [{ message: { content: 'oracle response' } }] })); }
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const address = server.address(); assert(address && typeof address !== 'string'); profile.baseUrl = `http://127.0.0.1:${address.port}`;
// Loopback-only HTTP is explicitly enabled in this isolated, fake-credential fixture.
Object.assign(profile, { allowInsecureHttp: true });
if (mode === 'cancel') profile.protocol = 'vidu';
if (mode === 'delete') profile.protocol = 'minimax-global';
if (mode === 'recovery') store.insertProviderJob({ id: 'retained-job', runId: staged.run.id, fingerprint: createHash('sha256').update(JSON.stringify(input)).digest('hex'), input, credentialRevision: 1, status: 'remote_running', createdAt: Date.now(), updatedAt: Date.now(), waiting: false, assets: [], remote: { protocol: 'ark-video', id: 'known-video' }, nextPollAt: 0 });
let runs = new ComfyRuns(store, credentials);
try {
  if (mode === 'text') {
    const before = runs.connections();
    const submitted = await runs.submit(input);
    await runs.drain();
    const replayed = await runs.submit(input);
    let conflict = '';
    try { await runs.submit({ ...input, prompt: 'different' }); } catch (error) { conflict = (error as Error).message; }
    const job = runs.job(submitted.jobId);
    const view = await runs.read(staged.run.id);
    assert.equal(replayed.jobId, submitted.jobId);
    console.log(JSON.stringify({ connections: before, accepted: submitted.status, replayed: replayed.status, sameJob: true, conflict, job: { status: job.status, waiting: job.waiting, text: job.text, assets: job.assets }, run: { status: view.status, assets: view.assets, recoveredAssets: view.recoveredAssets, providerJobs: view.providerJobs!.map(({ jobId: _id, ...value }) => value) }, posts }));
  } else if (mode === 'native') {
    let inspections = 0, stops = 0;
    runs.attachNative({ queue: async () => { throw Error('unused'); }, inspect: async () => { inspections++; return { status: 'running' }; }, stop: async promptId => { stops++; return { promptId, instanceId: 'i', removed: true, interrupted: false }; } });
    const first = await runs.read(staged.run.id);
    const stopped = await runs.stop(staged.run.id, 'stop_waiting');
    const replay = await runs.stop(staged.run.id, 'stop_waiting');
    const after = await runs.read(staged.run.id);
    console.log(JSON.stringify({ first: first.status, stopped: { status: stopped.status, waiting: stopped.waiting, nativeStop: stopped.nativeStop }, replay: replay.status, after: after.status, inspections, stops, canClose: runs.canClose() }));
  } else if (mode === 'recovery') {
    runs.recover();
    const [view, same] = await Promise.all([runs.read(staged.run.id), runs.read(staged.run.id)]);
    const job = runs.job('retained-job');
    assert.deepEqual(same, view);
    console.log(JSON.stringify({ job: { status: job.status, waiting: job.waiting, assets: job.assets, rawStatus: job.rawStatus }, run: { status: view.status, waiting: view.waiting, assets: view.assets, recoveredAssets: view.recoveredAssets }, posts, queries }));
  } else if (mode === 'image-source') {
    const accepted = await runs.submit(input); await runs.drain();
    const first = runs.job(accepted.jobId);
    await runs.close(); store.close(); available = true; clock += 5000;
    store = new ComfyStore(root, 'p'); runs = new ComfyRuns(store, credentials);
    const view = await runs.read(staged.run.id); const job = runs.job(accepted.jobId);
    console.log(JSON.stringify({ first: { status: first.status, failure: first.failure?.outcome, assets: first.assets.length }, after: { status: job.status, bytes: job.assets.map(asset => asset.bytes), mime: job.assets.map(asset => asset.mime), waiting: job.waiting }, run: { status: view.status, assets: view.assets.length, recoveredAssets: view.recoveredAssets?.length }, posts, transfers }));
  } else if (mode === 'uncertain') {
    const accepted = await runs.submit(input); await runs.drain();
    await runs.close(); store.close(); store = new ComfyStore(root, 'p'); runs = new ComfyRuns(store, credentials);
    await runs.read(staged.run.id); const replay = await runs.submit(input); const job = runs.job(replay.jobId);
    let guard = ''; try { runs.assertMutable('connection', 1); } catch (error) { guard = (error as Error).message; }
    console.log(JSON.stringify({ same: replay.jobId === accepted.jobId, status: job.status, failure: job.failure?.outcome, guard, posts }));
  } else if (mode === 'cancel' || mode === 'delete') {
    const accepted = await runs.submit(input); await runs.drain();
    const view = await runs.stop(staged.run.id, 'cancel_remote'); const job = runs.job(accepted.jobId);
    console.log(JSON.stringify({ status: job.status, waiting: job.waiting, cancelOutcome: job.cancelOutcome, runWaiting: view.waiting, posts, queries, cancellations }));
  } else throw Error('Unknown oracle mode');
} finally {
  await runs.close(); store.close();
  Date.now = originalNow;
  server.closeAllConnections(); await new Promise<void>(done => server.close(() => done()));
}
