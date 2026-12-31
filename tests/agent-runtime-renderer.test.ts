import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Settings } from '../src/renderer/App.js';
import { FeedCollection } from '../src/renderer/FeedCollection.js';
import { FeedCollectionList } from '../src/renderer/FeedCollectionList.js';
import { HumanReviews } from '../src/renderer/HumanReviews.js';
import { NativeRequestCard } from '../src/renderer/NativeRequests.js';
import { SessionPane } from '../src/renderer/SessionPane.js';
import { CapabilityFields } from '../src/renderer/SessionSettings.js';
import { acpPermissionOptions, classifyNativeRequest } from '../src/shared/native-requests.js';
import { mergeUpdate } from '../src/shared/snapshots.js';
import type { FeedCollectionDetail } from '../src/shared/feed.js';
import type { AgentRuntimeState, AppSnapshot, HumanReviewView, ProjectSnapshot, SessionView } from '../src/shared/types.js';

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
  assert.doesNotMatch(html, /<button[^>]*>Codex 账号<\/button>/);

  const codexHtml = renderToStaticMarkup(createElement(Settings, {
    account: null,
    agentRuntime: { ...runtimeState, active: 'codex' },
    execute: async () => null,
    busy: false,
  }));
  assert.match(codexHtml, /<button[^>]*>Codex 账号<\/button>/);
});

test('Feed and Project UI adapt labels and disable Codex-only Notion when Antigravity is the single active agent', () => {
  const detail = {
    collection: {
      id: 'feed-1',
      name: '每日技术动态',
      instruction: '',
      schedule: { frequency: 'manual' },
      capabilities: { model: null, skills: [], plugins: [] },
      threadId: 'acp-session-1',
      queueHeld: false,
    },
    queuedCount: 0,
    attention: [],
    activeRun: null,
    notionBusy: false,
    runtime: { mode: 'antigravity', connected: true, authenticated: true, accountLabel: null, error: null },
    requests: [],
  } as unknown as FeedCollectionDetail;
  const feedHtml = renderToStaticMarkup(createElement(FeedCollection, {
    detail,
    activeAgent: 'antigravity',
    notionDirectory: { roots: {}, children: {} },
    execute: async () => { throw Error('unused'); },
    onBack() {},
    onError() {},
  }));
  assert.match(feedHtml, /aria-label="与 Antigravity 对话"/);
  assert.match(feedHtml, /placeholder="向 Antigravity 发送消息"/);
  assert.match(feedHtml, /和 Antigravity 沟通你想持续关注的内容/);
  assert.match(feedHtml, /feed-notion-trigger[^>]*disabled=""/);
  assert.doesNotMatch(feedHtml, /与 Codex 对话|向 Codex 发送消息|和 Codex 沟通/);

  const listHtml = renderToStaticMarkup(createElement(FeedCollectionList, {
    execute: async () => { throw Error('unused'); },
    revision: '1',
    activeAgent: 'antigravity',
    onOpen() {},
    onNew() {},
    onError() {},
  }));
  assert.match(listHtml, /和 Antigravity 沟通目标/);
  assert.doesNotMatch(listHtml, /和 Codex 沟通目标/);

  const review: HumanReviewView = {
    id: 'rev-1',
    projectId: 'p1',
    version: 1,
    requestId: 'req-1',
    sessionId: 'session-1',
    taskId: 'task-1',
    nativeThreadId: 'acp-session-1',
    turnId: 'acp-turn-1',
    callId: 'call-1',
    title: '请确认方向',
    content: '继续执行吗？',
    attachments: [],
    sourceFiles: [],
    bundleHash: 'abc',
    status: 'pending',
    createdAt: '2026-12-29T10:00:00Z',
    decision: null,
    supersededBy: null,
    kind: 'question',
  };
  const reviewHtml = renderToStaticMarkup(createElement(HumanReviews, {
    project: { id: 'p1', name: 'ACP 项目', root: 'G:/fixture', status: 'running', mode: 'antigravity', updatedAt: '' },
    reviews: [review],
    tasks: [],
    sessions: [{ id: 'session-1', name: '审查会话' }],
    execute: async () => null,
    onOpen() {},
    onError() {},
  }));
  assert.match(reviewHtml, /Antigravity 向你提问/);
  assert.doesNotMatch(reviewHtml, /Codex 向你提问/);

  const capabilityHtml = renderToStaticMarkup(createElement(CapabilityFields, {
    session: {
      id: 'session-1',
      kind: 'chat',
      primaryIssueId: null,
      name: '审查会话',
      instructions: '',
      tools: ['get_project_context'],
      model: null,
      skills: [],
      plugins: [],
    },
    catalog: {
      models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', isDefault: true }],
      skills: [],
      plugins: [],
      errors: [],
    },
    loading: false,
    onReload() {},
    onChange() {},
  }));
  assert.match(capabilityHtml, /Gemini 2\.5 Pro · 默认/);
  assert.doesNotMatch(capabilityHtml, /Codex 模型目录/);
});

test('mergeUpdate preserves agentRuntime across delta updates', () => {
  const project: ProjectSnapshot = {
    project: { id: 'p1', name: 'Demo', root: 'G:/fixture', status: 'idle', mode: 'antigravity', updatedAt: '' },
    sessions: [],
    tasks: [],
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
  const session: SessionView = {
    id: 'session-1',
    kind: 'chat',
    primaryIssueId: null,
    name: '审查会话',
    instructions: '检查代码',
    tools: ['get_project_context'],
    revision: 1,
    nativeThreadId: 'acp-session-1',
    status: 'running',
    createdAt: '2026-12-29T10:00:00Z',
    updatedAt: '2026-12-29T10:00:00Z',
  };
  const snapshot: ProjectSnapshot = {
    project: { id: 'p1', name: 'ACP 项目', root: 'G:/fixture', status: 'running', mode: 'antigravity', updatedAt: '' },
    sessions: [session],
    tasks: [],
    activities: [],
    conversation: [],
    requests: [{
      key: 'req-acp-1',
      projectId: 'p1',
      sessionId: 'session-1',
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
    sessionId: 'session-1',
    busy: false,
    error: null,
    onError: () => {},
    onClose: () => {},
    copyNoticeTarget: null,
  }));
  assert.match(html, /Antigravity 请求批准/);
  assert.match(html, /允许本次操作/);
});
