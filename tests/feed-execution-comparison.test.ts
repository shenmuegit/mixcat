import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CommandDispatcher } from '../src/core/commands.js';
import { WorkflowEngine } from '../src/core/engine.js';
import { FeedCollections } from '../src/core/feed-collections.js';
import { FeedService } from '../src/core/feed.js';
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
    collections.saveRun({ ...template, id, startedAt, nativeStartedAt: startedAt, trigger: 'collect', status: 'completed',
      threadId: 'native-thread', turnId: `native-${id}`, dispatchState: 'acknowledged', goalChecked: true, ...changes });
  }
  record('legacy', '2026-03-05T12:00:00-05:00', { dispatchState: undefined, nativeStartedAt: undefined, completedAt: '2026-03-05T14:00:00-05:00' });
  record('legacy-cross', '2026-03-09T03:59:50Z', { dispatchState: undefined, nativeStartedAt: undefined, completedAt: '2026-03-09T04:01:00Z' });
  record('legacy-old', '2026-02-17T13:00:00Z', { nativeStartedAt: undefined, completedAt: '2026-02-17T14:00:00Z' });
  record('scheduled', '2026-03-09T03:59:00Z', { trigger: 'schedule' });
  record('manual', '2026-03-09T03:59:50Z', { nativeStartedAt: '2026-03-09T04:00:00Z' });
  record('manual', '2026-03-09T03:59:50Z', { nativeStartedAt: '2026-03-09T04:00:00Z', status: 'failed' });
  record('rerun', '2026-03-09T15:00:00Z');
  record('manual-message', '2026-03-09T17:00:00Z', { trigger: 'message' });
  const entries = new FeedService(store);
  const result = entries.saveResult('message-result', { body: '本轮对话采集成果正文', coverage: 'full' }, {
    kind: 'agent', collectionId: retained.collectionId, runId: 'manual-message', threadId: 'native-thread', turnId: 'native-manual-message', callId: 'collected',
  });
  // The result receipt remains evidence even when the user removes that result from the feed.
  entries.mutate({ operation: 'delete', id: result.entryId, expectedRevision: result.revision, requestId: 'remove-result' }, { kind: 'user' });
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
  const snapshot = engine.feed.snapshot();
  const fullSnapshot = t.mock.method(engine.feed, 'snapshot');
  const dispatch = new CommandDispatcher(engine);
  const command = { type: 'get_feed_execution_comparison', timeZone: 'America/New_York' } as const;
  const reply = await dispatch.dispatch({ id: 'read-comparison', command });
  assert.equal(reply.feed, undefined);
  const comparison = reply.feedExecutionComparison!;
  assert.equal(comparison.timeZone, 'America/New_York');
  assert.equal(comparison.today, '2026-03-10');
  assert.equal(comparison.collectionCount, 1);
  assert.equal(comparison.unknownStartCount, 2);
  const [current, previous] = comparison.weeks;
  assert.deepEqual([current.start, current.end, previous.start, previous.end],
    ['2026-03-09', '2026-03-15', '2026-03-02', '2026-03-08']);
  assert.deepEqual([current.total, previous.total], [3, 2]);
  assert.deepEqual(current.days.map(({ state, count }) => [state, count]), [
    ['known', 3], ['known', 0], ['future', null], ['future', null], ['future', null], ['future', null], ['future', null],
  ]);
  assert.deepEqual(previous.days.map(({ state, count }) => [state, count]), [
    ['missing', null], ['missing', null], ['missing', null], ['known', 1], ['known', 0], ['known', 0], ['known', 1],
  ]);
  assert.deepEqual(current.days[0].runs.map(run => [run.id, run.collectionName, run.startedAt, run.status]), [
    ['manual-message', '采集任务甲', '2026-03-09T17:00:00.000Z', 'completed'],
    ['rerun', '采集任务甲', '2026-03-09T15:00:00.000Z', 'completed'], ['manual', '采集任务甲', '2026-03-09T04:00:00.000Z', 'failed'],
  ]);
  assert.equal(current.days[0].runs[0].trigger, 'message');
  assert.deepEqual(previous.days.flatMap(day => day.runs.map(run => [run.id, run.trigger, run.startedAt])), [
    ['legacy', 'collect', null], ['scheduled', 'schedule', '2026-03-09T03:59:00.000Z'],
  ]);
  assert.doesNotMatch(JSON.stringify(comparison), /fixture input|inputSnapshot|instructionSnapshot|materials/);
  assert.equal(comparison.revision, snapshot.revision);
  const inUtc = (await dispatch.dispatch({ id: 'read-comparison-utc', command: { ...command, timeZone: 'UTC' } })).feedExecutionComparison!;
  assert.equal(inUtc.unknownStartCount, 1);
  assert.equal(inUtc.weeks[0].days[0].runs.find(run => run.id === 'legacy-cross')?.startedAt, null);
  assert.equal(fullSnapshot.mock.callCount(), 0);
  await assert.rejects(dispatch.dispatch({ id: 'bad-zone', command: { ...command, timeZone: '+08:00' } }), /IANA/);
});

test('a late matching native start dates an already-confirmed run across a local week boundary', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-09T03:59:56Z') });
  const entered = deferred(), allowReply = deferred();
  t.after(allowReply.resolve);
  const f = await feedFixture(t, method => {
    if (method !== 'turn/start') return;
    entered.resolve();
    return allowReply.promise.then(() => ({ turn: { id: 'late-turn' } }));
  });
  const admission = (await f.engine.command({ type: 'create_feed_collection', requestId: 'late-start',
    name: '迟到启动时间', instruction: '', input: { text: '测试任务' }, trigger: 'collect' })).admission!;
  await entered.promise;
  t.mock.timers.setTime(Date.parse('2026-03-09T04:00:08Z'));
  allowReply.resolve();
  await new Promise(setImmediate);
  const compare = () => f.engine.readExecutionComparison({ type: 'get_feed_execution_comparison', timeZone: 'America/New_York' });
  const run = async () => (await f.engine.command({ type: 'list_feed_runs', collectionId: admission.collectionId })).runs!.items[0];
  assert.equal((await run()).status, 'running');
  assert.equal((await run()).nativeStartedAt, undefined);
  let comparison = compare();
  assert.equal(comparison.unknownStartCount, 1);
  assert.deepEqual(comparison.weeks.map(week => week.total), [0, 0]);

  const startedAt = Date.parse('2026-03-09T03:59:59Z') / 1000;
  const sendStart = (threadId: string, id: string) => f.clients[0].options.onEvent({ method: 'turn/started', params: { threadId, turn: { id, startedAt } } });
  sendStart('thread-1', 'other-turn');
  sendStart('other-thread', 'late-turn');
  assert.equal((await run()).nativeStartedAt, undefined);
  sendStart('thread-1', 'late-turn');
  comparison = compare();
  assert.equal(comparison.unknownStartCount, 0);
  assert.deepEqual(comparison.weeks.map(week => week.total), [0, 1]);
  assert.equal(comparison.weeks[1].days[6].runs[0].startedAt, '2026-03-09T03:59:59.000Z');
  assert.equal((await run()).startedAt, '2026-03-09T03:59:56.000Z');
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
  const before = f.engine.readExecutionComparison(command);
  assert.deepEqual(before.weeks.map(week => week.total), [0, null]);

  t.mock.timers.setTime(Date.parse('2026-03-09T04:00:05Z'));
  confirm();
  nativeReply.resolve();
  const after = f.engine.readExecutionComparison(command);
  assert.deepEqual(after.weeks.map(week => week.total), [1, 0]);
  assert.equal(after.weeks[0].days[0].runs[0].startedAt, '2026-03-09T04:00:01.000Z');
  const persisted = (await f.engine.command({ type: 'list_feed_runs', collectionId: admission!.collectionId })).runs!.items[0];
  assert.equal(persisted.startedAt, '2026-03-09T03:59:58.000Z');
  assert.equal(persisted.nativeStartedAt, '2026-03-09T04:00:01.000Z');
});
