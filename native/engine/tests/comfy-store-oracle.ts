import { cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ComfyStore } from '../../../src/core/comfy-store.js';
import { ComfyService } from '../../../src/core/comfy-service.js';
import { nativeExecutionError, nativeValidationError } from '../../../src/core/comfy-native-diagnostics.js';

const [mode, directory] = process.argv.slice(2);
const projectId = 'comfy-oracle';
const observation = { projectId, instanceId: 'instance', workflowId: 'workflow', tabId: 'tab', revision: 'revision-1' };
const before = { observation, workflow: { '10': 0.0000001, '2': '二', nodes: [], scale: 1e21 }, subgraphPath: [], selectedNodeIds: [] };
const after = { ...before, observation: { ...observation, revision: 'revision-2' }, workflow: { nodes: [{ id: 1, type: 'PreviewImage' }] } };
const payload = { client_id: 'native-client', prompt: { '1': { class_type: 'EmptyImage', inputs: { width: 16, height: 16 } } }, extra_data: { comfy_usage_source: 'comfyui-frontend' as const, extra_pnginfo: { workflow: after.workflow } } };
type Step = { call: string; args: unknown[]; reply?: unknown; error?: string };
const steps: Step[] = [];
function invoke(store: ComfyStore, call: string, args: unknown[]) {
  const step: Step = { call, args };
  try { step.reply = (store as any)[call](...args) ?? null; }
  catch (error) { step.error = (error as Error).message; }
  steps.push(step);
  return step.reply;
}
if (mode === 'service-queue') {
  const tsRoot = join(directory, 'typescript'), rustRoot = join(directory, 'rust');
  mkdirSync(tsRoot); mkdirSync(rustRoot);
  let store = new ComfyStore(tsRoot, projectId);
  store.close(); cpSync(join(tsRoot, '.mixcat'), join(rustRoot, '.mixcat'), { recursive: true });
  store = new ComfyStore(tsRoot, projectId);
  let posts = 0, preparations = 0, responseMode = 'accepted', observed: any;
  const admissionRejections: string[] = [];
  let service: ComfyService;
  const queue = {
    prepare: async (request: any) => {
      preparations++;
      for (const [session, source] of [['invalid-session', observation], [request.sessionId, { ...observation, instanceId: 'other' }]] as const) {
        try { await service.admit(session, source, payload); } catch (error) { admissionRejections.push((error as Error).message); }
      }
      try {
        for (let index = 0; index < request.queue.batchCount; index++) await service.admit(request.sessionId, observation, { ...payload, number: request.queue.number });
        return { ok: true };
      } catch { return { ok: false }; }
    },
    submit: async (body: any) => { posts++; if (responseMode === 'lost') throw Error('acceptance response lost'); return { status: 200, body: { prompt_id: body.prompt_id, number: 1, node_errors: {} } }; },
    reconcile: async () => observed,
  };
  service = new ComfyService(store, async () => structuredClone(before), queue);
  async function handle(request: any) {
    const step: Step = { call: 'handle', args: [projectId, request, { kind: 'user' }] };
    try { step.reply = await service.handle(projectId, request, { kind: 'user' }); } catch (error) { step.error = (error as Error).message; }
    steps.push(step); return step.reply;
  }
  const success = { type: 'queue_graph', requestId: 'success', expected: observation };
  const accepted = await handle(success) as any; await handle(success);
  observed = 'succeeded'; steps.push({ call: 'observed', args: [observed] });
  await handle({ type: 'read_run', runId: accepted.id }); await handle(success);
  await handle({ ...success, expected: { ...observation, revision: 'changed' } });
  responseMode = 'lost'; steps.push({ call: 'responseMode', args: [responseMode] });
  const lost = { type: 'queue_graph', requestId: 'lost', expected: observation };
  const uncertain = await handle(lost) as any; await handle(lost);
  observed = 'queued'; steps.push({ call: 'observed', args: [observed] });
  await handle({ type: 'read_run', runId: uncertain.id }); await handle(lost);
  responseMode = 'accepted'; steps.push({ call: 'responseMode', args: [responseMode] });
  const batch = { type: 'queue_graph' as const, requestId: 'batch', expected: observation };
  const queueOptions = { number: -1, batchCount: 2, options: { queueNodeIds: ['1'], intent: { trigger_source: 'user', subscribe_to_run: true } } };
  for (const options of [{ ...queueOptions, batchCount: 0 }, queueOptions, queueOptions]) {
    const step: Step = { call: 'nativeQueue', args: [projectId, batch, options] };
    try { step.reply = await service.nativeQueue(projectId, batch, options); } catch (error) { step.error = (error as Error).message; }
    steps.push(step);
  }
  const final = { runs: store.listRuns(), submissions: store.listRuns().runs.map(run => store.submission(run.requestId)) };
  const stats = { posts, preparations, admissionRejections };
  const replays = [{ request: success, reply: accepted }, { request: lost, reply: uncertain }];
  await service.close(); process.stdout.write(JSON.stringify({ rustRoot, projectId, steps, final, stats, replays }));
} else if (mode === 'service-edits') {
  const tsRoot = join(directory, 'typescript'), rustRoot = join(directory, 'rust');
  mkdirSync(tsRoot); mkdirSync(rustRoot);
  let store = new ComfyStore(tsRoot, projectId);
  store.close(); cpSync(join(tsRoot, '.mixcat'), join(rustRoot, '.mixcat'), { recursive: true });
  store = new ComfyStore(tsRoot, projectId);
  let current = structuredClone(before), revision = 1, fail = true;
  const service = new ComfyService(store, async request => {
    if (request.type === 'apply_graph') {
      current = { ...current, workflow: request.workflow as any, observation: { ...current.observation, revision: `revision-${++revision}` } };
      if (fail) throw Error('native load failed');
    }
    return { ...structuredClone(current), recovery: [{ requestId: 'guest-injection', beforeVersionId: 'a'.repeat(64) }] };
  });
  async function handle(request: any, project = projectId, expiresAt?: number) {
    const args = [project, request, { kind: 'user' }, expiresAt];
    const step: Step = { call: 'handle', args };
    try { step.reply = await service.handle(project, request, { kind: 'user' }, expiresAt); }
    catch (error) { step.error = (error as Error).message; }
    steps.push(step); return step.reply;
  }
  await handle({ type: 'read_graph' });
  const original = { type: 'apply_graph', requestId: 'original', expected: observation, workflow: after.workflow };
  await handle(original); await handle({ type: 'read_graph' }); await handle(original);
  await handle({ ...original, requestId: 'stale' });
  fail = false; steps.push({ call: 'host', args: [{ fail: false }] });
  const restore = { type: 'restore_graph', requestId: 'restore', expected: current.observation, versionId: store.recoverableEdits()[0].beforeVersionId, recoveryRequestId: 'original' };
  await handle(restore); await handle(restore); await handle(original);
  await handle({ ...restore, versionId: 'b'.repeat(64) });
  await handle({ type: 'read_graph' }); await handle({ type: 'read_run', runId: 'missing' });
  await handle({ type: 'summary' }); await handle({ type: 'inspect_nodes', nodeTypes: [] });
  await handle({ type: 'read_graph' }, 'other'); await handle({ type: 'read_graph' }, projectId, 1);
  const { createHash } = await import('node:crypto');
  const final = { edits: store.recoverableEdits(), versions: store.listVersions(), receipts: [original, restore].map(request => store.beginOperation(request.requestId, createHash('sha256').update(JSON.stringify(request)).digest('hex'))) };
  await service.close(); process.stdout.write(JSON.stringify({ rustRoot, projectId, steps, final }));
} else if (mode === 'diagnostics') {
  const executions = [null, [
    ['execution_error', { prompt_id: 'other', node_id: 'SECRET_TOKEN', exception_message: 'out of memory' }],
    ['execution_error', { prompt_id: 'prompt', node_id: '2', node_type: 'KSampler', exception_type: 'ValueError', exception_message: 'tensor size mismatch PRIVATE https://signed/file' }],
    ['execution_interrupted', { prompt_id: 'prompt', node_id: '3', node_type: 'secret_node', exception_message: 'Bearer PRIVATE' }],
  ], [['execution_error', { prompt_id: 'prompt', node_id: 'a', node_type: 'Loader', exception_type: 'TimeoutError', exception_message: 'operation timed out PRIVATE' }]]];
  const validations = [null, { error: { type: 'no_prompt' }, node_errors: {} }, { error: { type: 'PRIVATE_TOKEN' }, node_errors: { '10': { class_type: 'TokenNode', errors: [{ type: 'unrecognized', extra_info: { input_name: 'sk-private' } }] }, '2': { class_type: 'Sampler', errors: [{ type: 'exception_during_validation', extra_info: { input_name: 'seed', exception_type: 'ValueError', exception_message: 'division by zero PRIVATE' } }] } } }];
  process.stdout.write(JSON.stringify({ executions: executions.map(messages => ({ messages, reply: nativeExecutionError(messages, 'prompt') })), validations: validations.map(body => ({ body, reply: nativeValidationError(body) })) }));
} else if (mode === 'edits') {
  const tsRoot = join(directory, 'typescript'), rustRoot = join(directory, 'rust');
  mkdirSync(tsRoot); mkdirSync(rustRoot);
  let store = new ComfyStore(tsRoot, projectId);
  store.close();
  cpSync(join(tsRoot, '.mixcat'), join(rustRoot, '.mixcat'), { recursive: true });
  store = new ComfyStore(tsRoot, projectId);
  invoke(store, 'beginOperation', ['edit-1', 'fingerprint-1']);
  invoke(store, 'beginOperation', ['edit-1', 'fingerprint-1']);
  invoke(store, 'beginOperation', ['edit-1', 'different']);
  const receipt = invoke(store, 'commitEdit', ['edit-1', before, after]) as any;
  invoke(store, 'commitEdit', ['edit-1', before, after]);
  invoke(store, 'commitEdit', ['edit-1', before, { ...after, workflow: { nodes: [] } }]);
  invoke(store, 'readVersion', [receipt.beforeVersionId]);
  invoke(store, 'readVersion', [receipt.afterVersionId]);
  invoke(store, 'readVersion', ['a'.repeat(64)]);
  invoke(store, 'listVersions', []);
  store.close();
  store = new ComfyStore(tsRoot, projectId);
  const reopened = { operation: store.beginOperation('edit-1', 'fingerprint-1'), versions: store.listVersions(), workflow: store.readVersion(receipt.afterVersionId) };
  store.close();
  process.stdout.write(JSON.stringify({ rustRoot, projectId, steps, reopened }));
} else if (mode === 'recovery') {
  const tsRoot = join(directory, 'typescript'), rustRoot = join(directory, 'rust');
  mkdirSync(tsRoot); mkdirSync(rustRoot);
  let store = new ComfyStore(tsRoot, projectId);
  store.beginOperation('original', 'original'); store.stageEdit('original', before, after.workflow);
  store.beginOperation('unrelated', 'unrelated'); store.stageEdit('unrelated', before, after.workflow);
  store.close(); cpSync(join(tsRoot, '.mixcat'), join(rustRoot, '.mixcat'), { recursive: true });
  store = new ComfyStore(tsRoot, projectId);
  const reopened = { ...after, observation: { ...after.observation, instanceId: 'reopened', workflowId: 'reopened-workflow' } };
  invoke(store, 'recoverableEdits', []);
  invoke(store, 'stageEdit', ['original', before, after.workflow]);
  invoke(store, 'beginOperation', ['wrong-tab', 'wrong-tab']);
  invoke(store, 'stageEdit', ['wrong-tab', { ...reopened, observation: { ...reopened.observation, tabId: 'other-tab' } }, before.workflow, 'original']);
  invoke(store, 'beginOperation', ['attempt', 'attempt']);
  invoke(store, 'stageEdit', ['attempt', reopened, before.workflow, 'original']);
  invoke(store, 'finishEdit', ['attempt', { ...reopened, workflow: { nodes: ['unverified'] } }]);
  invoke(store, 'beginOperation', ['restore', 'restore']);
  invoke(store, 'stageEdit', ['restore', reopened, before.workflow, 'original']);
  const restored = { ...reopened, workflow: before.workflow, observation: { ...reopened.observation, revision: 'restored' } };
  invoke(store, 'finishEdit', ['restore', restored]);
  invoke(store, 'finishEdit', ['restore', restored]);
  invoke(store, 'finishEdit', ['original', after]);
  invoke(store, 'recoverableEdits', []);
  const final = { edits: store.recoverableEdits(), receipts: ['original', 'attempt', 'restore'].map(id => store.beginOperation(id, id)) };
  store.close(); process.stdout.write(JSON.stringify({ rustRoot, projectId, steps, final }));
} else if (mode === 'runs') {
  const tsRoot = join(directory, 'typescript'), rustRoot = join(directory, 'rust');
  mkdirSync(tsRoot); mkdirSync(rustRoot);
  let store = new ComfyStore(tsRoot, projectId);
  store.beginOperation('legacy-run', 'legacy-run'); store.createRun({ requestId: 'legacy-run', observation, id: 'run-0' });
  store.close(); cpSync(join(tsRoot, '.mixcat'), join(rustRoot, '.mixcat'), { recursive: true });
  store = new ComfyStore(tsRoot, projectId);
  invoke(store, 'getRun', ['run-0']);
  invoke(store, 'beginOperation', ['legacy-run', 'legacy-run']);
  invoke(store, 'getRuntimePort', []); invoke(store, 'setRuntimePort', [17717]); invoke(store, 'setRuntimePort', [18818]);
  invoke(store, 'setRuntimePort', [100]); invoke(store, 'graphInitialized', []); invoke(store, 'markGraphInitialized', []);
  invoke(store, 'graphInitialized', []);
  invoke(store, 'saveRuntimeRecords', [{ runtime: { id: 'i', status: 'ready' }, workspace: { paths: ['workflows/main.json'] } }]);
  invoke(store, 'runtimeRecord', ['runtime']); invoke(store, 'runtimeRecord', ['missing']);
  invoke(store, 'updateRun', ['run-0', { status: 'queued', promptId: 'prompt-0' }]);
  for (const index of [1, 2]) {
    invoke(store, 'beginOperation', [`request-${index}`, `request-${index}`]);
    invoke(store, 'createRun', [{ requestId: `request-${index}`, observation, id: `run-${index}` }]);
  }
  invoke(store, 'createRun', [{ requestId: 'request-1', observation, id: 'run-1' }]);
  invoke(store, 'createRun', [{ requestId: 'request-1', observation, id: 'other-id' }]);
  invoke(store, 'listRuns', [undefined, 2]); invoke(store, 'listRuns', ['2', 2]);
  invoke(store, 'listRuns', ['01', 2]); invoke(store, 'listRuns', [undefined, 101]);
  invoke(store, 'updateRun', ['run-0', { requestId: 'other' }]);
  invoke(store, 'updateRun', ['run-0', { status: 'invented' }]);
  const artifact = { id: 'asset-1', relativePath: 'output/test.png', mime: 'image/png', sha256: 'a'.repeat(64), bytes: 12 };
  invoke(store, 'updateRun', ['run-0', { assets: [{ ...artifact, relativePath: '../outside.png' }] }]);
  invoke(store, 'registerArtifact', ['run-0', artifact]);
  invoke(store, 'artifact', ['run-0', artifact.id]); invoke(store, 'artifact', ['run-1', artifact.id]);
  invoke(store, 'knownRuntimeArtifact', [artifact.id]);
  invoke(store, 'updateRun', ['run-0', { status: 'succeeded', assets: [artifact], waiting: false }]);
  invoke(store, 'runForPrompt', ['prompt-0']); invoke(store, 'activeRuns', []);
  const job = { id: 'job-1', runId: 'run-0', fingerprint: 'job-fingerprint', input: { instanceId: 'instance', promptId: 'prompt-0', nodeId: 'node-1', sequence: 0, connectionId: 'connection', connectionRevision: 1, kind: 'image', model: 'model', mode: 'image', prompt: 'PRIVATE', parameters: {} }, credentialRevision: 1, status: 'submitting', createdAt: 100, updatedAt: 100, waiting: true, assets: [] };
  invoke(store, 'insertProviderJob', [job]); invoke(store, 'providerJob', [job.id]);
  invoke(store, 'saveProviderJob', [{ ...job, fingerprint: 'different' }]);
  invoke(store, 'saveProviderJob', [{ ...job, status: 'succeeded', updatedAt: 200, assets: [artifact] }]);
  invoke(store, 'providerJobs', ['run-0']); invoke(store, 'providerJobs', ['run-1']);
  invoke(store, 'runtimeStateHash', []);
  const final = { runs: store.listRuns(), jobs: store.providerJobs(), runtime: store.runtimeRecord('runtime'), initialized: store.graphInitialized(), port: store.getRuntimePort(), hash: store.runtimeStateHash() };
  store.close(); process.stdout.write(JSON.stringify({ rustRoot, projectId, steps, final }));
} else if (mode === 'submissions') {
  const tsRoot = join(directory, 'typescript'), rustRoot = join(directory, 'rust');
  mkdirSync(tsRoot); mkdirSync(rustRoot);
  let store = new ComfyStore(tsRoot, projectId);
  const ids = ['accepted', 'validation', 'denied', 'unknown', 'conflict', 'mismatch', 'bad-shape', 'removed', 'succeeded'];
  for (const id of ids) {
    store.beginOperation(id, id);
    const staged = store.stageRun(id, observation, payload, { kind: 'user' });
    if (id === 'removed') store.updateRun(staged.run.id, { status: 'cancelled', nativeStop: 'removed' });
    if (id === 'succeeded') store.updateRun(staged.run.id, { status: 'succeeded' });
  }
  store.close(); cpSync(join(tsRoot, '.mixcat'), join(rustRoot, '.mixcat'), { recursive: true });
  store = new ComfyStore(tsRoot, projectId);
  const warning = { '3': { class_type: 'PreviewImage', errors: [{ type: 'required_input_missing', details: 'images', message: 'SECRET_INPUT', extra_info: { exception_type: 'ValueError', exception_message: 'out of memory SECRET_KEY', input_name: 'images' } }] } };
  for (const id of ids) {
    const run = store.submission(id)!.run;
    const response = ['accepted', 'removed', 'succeeded'].includes(id) ? { status: 200, body: { prompt_id: run.promptId, number: 1, node_errors: warning } }
      : id === 'validation' ? { status: 400, body: { error: { type: 'prompt_outputs_failed_validation', message: 'SECRET_INPUT' }, node_errors: warning } }
      : id === 'denied' ? { status: 403, body: { error: 'Mixcat admission required' } }
      : id === 'mismatch' ? { status: 200, body: { prompt_id: 'other-prompt' } }
      : id === 'bad-shape' ? { status: 400, body: { error: { type: 'prompt_outputs_failed_validation', message: 'SECRET' } } }
      : { status: id === 'conflict' ? 409 : 503, body: { error: 'PRIVATE_NATIVE_BODY' } };
    invoke(store, 'finishSubmission', [id, response]);
    invoke(store, 'submission', [id]);
    invoke(store, 'finishSubmission', [id]);
    if (['unknown', 'conflict', 'mismatch', 'bad-shape'].includes(id)) invoke(store, 'updateRun', [run.id, { status: 'queued' }]);
  }
  invoke(store, 'beginOperation', ['new', 'new']);
  invoke(store, 'stageRun', ['new', observation, { ...payload, unexpected: true }, { kind: 'user' }]);
  invoke(store, 'stageRun', ['new', observation, { ...payload, prompt_id: '00000000-0000-4000-8000-000000000000' }, { kind: 'user' }]);
  const staged = invoke(store, 'stageRun', ['new', observation, payload, { kind: 'user' }]) as any;
  invoke(store, 'stageRun', ['new', observation, payload, { kind: 'user' }]);
  invoke(store, 'finishSubmission', ['new']);
  invoke(store, 'finishSubmission', ['new', { status: 200, body: { prompt_id: staged.run.promptId } }]);
  const final = { runs: store.listRuns(), submissions: store.listRuns().runs.map(run => store.submission(run.requestId)) };
  store.close(); process.stdout.write(JSON.stringify({ rustRoot, projectId, steps, final }));
} else if (mode === 'read-submissions') {
  const store = new ComfyStore(directory, projectId);
  const result = { runs: store.listRuns(), submissions: store.listRuns().runs.map(run => store.submission(run.requestId)) };
  store.close(); process.stdout.write(JSON.stringify(result));
} else if (mode === 'read-runs') {
  const store = new ComfyStore(directory, projectId);
  const result = { runs: store.listRuns(), jobs: store.providerJobs(), runtime: store.runtimeRecord('runtime'), initialized: store.graphInitialized(), port: store.getRuntimePort(), hash: store.runtimeStateHash() };
  store.close(); process.stdout.write(JSON.stringify(result));
} else if (mode === 'read-recovery') {
  const store = new ComfyStore(directory, projectId);
  const result = { edits: store.recoverableEdits(), receipts: ['original', 'attempt', 'restore'].map(id => store.beginOperation(id, id)) };
  store.close(); process.stdout.write(JSON.stringify(result));
} else if (mode === 'read-edit') {
  const store = new ComfyStore(directory, projectId);
  const operation = store.beginOperation('edit-1', 'fingerprint-1');
  const result = { operation, versions: store.listVersions(), workflow: store.readVersion((operation.result as any).afterVersionId) };
  store.close(); process.stdout.write(JSON.stringify(result));
} else throw Error(`Unknown oracle mode: ${mode}`);
