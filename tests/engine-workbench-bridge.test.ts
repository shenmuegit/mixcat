import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngineWorkbenchApi } from '../native/desktop/frontend/engine-workbench.js';
import type { AppReply, AppUpdate, CommandEnvelope } from '../src/shared/types.js';

const pendingPoll = () => new Promise<AppUpdate | null>(() => {});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function until(read: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (read()) return;
    await new Promise(done => setTimeout(done, 5));
  }
  assert.fail('The connected workbench did not deliver an engine update.');
}

const reply: AppReply = {
  snapshot: {
    generation: 7, revision: 11,
    projects: [{ id: 'existing', name: '已有项目', root: 'existing-project', status: 'completed', mode: 'codex', updatedAt: '' }],
    selected: null, runtime: null,
  },
};

test('connected workbench takes project snapshots and receipts from its engine transport', async () => {
  const calls: CommandEnvelope[] = [];
  const api = createEngineWorkbenchApi({
    async command(envelope) { calls.push(envelope); return structuredClone(reply); },
    async inspect(id) { return { id, status: 'succeeded', result: structuredClone(reply) }; },
    poll: pendingPoll,
  });
  const envelope: CommandEnvelope = { id: 'snapshot-1', command: { type: 'snapshot', projectId: 'existing' } };
  const result = await api.command(envelope);
  assert.equal(result.snapshot.projects[0].name, '已有项目');
  assert.deepEqual(calls, [envelope]);
  assert.deepEqual(await api.inspect('snapshot-1'), { id: 'snapshot-1', status: 'succeeded', result: reply });
});

test('connected workbench supplies only an empty feed shell alongside a real project snapshot', async () => {
  const calls: CommandEnvelope[] = [];
  const api = createEngineWorkbenchApi({
    async command(envelope) { calls.push(envelope); return structuredClone(reply); },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll: pendingPoll,
  });
  const result = await api.command({ id: 'feed-1', command: { type: 'feed_snapshot' } });
  assert.deepEqual(calls, [{ id: 'feed-1', command: { type: 'snapshot', background: true } }]);
  assert.equal(result.snapshot.projects[0].id, 'existing');
  assert.deepEqual(result.feed?.snapshot, {
    generation: 7, revision: 11, unreadCount: 0, collections: [], runsNeedingAttention: [], storageError: null,
  });
  await assert.rejects(api.command({ id: 'login-1', command: { type: 'login' } }), /尚未接入该操作/);
  assert.equal(calls.length, 1);
});

test('the connected workbench forwards task execution and existing controls unchanged', async () => {
  const calls: CommandEnvelope[] = [];
  const api = createEngineWorkbenchApi({
    async command(envelope) { calls.push(envelope); return structuredClone(reply); },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll: pendingPoll,
  });
  const commands: CommandEnvelope[] = [
    { id: 'start', command: { type: 'start', projectId: 'existing', nodeId: 'node', mode: 'codex', instruction: 'Continue this project' } },
    { id: 'message', command: { type: 'send_message', projectId: 'existing', nodeId: 'node', mode: 'codex', input: [{ type: 'text', text: 'Original content' }] } },
    { id: 'pause', command: { type: 'pause', projectId: 'existing' } },
    { id: 'pause-node', command: { type: 'pause_node', projectId: 'existing', nodeId: 'node' } },
    { id: 'resume', command: { type: 'resume', projectId: 'existing' } },
    { id: 'resume-node', command: { type: 'resume_node', projectId: 'existing', nodeId: 'node' } },
    { id: 'stop', command: { type: 'stop', projectId: 'existing' } },
  ];
  for (const command of commands) assert.deepEqual(await api.command(command), reply);
  assert.deepEqual(calls, commands);
});

test('one engine subscription serves all workbench listeners and advances its cursor', async () => {
  const first = deferred<AppUpdate | null>(), second = deferred<AppUpdate | null>();
  const polls: unknown[] = [], delivered: AppUpdate[][] = [[], []];
  const api = createEngineWorkbenchApi({
    async command() { return structuredClone(reply); },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll(cursor) { polls.push(cursor); return polls.length === 1 ? first.promise : second.promise; },
  });
  const unsubscribeFirst = api.subscribe(update => delivered[0].push(update));
  const unsubscribeSecond = api.subscribe(update => delivered[1].push(update));
  await until(() => polls.length === 1);
  const update: AppUpdate = { kind: 'full', snapshot: structuredClone(reply.snapshot) };
  first.resolve(update);
  await until(() => polls.length === 2);
  assert.deepEqual(delivered, [[update], [update]]);
  assert.deepEqual(polls, [{}, { generation: 7, revision: 11 }]);
  unsubscribeFirst(); unsubscribeSecond();
  second.resolve({ kind: 'full', snapshot: { ...reply.snapshot, revision: 12 } });
  await new Promise(done => setTimeout(done, 10));
  assert.deepEqual(delivered, [[update], [update]]);
  assert.equal(polls.length, 2);
});

test('an in-flight update for a previous project cannot replace a newly selected project', async () => {
  const first = deferred<AppUpdate | null>(), second = deferred<AppUpdate | null>();
  const polls: unknown[] = [], delivered: AppUpdate[] = [];
  const selected = { ...reply.snapshot, revision: 12, selected: { project: { id: 'other' } } } as AppReply['snapshot'];
  const api = createEngineWorkbenchApi({
    async command() { return { snapshot: selected }; },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll(cursor) { polls.push(cursor); return polls.length === 1 ? first.promise : second.promise; },
  });
  const unsubscribe = api.subscribe(update => delivered.push(update));
  await until(() => polls.length === 1);
  await api.command({ id: 'select-other', command: { type: 'snapshot', projectId: 'other' } });
  first.resolve({ kind: 'full', snapshot: { ...reply.snapshot, revision: 13 } });
  await until(() => polls.length === 2);
  assert.deepEqual(delivered, []);
  assert.deepEqual(polls[1], { projectId: 'other', generation: 7, revision: 12 });
  unsubscribe(); second.resolve(null);
});

test('a late selection reply cannot move the engine subscription back to an older project', async () => {
  const first = deferred<AppReply>(), heldPoll = deferred<AppUpdate | null>();
  const polls: unknown[] = [];
  const api = createEngineWorkbenchApi({
    command(envelope) {
      if (envelope.id === 'select-first') return first.promise;
      return Promise.resolve({ snapshot: { ...reply.snapshot, revision: 13, selected: { project: { id: 'second' } } } as AppReply['snapshot'] });
    },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll(cursor) { polls.push(cursor); return heldPoll.promise; },
  });
  const previous = api.command({ id: 'select-first', command: { type: 'snapshot', projectId: 'first' } });
  await api.command({ id: 'select-second', command: { type: 'snapshot', projectId: 'second' } });
  first.resolve({ snapshot: { ...reply.snapshot, revision: 12, selected: { project: { id: 'first' } } } as AppReply['snapshot'] });
  await previous;
  const unsubscribe = api.subscribe(() => {});
  await until(() => polls.length === 1);
  assert.deepEqual(polls[0], { projectId: 'second', generation: 7, revision: 13 });
  unsubscribe(); heldPoll.resolve(null);
});

test('a command for another project preserves the workbench subscription selection', async () => {
  const heldPoll = deferred<AppUpdate | null>();
  const polls: unknown[] = [];
  const api = createEngineWorkbenchApi({
    async command(envelope) {
      const projectId = 'projectId' in envelope.command ? envelope.command.projectId : 'selected';
      return { snapshot: { ...reply.snapshot, selected: { project: { id: projectId } } } as AppReply['snapshot'] };
    },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll(cursor) { polls.push(cursor); return heldPoll.promise; },
  });
  await api.command({ id: 'select', command: { type: 'snapshot', projectId: 'selected' } });
  await api.command({ id: 'pause-other', command: { type: 'pause', projectId: 'other' } });
  const unsubscribe = api.subscribe(() => {});
  await until(() => polls.length === 1);
  assert.deepEqual(polls[0], { projectId: 'selected', generation: 7, revision: 11 });
  unsubscribe(); heldPoll.resolve(null);
});

test('an old project cannot advance the cursor while opening another project', async () => {
  const opening = deferred<AppReply>(), firstPoll = deferred<AppUpdate | null>();
  const selection = (id: string, revision: number) => ({
    ...reply.snapshot, revision, selected: { project: { id } },
  } as AppReply['snapshot']);
  const polls: { projectId?: string; revision?: number }[] = [];
  const api = createEngineWorkbenchApi({
    async command(envelope) { return envelope.id === 'open-b' ? opening.promise : { snapshot: selection('A', 10) }; },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll(cursor) {
      polls.push(cursor);
      if (polls.length === 1) return firstPoll.promise;
      if (cursor.projectId === 'A') return Promise.resolve({ kind: 'full', snapshot: selection('A', 12) });
      return pendingPoll();
    },
  });
  await api.command({ id: 'open-a', command: { type: 'snapshot', projectId: 'A' } });
  const unsubscribe = api.subscribe(() => {});
  try {
    const change = api.command({ id: 'open-b', command: { type: 'snapshot', projectId: 'B' } });
    firstPoll.resolve(null);
    await new Promise(done => setTimeout(done, 160));
    opening.resolve({ snapshot: selection('B', 11) });
    await change;
    await until(() => polls.some(cursor => cursor.projectId === 'B' && cursor.revision === 11));
  } finally { unsubscribe(); }
});
