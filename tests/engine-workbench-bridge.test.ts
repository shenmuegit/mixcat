import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopApi } from '../src/renderer/desktop-api.js';
import type { FeedSnapshot } from '../src/shared/feed.js';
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
  const api = createDesktopApi({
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

test('personal todos reach the engine independently of projects and keep their identity', async () => {
  const calls: CommandEnvelope[] = [];
  const item = { id: 'one', title: '整理例会提纲', status: 'todo', dueDate: null, priority: null, category: null } as const;
  const api = createDesktopApi({
    async command(envelope) {
      calls.push(envelope);
      return { ...reply, personalTodos: envelope.command.type === 'save_personal_todo' ? [item] : [] };
    },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll: pendingPoll,
  });
  const requests: CommandEnvelope[] = [
    { id: 'list', command: { type: 'get_personal_todos' } },
    { id: 'save', command: { type: 'save_personal_todo', item } },
    { id: 'remove', command: { type: 'delete_personal_todo', id: item.id } },
  ];
  for (const request of requests) {
    const result = await api.command(request);
    assert.deepEqual(result.personalTodos, request.id === 'save' ? [item] : []);
  }
  assert.deepEqual(calls, requests);
});

test('the real feed, account and project commands use the same request IDs as the workbench', async () => {
  const calls: CommandEnvelope[] = [];
  const feed = { generation: 23, revision: 107, unreadCount: 5, collections: [{ id: 'c', name: '原有采集' }], runsNeedingAttention: [], storageError: null };
  const api = createDesktopApi({
    async command(envelope) {
      calls.push(envelope);
      return envelope.command.type === 'feed_snapshot' ? { ...reply, feed: { snapshot: feed } } : reply;
    },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll: pendingPoll,
  });
  const requests: CommandEnvelope[] = [
    { id: 'feed-1', command: { type: 'feed_snapshot' } },
    { id: 'login-1', command: { type: 'login' } },
    { id: 'notes', command: { type: 'get_notes' } },
  ];
  const result = await api.command(requests[0]);
  assert.deepEqual(result.feed?.snapshot, feed);
  for (const request of requests.slice(1)) await api.command(request);
  assert.deepEqual(calls, requests);
});

test('feed subscriptions resume at the latest real cursor and drop late replies after disposal', async () => {
  const value: FeedSnapshot = { generation: 19, revision: 17, unreadCount: 4, collections: [], runsNeedingAttention: [], storageError: null };
  const polls: unknown[] = [], seen: FeedSnapshot[] = [];
  const held = deferred<FeedSnapshot | null>();
  const api = createDesktopApi({
    async command() { return reply; },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll: pendingPoll,
    async pollFeed(cursor) { polls.push(cursor); return polls.length === 1 ? value : held.promise; },
  });
  const remove = api.subscribeFeed(next => seen.push(next));
  try {
    await until(() => polls.length === 2);
    assert.deepEqual(polls, [{}, { generation: 19, revision: 17 }]);
    assert.deepEqual(seen, [value]);
  } finally { remove(); }
  held.resolve({ ...value, revision: 18 });
  await new Promise(done => setTimeout(done, 10));
  assert.deepEqual(seen, [value]);
});

test('after a broken connection the subscription is live before resync and retains a newer update', async () => {
  const resync = deferred<AppReply>(), live = deferred<AppUpdate | null>();
  const events: string[] = [], seen: AppUpdate[] = [];
  let attempts = 0;
  const api = createDesktopApi({
    async command(envelope) {
      assert.deepEqual(envelope.command, { type:'snapshot', background:true });
      events.push('snapshot');
      return resync.promise;
    },
    async inspect(id) { return { id, status: 'unknown' }; },
    async poll() {
      events.push('subscribe');
      if (++attempts === 1) throw Error('closed');
      return attempts === 2 ? live.promise : pendingPoll();
    },
  });
  const remove = api.subscribe(next => seen.push(next));
  try {
    await until(() => attempts >= 2);
    live.resolve({ kind: 'full', snapshot: { ...reply.snapshot, revision: 14 } });
    await new Promise(done => setTimeout(done, 30));
    assert.deepEqual(events.slice(0,3), ['subscribe','subscribe','snapshot']);
    assert.equal(seen.length, 0);
    resync.resolve(reply);
    await until(() => seen.some(u => u.kind === 'full' && u.snapshot.revision === 14));
    const latest = seen.at(-1);
    assert.equal(latest?.kind === 'full' && latest.snapshot.revision, 14);
  } finally { remove(); }
});

test('the connected workbench forwards task execution and existing controls unchanged', async () => {
  const calls: CommandEnvelope[] = [];
  const api = createDesktopApi({
    async command(envelope) { calls.push(envelope); return structuredClone(reply); },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll: pendingPoll,
  });
  const commands: CommandEnvelope[] = [
    { id: 'start', command: { type: 'start', projectId: 'existing', sessionId: 'default-session', mode: 'codex', instruction: 'Continue this project' } },
    { id: 'message', command: { type: 'send_message', projectId: 'existing', sessionId: 'default-session', mode: 'codex', input: [{ type: 'text', text: 'Original content' }] } },
    { id: 'issue-message', command: { type: 'send_message', projectId: 'existing', issueId: 'issue-1', mode: 'codex', input: [{ type: 'text', text: 'Start issue' }] } },
    { id: 'pause-session', command: { type: 'pause_session', projectId: 'existing', sessionId: 'default-session' } },
    { id: 'resume-session', command: { type: 'resume_session', projectId: 'existing', sessionId: 'default-session' } },
    { id: 'stop-session', command: { type: 'stop_session', projectId: 'existing', sessionId: 'default-session' } },
  ];
  for (const command of commands) assert.deepEqual(await api.command(command), reply);
  assert.deepEqual(calls, commands);
});

test('one engine subscription serves all workbench listeners and advances its cursor', async () => {
  const first = deferred<AppUpdate | null>(), second = deferred<AppUpdate | null>();
  const polls: unknown[] = [], delivered: AppUpdate[][] = [[], []];
  const api = createDesktopApi({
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
  const api = createDesktopApi({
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
  const api = createDesktopApi({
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
  const api = createDesktopApi({
    async command(envelope) {
      const projectId = 'projectId' in envelope.command ? envelope.command.projectId : 'selected';
      return { snapshot: { ...reply.snapshot, selected: { project: { id: projectId } } } as AppReply['snapshot'] };
    },
    async inspect(id) { return { id, status: 'unknown' }; },
    poll(cursor) { polls.push(cursor); return heldPoll.promise; },
  });
  await api.command({ id: 'select', command: { type: 'snapshot', projectId: 'selected' } });
  await api.command({ id: 'pause-other', command: { type: 'pause_session', projectId: 'other', sessionId: 'default-session' } });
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
  const api = createDesktopApi({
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

test('a missing delta baseline is read for that project before merging its later update', async () => {
  const project = reply.snapshot.projects[0];
  const selected = { project, sessions: [], tasks: [], activities: [] };
  const seen: AppUpdate[] = [];
  const reads: CommandEnvelope[] = [];
  let count = 0;
  const api = createDesktopApi({
    async command(envelope) {
      reads.push(envelope);
      return { snapshot: { ...reply.snapshot, selected, revision: 14 } };
    },
    async inspect(id) { return { id, status: 'unknown' }; },
    async poll() {
      if (++count > 1) return pendingPoll();
      return { kind: 'delta', projectId: project.id, generation: 7, baseRevision: 14, revision: 15, projects: [project], selected, entries: [], runtime: null };
    },
  });
  const unsubscribe = api.subscribe(value => seen.push(value));
  try {
    await until(() => seen.length === 1);
    assert.deepEqual(reads.map(r=>r.command), [{type:'snapshot', projectId:'existing', background:true}]);
    const value = seen[0];
    assert.equal(value.kind === 'full' && value.snapshot.revision, 15);
  } finally { unsubscribe(); }
});

test('desktop storage calls stay separate from command receipts and the feed poll', async () => {
  const calls: unknown[] = [];
  const api = createDesktopApi(undefined, async <T>(cmd:string, args?:unknown) => {
    calls.push([cmd,args]); return null as T;
  });
  await api.comfyProviders!({projectId:'p',op:'list'});
  await api.comfyWorkspace!({projectId:'p',type:'versions'});
  await api.chooseAttachments('p','s');
  await api.previewAttachment!('p','s','art-1',true);
  await api.choosePanelFile('p','s',2);
  await api.setFeedUnsaved(true);
  await api.setUnsaved!('p',false);
  assert.deepEqual(calls, [
    ['engine_channel',{channel:'comfyProviders',input:{projectId:'p',op:'list'}}],
    ['engine_channel',{channel:'comfyWorkspace',input:{projectId:'p',type:'versions'}}],
    ['choose_attachments',{projectId:'p',sessionId:'s'}],
    ['preview_attachment',{projectId:'p',sessionId:'s',artifactId:'art-1',thumbnail:true}],
    ['choose_panel_file',{projectId:'p',sessionId:'s',generation:2}],
    ['desktop_feed_unsaved',{dirty:true}],
    ['desktop_unsaved',{projectId:'p',dirty:false}],
  ]);
});

test('a command reply cannot consume a live revision before other subscribers see it', async () => {
  const value = (revision: number): AppReply => ({
    snapshot: { ...reply.snapshot, revision, selected: { project: reply.snapshot.projects[0], sessions: [], tasks: [], activities: [] } },
  });
  const update = deferred<AppUpdate | null>();
  const delivered: AppUpdate[] = [];
  let polls = 0;
  const api = createDesktopApi({
    async command(envelope) { return value(envelope.id === 'select' ? 10 : 13); },
    async inspect(id) { return {id,status:'unknown'}; },
    poll() { return ++polls === 1 ? update.promise : pendingPoll(); },
  });
  await api.command({id:'select', command:{type:'snapshot',projectId:'existing'}});
  const stop = api.subscribe(item => delivered.push(item));
  try {
    await api.command({id:'load',command:{type:'get_notes'}});
    update.resolve({kind:'full', snapshot:value(13).snapshot});
    await until(() => polls === 2);
    assert.deepEqual(delivered, [{kind:'full',snapshot:value(13).snapshot}]);
  } finally { stop(); }
});
