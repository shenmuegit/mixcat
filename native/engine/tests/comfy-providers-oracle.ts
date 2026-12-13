import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { ComfyProviders, ProviderError } from '../../../src/core/comfy-providers.js';
import { registerArtifact, verifiedArtifactPath } from '../../../src/core/comfy-artifacts.js';

const [mode, directory] = process.argv.slice(2);
const key = 'FAKE-provider-secret-515';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6pFkAAAAASUVORK5CYII=';
const root = join(directory, 'typescript'); mkdirSync(root, { recursive: true });
writeFileSync(join(root, 'input.png'), Buffer.from(png, 'base64'));
const reference = { id: 'input', relativePath: 'input.png', mime: 'image/png', bytes: Buffer.from(png, 'base64').length, sha256: createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex') };
type Fixture = { call: string; protocol?: string; prefix?: string; videoApi?: string; input: any; responses: any[]; timeouts?: any; model?: any; connection?: any; blockedStorage?: boolean; summary?: boolean };
const cases: any[] = [];
const artifactSteps: any[] = [];
const files: { name: string; bytes: number }[] = [];
const normalize = (value: any, origin: string): any => typeof value === 'string' ? value.replaceAll(origin, '$ORIGIN')
  : Array.isArray(value) ? value.map(item => normalize(item, origin)) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, normalize(item, origin)])) : value;
async function capture(fixture: Fixture) {
  const requests: any[] = []; let index = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const parsed = body ? JSON.parse(body) : null;
    requests.push({ method: request.method, path: request.url, auth: request.headers.authorization ?? null, ...(fixture.summary ? { bodyBytes: Buffer.byteLength(body), model: parsed.model, prompt: parsed.prompt, images: parsed.images.length } : { body: parsed }) });
    const reply = fixture.responses[index++];
    if (!reply || reply.hang) return;
    if (reply.disconnect) { response.destroy(); return; }
    const text = reply.raw ?? JSON.stringify(reply.body ?? {});
    response.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', ...reply.headers });
    if (reply.hangBody) { response.flushHeaders(); return; }
    if (reply.bytes) response.end(Buffer.from(reply.bytes, 'base64'));
    else if (reply.repeatBytes) { response.write(Buffer.from(png, 'base64')); response.end(Buffer.alloc(reply.repeatBytes)); }
    else response.end(text);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw Error('Missing fixture address');
  const origin = `http://127.0.0.1:${address.port}`;
  const expand = (value: any): any => typeof value === 'string' ? value.replaceAll('$ORIGIN', origin) : Array.isArray(value) ? value.map(expand) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, expand(item)])) : value;
  fixture.responses = expand(fixture.responses);
  const connection = { profile: { id: 'fixture', name: 'Fixture', protocol: fixture.protocol ?? 'ark', baseUrl: origin + (fixture.prefix ?? ''), revision: 1, credentialRevision: 1, configured: true, models: { text: 'custom-text', image: 'custom-image', video: 'custom-video', ...fixture.model }, ...(fixture.videoApi ? { videoApi: fixture.videoApi } : {}) }, key, ...expand(fixture.connection) };
  const providerRoot = fixture.blockedStorage ? join(root, 'blocked') : root;
  if (fixture.blockedStorage) { mkdirSync(providerRoot); writeFileSync(join(providerRoot, '.mixcat'), 'blocked'); }
  let expected: any;
  try {
    const value = await (new ComfyProviders(providerRoot, fixture.timeouts) as any)[fixture.call](connection, expand(fixture.input));
    expected = fixture.call === 'materialize' ? { value: { ...value, id: '$ID', relativePath: value.relativePath.replaceAll(value.id, '$ID') }, bytes: readFileSync(join(providerRoot, value.relativePath)).toString('base64') } : { value };
  }
  catch (error) { if (!(error instanceof ProviderError)) throw error; expected = { error: error.detail }; }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  if (fixture.call === 'materialize') { try { expected.fileCount = readdirSync(join(providerRoot, '.mixcat/comfy/provider-artifacts')).length; } catch { expected.fileCount = 0; } }
  cases.push(normalize({ ...fixture, connection, expected, requests }, origin));
}
if (mode === 'artifacts') {
  async function artifact(call: string, args: any[]) {
    let expected: any, value: any;
    try {
      value = call === 'register' ? await registerArtifact(root, ...args as [string, boolean]) : await verifiedArtifactPath(root, args[0]);
      expected = { value: typeof value === 'string' ? value.replaceAll(root, '$ROOT') : { ...value, id: '$ID', relativePath: value.relativePath.replaceAll(value.id, '$ID') } };
      if (call === 'register' && args[1]) expected.bytes = readFileSync(join(root, value.relativePath)).toString('base64');
    } catch (error) { expected = { error: (error as Error).message }; }
    artifactSteps.push({ call, args, expected }); return value;
  }
  const input = await artifact('register', ['input.png', false]);
  await artifact('register', ['input.png', true]);
  await artifact('register', ['input.unknown', false]);
  await artifact('register', ['../outside.png', false]);
  await artifact('verified', [input]);
  for (const change of [{ bytes: 1 }, { sha256: 'b'.repeat(64) }, { mime: 'image/jpeg' }, { relativePath: '../outside.png' }]) await artifact('verified', [{ ...input, ...change }]);
  process.stdout.write(JSON.stringify({ artifactSteps, png }));
} else if (mode === 'text') {
  for (const [protocol, prefix] of [['ark', '/gateway/api/v3'], ['minimax-cn', '/v1'], ['minimax-global', '/gateway']]) {
    await capture({ call: 'generateText', protocol, prefix, input: { messages: [{ role: 'user', content: 'hello' }], temperature: 0.5, maxTokens: 12 }, responses: [{ body: { choices: [{ message: { content: `hello ${key}` } }] } }] });
  }
  await capture({ call: 'generateText', input: { messages: [] }, responses: [] });
  await capture({ call: 'generateText', input: { messages: [{ role: 'user', content: 'hello' }] }, responses: [{ status: 429, headers: { 'retry-after': '12' }, body: { error: { code: 'RateLimit', message: key } } }] });
} else if (mode === 'images') {
  await capture({ call: 'generateImage', prefix: '/gateway/api/v3', input: { model: 'custom-ark-image', prompt: 'cat', references: [reference], size: '2K' }, responses: [{ body: { data: [{ b64_json: png }, { url: '$ORIGIN/result.png?private=1' }, { url: 'broken vendor URL' }, { error: { code: 'InternalError', message: key } }, { error: { code: 'InvalidParameter.Size', http_code: 400 } }] } }] });
  for (const protocol of ['minimax-cn', 'minimax-global']) await capture({ call: 'generateImage', protocol, prefix: '/gateway/v1', input: { prompt: 'portrait', references: [reference], n: 2, aspectRatio: '1:1', seed: 7 }, responses: [{ body: { data: { image_base64: [png] }, metadata: { success_count: '1', failed_count: '1' }, base_resp: { status_code: 0 } } }] });
  await capture({ call: 'generateImage', protocol: 'minimax-cn', input: { prompt: 'cat' }, responses: [{ body: { data: { image_base64: [png] }, metadata: { success_count: 2, failed_count: 0 }, base_resp: { status_code: 0 } } }] });
  await capture({ call: 'generateImage', protocol: 'minimax-cn', input: { prompt: 'cat' }, responses: [{ body: { data: { image_urls: [] }, metadata: { success_count: '1', failed_count: '0' }, base_resp: { status_code: 0 } } }] });
  for (const input of [{ prompt: 'cat', n: 2 }, { prompt: 'cat', seed: 7 }, { prompt: 'cat', aspectRatio: '1:1' }, { prompt: 'cat', model: 'doubao-seedream-5-0-pro-260628', size: '4K' }, { prompt: 'cat', model: 'doubao-seedream-5-0-pro-260628', size: '512x512' }, { prompt: 'cat', model: '' }]) await capture({ call: 'generateImage', input, responses: [] });
  await capture({ call: 'generateImage', input: { prompt: 'cat', model: 'doubao-seedream-5-0-pro-260628', size: '2048x1024' }, responses: [{ body: { data: [{ b64_json: png }] } }] });
  for (const patch of [{ relativePath: '../outside.png' }, { bytes: 2 }, { sha256: 'b'.repeat(64) }, { mime: 'image/jpeg' }]) await capture({ call: 'generateImage', input: { prompt: 'cat', references: [{ ...reference, ...patch }] }, responses: [] });
  await capture({ call: 'generateImage', protocol: 'vidu', input: { prompt: 'cat' }, responses: [] });
  for (const body of [{ data: [] }, { data: [{ b64_json: 'bad=' }] }, { data: [{ url: `https://media.invalid/${encodeURIComponent(key)}` }] }, { data: [{ url: 'http://foreign.invalid/output.png' }] }, { data: [{ url: 'https://media.invalid/%ZZ' }] }, { data: [{ error: { code: key } }] }]) await capture({ call: 'generateImage', input: { prompt: 'cat' }, responses: [{ body }] });
} else if (mode === 'videos' || mode === 'failures') {
  for (const [protocol, videoApi, remote] of [['ark', undefined, 'ark-video'], ['minimax-cn', 'v1', 'minimax-video-v1'], ['minimax-global', 'v2', 'minimax-video-v2'], ['vidu', undefined, 'vidu-video']] as const) {
    const task = { protocol: remote, id: 'task:id' };
    const state = (status: string, extra: any = {}) => protocol === 'ark' ? { id: task.id, status, ...extra } : protocol === 'vidu' ? { id: task.id, state: status, ...extra } : videoApi === 'v1' ? { task_id: task.id, status, base_resp: { status_code: 0 }, ...extra } : { task: { id: task.id, status, ...extra } };
    const base = { protocol, videoApi };
    if (mode === 'failures') {
      for (const response of [
        { status: 401, body: { error: { code: 'RateLimit', message: key } } },
        { status: 429, headers: { 'Retry-After': '12' }, body: { error: { code: 'RateLimit', message: key } } },
        { status: 500, body: { error: { code: 'InternalError' } } }, { status: 408, body: {} },
        { status: 307, headers: { Location: '$ORIGIN/steal' }, body: {} }, { raw: '{' }, { body: {} },
        { body: { id: 9007199254740992, task_id: 9007199254740992 } },
        { body: { error: { code: 'InternalError', message: key } } }, { body: { error: { code: 'InvalidParameter.Input', message: key } } },
        { body: { base_resp: { status_code: 1004, status_msg: key } } }, { body: { code: 400, reason: key } },
        { headers: { 'Content-Length': String(2 * 1024 * 1024 + 1) }, hangBody: true },
        { disconnect: true }, { hang: true },
      ]) await capture({ ...base, call: 'submitVideo', input: { mode: 'text', prompt: 'cat' }, responses: [response], timeouts: { createMs: 'hang' in response && response.hang ? 100 : 1000 } });
      await capture({ ...base, call: 'queryVideo', input: task, responses: [{ hang: true }], timeouts: { queryMs: 100 } });
      continue;
    }
    await capture({ ...base, call: 'submitVideo', input: { model: `unknown-${protocol}-${videoApi ?? 'video'}`, prompt: 'cat', mode: 'image', images: [reference], duration: 5, resolution: '720p' }, responses: [{ body: { id: task.id, task_id: task.id, base_resp: { status_code: 0 } } }] });
    const success = protocol === 'ark' ? state('succeeded', { content: { video_url: '$ORIGIN/result.mp4?private=1' } }) : protocol === 'vidu' ? state('success', { creations: [{ url: '$ORIGIN/result.mp4?private=1' }] }) : videoApi === 'v1' ? state('Success', { file_id: 'file:id' }) : state('succeeded', { content: { url: '$ORIGIN/result.mp4?private=1' } });
    await capture({ ...base, call: 'queryVideo', input: task, responses: [{ body: success }, ...(videoApi === 'v1' ? [{ body: { file: { download_url: '$ORIGIN/result.mp4?private=1' }, base_resp: { status_code: 0 } } }] : [])] });
    for (const raw of ['new-vendor-state', key, videoApi === 'v1' ? 'Fail' : 'failed']) await capture({ ...base, call: 'queryVideo', input: task, responses: [{ body: state(raw, raw === 'Fail' || raw === 'failed' ? protocol === 'ark' || videoApi === 'v2' ? { error: { code: 'ContentRejected', message: key } } : { err_code: 'ContentRejected' } : {}) }] });
    await capture({ ...base, call: 'queryVideo', input: { protocol: 'foreign-video', id: 'task' }, responses: [] });
    await capture({ ...base, call: 'queryVideo', input: { protocol: remote, id: key }, responses: [] });
    await capture({ ...base, call: 'queryVideo', input: task, responses: [{ body: state('running', { id: 'different' }) }] });
    if (videoApi === 'v1') {
      for (const raw of ['Preparing', 'Queueing', 'Processing', 'succeeded']) await capture({ ...base, call: 'queryVideo', input: task, responses: [{ body: state(raw) }] });
      await capture({ ...base, call: 'cancelVideo', input: task, responses: [] });
    } else if (protocol === 'vidu') {
      for (const body of [{}, { unexpected: true }]) await capture({ ...base, call: 'cancelVideo', input: task, responses: [{ body }] });
      await capture({ ...base, call: 'cancelVideo', input: task, responses: [{ body: { code: 400, reason: 'BadRequest', message: key } }, { body: state('processing') }] });
    } else {
      for (const raw of ['running', 'cancelled', 'new-vendor-state']) await capture({ ...base, call: 'cancelVideo', input: task, responses: [{ body: state(raw) }] });
      if (protocol === 'ark') {
        await capture({ ...base, call: 'cancelVideo', input: task, responses: [{ body: state('queued') }, { body: {} }, { body: state('cancelled') }] });
        await capture({ ...base, call: 'cancelVideo', input: task, responses: [{ body: state('queued') }, { body: {} }, { status: 404, body: {} }] });
      } else for (const body of [{ task_id: task.id, action: 'cancelled' }, { task_id: task.id, action: 'deleted' }, { task_id: 'foreign', action: 'cancelled' }, {}]) await capture({ ...base, call: 'cancelVideo', input: task, responses: [{ body: state('queued') }, { body }] });
    }
  }
  if (mode === 'videos') {
    for (const [protocol, model] of [['ark', 'doubao-seedance-2-0-260128'], ['vidu', 'viduq3-turbo']]) await capture({ protocol, call: 'submitVideo', input: { model, mode: 'reference', prompt: 'two cats', images: [reference, reference], duration: 5 }, responses: [{ body: { id: 'task', task_id: 'task' } }] });
    for (const [protocol, videoApi, input] of [
      ['ark', undefined, { model: 'doubao-seedance-1-0-pro-250528', mode: 'text', prompt: 'cat', duration: 13 }],
      ['ark', undefined, { model: 'doubao-seedance-2-5-260628', mode: 'image', prompt: 'cat', images: [reference], aspectRatio: '16:9' }],
      ['minimax-cn', 'v2', { model: 'MiniMax-H3-Highspeed', mode: 'text', prompt: 'cat', duration: 5, resolution: '2K', aspectRatio: '16:9' }],
      ['minimax-cn', 'v2', { model: 'MiniMax-H3', mode: 'text', prompt: 'cat' }],
      ['minimax-cn', 'v1', { model: 'MiniMax-Hailuo-2.3', mode: 'text', prompt: 'cat', duration: 10, resolution: '1080P' }],
      ['vidu', undefined, { model: 'viduq3-turbo', mode: 'text', prompt: 'cat', duration: 17 }],
      ['vidu', undefined, { model: 'viduq3-turbo', mode: 'reference', prompt: 'cat', images: Array(8).fill(reference) }],
      ['ark', undefined, { mode: 'text', prompt: 'cat', images: [reference] }],
      ['ark', undefined, { mode: 'image', prompt: 'cat', images: [] }],
      ['ark', undefined, { mode: 'reference', prompt: 'cat', images: [] }],
      ['minimax-cn', 'v2', { mode: 'reference', prompt: 'cat', images: [reference] }],
      ['minimax-cn', 'v2', { mode: 'text', prompt: 'cat', seed: 7 }],
    ] as any[]) await capture({ protocol, videoApi, call: 'submitVideo', input, responses: [] });
    await capture({ protocol: 'minimax-cn', videoApi: 'v2', call: 'submitVideo', input: { model: 'MiniMax-H3', mode: 'text', prompt: 'cat', duration: 4, resolution: '2K', aspectRatio: '16:9' }, responses: [{ body: { task_id: 'task' } }] });
  }
} else if (mode === 'request-bounds') {
  for (const [name, bytes] of [['oversized.png', 7_860_000], ['valid.png', 7_853_028]] as const) {
    const content = Buffer.concat([Buffer.from(png, 'base64'), Buffer.alloc(bytes - Buffer.from(png, 'base64').length)]); writeFileSync(join(root, name), content); files.push({ name, bytes });
    const image = { ...reference, relativePath: name, bytes, sha256: createHash('sha256').update(content).digest('hex') };
    await capture({ call: 'submitVideo', protocol: 'vidu', input: { model: 'viduq3-turbo', mode: 'reference', prompt: '\u0000'.repeat(5000), images: [image, image], duration: 5 }, responses: [{ body: { task_id: 'task' } }], summary: true });
  }
} else if (mode === 'downloads') {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(20)]).toString('base64');
  await capture({ call: 'materialize', input: { kind: 'image', base64: png }, responses: [] });
  await capture({ call: 'materialize', input: { kind: 'video', url: '$ORIGIN/result.mp4?private=1' }, responses: [{ bytes: mp4 }] });
  await capture({ call: 'materialize', input: { kind: 'image', url: '$ORIGIN/result.png?private=1' }, responses: [{ bytes: png }] });
  for (const response of [{ status: 302, headers: { Location: '$ORIGIN/steal' } }, { status: 404 }, { bytes: Buffer.concat([Buffer.from(png, 'base64'), Buffer.from(key)]).toString('base64') }, { raw: key }, { disconnect: true }, { hang: true }]) await capture({ call: 'materialize', input: { kind: 'image', url: '$ORIGIN/result.png?private=1' }, responses: [response], ...('hang' in response && response.hang ? { timeouts: { downloadMs: 100 } } : {}) });
  for (const [kind, limit] of [['image', 64 * 1024 * 1024], ['video', 512 * 1024 * 1024]] as const) await capture({ call: 'materialize', input: { kind, url: '$ORIGIN/large' }, responses: [{ headers: { 'Content-Length': String(limit + 1) }, hangBody: true }], timeouts: { downloadMs: 1000 } });
  await capture({ call: 'materialize', input: { kind: 'image', url: '$ORIGIN/chunked' }, responses: [{ repeatBytes: 64 * 1024 * 1024 }] });
  for (const input of [{ kind: 'image', base64: 'bad=' }, { kind: 'image', base64: '%' }, { kind: 'video', base64: mp4 }, { kind: 'audio', base64: png }, { kind: 'image', url: 'http://foreign.invalid/result.png' }, { kind: 'image', url: `https://media.invalid/${key}` }]) await capture({ call: 'materialize', input, responses: [] });
  await capture({ call: 'materialize', input: { kind: 'image', url: '$ORIGIN/result.png?private=1' }, responses: [], blockedStorage: true });
} else throw Error(`Unknown oracle mode: ${mode}`);
if (mode !== 'artifacts') process.stdout.write(JSON.stringify({ cases, png, key, files }));
