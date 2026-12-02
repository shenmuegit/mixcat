import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NodeConfig } from '../src/renderer/NodeSettings.js';
import { Workbench } from '../src/renderer/Workbench.js';
import { ConversationFeed } from '../src/renderer/Conversation.js';
import type { HumanReviewPolicy, HumanReviewView, NodeView, ProjectSnapshot, TaskView } from '../src/shared/types.js';

const node: NodeView = { id: 'design', name: '设计', instructions: '保留职责', tools: ['get_project_context'], model: 'chosen', skills: [{ name: 'Saved skill', path: 'G:/fixture/skill' }], plugins: [{ name: 'Saved plugin', id: 'saved@local' }], resultSchema: {}, position: { x: 0, y: 0 }, revision: 1, threadId: null, status: 'idle' };
const policy: HumanReviewPolicy = { revision: 3, checkpoints: [
  { id: 'direction', name: '产品方向', ownerNodeId: 'product', requiredForNodeIds: ['design'], dependsOn: [], revision: 2 },
  { id: 'ui', name: '界面方案', ownerNodeId: 'design', requiredForNodeIds: [], dependsOn: ['direction'], revision: 1 },
] };
const nodes = [{ ...node, id: 'product', name: '产品', tools: ['request_review'] as NodeView['tools'] }, node];
const snapshot: ProjectSnapshot = { project: { id: 'p', name: 'Project', root: 'G:/fixture', goal: 'Goal', mode: 'codex', status: 'blocked', updatedAt: '' }, nodes: [node, nodes[0]], tasks: [], handoffs: [], activities: [], reviewPolicy: policy };
const workbench = (value: ProjectSnapshot) => renderToStaticMarkup(createElement(Workbench, { snapshot: value, runtime: null, execute: async () => null, busy: false, error: null, onError() {} }));

test('node questions stay in the node without a project-wide review counter', () => {
  const question = { key: 'question', id: 1, projectId: 'p', nodeId: 'design', method: 'item/tool/requestUserInput', params: { questions: [{ id: 'format', question: '交付 .exe 还是网页？' }] } };
  const html = workbench({ ...snapshot, requests: [question] });
  assert.doesNotMatch(html, /人工核对规则|添加核对点|保存核对规则/);
  assert.doesNotMatch(html.match(/<header class="project-header">.*?<\/header>/)?.[0] ?? '', /个会话|节点执行状态|待人工核对|请求待回应/);
  assert.match(html, /交付 .exe 还是网页？/);
  const unassigned = workbench({ ...snapshot, requests: [{ ...question, nodeId: null }] });
  assert.match(unassigned, /<button[^>]*>查看项目待回应事项<\/button>/);
  assert.doesNotMatch(unassigned, /aria-label="待人工核对 \d+"/);
});

test('waiting review locks config while keeping capabilities and message input accessible', () => {
  const task = { id: 'wait', nodeId: node.id, status: 'waiting_review', reviewDependencies: [{ checkpointId: 'direction', checkpointRevision: 2, reviewId: null, version: null }] } as TaskView;
  const config = renderToStaticMarkup(createElement(NodeConfig, { project: snapshot.project, node, tasks: [task], saving: false, saveFailed: false, onRetry() {}, onDraftChange() {} }));
  assert.match(config, /等待人工核对/);
  assert.doesNotMatch(config, /<button[^>]*>保存配置/);
  assert.match(config, /处理核对或取消等待任务后自动保存配置/);
  for (const text of ['可继续编辑', 'Saved skill', 'Saved plugin', 'chosen', '保留职责']) assert(config.includes(text));
  assert.doesNotMatch(config, /<textarea[^>]*disabled|<select[^>]*disabled/);
  const html = workbench({ ...snapshot, tasks: [task] });
  assert.doesNotMatch(html, /人工核对规则/);
  assert.match(html, /产品方向.*等待首次提交/);
  assert.match(html, /<div class="detail-scroll session-scroll(?: [\w-]+)*"[^>]*><div[^>]*><div class="field-note" role="status">1 条任务等待人工核对/);
  assert.doesNotMatch(html, /删除节点/);
  assert.match(html, /class="session-editor"[^>]*>.*class="reference-editor-input"/);
  assert.match(html, /输入.*保存.*通过后.*执行/);
  assert.doesNotMatch(workbench({ ...snapshot, reviewPolicy: undefined }), /人工核对规则/);
});

test('live review references do not add a deletion action or explanation to the drawer', () => {
  const html = workbench(snapshot);
  assert.doesNotMatch(html, /删除节点|节点仍有关联的核对约束/);
});

const review: HumanReviewView = { id: 'review-2', projectId: 'p', checkpointId: 'direction', checkpointRevision: 2, version: 2, requestId: 'request-2', nodeId: 'product', taskId: 'origin-task', threadId: 'origin-thread', turnId: 'origin-turn', callId: 'origin-call', title: '需求方案', content: '<img src=x onerror="window.injected=true">\n# 原文', attachments: [{ artifact_id: 'fixed', name: '需求.md', relativePath: '.mixcat/attachments/fixed.md', sha256: 'fixed-hash', size: 12 }], sourceFiles: [{ path: '需求.md', sha256: 'source-hash', size: 12 }], upstreamDependencies: [{ checkpointId: 'ui', checkpointRevision: 1, reviewId: 'upstream', version: 3 }], bundleHash: 'bundle-2', status: 'pending', createdAt: '2026-10-24T00:00:00Z', decision: null, supersededBy: null };

test('standalone choices are direct answer buttons without a second answer form', async () => {
  const { HumanReviews } = await import('../src/renderer/HumanReviews.js');
  const content = '请确认：你需要的是 A. Windows 桌面程序（推荐），还是 B. 只要界面设计稿，或 C. Windows 浏览器网页？若有喜欢的颜色，也可以告诉我。';
  const render = (body: unknown, status = 'pending' as HumanReviewView['status']) => renderToStaticMarkup(createElement(HumanReviews, { project: snapshot.project, policy, reviews: [{ ...review, kind: 'question', content: body, status }], tasks: [], nodes, execute: async () => null, onOpen() {}, onError() {} }));
  const html = render(content);
  assert.equal((html.match(/class="question-option"/g) ?? []).length, 3);
  for (const label of ['A. Windows 桌面程序（推荐）', 'B. 只要界面设计稿', 'C. Windows 浏览器网页']) assert(html.includes(label), label);
  assert(html.includes(content));
  assert.doesNotMatch(html, /<textarea|<input|提交回答|也可以填写回答/);
  assert.equal((render('交付形式：\nA. 桌面程序\nB. 网页').match(/class="question-option"/g) ?? []).length, 2);
  for (const body of ['请告诉我需要的功能。', 'A. 只有一个条目', 'A. 第一项，或 C. 第三项', { question: '现有自定义材料' }]) assert.doesNotMatch(render(body), /class="question-option"/);
  assert.match(render('请告诉我需要的功能。'), /<textarea[^>]*aria-label="你的回答"/);
  assert.doesNotMatch(render(content, 'approved'), /class="question-option"/);
});

test('native choices show descriptions and reserve text input for questions without options', async () => {
  const { NativeRequestCard } = await import('../src/renderer/NativeRequests.js');
  const html = renderToStaticMarkup(createElement(NativeRequestCard, { request: { key: 'question', id: 1, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'format', question: '交付形式？', options: [{ label: '桌面程序（推荐）', description: 'Windows 上独立运行' }, { label: '网页', description: '浏览器中使用' }] }, { id: 'notes', question: '补充要求？', options: null }, { id: 'secret', question: '访问密钥？', isSecret: true }] } }, onRespond: async () => {}, onError() {} }));
  assert.equal((html.match(/class="question-option"/g) ?? []).length, 2);
  for (const text of ['交付形式？', 'Windows 上独立运行', '浏览器中使用', '补充要求？', '提交回答', '取消回答']) assert(html.includes(text), text);
  assert.equal((html.match(/<textarea\b/g) ?? []).length, 1);
  assert.equal((html.match(/type="password"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /<datalist|checked=""/);
});

test('a native choice-only question has no extra input or submit button', async () => {
  const { NativeRequestCard } = await import('../src/renderer/NativeRequests.js');
  const html = renderToStaticMarkup(createElement(NativeRequestCard, { request: { key: 'question', id: 1, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'format', question: '交付形式？', options: [{ label: '桌面程序' }, { label: '网页' }] }] } }, onRespond: async () => {}, onError() {} }));
  assert.equal((html.match(/class="question-option"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /<input|<textarea|提交回答|也可以填写回答/);
});

test('node conversation places its question after the latest assistant message', () => {
  const html = workbench({ ...snapshot, requests: [{ key: 'latest-native', id: 1, projectId: 'p', nodeId: 'design', method: 'item/tool/requestUserInput', params: { questions: [{ id: 'continue', question: '继续吗？' }] } }], humanReviews: [{ ...review, kind: 'question', nodeId: 'design', content: '交付形式：\nA. 桌面程序\nB. 网页' }], conversation: [{ id: 'question-summary', seq: 1, nodeId: 'design', taskId: null, threadId: null, turnId: null, itemId: null, direction: 'output', source: { kind: 'node', nodeId: 'design' }, text: '已提交范围确认。', content: { type: 'agentMessage', text: '已提交范围确认。' }, createdAt: review.createdAt }] });
  const summary = html.indexOf('data-entry-id="question-summary"');
  assert(summary >= 0);
  assert(html.indexOf(`data-review-id="${review.id}"`) > summary);
  assert(html.indexOf('class="native-request"') > html.indexOf(`data-review-id="${review.id}"`));
});

for (const change of ['replacement', 'rule', 'removed-rule', 'new-rule', 'transitive', 'current'] as const) test(`running review basis warning preserves execution: ${change}`, () => {
  const approved = (item: HumanReviewView): HumanReviewView => ({ ...item, status: 'approved', decision: { commandId: 'ok', reviewId: item.id, version: item.version, bundleHash: item.bundleHash, decision: 'approved', comment: '', createdAt: '', continuationTaskId: 'continue' } });
  const direction = approved({ ...review, upstreamDependencies: [] });
  const capture = { checkpointId: direction.checkpointId, checkpointRevision: direction.checkpointRevision, reviewId: direction.id, version: direction.version };
  const task = { id: 'running-task', nodeId: node.id, status: 'running', instruction: 'original', reviewDependencies: [capture] } as TaskView;
  const value = { ...structuredClone(snapshot), tasks: [task], humanReviews: [direction] };
  value.nodes[0].status = 'running';
  if (change === 'replacement' || change === 'transitive') value.humanReviews.push(approved({ ...direction, id: 'direction-3', version: 3 }));
  if (change === 'rule') value.reviewPolicy!.checkpoints[0].revision++;
  if (change === 'removed-rule') value.reviewPolicy!.checkpoints = value.reviewPolicy!.checkpoints.slice(1);
  if (change === 'new-rule') value.reviewPolicy!.checkpoints.push({ id: 'new', name: '新增规则', ownerNodeId: 'product', requiredForNodeIds: ['design'], dependsOn: [], revision: 1 });
  if (change === 'transitive') {
    const ui = approved({ ...review, id: 'ui-1', checkpointId: 'ui', checkpointRevision: 1, version: 1, upstreamDependencies: [capture] });
    value.humanReviews.push(ui); task.reviewDependencies = [{ checkpointId: 'ui', checkpointRevision: 1, reviewId: ui.id, version: 1 }];
  }
  const before = structuredClone(value), html = workbench(value);
  if (change === 'current') assert.doesNotMatch(html, /运行中任务的核对依据已过期/);
  else { assert.match(html, /运行中任务的核对依据已过期/); assert.match(html, /role="status"/); assert.match(html, change === 'new-rule' ? /新增规则/ : /产品方向|direction/); assert.match(html, change === 'new-rule' ? /新增/ : /版本 2/); }
  assert.match(html, /暂停节点/); assert.match(html, /停止本轮/); assert.deepEqual(value, before);
});

test('material failure evidence remains escaped and line-preserving in the existing card', async () => {
  const { HumanReviews } = await import('../src/renderer/HumanReviews.js');
  const error = '本事项 direction · 版本 2\n- <script>saved</script>\n+ <img src=x onerror=bad>';
  const actionStore = new Map([[JSON.stringify(['p', review.id]), { id: 'failed', state: 'failed' as const, error, command: { type: 'decide_review' as const, projectId: 'p', reviewId: review.id, version: review.version, bundleHash: review.bundleHash, decision: 'approved' as const, comment: '' } }]]);
  const html = renderToStaticMarkup(createElement(HumanReviews, { project: snapshot.project, policy, reviews: [review], tasks: [], nodes, actionStore, execute: async () => null, onOpen() {}, onError() {} }));
  assert.match(html, /<pre[^>]*role="alert"/); assert.match(html, /&lt;script&gt;saved/); assert.doesNotMatch(html, /<script|<img/);
});
test('review cards preserve fixed material, provenance, exact comments and distinct version history', async () => {
  const { HumanReviews } = await import('../src/renderer/HumanReviews.js');
  const older = { ...review, id: 'review-1', version: 1, status: 'superseded' as const, supersededBy: review.id, decision: { commandId: 'old-decision', reviewId: 'review-1', version: 1, bundleHash: 'old-bundle', decision: 'changes_requested' as const, comment: '  原始意见\n保留两边空格  ', createdAt: review.createdAt, continuationTaskId: 'continuation' } };
  const approved = { ...review, id: 'approved', checkpointId: 'ui', version: 1, status: 'approved' as const, decision: { ...older.decision, decision: 'approved' as const } };
  const html = renderToStaticMarkup(createElement(HumanReviews, { project: snapshot.project, policy, reviews: [older, review, approved], tasks: [], nodes, execute: async () => null, onOpen() {}, onError() {} }));
  for (const text of ['需求方案', '提出修改', '通过', '撤回未决事项', '版本 2', '版本历史', '已被替代', '已通过', '提出修改', '  原始意见\n保留两边空格  ', 'bundle-2', 'origin-thread', 'origin-task', 'origin-turn', 'origin-call', 'request-2', 'fixed-hash', 'source-hash', '需求.md', '版本 3']) assert(html.includes(text), text);
  assert.match(html, /&lt;img/); assert.doesNotMatch(html, /<img|<script|dangerouslySetInnerHTML/);
  assert.doesNotMatch(workbench({ ...snapshot, humanReviews: [review] }), /aria-label="待人工核对 \d+"/);
});

test('review history keeps original user/system input separate from formal decision controls', () => {
  const comment = '  原始意见\n  不覆盖';
  const entry = { id: 'decision-input', seq: 1, nodeId: 'design', taskId: 'continue', threadId: 'original-thread', turnId: null, itemId: null, direction: 'input' as const, source: { kind: 'system' as const }, text: comment, content: { type: 'reviewDecision', reviewId: 'review-1', version: 1, comment }, createdAt: review.createdAt };
  const html = renderToStaticMarkup(createElement(ConversationFeed, { entries: [entry, { ...entry, id: 'direct-user', seq: 2, source: { kind: 'user' } }], nodes, onOpen() {} }));
  assert(html.includes(comment)); assert.match(html, /系统续接 → 设计/); assert.match(html, /用户 → 设计/);
  assert.doesNotMatch(html, /确认通过|提出修改|decide_review/);
});

test('a failed decision restores its exact opinion and validates its length without truncation', async () => {
  const { HumanReviews } = await import('../src/renderer/HumanReviews.js');
  for (const decision of ['approved', 'changes_requested'] as const) for (const comment of ['  原始意见\n保留  ', `  ${'长'.repeat(19996)}\n `, `  ${'长'.repeat(19997)}\n `]) {
    const actionStore = new Map([[JSON.stringify(['p', review.id]), { id: 'failed-action', state: 'failed' as const, error: 'fixture validation failure', command: { type: 'decide_review' as const, projectId: 'p', reviewId: review.id, version: review.version, bundleHash: review.bundleHash, decision, comment } }]]);
    const html = renderToStaticMarkup(createElement(HumanReviews, { project: snapshot.project, policy, reviews: [review], tasks: [], nodes, actionStore, execute: async () => null, onOpen() {}, onError() {} }));
    assert.match(html, /role="alert"/); assert.match(html, /fixture validation failure/);
    assert.match(html, /<textarea/); assert(html.includes(comment));
    assert.doesNotMatch(html, /重试原操作|maxlength/);
    assert.match(html, /保留未决，返回/);
    if (comment.length > 20000) {
      assert.match(html, /20000/); assert.match(html, /aria-invalid="true"/);
      assert.match(html, /<button[^>]*disabled=""[^>]*>确认(?:提出修改|通过)/);
    } else assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>确认(?:提出修改|通过)/);
  }
});
