import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionPane } from '../src/renderer/SessionPane.js';
import { panelAddress } from '../src/renderer/SessionPanels.js';
import { CapabilityFields, SessionConfig } from '../src/renderer/SessionSettings.js';
import type { ProjectSnapshot, SessionView, TaskView } from '../src/shared/types.js';

const session: SessionView = {
  id: 'source',
  kind: 'chat',
  primaryIssueId: null,
  name: 'Source',
  instructions: '自由职责',
  tools: ['get_project_context'],
  revision: 1,
  nativeThreadId: 'thread',
  status: 'running',
  createdAt: '2026-12-31T00:00:00Z',
  updatedAt: '2026-12-31T00:00:00Z',
};
const projectLocation = { name: 'Fixture', root: 'G:/fixture' };

function makeTask(status: TaskView['status']): TaskView {
  return {
    id: `task-${status}`,
    sessionId: session.id,
    instruction: 'check',
    status,
    turnId: status === 'running' ? 'turn-1' : null,
    nativeThreadId: 'thread',
    attempt: 1,
    input: null,
    result: null,
    error: null,
    createdAt: '2026-12-31T00:00:00Z',
    finishedAt: null,
  };
}

test('panel addresses support local previews without rewriting explicit unsupported schemes', () => {
  assert.equal(panelAddress(' localhost:5173/settings '), 'http://localhost:5173/settings');
  assert.equal(panelAddress('127.0.0.1:3000'), 'http://127.0.0.1:3000');
  assert.equal(panelAddress('[::1]:8080/a'), 'http://[::1]:8080/a');
  assert.equal(panelAddress('example.com/page'), 'https://example.com/page');
  assert.equal(panelAddress('http://example.com'), 'http://example.com');
  for (const value of ['file:///G:/test', 'javascript:alert(1)', 'data:text/plain,hello']) assert.equal(panelAddress(value), value);
});

test('query busy does not disable single-session pause, resume, or stop controls', () => {
  for (const status of ['running', 'pausing', 'resuming', 'paused', 'idle'] as const) {
    const snapshot: ProjectSnapshot = {
      project: { id: 'p', name: 'p', root: 'G:/fixture', status: status === 'resuming' ? 'running' : status, mode: 'codex', updatedAt: '' },
      sessions: [{ ...session, status }],
      tasks: status === 'running' ? [makeTask('running')] : [],
      activities: [],
    };
    const html = renderToStaticMarkup(createElement(SessionPane, {
      snapshot,
      sessionId: session.id,
      runtime: null,
      execute: async () => null,
      busy: true,
      error: null,
      onError() {},
    }));
    if (['running', 'pausing', 'resuming'].includes(status)) {
      assert.match(html, /<button[^>]*>停止<\/button>/);
      assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>停止<\/button>/);
    }
    if (!['paused', 'pausing'].includes(status)) assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>暂停<\/button>/);
    if (['paused', 'pausing'].includes(status)) assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>启用<\/button>/);
  }
});

test('inactive sessions omit Stop even while query busy is true', () => {
  for (const status of ['idle', 'completed'] as const) for (const busy of [false, true]) {
    const html = renderToStaticMarkup(createElement(SessionPane, {
      snapshot: {
        project: { id: 'p', name: 'p', root: 'G:/fixture', status, mode: 'codex', updatedAt: '' },
        sessions: [{ ...session, status }],
        tasks: [],
        activities: [],
      },
      sessionId: session.id,
      runtime: null,
      execute: async () => null,
      busy,
      error: null,
      onError() {},
    }));
    assert.doesNotMatch(html, /<button[^>]*>停止<\/button>/);
  }
});

test('pause control disables after project completion and re-enables for active work', () => {
  for (const [projectStatus, sessionStatus, disabled] of [
    ['completed', 'completed', true],
    ['completed', 'idle', true],
    ['running', 'running', false],
  ] as const) {
    const html = renderToStaticMarkup(createElement(SessionPane, {
      snapshot: {
        project: { id: 'p', name: 'p', root: 'G:/fixture', status: projectStatus, mode: 'codex', updatedAt: '' },
        sessions: [{ ...session, status: sessionStatus }],
        tasks: [],
        activities: [],
      },
      sessionId: session.id,
      runtime: null,
      execute: async () => null,
      busy: false,
      error: null,
      onError() {},
    }));
    const button = html.match(/<button[^>]*>暂停<\/button>/)?.[0];
    assert.ok(button);
    assert.equal(button.includes(' disabled=""'), disabled);
  }
});

test('unconfirmed executions disable pause and enable while displaying reconciliation guidance', () => {
  for (const status of ['blocked', 'paused'] as const) {
    const html = renderToStaticMarkup(createElement(SessionPane, {
      snapshot: {
        project: { id: 'p', name: 'p', root: 'G:/fixture', status: 'blocked', mode: 'codex', updatedAt: '' },
        sessions: [{ ...session, status }],
        tasks: [makeTask('needs_reconciliation')],
        activities: [],
      },
      sessionId: session.id,
      runtime: null,
      execute: async () => null,
      busy: false,
      error: null,
      onError() {},
    }));
    assert.match(html, /<button[^>]*disabled=""[^>]*>暂停<\/button>/);
    assert.match(html, /<button[^>]*disabled=""[^>]*>启用<\/button>/);
    assert.match(html, /上次执行结果待核对，请先查看会话记录，再决定是否重试。/);
  }
});

test('model choices require a concrete catalog or saved model and show discovery gaps', () => {
  const catalog = { models: [{ id: 'other', name: 'Other model' }, { id: 'default-id', name: 'Actual default', isDefault: true }], skills: [], plugins: [], errors: [] };
  const html = renderToStaticMarkup(createElement(CapabilityFields, { session: { ...session, model: null }, catalog, onChange() {} }));
  assert.doesNotMatch(html, /原生默认/);
  assert.match(html, /<select[^>]*required=""/);
  assert.match(html, /<option value="" disabled="" hidden="" selected="">选择模型<\/option>/);
  assert.match(html, /<option value="default-id">Actual default · 默认<\/option>/);
  const saved = renderToStaticMarkup(createElement(CapabilityFields, { session: { ...session, model: 'saved-id' }, catalog, onChange() {} }));
  assert.match(saved, /<option value="saved-id" selected="">saved-id<\/option>/);
  const offline = renderToStaticMarkup(createElement(CapabilityFields, { session: { ...session, model: null }, catalog: null, onChange() {} }));
  assert.doesNotMatch(offline, /<select[^>]*disabled=""/);
  assert.doesNotMatch(offline, /原生默认/);
  assert.match(offline, /未获取到可用模型/);
  const loading = renderToStaticMarkup(createElement(CapabilityFields, { session: { ...session, model: null }, catalog: null, loading: true, onChange() {} }));
  assert.match(loading, /正在读取模型/);
});

test('session configuration omits internal MCP and hook status while exposing capability choices and errors', () => {
  const html = renderToStaticMarkup(createElement(CapabilityFields, {
    session,
    catalog: {
      models: [], skills: [], plugins: [], errors: ['GitNexus 尚未发现'],
      mcpServers: [{ name: 'browser', status: 'connected', toolCount: 3 }, { name: 'gitnexus', status: 'failed', toolCount: 0 }],
      hooks: [{ eventName: 'Stop', enabled: true, trustStatus: 'untrusted', key: 'hook', sourcePath: 'G:/internal/hooks.json', currentHash: 'hash' }],
    },
    onChange() {},
    onReload() {},
  }));
  for (const text of ['GitNexus 尚未发现', 'Skills', '插件', '会话工具', '刷新可用能力']) assert(html.includes(text), text);
  assert.doesNotMatch(html, /计划 ID|节点使用的技能与插件|MCP 与 hooks 状态|browser|本轮结束|待信任|G:\/internal\/hooks.json|hash/);
  const config = renderToStaticMarkup(createElement(SessionConfig, { project: projectLocation, session, tasks: [], saving: false, saveFailed: false, onRetry() {}, onDraftChange() {} }));
  assert.doesNotMatch(config, /计划 ID|MCP 与 hooks 状态/);
});

test('pending and reconciliation tasks keep configuration editable and explain automatic save deferral', () => {
  for (const status of ['running', 'paused', 'queued', 'waiting_review', 'needs_reconciliation'] as const) {
    const html = renderToStaticMarkup(createElement(SessionConfig, {
      project: projectLocation,
      session,
      tasks: [makeTask(status)],
      saving: false,
      saveFailed: false,
      onRetry() {},
      onDraftChange() {},
    }));
    assert.doesNotMatch(html, /<button[^>]*>保存配置/);
    assert.match(html, /后自动保存配置/);
    assert.match(html, /<input required="" maxLength="80" value="Source"/);
    assert.match(html, /可继续编辑/);
  }
});
