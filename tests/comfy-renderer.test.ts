import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionPane } from '../src/renderer/SessionPane.js';
import { ComfyWorkspace, selectedComfyReference } from '../src/renderer/ComfyWorkspace.js';
import { mountInteractive } from './fixtures/interactive-react.js';
import type { AppCommand, ProjectSnapshot } from '../src/shared/types.js';

const snapshot: ProjectSnapshot = {
  project: { id: 'p', root: 'G:/fixture', name: 'Comfy', template: 'comfyui', mode: 'codex', status: 'idle', updatedAt: '' },
  sessions: [{
    id: 'comfy-assistant',
    kind: 'comfy',
    primaryIssueId: null,
    name: 'Saved assistant',
    instructions: '',
    tools: [],
    revision: 4,
    nativeThreadId: 'existing-thread',
    status: 'paused',
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  }],
  tasks: [],
  activities: [],
};

test('the shared session renders the saved assistant with ordinary pause and composer semantics', () => {
  const html = renderToStaticMarkup(createElement(SessionPane, {
    snapshot, sessionId: 'comfy-assistant', runtime: null,
    execute: async () => null, busy: false, error: null, onError() {}, onClose() {}, copyNoticeTarget: null,
  }));
  assert.match(html, /Saved assistant/);
  assert.match(html, /消息将排队，启用会话后处理/);
  assert.match(html, /class="reference-editor-input"/);
  assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>启用<\/button>/);
  assert.doesNotMatch(html, /<button[^>]*>删除会话<\/button>/);
});

test('a removed primary assistant is explicit and never falls back to another session', () => {
  const html = renderToStaticMarkup(createElement(SessionPane, {
    snapshot, sessionId: 'missing-primary', runtime: null,
    execute: async () => null, busy: false, error: null, onError() {}, onClose() {}, copyNoticeTarget: null,
  }));
  assert.match(html, /会话已移除/);
  assert.doesNotMatch(html, /task-composer/);
});

test('the assistant opens without reading or rewriting legacy composer storage', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const access: string[] = [];
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => { access.push(key); return '{broken'; } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else delete (globalThis as any).localStorage; });
  const html = renderToStaticMarkup(createElement(SessionPane, {
    snapshot, sessionId: 'comfy-assistant', runtime: null,
    execute: async () => null, busy: false, error: null, onError() {}, onClose() {}, copyNoticeTarget: null,
  }));
  assert.match(html, /class="reference-editor-input"/);
  assert.deepEqual(access, []);
});

test('ComfyWorkspace renders native canvas slot, stops comfy-assistant via stop_session, and retains tab and subgraph identity', async () => {
  const html = renderToStaticMarkup(createElement(ComfyWorkspace, {
    snapshot, runtime: null, execute: async () => null, busy: false, error: null, onError() {},
  }));
  assert.match(html, /ComfyUI 原生画布/);
  assert.doesNotMatch(html, /react-flow__renderer/);
  assert.match(html, /正在准备官方 ComfyUI/);
  assert.match(html, /供应商/);

  const dispatched: AppCommand[] = [];
  const mounted = mountInteractive(() => createElement(ComfyWorkspace, {
    snapshot, runtime: null,
    execute: async command => {
      dispatched.push(command);
      return { snapshot: { projects: [snapshot.project], selected: snapshot, runtime: null } };
    },
    busy: false, error: null, onError() {},
  }));
  await mounted.findButton('停止助手本轮').props.onClick();
  assert.deepEqual(dispatched, [{ type: 'stop_session', projectId: 'p', sessionId: 'comfy-assistant' }]);

  const observation = { projectId: 'p', instanceId: 'instance', workflowId: 'root-doc', tabId: 'tabs/one', revision: 'revision' };
  const view = { observation, workflow: {}, subgraphPath: ['outer', 'inner'], selectedNodeIds: ['1'] };
  const text = selectedComfyReference(view);
  for (const part of ['root-doc', 'tabs/one', 'outer', 'inner', 'revision']) assert(text.includes(part));
  assert.throws(() => selectedComfyReference({ ...view, selectedNodeIds: [] }), /选中/);
});
