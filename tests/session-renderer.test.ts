import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CapabilityFields, NodeConfig } from '../src/renderer/NodeSettings.js';
import { ConversationFeed, orderedConversation } from '../src/renderer/Conversation.js';
import type { NodeView, ConversationEntry, TaskView, CapabilityCatalog } from '../src/shared/types.js';

const node: NodeView = { id: 'writer', name: 'Writer', instructions: 'Write freely', model: 'chosen', tools: ['get_project_context'], resultSchema: {}, skills: [{ name: 'Writing', path: 'G:/skills/writing' }], plugins: [{ name: 'Test', id: 'test@local' }], position: { x: 0, y: 0 }, revision: 1, threadId: null, status: 'idle' };
const projectLocation = { name: 'Fixture', root: 'G:/fixture' };
test('node configuration retains selected native parameters and shows independent catalog failures', () => {
  const html = renderToStaticMarkup(createElement(CapabilityFields, { node, catalog: { models: [], skills: [], plugins: [], errors: ['model/list: unavailable'] }, onChange() {} }));
  assert.match(html, /value="chosen" selected=""/);
  assert.match(html, /model\/list: unavailable/);
  assert.match(html, /Writing/); assert.match(html, /Test/);
  assert.equal((html.match(/role="option" aria-selected="true"/g) ?? []).length, 2);
  assert.match(html, /aria-label="get_project_context" checked=""/);
  const config = renderToStaticMarkup(createElement(NodeConfig, { project: projectLocation, node, tasks: [], saving: false, saveFailed: false, onRetry() {}, onDraftChange() {} }));
  assert.match(config, /value="Writer"/); assert.match(config, /Write freely/);
  assert.doesNotMatch(config, /配置已保存|class="config-actions"/);
  assert.match(config, /class="visually-hidden"><span class="field-note" role="status"><\/span>/);
});

test('node configuration shows reasoning choices for its selected model without prose descriptions', () => {
  const catalog: CapabilityCatalog = { models: [
    { id: 'chosen', name: 'Chosen model', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Native fast mode' }, { reasoningEffort: 'future-effort', description: 'Native future mode' }, { reasoningEffort: 'max', description: 'Native max mode' }] },
    { id: 'other', name: 'Other model', defaultReasoningEffort: 'other-only', supportedReasoningEfforts: [{ reasoningEffort: 'other-only', description: 'Only for other model' }] },
  ], skills: [], plugins: [], errors: [] };
  const props = { node: { ...node, reasoningEffort: 'future-effort' }, catalog, onChange() {} };
  const html = renderToStaticMarkup(createElement(CapabilityFields, { ...props, hideReasoningDescription: true }));
  assert.match(html, /aria-label="思考强度"/);
  assert.match(html, /<option value="future-effort" selected="">future-effort/);
  assert.match(html, /<option value="">默认（max）<\/option>/);
  assert.doesNotMatch(html, /Native future mode|Native fast mode|Only for other model/);
  assert.doesNotMatch(html, /<option value="other-only"/);
  const fallback = renderToStaticMarkup(createElement(CapabilityFields, { ...props, node: { ...node, model: 'other', reasoningEffort: null } }));
  assert.match(fallback, /<option value="" selected="">模型默认（other-only）<\/option>/);
  assert.match(renderToStaticMarkup(createElement(CapabilityFields, props)), /Native future mode/);
});

test('node configuration retains an explicit reasoning effort when its native metadata is unavailable', () => {
  for (const catalog of [null, { models: [{ id: 'chosen', name: 'Chosen model' }], skills: [], plugins: [], errors: [] }]) {
    const html = renderToStaticMarkup(createElement(CapabilityFields, { node: { ...node, reasoningEffort: 'saved-effort' }, catalog, onChange() {} }));
    assert.match(html, /<option value="saved-effort" selected="">saved-effort/);
    assert.match(html, /无法验证已保存的思考强度/);
    assert.match(html, /role="status"/);
  }
});

test('node configuration prefers its explicit model and only reuses receipts from its current thread', () => {
  const tasks: TaskView[] = [
    ['writer', 'current', 'older'], ['writer', 'current', 'last-known'],
    ['writer', 'current', null], ['other-node', 'current', 'wrong-node'], ['writer', 'obsolete', 'wrong-thread'],
  ].map(([nodeId, threadId, actualModel], index) => ({
    id: String(index), nodeId: nodeId!, threadId, instruction: '', status: 'completed', turnId: null,
    attempt: 1, input: null, result: null, error: null, createdAt: '', finishedAt: '',
    provenance: { requestedModel: null, actualModel, native: { executable: null, version: null, initialize: null }, skills: [], plugins: [] },
  }));
  const current = { ...node, model: null, threadId: 'current' };
  const catalog = { models: [{ id: 'last-known', name: 'Known model' }], skills: [], plugins: [], errors: [] };
  function render(value: NodeView, available: typeof catalog | null = catalog, loading = false) {
    return renderToStaticMarkup(createElement(NodeConfig, { project: projectLocation, node: value, tasks, catalog: available, loading, saving: false, saveFailed: false, onRetry() {}, onDraftChange() {} }));
  }
  assert.match(render(current), /<option value="last-known" selected="">Known model<\/option>/);
  assert.match(render({ ...current, model: 'chosen' }), /<option value="chosen" selected="">chosen<\/option>/);
  for (const loading of [false, true]) assert.match(render(current, null, loading), /<option value="last-known" selected="">last-known<\/option>/);
  for (const value of [{ ...current, threadId: null }, { ...current, threadId: 'unseen' }, { ...current, id: 'unseen' }]) {
    assert.match(render(value), /<option value="" disabled="" hidden="" selected="">选择模型<\/option>/);
  }
});
test('free messages render author, direction and original text with native attachment references', () => {
  const entries: ConversationEntry[] = [
    { id: 'input', seq: 1, nodeId: node.id, taskId: null, threadId: 'thread', turnId: 'turn', itemId: null, direction: 'input', source: { kind: 'user' }, text: 'User text', content: [{ type: 'localImage', path: 'G:/project/image.png' }], createdAt: '' },
    { id: 'output', seq: 2, nodeId: node.id, taskId: null, threadId: 'thread', turnId: 'turn', itemId: 'reply', direction: 'output', source: null, text: 'Free reply', content: { type: 'agentMessage', text: 'Free reply' }, createdAt: '' },
  ];
  const html = renderToStaticMarkup(createElement(ConversationFeed, { entries, nodes: [node], onOpen() {} }));
  assert.match(html, /chat-input/); assert.match(html, /chat-output/); assert.match(html, /User text/); assert.match(html, /Free reply/); assert.match(html, /打开附件/);
});
test('system and unknown source labels and unknown time are shared by both timelines', () => {
  const entries: ConversationEntry[] = ['system', 'unknown'].map((kind, seq) => ({
    id: kind, seq, nodeId: node.id, taskId: null, threadId: null, turnId: null, itemId: null,
    direction: 'input', source: { kind: kind as 'system' | 'unknown' }, text: `${kind} original`, content: null, createdAt: '',
  }));
  for (const projectTimeline of [false, true]) {
    const html = renderToStaticMarkup(createElement(ConversationFeed, { entries, nodes: [node], projectTimeline, onOpen() {} }));
    assert.match(html, /系统续接/); assert.match(html, /原生输入（来源未知）/);
    assert.match(html, /原生历史未提供时间/); assert.match(html, /system original/);
  }
});
test('mixed timestamp ordering is a total order shared by node and project subsets', () => {
  const entries = [
    { id: 'A', seq: 1, nodeId: 'a', createdAt: '2026-01-03' },
    { id: 'B', seq: 2, nodeId: 'b', createdAt: '' },
    { id: 'C', seq: 3, nodeId: 'a', createdAt: '2026-01-01' },
  ] as ConversationEntry[];
  const project = orderedConversation(entries).filter(e => e.nodeId === 'a').map(e => e.id);
  assert.deepEqual(orderedConversation(entries).map(e => e.id), ['C', 'A', 'B']);
  assert.deepEqual(orderedConversation(entries.filter(e => e.nodeId === 'a')).map(e => e.id), project);
  for (const permutation of [entries, [...entries].reverse(), [entries[1], entries[2], entries[0]]])
    assert.deepEqual(orderedConversation(permutation).map(e => e.id), orderedConversation(entries).map(e => e.id));
});
test('equivalent known times and unknown times have stable sequence and ID tie breakers', () => {
  const entries = [
    { id: 'unknown-z', seq: 6, createdAt: 'invalid' },
    { id: 'known-z', seq: 2, createdAt: '2026-01-01T00:00:00Z' },
    { id: 'known-a', seq: 2, createdAt: '2026-01-01T08:00:00+08:00' },
    { id: 'unknown-a', seq: 6, createdAt: '' },
    { id: 'unknown-first', seq: 1, createdAt: '' },
  ] as ConversationEntry[];
  assert.deepEqual(orderedConversation(entries).map(e => e.id), ['known-a', 'known-z', 'unknown-first', 'unknown-a', 'unknown-z']);
  assert.equal(entries[0].createdAt, 'invalid');
  assert.equal(entries[3].createdAt, '');
});
