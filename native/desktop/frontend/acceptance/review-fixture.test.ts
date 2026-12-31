import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReviewFixtureApi } from './review.js';

test('review acceptance starts with a pending fixed material and both saved and native questions', async () => {
  const api = createReviewFixtureApi();
  const result = await api.command({ id: 'read-review', command: { type: 'snapshot', projectId: 'rust-workbench' } });
  const selected = result.snapshot.selected!;
  assert.equal(selected.sessions.length, 2);
  assert.equal(selected.sessions[1].id, 'review-other');
  assert.equal(selected.sessions[1].kind, 'issue');
  assert.equal(selected.sessions[1].primaryIssueId, 'issue-1');
  assert.equal(selected.humanReviews?.some(review => review.id === 'material-1' && review.sessionId === 'conversation' && review.reviewKey === 'material-1' && review.status === 'pending'), true);
  assert.equal(selected.humanReviews?.some(review => review.id === 'other-material' && review.sessionId === 'review-other' && review.status === 'pending'), true);
  assert.equal(selected.humanReviews?.some(review => review.kind === 'question'), true);
  assert.equal(selected.requests?.some(request => request.method === 'item/tool/requestUserInput' && request.sessionId === 'conversation'), true);
  assert.deepEqual(selected.tasks[0].blockedByReviewIds, ['material-1']);
  const items = await api.command({ id: 'read-items', command: { type: 'search_project_items', projectId: 'rust-workbench' } });
  assert.equal(items.projectItems?.items[0]?.id, 'issue-1');
});

test('native answers and explicit task cancellation update only their pending records', async () => {
  const api = createReviewFixtureApi();
  await api.command({ id: 'open', command: { type: 'snapshot', projectId: 'rust-workbench' } });
  const answer = { answers: { format: { answers: ['桌面'] }, notes: { answers: ['  保留换行\n以及空格  '] } } };
  await assert.doesNotReject(async () => {
    await api.command({ id: 'answer', command: { type: 'respond_native', projectId: 'rust-workbench', requestKey: 'native-mixed', result: answer } });
  });
  const receipt = await api.inspect('answer');
  assert.equal(receipt.status, 'succeeded');
  if (receipt.status !== 'succeeded') return;
  assert.equal(receipt.result!.snapshot.selected?.requests?.some(request => request.key === 'native-mixed'), false);
  assert.equal(receipt.result!.snapshot.selected?.requests?.some(request => request.key === 'approval'), true);
  const cancelled = await api.command({ id: 'cancel-wait', command: { type: 'cancel_review_task', projectId: 'rust-workbench', taskId: 'waiting-review' } });
  assert.equal(cancelled.snapshot.selected?.tasks[0].status, 'cancelled');
  assert.equal(cancelled.snapshot.selected?.humanReviews?.[0].status, 'pending');
});

test('a fixed-version decision publishes a full update and replays the original receipt once', async () => {
  const api = createReviewFixtureApi();
  await api.command({ id: 'open', command: { type: 'snapshot', projectId: 'rust-workbench' } });
  const updates: unknown[] = [];
  const unsubscribe = api.subscribe(update => updates.push(update));
  const envelope = { id: 'decision-1', command: { type: 'decide_review' as const, projectId: 'rust-workbench', reviewId: 'material-1', version: 1, bundleHash: 'bundle-material-1-1', decision: 'changes_requested' as const, comment: '  保留原始意见\n和空格  ' } };
  let reply;
  await assert.doesNotReject(async () => { reply = await api.command(envelope); });
  const receipt = await api.inspect(envelope.id);
  assert.equal(receipt.status, 'succeeded');
  if (receipt.status !== 'succeeded') return;
  assert.equal(receipt.result!.snapshot.selected?.humanReviews?.[0].decision?.comment, '  保留原始意见\n和空格  ');
  assert.equal(updates.length, 1);
  assert.deepEqual(await api.command(envelope), reply);
  assert.equal(updates.length, 1, 'Retrying an accepted ID must not apply a second decision');
  unsubscribe();
});
