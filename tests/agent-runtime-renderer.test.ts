import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Settings } from '../src/renderer/App.js';
import { NativeRequestCard } from '../src/renderer/NativeRequests.js';
import { SessionPane } from '../src/renderer/SessionPane.js';
import { acpPermissionOptions, classifyNativeRequest } from '../src/shared/native-requests.js';
import { mergeUpdate } from '../src/shared/snapshots.js';
import type { AgentRuntimeState, AppSnapshot, NodeView, ProjectSnapshot } from '../src/shared/types.js';

const runtimeState: AgentRuntimeState = {
  active: 'antigravity',
  providers: [
    {
      id: 'codex',
      name: 'Codex',
      protocol: 'codex-app-server',
      available: true,
      executable: 'G:/bin/codex.exe',
      configuredExecutable: null,
      authenticated: true,
      statusText: 'Codex 已就绪',
      capabilities: {
        supportsSteer: true,
        supportsCodexPlugins: true,
        supportsOauthBrowserLogin: true,
        requiresMcpTurnMetadata: true,
      },
    },
    {
      id: 'antigravity',
      name: 'Antigravity (ACP)',
      protocol: 'acp-v1',
      available: true,
      executable: 'G:/bin/agy.cmd',
      configuredExecutable: 'G:/bin/agy.cmd',
      authenticated: true,
      statusText: '已检测到 Antigravity CLI（ACP v1）',
      capabilities: {
        supportsSteer: true,
        supportsCodexPlugins: false,
        supportsOauthBrowserLogin: false,
        requiresMcpTurnMetadata: false,
      },
    },
  ],
};

test('Settings renders the global Agent Runtime switcher, provider statuses, and executable path override', () => {
  const html = renderToStaticMarkup(createElement(Settings, {
    account: null,
    agentRuntime: runtimeState,
    execute: async () => null,
    busy: false,
  }));
  assert.match(html, /<button[^>]*>Agent 运行时<\/button>/);
  assert.match(html, /<input type="radio"[^>]*checked=""[^>]*value="antigravity"/);
  assert.match(html, /Antigravity \(ACP\)/);
  assert.match(html, /acp-v1/);
  assert.match(html, /G:\/bin\/agy\.cmd/);
  assert.match(html, /恢复自动检测/);
});

test('mergeUpdate preserves agentRuntime across delta updates', () => {
  const project: ProjectSnapshot = {
    project: { id: 'p1', name: 'Demo', root: 'G:/fixture', status: 'idle', mode: 'antigravity', updatedAt: '' },
    nodes: [],
    tasks: [],
    handoffs: [],
    activities: [],
    conversation: [],
  };
  const previous: AppSnapshot = {
    generation: 1,
    revision: 1,
    projects: [project.project],
    selected: project,
    runtime: { mode: 'antigravity', connected: true, authenticated: true, accountLabel: null, error: null },
    agentRuntime: runtimeState,
  };
  const merged = mergeUpdate(previous, {
    kind: 'delta',
    generation: 1,
    revision: 2,
    baseRevision: 1,
    projectId: 'p1',
    projects: [project.project],
    runtime: previous.runtime,
    selected: { ...project },
    entries: [],
  });
  assert.deepEqual(merged.snapshot?.agentRuntime, runtimeState);
});

test('ACP permission requests classify cleanly and render agent name and advertised option labels', () => {
  const request = {
    key: 'req-acp-1',
    id: 'acp-perm-1',
    method: 'acp/requestPermission',
    params: {
      agent: 'antigravity',
      agentName: 'Antigravity',
      reason: '允许执行检查命令？',
      command: 'echo acp-ok',
      options: [
        { optionId: 'allow-once', name: '允许本次操作', kind: 'allow_once' },
        { optionId: 'reject-once', name: '拒绝执行', kind: 'reject_once' },
      ],
    },
  };
  assert.equal(classifyNativeRequest(request), 'acp-permission');
  assert.deepEqual(acpPermissionOptions(request), [
    { optionId: 'allow-once', name: '允许本次操作', kind: 'allow_once' },
    { optionId: 'reject-once', name: '拒绝执行', kind: 'reject_once' },
  ]);

  const html = renderToStaticMarkup(createElement(NativeRequestCard, {
    request,
    onRespond: async () => {},
    onError: () => {},
  }));
  assert.match(html, /aria-label="Antigravity 等待你的响应"/);
  assert.match(html, /Antigravity 请求批准/);
  assert.match(html, /允许执行检查命令？/);
  assert.match(html, /echo acp-ok/);
  assert.match(html, />允许本次操作</);
  assert.match(html, />拒绝执行</);
  assert.match(html, />取消</);
});

test('SessionPane renders Antigravity native project and pending ACP permission request without Codex dead ends', () => {
  const node: NodeView = {
    id: 'node-1',
    name: '审查节点',
    instructions: '检查代码',
    tools: ['get_project_context', 'complete_task'],
    resultSchema: {},
    position: { x: 0, y: 0 },
    revision: 1,
    threadId: 'acp-session-1',
    status: 'running',
  };
  const snapshot: ProjectSnapshot = {
    project: { id: 'p1', name: 'ACP 项目', root: 'G:/fixture', status: 'running', mode: 'antigravity', updatedAt: '' },
    nodes: [node],
    tasks: [],
    handoffs: [],
    activities: [],
    conversation: [],
    requests: [{
      key: 'req-acp-1',
      projectId: 'p1',
      nodeId: 'node-1',
      id: 'acp-perm-1',
      method: 'acp/requestPermission',
      params: {
        agent: 'antigravity',
        agentName: 'Antigravity',
        reason: '执行工具调用',
        options: [{ optionId: 'allow-once', name: '允许本次操作', kind: 'allow_once' }],
      },
    }],
  };
  const html = renderToStaticMarkup(createElement(SessionPane, {
    snapshot,
    runtime: { mode: 'antigravity', connected: true, authenticated: true, accountLabel: null, error: null },
    execute: async () => null,
    nodeId: 'node-1',
    busy: false,
    error: null,
    onError: () => {},
    onClose: () => {},
    copyNoticeTarget: null,
  }));
  assert.match(html, /Antigravity 请求批准/);
  assert.match(html, /允许本次操作/);
});
