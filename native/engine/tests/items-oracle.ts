import assert from 'node:assert/strict';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyItemMutation, assertItemMaterials, captureItemMaterials, captureWorkContext, observeDocumentChanges, queryProjectItems, readProjectItem, usesLegacyDocumentName } from '../../../src/core/project-items.js';
import { documentHash } from '../../../src/core/project-documents.js';
import { emptyManagement, parseWorkContext, type ProjectItem } from '../../../src/shared/project-items.js';
import type { ProjectState } from '../../../src/core/model.js';

const [mode, root] = process.argv.slice(2);
if (!root) throw Error('A controlled fixture directory is required');
mkdirSync(join(root, 'docs'), { recursive: true });
const body = '# 文档\r\n[Issue](mixcat://project/issue/issue)\n';
writeFileSync(join(root, 'docs', 'source.md'), body);
const item = (id: string, kind: ProjectItem['kind'], number: number, extra: Partial<ProjectItem> = {}): ProjectItem => ({
  id, kind, number, title: id, body: '', acceptance: '', status: kind === 'document' ? 'active' : kind === 'todo' ? 'todo' : 'open',
  priority: 'normal', ownerId: null, parentId: null, position: number, issueType: kind === 'issue' ? 'task' : 'bug', path: null,
  archived: false, revision: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', comments: [], ...extra,
});
const state = { project: { id: 'project', root }, nodes: [{ id: 'node' }], archivedNodes: [{ id: 'old' }], messages: [], tasks: [], management: { ...emptyManagement(), revision: 4, items: [
  item('issue', 'issue', 1, { title: 'Main Issue', body: '[doc](mixcat://project/document/doc)', acceptance: 'ready', ownerId: 'node', comments: [{ id: 'comment', body: '[todo](mixcat://project/todo/todo)', author: { kind: 'user' }, createdAt: '2026-01-01T00:00:00.000Z' }] }),
  item('todo', 'todo', 2, { title: 'Legacy 工作', parentId: 'issue' }), item('doc', 'document', 1, { path: 'docs/source.md', fileHash: documentHash(body) }),
  item('missing', 'document', 2, { path: 'docs/missing.md' }), item('archived', 'issue', 3, { archived: true }),
  item('deleted', 'document', 3, { path: 'docs/deleted.md', archived: true, deletedAt: '2026-01-02T00:00:00.000Z', body: 'secret', acceptance: 'secret' }),
] } } as unknown as ProjectState;
const attempt = (name: string, input: unknown, call: () => unknown, source = state) => {
  try { return { name, state: source, input, reply: call() }; }
  catch (error) { return { name, state: source, input, error: error instanceof Error ? error.message : String(error) }; }
};
if (mode === 'query') {
  const inputs = [{}, { kind: 'issue' }, { kind: 'document' }, { text: ' I-1 ' }, { text: '工作', status: 'open' }, { ownerId: 'node', limit: 1 }, { archived: true }, { limit: 1, cursor: '1' },
    { kind: 'bad' }, { limit: 0 }, { cursor: '9007199254740992' }, { archived: null }, { text: 1 }, { unknown: true }, null];
  const cases = inputs.map((input, n) => attempt(`query-${n}`, input, () => queryProjectItems(state, input as never)));
  assert.equal((cases[1].reply as { total: number }).total, 2);
  assert.match(cases.at(-1)!.error!, /查询参数/);
  process.stdout.write(JSON.stringify(cases));
} else if (mode === 'context' || mode === 'parse-context') {
  const inputs = [{}, { primary_issue_id: 'issue' }, { primary_todo_id: 'todo' }, { primary_issue_id: 'issue', primary_todo_id: 'todo' }, { primary_issue_id: 'doc' },
    { references: [{ projectId: 'project', kind: 'document', id: 'doc' }] }, { references: [{ projectId: 'other', kind: 'issue', id: 'issue' }] },
    { references: [{ projectId: 'project', kind: 'document', id: 'deleted' }] }, { references: [{ projectId: 'project', kind: 'todo', id: 'todo' }, { projectId: 'project', kind: 'todo', id: 'todo' }] }, { references: null }, { primary_issue_id: '' }, { unknown: true }];
  const cases = inputs.map((input, n) => attempt(`context-${n}`, input, () => mode === 'parse-context' ? parseWorkContext(input) : captureWorkContext(state, input)));
  if (mode === 'context') cases.push(attempt('inherited', inputs[7], () => captureWorkContext(state, inputs[7], true)));
  assert.match(cases[3].error!, /冲突/);
  process.stdout.write(JSON.stringify(cases));
} else if (mode === 'materials') {
  const inputs = [{ ids: ['issue', 'todo', 'doc'], comments: ['comment'] }, { ids: ['missing'], comments: [] }, { ids: ['deleted'], comments: [] }, { ids: [], comments: ['unknown'] }];
  const cases = inputs.map((input, n) => attempt(`materials-${n}`, input, () => captureItemMaterials(state, input.ids, input.comments)));
  assert.equal((cases[0].reply as unknown[]).length, 4);
  process.stdout.write(JSON.stringify(cases));
} else if (mode === 'assert-materials') {
  const materials = captureItemMaterials(state, ['issue', 'todo', 'doc'], ['comment']);
  const sources = [structuredClone(state)];
  for (const change of [
    (source: ProjectState) => { source.management!.items[0].body = 'Changed body'; },
    (source: ProjectState) => { source.management!.items[1].issueType = 'enhancement'; },
    (source: ProjectState) => { source.management!.items[1].legacyTodoType = 'requirement'; },
    (source: ProjectState) => { source.management!.items[2].deletedAt = '2026-01-03T00:00:00.000Z'; },
    (source: ProjectState) => { source.management!.items[2].path = 'docs/missing.md'; },
    (source: ProjectState) => { source.management!.items[0].comments[0].body = 'Changed comment'; },
    (source: ProjectState) => { source.management!.items[0].title = 'Title only'; },
  ]) { const source = structuredClone(state); change(source); sources.push(source); }
  const cases = sources.map((source, n) => attempt(`assert-materials-${n}`, materials, () => { assertItemMaterials(source, materials); return null; }, source));
  assert.equal(cases[2].reply, null); assert.match(cases[3].error!, /材料已变化/);
  process.stdout.write(JSON.stringify(cases));
} else if (mode === 'legacy-names') {
  const source = structuredClone(state.management!); const doc = source.items[2]; doc.path = 'docs/document-1.md'; doc.title = 'Human title';
  source.receipts.push({ key: 'user::legacy', input: { request_id: 'legacy', operation: 'create', kind: 'document', title: doc.title }, receipt: { accepted: true, requestId: 'legacy', itemId: doc.id, revision: 1 } });
  source.events.push({ id: 'event', itemId: doc.id, operation: 'create', actor: { kind: 'user' }, at: doc.createdAt, before: null, after: doc, reason: '' });
  const cases = [ { item: doc, management: source, reply: usesLegacyDocumentName(doc, source) } ];
  for (const change of [
    (management: typeof source) => { management.items[2].archived = true; },
    (management: typeof source) => { management.items[2].title = 'document-1'; },
    (management: typeof source) => { management.items[2].path = 'docs/other.md'; },
    (management: typeof source) => { management.receipts[0].input.nameFromTitle = true; },
    (management: typeof source) => { management.receipts[0].key = 'node::legacy'; },
    (management: typeof source) => { management.events[0].actor = { kind: 'external' }; },
    (management: typeof source) => { management.receipts.push({ key: 'user::move', input: { request_id: 'move', operation: 'move', path: doc.path! }, receipt: { accepted: true, requestId: 'move', itemId: doc.id, revision: 1 } }); },
  ]) { const management = structuredClone(source); change(management); const item = management.items[2]; cases.push({ item, management, reply: usesLegacyDocumentName(item, management) }); }
  assert.equal(cases[0].reply, true); assert.equal(cases[1].reply, false);
  process.stdout.write(JSON.stringify(cases));
} else if (mode === 'links') {
  const bodies = [
    '[plain](mixcat://project/issue/issue)', '[escaped \\[brackets\\]](mixcat://project/issue/issue)', '[**bold** `code`](mixcat://project/issue/issue "title")',
    '[nested [label]](mixcat://project/issue/issue)', '[line\nbreak](<mixcat://project/issue/issue>)', '<mixcat://project/issue/issue>',
    '![image](mixcat://project/issue/issue)', '`[code](mixcat://project/issue/issue)`', '    [indented](mixcat://project/issue/issue)',
    '```md\n[fence](mixcat://project/issue/issue)\n```\n[real](mixcat://project/todo/todo)',
    '[first](mixcat://project/todo/todo) [second](mixcat://project/issue/issue) [last](mixcat://project/todo/todo)',
    '[reference][Alias]\n\n[alias]: mixcat://project/issue/issue "title"', '[short]\n\n[short]: mixcat://project/issue/issue',
    '[label &amp; entity](mixcat://project/issue/issue)', '[![alt](example.png)](mixcat://project/issue/issue)',
    '[invalid](mixcat://user@project/issue/issue) [foreign](mixcat://else/issue/issue) [encoded](mixcat://project/issue/%69ssue)',
    '[empty hash](mixcat://project/issue/issue#) [empty query](mixcat://project/todo/todo?) [query](mixcat://project/document/doc?q=1)',
    '<a href="mixcat://project/issue/issue">html</a>', '[break](mixcat://project/issue/../issue/issue)',
    '| Ref |\n| --- |\n| [table](mixcat://project/issue/issue) |', '> [quote](mixcat://project/issue/issue)',
  ];
  const cases = bodies.map((body, n) => {
    const source = structuredClone(state); source.management!.items[0].body = body; source.management!.items[0].comments = [];
    return attempt(`links-${n}`, { id: 'issue', options: {} }, () => readProjectItem(source, 'issue'), source);
  });
  process.stdout.write(JSON.stringify(cases));
} else if (mode === 'detail') {
  (state.messages as unknown[]).push({ message_id: 'message', fromName: 'A', toName: 'B', sourceTaskId: 'source', request: { content: '[issue](mixcat://project/issue/issue)' } });
  (state.tasks as unknown[]).push({ id: 'task', workContext: { primary_issue_id: 'issue', references: [] } });
  const inputs = [{ id: 'issue', options: {} }, { id: 'todo', options: { limit: 1 } }, { id: 'doc', options: {} }, { id: 'deleted', options: {} }, { id: 'issue', options: { commentId: 'comment' } },
    { id: 'issue', options: { cursor: 'bad' } }, { id: 'issue', options: { cursor: 3 } }, { id: 'issue', options: { limit: 0 } }, { id: 'issue', options: { commentId: 'bad' } }, { id: 'bad', options: {} }];
  process.stdout.write(JSON.stringify(inputs.map((input, n) => attempt(`detail-${n}`, input, () => readProjectItem(state, input.id, input.options as never)))));
} else if (mode === 'mutation') {
  const cases: unknown[] = [];
  const run = (input: unknown, actor = { kind: 'user' }, source = state) => {
    const result = attempt(`mutation-${cases.length}`, { mutation: input, actor }, () => applyItemMutation(source, input as never, actor as never), structuredClone(source));
    cases.push(result); return result.reply as ReturnType<typeof applyItemMutation> | undefined;
  };
  const created = run({ request_id: 'create', operation: 'create', kind: 'issue', title: ' New issue ', issueType: 'enhancement', parentId: 'issue', ownerId: 'node', body: 'Body' })!;
  assert.equal(created.management.items.at(-1)!.title, 'New issue');
  const createdState = { ...state, management: created.management };
  run({ request_id: 'create', operation: 'create', kind: 'issue', title: ' New issue ', issueType: 'enhancement', parentId: 'issue', ownerId: 'node', body: 'Body' }, { kind: 'user' }, createdState);
  run({ request_id: 'create', operation: 'create', kind: 'issue', title: 'Conflict' }, { kind: 'user' }, createdState);
  const inputs = [
    { operation: 'edit', id: 'todo', expected_revision: 1, issueType: 'requirement', title: ' TODO ' },
    { operation: 'edit', id: 'issue', expected_revision: 0, title: 'stale' },
    { operation: 'edit', id: 'issue', expected_revision: 1, status: 'done', reason: 'Finish' },
    { operation: 'edit', id: 'issue', expected_revision: 1, ownerId: 'other' },
    { operation: 'move', id: 'todo', expected_revision: 1, parentId: null, beforeId: 'issue' },
    { operation: 'move', id: 'issue', expected_revision: 1, parentId: 'todo' },
    { operation: 'archive', id: 'issue', expected_revision: 1 },
    { operation: 'restore', id: 'archived', expected_revision: 1 },
    { operation: 'comment', id: 'issue', expected_revision: 1, body: ' Discussion ' },
    { operation: 'reopen', id: 'todo', expected_revision: 1, reason: 'again' },
    { operation: 'delete', id: 'issue', expected_revision: 1 },
    { operation: 'edit', id: 'deleted', expected_revision: 1, body: 'revive' },
    { operation: 'create', kind: 'document', title: 'New doc', body: 'Content', path: 'docs/new.md' },
    { operation: 'create', kind: 'document', nameFromTitle: true },
    { operation: 'create', kind: 'document', nameFromTitle: true, title: 'Title', body: 'not empty' },
    { operation: 'register', path: 'docs/source.md' },
    { operation: 'edit', id: 'doc', expected_revision: 1, body: 'New', expected_hash: documentHash(body) },
    { operation: 'edit', id: 'doc', expected_revision: 1, body: 'New', expected_hash: 'stale' },
    { operation: 'edit', id: 'doc', expected_revision: 1, title: 'Renamed', nameFromTitle: true, expected_hash: documentHash(body) },
    { operation: 'move', id: 'doc', expected_revision: 1, path: 'docs/moved.md', expected_hash: documentHash(body) },
    { operation: 'relink', id: 'missing', expected_revision: 1, path: 'docs/source.md' },
    { operation: 'delete', id: 'doc', expected_revision: 1, expected_hash: documentHash(body) },
    { operation: 'comment', id: 'doc', expected_revision: 1, body: 'bad' },
    { operation: 'edit', id: 'issue', expected_revision: 1, unknown: true },
  ];
  for (const [n, input] of inputs.entries()) run({ request_id: `step-${n}`, ...input });
  const archived = run({ request_id: 'archive-tree', operation: 'archive', id: 'issue', expected_revision: 1 })!;
  run({ request_id: 'restore-child', operation: 'restore', id: 'todo', expected_revision: 2 }, { kind: 'user' }, { ...state, management: archived.management });
  const completedChild = run({ request_id: 'complete-child', operation: 'edit', id: 'todo', expected_revision: 1, status: 'done', reason: 'Delivered' })!;
  const completedParent = run({ request_id: 'complete-parent', operation: 'edit', id: 'issue', expected_revision: 1, status: 'closed', reason: 'Complete' }, { kind: 'user' }, { ...state, management: completedChild.management })!;
  run({ request_id: 'reopen-child', operation: 'reopen', id: 'todo', expected_revision: 2, reason: 'Follow-up' }, { kind: 'user' }, { ...state, management: completedParent.management });
  run({ request_id: 'reopen-status', operation: 'edit', id: 'todo', expected_revision: 2, status: 'todo', reason: 'Follow-up' }, { kind: 'user' }, { ...state, management: completedParent.management });
  run({ request_id: 'create-under-closed', operation: 'create', kind: 'issue', title: 'Child', parentId: 'issue' }, { kind: 'user' }, { ...state, management: completedParent.management });
  const document = run({ request_id: 'document-receipt', operation: 'create', kind: 'document', title: 'Draft', body: 'Draft body', path: 'docs/draft.md' })!;
  run({ request_id: 'document-receipt', operation: 'create', kind: 'document', title: 'Draft', body: 'Draft body', path: 'docs/draft.md' }, { kind: 'user' }, { ...state, management: document.management });
  run({ request_id: 'document-receipt', operation: 'create', kind: 'document', title: 'Draft', body: 'Conflict', path: 'docs/draft.md' }, { kind: 'user' }, { ...state, management: document.management });
  const receiptState = structuredClone(state);
  receiptState.management!.receipts.push({ key: 'user::old-doc', input: { request_id: 'old-doc', operation: 'create', kind: 'document', title: 'Doc', body: 'Private body' }, receipt: { accepted: true, requestId: 'old-doc', itemId: 'doc', revision: 1 } });
  run({ request_id: 'erase', operation: 'delete', id: 'doc', expected_revision: 1, expected_hash: documentHash(body) }, { kind: 'user' }, receiptState);
  for (const [n, input] of [null, {}, { request_id: 'bad id', operation: 'create' }, { request_id: 'bad', operation: 'bad' }, { request_id: 'bad', operation: 'create', kind: 'todo', title: ' ', nameFromTitle: true }, { request_id: 'bad', operation: 'create', kind: 'document', path: '../outside.md', title: 'unsafe' }].entries()) run(input);
  process.stdout.write(JSON.stringify(cases));
} else if (mode === 'pending') {
  mkdirSync(join(root, '.mixcat', 'state'), { recursive: true });
  writeFileSync(join(root, '.mixcat', 'state', 'document-pending.json'), '{}');
  state.management!.documentWarnings = ['Previous warning'];
  process.stdout.write(JSON.stringify({ state, query: queryProjectItems(state), observed: observeDocumentChanges(state) }));
} else if (mode === 'observe-missing') {
  renameSync(join(root, 'docs', 'source.md'), join(root, 'docs', 'renamed.md'));
  const cases = [attempt('missing-with-same-content', {}, () => observeDocumentChanges(state))];
  const next = { ...state, management: cases[0].reply as ProjectState['management'] };
  cases.push(attempt('stable-warning', {}, () => observeDocumentChanges(next), next));
  assert.match((cases[0].reply as NonNullable<ProjectState['management']>).documentWarnings![0], /重新关联/);
  assert.equal(cases[1].reply, null);
  process.stdout.write(JSON.stringify(cases));
} else if (mode === 'observe') {
  writeFileSync(join(root, 'docs', 'source.md'), `${body}\nexternal edit`);
  writeFileSync(join(root, 'docs', 'discovered.md'), '# Discovered');
  const cases = [attempt('observe', {}, () => observeDocumentChanges(state))];
  const next = { ...state, management: cases[0].reply as ProjectState['management'] };
  cases.push(attempt('settled', {}, () => observeDocumentChanges(next), next));
  assert.equal(cases[1].reply, null);
  process.stdout.write(JSON.stringify(cases));
} else throw Error(`Unsupported mode: ${mode}`);
