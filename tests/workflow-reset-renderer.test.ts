import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Workbench } from '../src/renderer/Workbench.js';
import type { NodeView, ProjectSnapshot, TaskView } from '../src/shared/types.js';

const node: NodeView = { id: 'one', name: 'First', instructions: '', tools: [], resultSchema: {}, position: { x: 0, y: 0 }, revision: 1, threadId: null, status: 'idle' };
const project: ProjectSnapshot = { project: { id: 'p', name: 'Project', root: 'G:/fixture', goal: 'Goal', status: 'idle', mode: 'codex', updatedAt: '' }, nodes: [node], tasks: [], handoffs: [], activities: [] };
function render(snapshot = project, busy = false, pendingExecution = false) {
  return renderToStaticMarkup(createElement(Workbench, { snapshot, runtime: null, execute: async () => null, busy, pendingExecution, error: null, onError() {} }));
}

test('workflow reset is available for idle and finished sessions including an empty graph', () => {
  for (const tasks of [[], ...(['completed', 'failed', 'cancelled'] as const).map(status => [{ id: status, nodeId: node.id, status } as TaskView])]) {
    const html = render({ ...project, tasks });
    const controls = html.match(/<div[^>]*role="group" aria-label="项目运行控制">.*?<\/div>/)?.[0] ?? '';
    assert.doesNotMatch(html, />项目运行</);
    assert.match(controls, /停止本轮<\/button><button[^>]*>重置工作流<\/button><\/div>/);
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>重置工作流<\/button>/);
  }
  assert.match(render({ ...project, nodes: [] }), /<button[^>]*>重置工作流<\/button>/);
});

test('unfinished tasks and execution transitions leave the reset confirmation available', () => {
  const unfinished = (['running', 'paused', 'queued', 'waiting_source', 'waiting_review', 'needs_reconciliation'] as const).map(status => ({ ...project, tasks: [{ id: status, nodeId: node.id, status } as TaskView] }));
  const transitions = (['starting', 'running', 'pausing', 'resuming'] as const).map(status => ({ ...project, nodes: [{ ...node, status }] }));
  for (const html of [...unfinished, ...transitions].map(snapshot => render(snapshot)).concat(render(project, false, true))) {
    assert.doesNotMatch(html, /工作流仍有未完成任务或启动操作/);
    const reset = html.match(/<button[^>]*>重置工作流<\/button>/)?.[0];
    assert.ok(reset);
    assert.doesNotMatch(reset, / disabled=""/);
  }
});

test('workflow reset blocks while a native request or another command is pending', () => {
  const requesting = { ...project, requests: [{ key: 'approval', nodeId: null } as any] };
  assert.match(render(requesting), /<button[^>]*disabled=""[^>]*title="工作流仍有待回应请求，请先处理请求后重置。"[^>]*>重置工作流<\/button>/);
  assert.match(render(project, true), /<button[^>]*disabled=""[^>]*>重置工作流<\/button>/);
  const submitting = render(project, true, true);
  assert.doesNotMatch(submitting, /工作流仍有未完成任务或启动操作/);
  assert.match(submitting, /<button[^>]*disabled=""[^>]*title="请等待当前操作完成。"[^>]*>重置工作流<\/button>/);
});
