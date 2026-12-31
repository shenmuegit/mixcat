import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App from '../src/renderer/App.js';
import { ConversationFeed } from '../src/renderer/Conversation.js';
import { SessionPane } from '../src/renderer/SessionPane.js';
import type { ProjectSnapshot, SessionView, TaskView } from '../src/shared/types.js';

const session: SessionView = {
  id: 'one',
  kind: 'chat',
  primaryIssueId: null,
  name: 'First',
  instructions: '',
  tools: [],
  revision: 1,
  nativeThreadId: null,
  status: 'idle',
  createdAt: '2026-12-31T00:00:00Z',
  updatedAt: '2026-12-31T00:00:00Z',
};
const project: ProjectSnapshot = {
  project: { id: 'p', name: 'Project', root: 'G:/fixture', status: 'idle', mode: 'codex', updatedAt: '' },
  sessions: [session],
  tasks: [],
  activities: [],
};
function renderSession(snapshot: ProjectSnapshot) {
  return renderToStaticMarkup(createElement(SessionPane, {
    snapshot,
    sessionId: snapshot.sessions[0]?.id ?? null,
    runtime: null,
    execute: async () => null,
    busy: false,
    error: null,
    onError() {},
  }));
}

function makeTask(id: string, status: TaskView['status']): TaskView {
  return {
    id,
    sessionId: session.id,
    instruction: 'check',
    status,
    turnId: null,
    nativeThreadId: null,
    attempt: 1,
    input: null,
    result: null,
    error: null,
    createdAt: '2026-12-31T00:00:00Z',
    finishedAt: null,
  };
}

test('settings navigation is available before any project is opened', () => {
  const html = renderToStaticMarkup(createElement(App));
  assert.match(html.match(/<nav class="icon-rail"[^>]*>.*?<\/nav>/)?.[0] ?? '', /<button[^>]*aria-label="设置"/);
  assert.doesNotMatch(html.match(/<aside class="workspace-sidebar"[^>]*>.*?<\/aside>/)?.[0] ?? '', /aria-label="设置"/);
});

test('project sidebar shows its list without a heading or creation row', () => {
  const html = renderToStaticMarkup(createElement(App));
  const sidebar = html.match(/<aside class="workspace-sidebar"[^>]*>.*?<\/aside>/)?.[0] ?? '';
  assert.match(sidebar, /<ul[^>]*aria-label="项目列表"/);
  assert.doesNotMatch(sidebar, /<h2>项目<\/h2>|aria-label="新建项目"/);
});

test('workspace sidebar has no global brand block', () => {
  const html = renderToStaticMarkup(createElement(App));
  const sidebar = html.match(/<aside class="workspace-sidebar"[^>]*>.*?<\/aside>/)?.[0] ?? '';
  assert.match(sidebar, /aria-label="当前模块"/);
  assert.doesNotMatch(sidebar, /class="brand"|<strong>mixcat<\/strong>/);
});

test('workspace modules use distinct font-independent SVG icons at the same size', () => {
  const html = renderToStaticMarkup(createElement(App));
  const rail = html.match(/<nav class="icon-rail"[^>]*>.*?<\/nav>/)?.[0] ?? '';
  const paths = new Set<string>();
  for (const label of ['项目', '信息流', '待办', '笔记', '画布', '知识库', '设置']) {
    const button = rail.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>(.*?)</button>`))?.[1] ?? '';
    assert.match(button, /<svg[^>]*width="24" height="24" viewBox="0 0 24 24"/, `${label} uses the shared 24px pixel grid`);
    assert.match(button, /aria-hidden="true"/);
    assert.doesNotMatch(button, /[▥▤◫]/);
    paths.add(button.match(/<path d="([^"]+)"/)?.[1] ?? '');
  }
  assert.equal(paths.size, 7, 'each module has a distinct shape');
});

test('selected idle session exposes run controls and idle management controls without a login button', () => {
  const html = renderSession(project);
  assert.match(html, /<button[^>]*>暂停<\/button>/);
  assert.match(html, /<button[^>]*>启用<\/button>/);
  assert.match(html, /<button[^>]*>重命名<\/button>/);
  assert.match(html, /<button[^>]*>删除会话<\/button>/);
  assert.doesNotMatch(html, /<button[^>]*>登录<\/button>/);
});

test('active task and approval states disable session deletion and rename while keeping completed sessions deletable', () => {
  for (const status of ['running', 'paused', 'queued', 'waiting_review', 'needs_reconciliation'] as const) {
    const html = renderSession({ ...project, tasks: [makeTask(status, status)] });
    assert.match(html, /<button[^>]*disabled=""[^>]*>删除会话<\/button>/, status);
    assert.match(html, /<button[^>]*disabled=""[^>]*>重命名<\/button>/, status);
  }
  const awaitingApproval = renderSession({
    ...project,
    requests: [{
      key: 'approval',
      id: 'approval',
      projectId: 'p',
      sessionId: session.id,
      method: 'item/commandExecution/requestApproval',
      params: { command: 'git status' },
    }],
  });
  assert.match(awaitingApproval, /<button[^>]*disabled=""[^>]*>删除会话<\/button>/);
  assert.doesNotMatch(renderSession({ ...project, tasks: [makeTask('done', 'completed')] }), /<button[^>]*disabled=""[^>]*>删除会话<\/button>/);
});

test('empty session selection shows guidance instead of deleted canvas controls', () => {
  const html = renderSession({ ...project, sessions: [] });
  assert.match(html, /选择或新建一个会话/);
  assert.doesNotMatch(html, /工作流画布|添加一个会话节点|重置工作流/);
});

test('project history identifies archived sessions even when native output includes an author name', () => {
  const html = renderToStaticMarkup(createElement(ConversationFeed, {
    entries: [{
      id: 'entry',
      seq: 1,
      sessionId: session.id,
      taskId: null,
      nativeThreadId: 'thread',
      turnId: null,
      itemId: null,
      direction: 'output',
      source: { kind: 'session', sessionId: session.id, name: 'Native author' },
      text: 'Saved original',
      content: null,
      createdAt: '',
    }],
    sessions: [{ ...session, name: 'First（已移除）' }],
    projectTimeline: true,
    onOpen() {},
  }));
  assert.match(html, /First（已移除）/);
  assert.match(html, /Native author/);
});
