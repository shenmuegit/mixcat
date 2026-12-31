import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeUpdate, SnapshotReceiver } from '../src/shared/snapshots.js';
import { pendingReviewsForSession, reviewGate } from '../src/shared/review-gate.js';
import { SessionAttachmentImports } from '../src/renderer/session-attachment-imports.js';
import type { AppSnapshot, AppUpdate, HumanReviewView, SessionView } from '../src/shared/types.js';

const sessionView = (id: string, overrides: Partial<SessionView> = {}): SessionView => ({
  id,
  kind: 'chat',
  primaryIssueId: null,
  name: id,
  instructions: '',
  tools: ['get_project_context', 'read_history'],
  revision: 1,
  model: null,
  reasoningEffort: null,
  skills: [],
  plugins: [],
  nativeThreadId: null,
  status: 'idle',
  createdAt: '2026-12-31T00:00:00.000Z',
  updatedAt: '2026-12-31T00:00:00.000Z',
  ...overrides,
});

const full = (id: string, revision: number): AppSnapshot => ({
  generation: 1,
  revision,
  projects: [],
  runtime: null,
  selected: {
    project: { id, name: id, root: `G:/projects/${id}`, status: 'idle', mode: 'codex', updatedAt: '' },
    sessions: [sessionView('default-session', { name: '默认会话' })],
    tasks: [],
    activities: [],
    conversation: [],
  },
});

const delta = (id: string, revision: number): Extract<AppUpdate, { kind: 'delta' }> => {
  const { conversation: _conversation, ...selected } = full(id, revision).selected!;
  return {
    kind: 'delta',
    generation: 1,
    revision,
    baseRevision: 1,
    projectId: id,
    projects: [],
    runtime: null,
    selected,
    entries: [],
  };
};

test('late replies cannot revive a removed project or block navigation to another project', () => {
  const receiver = new SnapshotReceiver(async () => full('A', 1), () => {});
  receiver.accept({ kind: 'full', snapshot: full('A', 1) });
  const token = receiver.navigate(null);
  receiver.accept({ kind: 'full', snapshot: { ...full('A', 2), selected: null } }, token);
  receiver.accept({ kind: 'full', snapshot: full('A', 1) });
  assert.equal(receiver.snapshot!.selected, null);
  receiver.accept({ kind: 'full', snapshot: full('B', 3) });
  assert.equal(receiver.snapshot!.selected!.project.id, 'B');
});

test('missing baseline never advances applied revision, including A to B out of order', () => {
  assert.equal(mergeUpdate(null, delta('B', 3)).resyncProjectId, 'B');
  const a = full('A', 1);
  const missing = mergeUpdate(a, delta('B', 3));
  assert.equal(missing.snapshot, a);
  assert.equal(mergeUpdate(missing.snapshot, { kind: 'full', snapshot: full('B', 2) }).snapshot?.selected?.project.id, 'B');
});

test('older full and older generation cannot downgrade terminal state', () => {
  const latest = full('A', 4);
  latest.selected!.tasks = [{ id: 't', sessionId: 'default-session', status: 'completed' } as any];
  assert.equal(mergeUpdate(latest, { kind: 'full', snapshot: full('A', 3) }).snapshot, latest);
  const old = full('B', 99);
  old.generation = 0;
  assert.equal(mergeUpdate(latest, { kind: 'full', snapshot: old }).snapshot, latest);
});

test('SnapshotReceiver incrementally merges selected.sessions and session-scoped conversation entries', () => {
  const receiver = new SnapshotReceiver(async () => full('A', 1), () => {});
  receiver.accept({ kind: 'full', snapshot: full('A', 1) });

  const update = delta('A', 2);
  update.selected.sessions = [
    sessionView('default-session', { name: '默认会话', status: 'idle' }),
    sessionView('issue-s1', {
      kind: 'issue',
      primaryIssueId: 'issue-1',
      name: 'I-1 统一项目工作台',
      nativeThreadId: 'thread-issue-1',
      status: 'running',
    }),
  ];
  update.entries = [
    {
      id: 'input:t1',
      seq: 1,
      sessionId: 'issue-s1',
      taskId: 't1',
      nativeThreadId: 'thread-issue-1',
      turnId: 'turn-1',
      itemId: null,
      direction: 'input',
      source: { kind: 'user' },
      text: '开始执行 Issue',
      content: [{ type: 'text', text: '开始执行 Issue' }],
      createdAt: '2026-12-31T00:01:00.000Z',
      status: 'running',
    },
  ];
  receiver.accept(update);

  assert.equal(receiver.snapshot!.selected!.sessions.length, 2);
  assert.equal(receiver.snapshot!.selected!.sessions[1].id, 'issue-s1');
  assert.equal(receiver.snapshot!.selected!.sessions[1].kind, 'issue');
  assert.equal(receiver.snapshot!.selected!.sessions[1].primaryIssueId, 'issue-1');
  assert.equal(receiver.snapshot!.selected!.sessions[1].nativeThreadId, 'thread-issue-1');
  assert.equal(receiver.snapshot!.selected!.conversation![0].sessionId, 'issue-s1');

  const stale = delta('A', 99);
  stale.generation = 0;
  stale.selected.sessions = [];
  receiver.accept(stale);
  assert.equal(receiver.snapshot!.selected!.sessions.length, 2);
});

test('session-scoped humanReviews with reviewKey and question kind survive delta merge and gate checks', () => {
  const baseline = full('A', 1);
  const firstReview: HumanReviewView = {
    id: 'review-1',
    projectId: 'A',
    kind: 'review',
    reviewKey: 'release-plan',
    version: 1,
    requestId: 'req-1',
    sessionId: 'default-session',
    taskId: 'task-1',
    nativeThreadId: 'thread-1',
    turnId: 'turn-1',
    callId: 'call-1',
    title: '发布计划核对',
    content: '方案 v1',
    attachments: [],
    sourceFiles: [],
    bundleHash: 'fixed-1',
    status: 'pending',
    createdAt: '2026-12-31T00:00:00.000Z',
    decision: null,
    supersededBy: null,
  };
  baseline.selected!.humanReviews = [firstReview];
  const receiver = new SnapshotReceiver(async () => baseline, () => {});
  receiver.accept({ kind: 'full', snapshot: baseline });
  assert.equal(receiver.snapshot!.selected!.humanReviews![0].bundleHash, 'fixed-1');

  const next = delta('A', 2);
  const superseded: HumanReviewView = { ...firstReview, status: 'superseded', supersededBy: 'review-2' };
  const secondReview: HumanReviewView = {
    ...firstReview,
    id: 'review-2',
    version: 2,
    requestId: 'req-2',
    bundleHash: 'fixed-2',
  };
  next.selected.humanReviews = [superseded, secondReview];
  receiver.accept(next);
  assert.equal(receiver.snapshot!.selected!.humanReviews!.at(-1)!.bundleHash, 'fixed-2');
  receiver.accept({ kind: 'full', snapshot: baseline });
  assert.equal(receiver.snapshot!.selected!.humanReviews!.at(-1)!.version, 2);
  assert.equal(mergeUpdate(null, { kind: 'full', snapshot: full('old', 1) }).snapshot!.selected!.humanReviews, undefined);

  assert.deepEqual(
    pendingReviewsForSession(receiver.snapshot!.selected!.humanReviews!, 'default-session').map(r => r.id),
    ['review-2'],
  );
  assert.deepEqual(
    reviewGate(
      { humanReviews: receiver.snapshot!.selected!.humanReviews! },
      { sessionId: 'default-session', blockedByReviewIds: ['review-1'] },
    ),
    { state: 'waiting', reviewIds: ['review-2'] },
  );

  const decided: HumanReviewView = {
    ...secondReview,
    status: 'approved',
    decision: {
      commandId: 'cmd-decide',
      reviewId: 'review-2',
      version: 2,
      bundleHash: 'fixed-2',
      decision: 'approved',
      comment: 'LGTM',
      createdAt: '2026-12-31T00:02:00.000Z',
      continuationTaskId: 'task-2',
    },
  };
  assert.deepEqual(
    reviewGate(
      { humanReviews: [superseded, decided] },
      { sessionId: 'default-session', blockedByReviewIds: ['review-1'] },
    ),
    { state: 'ready', reviewIds: [] },
  );
});

test('SessionAttachmentImports scopes imports by sessionId and handles reset_sessions and delete_session', async () => {
  const imports = new SessionAttachmentImports();
  const selection = imports.choose(
    { projectId: 'A', sessionId: 's1', replacementId: 'art-old' },
    async () => [{ type: 'localImage', path: 'G:/projects/A/a.png', mixcatAttachment: { artifact_id: 'art-new', name: 'a.png', path: 'G:/projects/A/a.png' } }],
  );
  assert(selection);
  assert.equal(selection.sessionId, 's1');
  await new Promise(r => setImmediate(r));
  assert.equal(imports.getSnapshot().receipts.length, 1);

  imports.beforeCommand({ type: 'reset_sessions', projectId: 'A', confirmed: true }, 'reset-1');
  assert.equal(imports.heldByReset(selection), true);
  imports.afterCommand({ type: 'reset_sessions', projectId: 'A', confirmed: true }, 'reset-1');
  assert.equal(imports.getSnapshot().receipts.length, 0);

  imports.choose(
    { projectId: 'A', sessionId: 's1' },
    async () => [{ type: 'localImage', path: 'G:/projects/A/b.png' }],
  );
  await new Promise(r => setImmediate(r));
  imports.choose(
    { projectId: 'A', sessionId: 's2' },
    async () => [{ type: 'localImage', path: 'G:/projects/A/c.png' }],
  );
  await new Promise(r => setImmediate(r));
  assert.equal(imports.getSnapshot().receipts.length, 2);

  imports.afterCommand({ type: 'delete_session', projectId: 'A', sessionId: 's1' }, 'del-s1');
  assert.deepEqual(
    imports.getSnapshot().receipts.map(r => r.selection.sessionId),
    ['s2'],
  );
});

test('resync is deduplicated, fenced by navigation, and other project does not replace current', async () => {
  let resolve!: (s: AppSnapshot) => void, reads = 0;
  const receiver = new SnapshotReceiver(() => { reads++; return new Promise(r => resolve = r); }, () => {});
  receiver.navigate('A'); receiver.accept(delta('A', 3)); receiver.accept(delta('A', 4));
  assert.equal(reads, 1);
  receiver.navigate('B'); receiver.accept({ kind: 'full', snapshot: full('B', 5) });
  resolve(full('A', 8)); await new Promise(r => setImmediate(r));
  receiver.accept({ kind: 'full', snapshot: full('A', 9) });
  assert.equal(receiver.snapshot?.selected?.project.id, 'B');
});

test('pending resync replays each incremental entry after an earlier baseline', async () => {
  let resolve!: (s: AppSnapshot) => void;
  const receiver = new SnapshotReceiver(() => new Promise(r => resolve = r), () => {});
  const first = delta('B', 3);
  first.entries = [{ id: 'first', seq: 1 } as any];
  const second = delta('B', 4);
  second.baseRevision = 3; second.entries = [{ id: 'second', seq: 2 } as any];
  receiver.accept(first); receiver.accept(second);
  resolve(full('B', 2)); await new Promise(r => setImmediate(r));
  assert.deepEqual(receiver.snapshot?.selected?.conversation?.map(e => e.id), ['first', 'second']);
  assert.equal(receiver.snapshot?.revision, 4);
});

test('compensation advances the replay epoch for the full read and queued deltas', async () => {
  let resolve!: (snapshot: AppSnapshot) => void;
  const publications: [number | undefined, number][] = [];
  const receiver = new SnapshotReceiver(() => new Promise(done => resolve = done),
    (snapshot: AppSnapshot, replayEpoch: number) => publications.push([snapshot.revision, replayEpoch]));
  const after = (revision: number, baseRevision: number) => ({ ...delta('A', revision), baseRevision });

  receiver.accept({ kind: 'full', snapshot: full('A', 1) });
  receiver.accept(after(3, 2));
  receiver.accept(after(4, 3));
  assert.deepEqual(publications.map(([revision]) => revision), [1]);

  resolve(full('A', 2));
  await new Promise(done => setImmediate(done));
  receiver.accept(after(5, 4));
  assert.deepEqual(publications, [[1, 0], [2, 1], [3, 2], [4, 3], [5, 3]]);
});

test('both creation consumers fence A broadcasts until the matching B command reply', () => {
  for (const consumer of ['renderer', 'panel host']) {
    const receiver = new SnapshotReceiver(async () => full('A', 1), () => {});
    receiver.accept({ kind: 'full', snapshot: full('A', 1) });
    const token = receiver.navigate(null);
    receiver.accept({ kind: 'full', snapshot: full('A', 2) }); receiver.accept(delta('A', 3));
    receiver.accept({ kind: 'full', snapshot: full('B', 4) }, token);
    assert.equal(receiver.snapshot?.selected?.project.id, 'B', consumer);
    const abandoned = receiver.navigate(null); receiver.navigate('C');
    receiver.accept({ kind: 'full', snapshot: full('C', 5) });
    receiver.accept({ kind: 'full', snapshot: full('B', 6) }, abandoned);
    assert.equal(receiver.snapshot?.selected?.project.id, 'C');
    const failed = receiver.navigate(null);
    receiver.cancelNavigation(failed);
    receiver.accept({ kind: 'full', snapshot: full('C', 7) });
    assert.equal(receiver.snapshot?.revision, 7);
    const outdated = receiver.navigate(null); receiver.navigate('D');
    receiver.cancelNavigation(outdated);
    receiver.accept({ kind: 'full', snapshot: full('D', 8) });
    assert.equal(receiver.snapshot?.selected?.project.id, 'D');
  }
});

test('insufficient compensation baseline retries once without overlapping, then reports a persistent gap', async () => {
  for (const repairs of [true, false]) {
    let reads = 0, active = 0, errors = 0;
    const receiver = new SnapshotReceiver(async () => {
      assert.equal(active++, 0); reads++; await new Promise(r => setImmediate(r)); active--;
      return full('B', repairs && reads === 2 ? 4 : 2);
    }, () => {}, () => errors++);
    const update = delta('B', 5); update.baseRevision = 4;
    receiver.accept(update);
    for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
    assert.equal(reads, 2); assert.equal(errors, repairs ? 0 : 1);
    assert.equal(receiver.snapshot?.revision, repairs ? 5 : 2);
  }
});
