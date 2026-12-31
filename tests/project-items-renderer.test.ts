import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { marked } from 'marked';
import { ProjectMarkdown, ReferenceNavigation, markdownHeadings } from '../src/renderer/ProjectMarkdown.js';
import { DocumentTree } from '../src/renderer/DocumentTree.js';
import { ProjectManagement, ProjectWorkspace } from '../src/renderer/ProjectManagement.js';
import { ProjectSidebarNav } from '../src/renderer/ProjectSidebarNav.js';
import type { ProjectSnapshot } from '../src/shared/types.js';

function assertIssueTableHeaders(html: string) {
  const headers = Array.from(html.matchAll(/<th[^>]*scope="col"[^>]*>(.*?)<\/th>/g), match => match[1]);
  assert.deepEqual(headers.map(header => header.replace(/<[^>]+>/g, '')), ['标题', '状态', '类型', '进度', '优先级', '负责人', '更新时间']);
  assert.match(headers[0], /^<button[^>]*aria-label="标题，当前为手动顺序，按升序排列"/);
  assert.match(headers[6], /^<button[^>]*aria-label="更新时间，当前为手动顺序，按升序排列"/);
}

const emptySnapshot: ProjectSnapshot = {
  project: { id: 'p', name: '验收', root: 'G:/project', status: 'idle', mode: 'codex', updatedAt: '2026-12-31T08:00:00Z' },
  sessions: [{
    id: 'chat-default', kind: 'chat', primaryIssueId: null, name: '默认会话', instructions: '',
    tools: ['get_project_context'], revision: 1, nativeThreadId: null, status: 'idle',
    createdAt: '2026-12-31T08:00:00Z', updatedAt: '2026-12-31T08:00:00Z',
  }],
  tasks: [],
  activities: [],
};

test('Markdown previews render structure and project references without executing markup or unsafe links', () => {
  const body = '## 验收\n\n- **通过**\n\n[@I-1 测试](mixcat://project/issue/item)\n\n<img src=x onerror=alert(1)>\n\n[危险](javascript:alert%281%29)';
  const html = renderToStaticMarkup(createElement(ReferenceNavigation.Provider, { value: { projectId: 'project', items: [], open() {} } }, createElement(ProjectMarkdown, { text: body })));
  assert.match(html, /<h2>验收<\/h2>/); assert.match(html, /<strong>通过<\/strong>/);
  assert.match(html, /class="item-reference"/); assert.doesNotMatch(html, /<img\b|href="javascript:/);
  assert.match(html, /&lt;img/);
});

test('document outline uses the rendered heading order, including duplicate and nested headings', () => {
  const text = '# Start\n\n> ## Nested\n\n```md\n# Not a heading\n```\n\n## Start\n\nLast\n====';
  assert.deepEqual(markdownHeadings(text, 'doc').map(({ id, depth }) => [id, depth]), [['doc-0', 1], ['doc-1', 2], ['doc-2', 2], ['doc-3', 1]]);
  const html = renderToStaticMarkup(createElement(ProjectMarkdown, { text, headingPrefix: 'doc' }));
  assert.deepEqual([...html.matchAll(/<h\d id="([^"]+)"/g)].map(match => match[1]), ['doc-0', 'doc-1', 'doc-2', 'doc-3']);
});

test('LF and CRLF documents share rendered paragraphs and heading identities', () => {
  const lf = '# A\n\nFirst\n\n## A\n\nLast';
  const crlf = lf.replaceAll('\n', '\r\n');
  assert.equal(renderToStaticMarkup(createElement(ProjectMarkdown, { text: crlf, headingPrefix: 'doc' })), renderToStaticMarkup(createElement(ProjectMarkdown, { text: lf, headingPrefix: 'doc' })));
  assert.deepEqual(markdownHeadings(crlf, 'doc'), [{ id: 'doc-0', text: 'A', depth: 1 }, { id: 'doc-1', text: 'A', depth: 2 }]);
});

test('live blocks preserve whole-document link definitions and heading identities with the safe renderer', () => {
  const tokens = marked.lexer('# Start\n\n## Second\n\n[Official][site]\n\n[site]: https://example.com\n\n<img src=x onerror=alert(1)>');
  const html = tokens.map((token, index) => renderToStaticMarkup(createElement(ProjectMarkdown, { text: '', tokens: [token], headingPrefix: 'doc', headingOffset: index === 0 ? 0 : 1 }))).join('');
  assert.match(html, /id="doc-0"/); assert.match(html, /id="doc-1"/);
  assert.match(html, /href="https:\/\/example.com" target="_blank" rel="noreferrer"/);
  assert.doesNotMatch(html, /<img\b/); assert.match(html, /&lt;img/);
});

test('file tree shows registered paths beyond docs and preserves hierarchy', () => {
  const items: any[] = [{ id: 'a', path: 'docs/design/spec.md', title: 'Spec' }, { id: 'b', path: 'notes/summary.markdown', title: 'Summary' }, { id: 'c', path: 'notes/deleted.md', title: '已删除资料', deletedAt: '2026-10-27' }];
  const html = renderToStaticMarkup(createElement(DocumentTree, { items, selectedId: 'a', dirtyIds: new Set(['a']), onSelect() {} }));
  assert.doesNotMatch(html, /data-document-path="docs"/);
  assert.match(html, /折叠 docs\/design/); assert.match(html, /折叠 notes/); assert.match(html, /aria-current="page"/); assert.match(html, /Spec · 未保存/); assert.doesNotMatch(html, /deleted\.md|已删除资料/);
});

test('saved references identify deleted documents distinctly', () => {
  const html = renderToStaticMarkup(createElement(ReferenceNavigation.Provider, { value: { projectId: 'project', items: [{ id: 'doc', kind: 'document', number: 1, title: 'Deleted', archived: true, deletedAt: '2026-10-27' } as any], open() {} } }, createElement(ProjectMarkdown, { text: '[@D-1](mixcat://project/document/doc)', historical: true })));
  assert.match(html, /已删除/); assert.doesNotMatch(html, /归档/);
});

test('deep document paths keep distinct indentation without exhausting the sidebar', () => {
  const path = ['docs', ...Array.from({ length: 15 }, (_, index) => `level-${index + 1}`), 'guide.md'].join('/');
  const items: any[] = [{ id: 'guide', path, title: 'Guide' }];
  const html = renderToStaticMarkup(createElement(DocumentTree, { items, selectedId: 'guide', dirtyIds: new Set<string>(), onSelect() {} }));
  const insets = [...html.matchAll(/--document-tree-indent:([\d.]+)px/g)].map(match => Number(match[1]));
  assert.equal(insets.length, 16);
  assert(insets.every((inset, index) => index === 0 || inset > insets[index - 1]), 'indentation increases at each level');
  assert(insets.at(-1)! < 80, 'deep nesting leaves space for the file label');
});

test('document files sort newest first within their folder and show document names above filenames', () => {
  const items: any[] = [
    { id: 'old', path: 'docs/a-old.md', title: '旧文档', fileModifiedAt: '2024-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'recent', path: 'docs/z-recent.md', title: '最近文档', fileModifiedAt: '2025-02-01T00:00:00Z' },
    { id: 'tie', path: 'docs/b-tie.md', title: '同时间文档', fileModifiedAt: '2025-02-01T00:00:00Z' },
    { id: 'fallback', path: 'docs/c-missing.md', title: '缺失回退', updatedAt: '2025-01-01T00:00:00Z' },
  ];
  const html = renderToStaticMarkup(createElement(DocumentTree, { items, selectedId: null, dirtyIds: new Set<string>(), onSelect() {} }));
  const rows = [...html.matchAll(/class="document-file-title"[^>]*>(.*?)<\/span><small>(.*?)<\/small>/g)].map(match => [match[1], match[2]]);
  assert.deepEqual(rows, [['同时间文档', 'b-tie.md'], ['最近文档', 'z-recent.md'], ['缺失回退', 'c-missing.md'], ['旧文档', 'a-old.md']]);
});

test('B1 project navigation exposes Issue 总表, 文档库, 临时会话 and Issue 任务树 without legacy workflow tab bar', () => {
  const sidebarHtml = renderToStaticMarkup(createElement(ProjectSidebarNav, {
    projects: [emptySnapshot.project],
    snapshot: emptySnapshot,
    items: [],
    documentWarnings: [],
    route: { kind: 'chat', sessionId: 'chat-default' },
    busy: false,
    menuOpen: false,
    onBackToProjects() {},
    onSwitchProject() {},
    onOpenProjectMenu() {},
    onNavigate() {},
    onCreateChatSession() {},
    onCreateRootIssue() {},
  }));
  for (const label of ['返回全部项目', 'Issue 总表', '文档库', '临时会话', 'Issue 任务树', '默认会话']) {
    assert(sidebarHtml.includes(label), `Expected ProjectSidebarNav to include ${label}`);
  }
  assert.doesNotMatch(sidebarHtml, /ComfyUI 画布|>待办</);

  const workspaceHtml = renderToStaticMarkup(createElement(ProjectWorkspace, {
    snapshot: emptySnapshot, runtime: null, execute: async () => null, busy: false, error: null, onError() {},
  }));
  assert.doesNotMatch(workspaceHtml, /aria-label="项目视图"|>工作流</);
  assert.match(workspaceHtml, /默认会话/);
});

test('the Issue tree renders hierarchical Issues with shared types and progress', () => {
  const common = { kind: 'issue' as const, status: 'open' as const, priority: 'normal' as const, archived: false, ownerId: null, updatedAt: '2026-10-29T08:00:00Z', excerpt: '', path: null, revision: 1, createdAt: '2026-10-29T08:00:00Z' };
  const items: any[] = [
    { ...common, id: 'parent', number: 1, title: '原任务', issueType: 'task', parentId: null, position: 0 },
    { ...common, id: 'bug', number: 2, title: '子缺陷', issueType: 'bug', parentId: 'parent', position: 0, status: 'done' },
    { ...common, id: 'task', number: 3, title: '普通任务', issueType: 'task', parentId: null, position: 1 },
  ];
  const html = renderToStaticMarkup(createElement(ProjectManagement, { snapshot: emptySnapshot, kind: 'issue', items, selectedId: null, loading: false, execute: async () => null, onSelect() {}, reload: async () => {}, onDirty() {}, onOpen() {}, onLocate() {}, onEnterIssueSession() {} }));
  assertIssueTableHeaders(html);
  assert.deepEqual([...html.matchAll(/data-issue-id="([^"]+)"/g)].map(match => match[1]), ['parent', 'bug', 'task']);
  assert.match(html, /aria-label="I-2 子缺陷，第2级，父 Issue I-1 原任务"/);
  assert.match(html.match(/<tr[^>]*data-issue-row="parent"[\s\S]*?<\/tr>/)?.[0] ?? '', />普通任务<.*>1\/1</);
  assert.match(html, /新建Issue/);
});

test('Issues expose comparable metadata and fixed 3-state owners in a table without an unselected detail pane', () => {
  const issue = { kind: 'issue' as const, title: '修复引用定位', status: 'open' as const, priority: 'high' as const, issueType: 'bug' as const, archived: false, updatedAt: '2026-10-27T08:00:00Z', parentId: null, position: 0, path: null, revision: 1, createdAt: '2026-10-27T08:00:00Z', excerpt: '' };
  const items: any[] = [
    { ...issue, id: 'a', number: 1, ownerId: 'agent' },
    { ...issue, id: 'b', number: 2, ownerId: null, issueType: 'requirement' },
    { ...issue, id: 'c', number: 3, ownerId: 'user', issueType: 'enhancement' },
  ];
  const html = renderToStaticMarkup(createElement(ProjectManagement, { snapshot: emptySnapshot, kind: 'issue', items, selectedId: null, loading: false, execute: async () => null, onSelect() {}, reload: async () => {}, onDirty() {}, onOpen() {}, onLocate() {}, onEnterIssueSession() {} }));
  assert.match(html, /<table\b[^>]*aria-label="Issue 列表"/);
  assertIssueTableHeaders(html);
  for (const value of ['I-1', '修复引用定位', '待处理', '缺陷', '需求', '功能改进', 'Agent', '未分配', '我']) assert(html.includes(value), value);
  assert.doesNotMatch(html, /aria-label="工作项详情"|选择或新建Issue|<h1>Issue<\/h1>|记录问题、讨论和解决依据|\d+ 个 Issue|type="checkbox"|class="management-heading"/);
});

test('Issues show time to the second and preserve manual sibling order across update times', () => {
  const issue = { kind: 'issue' as const, title: '排序验收', status: 'open' as const, priority: 'normal' as const, issueType: 'bug' as const, archived: false, ownerId: null, parentId: null, path: null, revision: 1, createdAt: '2026-10-26T00:00:00Z', excerpt: '' };
  const items: any[] = [
    { ...issue, id: 'old', number: 1, position: 2, updatedAt: new Date(2026, 9, 26, 23, 59, 59).toISOString() },
    { ...issue, id: 'middle', number: 2, position: 0, updatedAt: new Date(2026, 9, 27, 15, 4, 4).toISOString() },
    { ...issue, id: 'new', number: 3, position: 1, updatedAt: new Date(2026, 9, 27, 15, 4, 5).toISOString() },
    { ...issue, id: 'tie', number: 4, position: 1, updatedAt: new Date(2026, 9, 27, 15, 4, 5).toISOString() },
  ];
  const html = renderToStaticMarkup(createElement(ProjectManagement, { snapshot: emptySnapshot, kind: 'issue', items, selectedId: null, loading: false, execute: async () => null, onSelect() {}, reload: async () => {}, onDirty() {}, onOpen() {}, onLocate() {}, onEnterIssueSession() {} }));
  assert.deepEqual([...html.matchAll(/data-issue-id="([^"]+)"/g)].map(match => match[1]), ['middle', 'new', 'tie', 'old']);
  assert.match(html, />[^<]*15:04:05<\/time>/);
  assert.deepEqual(items.map(item => item.id), ['old', 'middle', 'new', 'tie']);
});

test('nested Issues preserve manual sibling order and effective leaf progress', () => {
  const base = { kind: 'issue' as const, status: 'open' as const, priority: 'normal' as const, issueType: 'task' as const, archived: false, ownerId: null, updatedAt: '2026-10-27T08:00:00Z', path: null, revision: 1, createdAt: '2026-10-27T08:00:00Z', excerpt: '' };
  const items: any[] = [
    { ...base, id: 'root', number: 1, title: '父项', parentId: null, position: 20 },
    { ...base, id: 'child', number: 2, title: '第一子项', parentId: 'root', position: 20 },
    { ...base, id: 'grand', number: 3, title: '完成孙项', parentId: 'child', position: 0, status: 'done' },
    { ...base, id: 'sibling', number: 4, title: '前置子项', parentId: 'root', position: 10 },
    { ...base, id: 'other', number: 5, title: '前置根项', parentId: null, position: 10 },
  ];
  const html = renderToStaticMarkup(createElement(ProjectManagement, { snapshot: emptySnapshot, kind: 'issue', items, selectedId: null, loading: false, execute: async () => null, onSelect() {}, reload: async () => {}, onDirty() {}, onOpen() {}, onLocate() {}, onEnterIssueSession() {} }));
  assert.match(html, /<table\b[^>]*aria-label="Issue 列表"/);
  assertIssueTableHeaders(html);
  assert.deepEqual([...html.matchAll(/data-todo-id="([^"]+)"/g)].map(match => match[1]), ['other', 'root', 'sibling', 'child', 'grand']);
  assert.match(html, /aria-label="I-3 完成孙项，第3级，父 Issue I-2 第一子项"/);
  assert.match(html.match(/<tr[^>]*data-todo-id="root"[\s\S]*?<\/tr>/)?.[0] ?? '', />1\/2</);
  assert.match(html.match(/<tr[^>]*data-todo-id="grand"[\s\S]*?<\/tr>/)?.[0] ?? '', />—</);
  assert.doesNotMatch(html, /aria-label="工作项详情"|class="management-heading"|type="checkbox"/);
  assert.deepEqual(items.map(item => item.id), ['root', 'child', 'grand', 'sibling', 'other']);
});

test('document workspace offers adjustable panes and a minimal page toolbar', () => {
  const items: any[] = [{ id: 'legacy', kind: 'document', path: 'docs/legacy.md', title: 'Legacy', archived: true }];
  const html = renderToStaticMarkup(createElement(ProjectManagement, { snapshot: emptySnapshot, kind: 'document', items, selectedId: null, loading: false, execute: async () => null, onSelect() {}, reload: async () => {}, onDirty() {}, onOpen() {}, onLocate() {}, onEnterIssueSession() {} }));
  assert.doesNotMatch(html, /已归档/);
  assert.doesNotMatch(html, /<h1>文档<\/h1>|纳入已有文档|class="management-heading"/);
  assert.match(html, /class="management-filters"><div[^>]*role="search"[^>]*>.*?<input[^>]*type="search"[^>]*placeholder="搜索文档"[^>]*\/><\/div><div class="management-actions">.*?新建文档<\/button><\/div><\/div>/);
  assert.doesNotMatch(html, />刷新<\/button>/);
  assert.equal([...html.matchAll(/role="separator"/g)].length, 2);
  assert.match(html, /aria-label="调整文件树宽度"/);
  assert.match(html, /aria-label="调整大纲宽度"/);
});
