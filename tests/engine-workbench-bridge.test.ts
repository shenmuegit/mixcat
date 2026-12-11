import assert from 'node:assert/strict';
import test from 'node:test';
import { createEngineWorkbenchApi } from '../native/desktop/frontend/engine-workbench.js';
import type { AppReply, CommandEnvelope } from '../src/shared/types.js';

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
  });
  const result = await api.command({ id: 'feed-1', command: { type: 'feed_snapshot' } });
  assert.deepEqual(calls, [{ id: 'feed-1', command: { type: 'snapshot', background: true } }]);
  assert.equal(result.snapshot.projects[0].id, 'existing');
  assert.deepEqual(result.feed?.snapshot, {
    generation: 7, revision: 11, unreadCount: 0, collections: [], runsNeedingAttention: [], storageError: null,
  });
  await assert.rejects(api.command({ id: 'login-1', command: { type: 'login' } }), /读取项目快照/);
  assert.equal(calls.length, 1);
});
