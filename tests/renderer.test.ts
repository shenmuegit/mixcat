import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CapabilityFields, NewNodeDialog, NodeConfig } from '../src/renderer/NodeSettings.js';
import { panelAddress } from '../src/renderer/NodePanels.js';
import { Workbench, relatedNodePosition, toWorkflowEdges } from '../src/renderer/Workbench.js';
import type { NodeView, TaskView, WorkflowEdge } from '../src/shared/types.js';

const node: NodeView = { id: 'source', name: 'Source', instructions: '自由职责', tools: ['handoff'], resultSchema: {}, position: { x: 0, y: 0 }, revision: 1, threadId: 'thread', status: 'running' };
const projectLocation = { name: 'Fixture', root: 'G:/fixture' };
test('panel addresses support local previews without rewriting explicit unsupported schemes', () => {
  assert.equal(panelAddress(' localhost:5173/settings '), 'http://localhost:5173/settings');
  assert.equal(panelAddress('127.0.0.1:3000'), 'http://127.0.0.1:3000');
  assert.equal(panelAddress('[::1]:8080/a'), 'http://[::1]:8080/a');
  assert.equal(panelAddress('example.com/page'), 'https://example.com/page');
  assert.equal(panelAddress('http://example.com'), 'http://example.com');
  for (const value of ['file:///G:/test', 'javascript:alert(1)', 'data:text/plain,hello']) assert.equal(panelAddress(value), value);
});

test('associated initial placement avoids occupied bounds and leaves free candidates unchanged', () => {
  const candidate = { x: 360, y: 160 };
  const occupied = [{ position: { x: 380, y: 160 }, measured: { width: 215, height: 190 } }];
  assert.deepEqual(relatedNodePosition(candidate, occupied), { x: 360, y: 390 });
  assert.deepEqual(relatedNodePosition({ x: 1000, y: 160 }, occupied), { x: 1000, y: 160 });
  assert.deepEqual(occupied, [{ position: { x: 380, y: 160 }, measured: { width: 215, height: 190 } }]);
});

test('query busy does not disable node or project controls, including stop during pending send', () => {
  for (const status of ['running', 'pausing', 'resuming', 'paused', 'idle'] as const) {
    const html = renderToStaticMarkup(createElement(Workbench, { snapshot: { project: { id: 'p', name: 'p', root: 'G:/fixture', goal: 'g', status: status === 'resuming' ? 'running' : status, mode: 'codex', updatedAt: '' }, nodes: [{ ...node, status }], tasks: [], handoffs: [], activities: [], resumeNodeIds: ['source'] }, runtime: null, execute: async () => null, busy: true, pendingExecution: status === 'idle', error: null, onError() {} }));
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>停止本轮/);
    assert.doesNotMatch(html, /节点已暂停，可单独启用；新消息将留在队列。/);
    if (!['paused', 'pausing'].includes(status)) assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>暂停节点/);
    if (['paused', 'pausing'].includes(status)) assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>启用节点/);
  }
});

test('read busy does not enable Stop for inactive projects', () => {
  for (const status of ['idle', 'completed'] as const) for (const busy of [false, true]) {
    const html = renderToStaticMarkup(createElement(Workbench, { snapshot: { project: { id: 'p', name: 'p', root: 'G:/fixture', goal: 'g', status, mode: 'codex', template: 'web-product', updatedAt: '' }, nodes: [{ ...node, status }], tasks: [], handoffs: [], activities: [] }, runtime: null, execute: async () => null, busy, pendingExecution: false, error: null, onError() {} }));
    assert.match(html, /<button[^>]*disabled=""[^>]*>停止本轮/);
  }
});

test('pause controls disable after project completion and re-enable for new work', () => {
  for (const [projectStatus, nodeStatus, disabled] of [
    ['completed', 'completed', true],
    ['completed', 'idle', true],
    ['running', 'running', false],
  ] as const) {
    const html = renderToStaticMarkup(createElement(Workbench, { snapshot: {
      project: { id: 'p', name: 'p', root: 'G:/fixture', status: projectStatus, mode: 'codex', updatedAt: '' },
      nodes: [{ ...node, status: nodeStatus }, { ...node, id: 'other', status: 'completed' }], tasks: [], handoffs: [], activities: [],
    }, runtime: null, execute: async () => null, busy: false, error: null, onError() {} }));
    for (const label of ['全部暂停', '暂停节点']) {
      const button = html.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0];
      assert.ok(button);
      assert.equal(button.includes(' disabled=""'), disabled, label);
    }
  }
});

test('unconfirmed executions disable pause and enable while idle and completed nodes remain pausable', () => {
  for (const status of ['blocked', 'paused'] as const) for (const otherStatus of [null, 'idle', 'completed'] as const) {
    const html = renderToStaticMarkup(createElement(Workbench, { snapshot: {
      project: { id: 'p', name: 'p', root: 'G:/fixture', goal: 'g', status: 'blocked', mode: 'codex', updatedAt: '' },
      nodes: [{ ...node, status }, ...(otherStatus ? [{ ...node, id: 'other', status: otherStatus }] : [])],
      tasks: [{ nodeId: node.id, status: 'needs_reconciliation' } as TaskView], handoffs: [], activities: [], resumeNodeIds: [node.id],
    }, runtime: null, execute: async () => null, busy: false, error: null, onError() {} }));
    assert.match(html, /<button[^>]*disabled=""[^>]*>暂停节点/);
    assert.match(html, /<button[^>]*disabled=""[^>]*>启用节点/);
    assert.match(html, /<button[^>]*disabled=""[^>]*>全部开启/);
    assert.match(html, /上次执行结果待核对，请先查看会话记录，再决定是否重试。/);
    if (otherStatus) assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>全部暂停/);
    else assert.match(html, /<button[^>]*disabled=""[^>]*>全部暂停/);
  }
});

test('web workflow toolbar omits the recommendation configuration action', () => {
  const html = renderToStaticMarkup(createElement(Workbench, { snapshot: { project: { id: 'p', name: 'p', root: 'G:/fixture', goal: 'g', status: 'idle', mode: 'codex', template: 'web-product', updatedAt: '' }, nodes: [], tasks: [], handoffs: [], activities: [] }, runtime: null, execute: async () => null, busy: false, error: null, onError() {} }));
  assert.doesNotMatch(html, /配置推荐能力/);
});
test('creation exposes actual name, model, skills, plugins, instructions and natural condition controls', () => {
  const html = renderToStaticMarkup(createElement(NewNodeDialog, { title: '新增关联节点', project: projectLocation, position: node.position, relatedName: node.name, catalog: { models: [{ id: 'model', name: 'Chosen model' }], skills: [{ path: 'G:/fixture/skill', name: 'Skill' }], plugins: [{ id: 'plugin@fixture', name: 'Plugin' }], errors: [] }, loading: false, busy: false, onClose() {}, onReload() {}, async onSave() {} }));
  for (const label of ['节点名称', '职责与指令', 'Chosen model', 'Skill', 'Plugin', '关联条件', '创建关联节点']) assert(html.includes(label));
});
test('model choices require a concrete catalog or saved model and show discovery gaps', () => {
  const catalog = { models: [{ id: 'other', name: 'Other model' }, { id: 'default-id', name: 'Actual default', isDefault: true }], skills: [], plugins: [], errors: [] };
  const html = renderToStaticMarkup(createElement(CapabilityFields, { node: { ...node, model: null }, catalog, onChange() {} }));
  assert.doesNotMatch(html, /原生默认/);
  assert.match(html, /<select[^>]*required=""/);
  assert.match(html, /<option value="" disabled="" hidden="" selected="">选择模型<\/option>/);
  assert.match(html, /<option value="default-id">Actual default · 默认<\/option>/);
  const saved = renderToStaticMarkup(createElement(CapabilityFields, { node: { ...node, model: 'saved-id' }, catalog, onChange() {} }));
  assert.match(saved, /<option value="saved-id" selected="">saved-id<\/option>/);
  const offline = renderToStaticMarkup(createElement(CapabilityFields, { node: { ...node, model: null }, catalog: null, onChange() {} }));
  assert.doesNotMatch(offline, /<select[^>]*disabled=""/);
  assert.doesNotMatch(offline, /原生默认/);
  assert.match(offline, /未获取到可用模型/);
  const loading = renderToStaticMarkup(createElement(CapabilityFields, { node: { ...node, model: null }, catalog: null, loading: true, onChange() {} }));
  assert.match(loading, /正在读取模型/);
});

test('node configuration omits plan and runtime status while exposing capability choices and errors', () => {
  const html = renderToStaticMarkup(createElement(CapabilityFields, { node, catalog: {
    models: [], skills: [], plugins: [], errors: ['GitNexus 尚未发现'],
    mcpServers: [{ name: 'browser', status: 'connected', toolCount: 3 }, { name: 'gitnexus', status: 'failed', toolCount: 0 }],
    hooks: [{ eventName: 'Stop', enabled: true, trustStatus: 'untrusted', key: 'hook', sourcePath: 'G:/internal/hooks.json', currentHash: 'hash' }],
  }, onChange() {}, onReload() {} }));
  for (const text of ['GitNexus 尚未发现', 'Skills', '插件', '节点协作工具', '刷新可用能力']) assert(html.includes(text));
  assert.doesNotMatch(html, /计划 ID|节点使用的技能与插件|MCP 与 hooks 状态|browser|本轮结束|待信任|G:\/internal\/hooks.json|hash/);
  const config = renderToStaticMarkup(createElement(NodeConfig, { project: projectLocation, node: { ...node, planId: 'mvp-001' }, tasks: [], saving: false, saveFailed: false, onRetry() {}, onDraftChange() {} }));
  assert.doesNotMatch(config, /计划 ID|mvp-001|MCP 与 hooks 状态/);
  const creation = renderToStaticMarkup(createElement(NewNodeDialog, { title: '新增节点', project: projectLocation, position: node.position, catalog: null, loading: false, busy: false, onClose() {}, onReload() {}, async onSave() {} }));
  assert.doesNotMatch(creation, /原生默认|计划 ID|节点使用的技能与插件|MCP 与 hooks 状态/);
});

test('pending and reconciliation tasks keep configuration editable and explain automatic save deferral', () => {
  for (const status of ['running', 'paused', 'queued', 'waiting_source', 'needs_reconciliation'] as const) {
    const html = renderToStaticMarkup(createElement(NodeConfig, { project: projectLocation, node, tasks: [{ nodeId: node.id, status } as TaskView], saving: false, saveFailed: false, onRetry() {}, onDraftChange() {} }));
    assert.doesNotMatch(html, /<button[^>]*>保存配置/);
    assert.match(html, /后自动保存配置/);
    assert.match(html, /<input required="" maxLength="80" value="Source"/);
    assert.match(html, /可继续编辑/);
  }
});
test('canvas edges come only from saved conditions and preserve independent routes and editing', () => {
  const nodes = [node, { ...node, id: 'target' }];
  const definition = (id: string, sourceNodeId: string, targetNodeId: string): WorkflowEdge => ({ id, sourceNodeId, targetNodeId, condition: id, revision: 1 });
  const definitions = [definition('forward', 'source', 'target'), definition('alternate', 'source', 'target'), definition('return', 'target', 'source'), definition('missing', 'missing', 'source')];
  let edited: WorkflowEdge | undefined;
  const onEdit = (edge: WorkflowEdge) => { edited = edge; };
  assert.deepEqual(toWorkflowEdges([], nodes, onEdit), []);
  const edges = toWorkflowEdges(definitions, nodes, onEdit);
  assert.deepEqual(edges.map(edge => edge.id), ['definition:forward', 'definition:alternate', 'definition:return']);
  assert.ok(edges.every(edge => edge.type === 'condition'));
  assert.deepEqual(edges[2].data!.definition, definitions[2]);
  (edges[2].data!.onEdit as typeof onEdit)(definitions[2]);
  assert.equal(edited, definitions[2]);
});

test('selecting a node colors incoming and outgoing edges without fading others or changing the saved graph', () => {
  const nodes = [node, { ...node, id: 'target' }, { ...node, id: 'other' }];
  const definitions: WorkflowEdge[] = [
    { id: 'out', sourceNodeId: 'source', targetNodeId: 'target', condition: 'forward', revision: 1 },
    { id: 'in', sourceNodeId: 'other', targetNodeId: 'source', condition: 'return', revision: 1 },
    { id: 'unrelated', sourceNodeId: 'target', targetNodeId: 'other', condition: 'other work', revision: 1 },
  ];
  const before = structuredClone(definitions);
  const selected = toWorkflowEdges(definitions, nodes, () => {}, 'source');
  assert.deepEqual(selected.map(edge => edge.data!.highlighted), [true, true, false]);
  assert.deepEqual(selected.map(edge => edge.style!.opacity), [1, 1, 1]);
  assert.deepEqual(selected.map(edge => edge.style!.stroke), ['var(--theme-accent,#2563eb)', 'var(--theme-accent,#2563eb)', 'var(--theme-faint,#888888)']);
  assert.deepEqual(selected[2].style, toWorkflowEdges(definitions, nodes, () => {})[2].style);
  assert.deepEqual(selected[2].markerEnd, toWorkflowEdges(definitions, nodes, () => {})[2].markerEnd);
  assert(selected[0].style!.strokeWidth! > selected[2].style!.strokeWidth!);
  const switched = toWorkflowEdges(definitions, nodes, () => {}, 'target');
  assert.deepEqual(switched.map(edge => edge.data!.highlighted), [true, false, true]);
  assert.deepEqual(switched.map(edge => edge.style!.opacity), [1, 1, 1]);
  assert.equal(switched[1].style!.stroke, 'var(--theme-faint,#888888)');
  assert.deepEqual(definitions, before);
});
