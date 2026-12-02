import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CommandDispatcher } from '../src/core/commands.js';
import { WorkflowEngine } from '../src/core/engine.js';
import { FeedCollections } from '../src/core/feed-collections.js';
import { FeedStore } from '../src/core/feed-store.js';
import { projectDirectory } from '../src/core/paths.js';
import type { FeedRun } from '../src/shared/feed.js';
import { feedFixture } from './feed-runtime-fixture.js';
import { deferred } from './runtime-fixture.js';

test('the feed command compares retained, confirmed executions on local calendar days', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-11T03:00:00Z') });
  const root = mkdtempSync(join(projectDirectory(process.cwd(), '.runtime', 'tests'), 'execution-comparison-'));
  const store = new FeedStore(root);
  const collections = new FeedCollections(store);
  const secret = 'fixture input and source body';
  const retained = collections.create({ type: 'create_feed_collection', requestId: 'retained',
    name: '采集任务甲', instruction: secret, input: { text: secret } });
  const saved = collections.get(retained.collectionId);
  saved.createdAt = '2026-03-05T14:00:00Z';
  saved.queueHeld = true;
  collections.save(saved);
  const template = collections.run(retained.runId);
  function record(id: string, startedAt: string, changes: Partial<FeedRun> = {}) {
    collections.saveRun({ ...template, id, startedAt, trigger: 'collect', status: 'completed',
      threadId: 'native-thread', turnId: `native-${id}`, dispatchState: 'acknowledged', goalChecked: true, ...changes });
  }
  record('legacy', '2026-03-05T12:00:00-05:00', { dispatchState: undefined });
  record('scheduled', '2026-03-09T03:59:00Z', { trigger: 'schedule' });
  record('manual', '2026-03-09T03:59:50Z', { nativeStartedAt: '2026-03-09T04:00:00Z' });
  record('manual', '2026-03-09T03:59:50Z', { nativeStartedAt: '2026-03-09T04:00:00Z', status: 'failed' });
  record('rerun', '2026-03-09T15:00:00Z');
  record('outside', '2026-03-02T04:59:00Z');
  record('chat', '2026-03-10T13:00:00Z', { trigger: 'message' });
  record('unconfirmed', '2026-03-10T13:00:00Z', { turnId: null, dispatchState: 'unknown', status: 'needs_reconciliation' });
  record('unbound', '2026-03-10T13:00:00Z', { turnId: null });
  record('not-sent', '2026-03-10T13:00:00Z', { dispatchState: 'not_sent', status: 'failed' });
  record('steered', '2026-03-10T13:00:00Z', { status: 'steered' });
  record('bad-date', '2026-03-10');
  record('ahead-of-clock', '2026-03-11T03:30:00Z');
  const removed = collections.create({ type: 'create_feed_collection', requestId: 'removed',
    name: '已删除的历史任务', instruction: '', input: { text: '' } });
  collections.saveRun({ ...template, id: 'removed-run', collectionId: removed.collectionId, trigger: 'schedule',
    status: 'completed', startedAt: '2026-03-03T05:00:00Z', threadId: 'removed-thread',
    turnId: 'removed-turn', dispatchState: 'acknowledged' });
  collections.delete(removed.collectionId);
  store.close();

  const engine = new WorkflowEngine({ workbenchRoot: root, executable: 'fixture' });
  t.after(() => engine.close());
  await engine.init();
  const dispatch = new CommandDispatcher(engine);
  const command = { type: 'get_feed_execution_comparison', timeZone: 'America/New_York' } as const;
  const reply = (await dispatch.dispatch({ id: 'read-comparison', command })).feed!;
  const comparison = reply.executionComparison!;
  assert.equal(comparison.timeZone, 'America/New_York');
  assert.equal(comparison.today, '2026-03-10');
  assert.equal(comparison.collectionCount, 1);
  const [current, previous] = comparison.weeks;
  assert.deepEqual([current.start, current.end, previous.start, previous.end],
    ['2026-03-09', '2026-03-15', '2026-03-02', '2026-03-08']);
  assert.deepEqual([current.total, previous.total], [2, 2]);
  assert.deepEqual(current.days.map(({ state, count }) => [state, count]), [
    ['known', 2], ['known', 0], ['future', null], ['future', null], ['future', null], ['future', null], ['future', null],
  ]);
  assert.deepEqual(previous.days.map(({ state, count }) => [state, count]), [
    ['missing', null], ['missing', null], ['missing', null], ['known', 1], ['known', 0], ['known', 0], ['known', 1],
  ]);
  assert.deepEqual(current.days[0].runs.map(run => [run.id, run.collectionName, run.startedAt, run.status]), [
    ['rerun', '采集任务甲', '2026-03-09T15:00:00.000Z', 'completed'], ['manual', '采集任务甲', '2026-03-09T04:00:00.000Z', 'failed'],
  ]);
  assert.deepEqual(previous.days.flatMap(day => day.runs.map(run => [run.id, run.trigger])), [
    ['legacy', 'collect'], ['scheduled', 'schedule'],
  ]);
  assert.doesNotMatch(JSON.stringify(reply), /fixture input|inputSnapshot|instructionSnapshot|materials/);
  assert.equal(reply.snapshot.revision, engine.feed.snapshot().revision);
  await assert.rejects(dispatch.dispatch({ id: 'bad-zone', command: { ...command, timeZone: '+08:00' } }), /IANA/);
});

test('native confirmation uses the turn start while preserving the original reservation time', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-09T03:59:58Z') });
  const nativeRequested = deferred();
  const nativeReply = deferred();
  const turn = { id: 'first-turn', startedAt: Date.parse('2026-03-09T04:00:01Z') / 1000 };
  let confirm!: () => void;
  t.after(nativeReply.resolve);
  const f = await feedFixture(t, (method, params, options) => {
    if (method !== 'turn/start') return undefined;
    confirm = () => options.onEvent({ method: 'turn/started', params: { threadId: params.threadId, turn } });
    nativeRequested.resolve();
    return nativeReply.promise.then(() => ({ turn }));
  });
  const { admission } = await f.engine.command({ type: 'create_feed_collection', requestId: 'native-start',
    name: '跨周启动', instruction: '', input: { text: '测试任务' }, trigger: 'collect' });
  await nativeRequested.promise;
  const command = { type: 'get_feed_execution_comparison', timeZone: 'America/New_York' } as const;
  const before = (await f.engine.command(command)).executionComparison!;
  assert.deepEqual(before.weeks.map(week => week.total), [0, null]);

  t.mock.timers.setTime(Date.parse('2026-03-09T04:00:05Z'));
  confirm();
  nativeReply.resolve();
  const after = (await f.engine.command(command)).executionComparison!;
  assert.deepEqual(after.weeks.map(week => week.total), [1, 0]);
  assert.equal(after.weeks[0].days[0].runs[0].startedAt, '2026-03-09T04:00:01.000Z');
  const persisted = (await f.engine.command({ type: 'list_feed_runs', collectionId: admission!.collectionId })).runs!.items[0];
  assert.equal(persisted.startedAt, '2026-03-09T03:59:58.000Z');
  assert.equal(persisted.nativeStartedAt, '2026-03-09T04:00:01.000Z');
});
