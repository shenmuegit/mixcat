import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchFixtureApi } from '../native/desktop/frontend/workbench-fixture.js';

test('candidate workbench opens one project with an idle conversation and a separate feed reply', async () => {
  const api = createWorkbenchFixtureApi();
  const first = await api.command({ id: 'open', command: { type: 'snapshot' } });
  assert.equal(first.snapshot.projects.length, 1);
  const projectId = first.snapshot.projects[0].id;
  const opened = await api.command({ id: 'select', command: { type: 'snapshot', projectId } });
  assert.equal(opened.snapshot.selected?.project.id, projectId);
  assert.equal(opened.snapshot.selected?.sessions.length, 1);
  assert.equal(opened.snapshot.selected?.sessions[0].kind, 'chat');
  assert.equal(opened.snapshot.selected?.sessions[0].status, 'idle');
  assert.equal(opened.snapshot.selected?.sessions[0].nativeThreadId, null);

  const items = await api.command({ id: 'items', command: { type: 'search_project_items', projectId } });
  assert.equal(items.projectItems?.items.length, 1);
  assert.equal(items.projectItems?.items[0].id, 'issue-1');
  assert.equal(items.projectItems?.items[0].kind, 'issue');
  assert.equal(items.projectItems?.items[0].number, 1);
  const archived = await api.command({ id: 'archived', command: { type: 'search_project_items', projectId, query: { archived: true } } });
  assert.deepEqual(archived.projectItems?.items, []);
  const detail = await api.command({ id: 'detail', command: { type: 'get_project_item', projectId, itemId: 'issue-1' } });
  assert.equal(detail.projectItem?.item.id, 'issue-1');
  assert.equal(detail.projectItem?.item.title, '验证 Issue 执行工作区');

  const feed = await api.command({ id: 'feed', command: { type: 'feed_snapshot' } });
  assert.equal(feed.snapshot.projects[0].id, projectId);
  assert.deepEqual(feed.feed?.snapshot, {
    generation: 1, revision: 0, unreadCount: 0, collections: [], runsNeedingAttention: [], storageError: null,
  });
});

test('candidate workbench returns detached state and rejects unsupported operations', async () => {
  const api = createWorkbenchFixtureApi();
  const first = await api.command({ id: 'first', command: { type: 'snapshot' } });
  first.snapshot.projects[0].name = 'changed by renderer';
  const second = await api.command({ id: 'second', command: { type: 'snapshot' } });
  assert.equal(second.snapshot.projects[0].name, 'Rust 工作台验证');
  await assert.rejects(
    api.command({ id: 'unsupported', command: { type: 'login' } }),
    /验证工作台尚未接入该操作/,
  );
});

test('candidate workbench exposes an empty panel scope and command outcomes', async () => {
  const api = createWorkbenchFixtureApi();
  const first = await api.command({ id: 'request-1', command: { type: 'snapshot' } });
  assert.deepEqual(await api.inspect('request-1'), {
    id: 'request-1', status: 'succeeded', result: first,
  });
  assert.deepEqual(await api.inspect('unknown'), { id: 'unknown', status: 'unknown' });
  assert.deepEqual(await api.panel({ type: 'bind', projectId: 'rust-workbench', sessionId: 'conversation' }), {
    projectId: 'rust-workbench', sessionId: 'conversation', revision: 0, generation: 1, panels: [], activePanelId: null,
  });
});
