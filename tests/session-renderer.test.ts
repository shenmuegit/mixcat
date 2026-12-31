import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CapabilityFields, SessionConfig } from '../src/renderer/SessionSettings.js';
import { panelAddress } from '../src/renderer/SessionPanels.js';
import { SessionPane } from '../src/renderer/SessionPane.js';
import { ConversationFeed, orderedConversation } from '../src/renderer/Conversation.js';
import { ReferenceEditor } from '../src/renderer/ReferenceEditor.js';
import { mountInteractive } from './fixtures/interactive-react.js';
import type { AppCommand, AppSnapshot, CapabilityCatalog, ConversationEntry, ProjectSnapshot, SessionView, TaskView } from '../src/shared/types.js';

const baseSession: SessionView = {
  id: 'chat-1',
  kind: 'chat',
  primaryIssueId: null,
  name: '默认会话',
  instructions: 'Write freely',
  model: 'chosen',
  tools: ['get_project_context'],
  skills: [{ name: 'Writing', path: 'G:/skills/writing' }],
  plugins: [{ name: 'Test', id: 'test@local' }],
  revision: 1,
  nativeThreadId: null,
  status: 'idle',
  createdAt: '2026-12-31T00:00:00.000Z',
  updatedAt: '2026-12-31T00:00:00.000Z',
};

const projectSummary = {
  id: 'p1',
  name: 'Fixture',
  root: 'G:/fixture',
  status: 'idle' as const,
  mode: 'codex' as const,
  updatedAt: '2026-12-31T00:00:00.000Z',
};

function createSnapshot(overrides: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return {
    project: projectSummary,
    sessions: [baseSession],
    tasks: [],
    activities: [],
    ...overrides,
  };
}

test('running and queued sessions render an active Stop button dispatching stop_session while disabling Delete Session, and idle sessions allow rename and delete', async () => {
  const runningSnapshot = createSnapshot({
    project: { ...projectSummary, status: 'running' },
    sessions: [{ ...baseSession, status: 'running' }],
    tasks: [{
      id: 'task-1', sessionId: 'chat-1', instruction: 'Build UI', status: 'running',
      turnId: 'turn-1', nativeThreadId: 'thread-1', attempt: 1, input: null, result: null, error: null,
      createdAt: '2026-12-31T00:00:00.000Z', finishedAt: null,
    }],
  });
  const runningHtml = renderToStaticMarkup(createElement(SessionPane, {
    snapshot: runningSnapshot, sessionId: 'chat-1', runtime: null,
    execute: async () => null, busy: false, error: null, onError() {},
  }));
  assert.match(runningHtml, /<button[^>]*>停止<\/button>/);
  assert.doesNotMatch(runningHtml, /<button[^>]*disabled=""[^>]*>停止<\/button>/);
  assert.match(runningHtml, /<button[^>]*disabled=""[^>]*>删除会话<\/button>/);

  const dispatched: AppCommand[] = [];
  const execute = async (command: AppCommand) => {
    dispatched.push(command);
    return { snapshot: { projects: [projectSummary], selected: runningSnapshot, runtime: null } };
  };
  const mountedRunning = mountInteractive(() => createElement(SessionPane, {
    snapshot: runningSnapshot, sessionId: 'chat-1', runtime: null,
    execute, busy: false, error: null, onError() {},
  }));
  assert.equal(mountedRunning.findButton('删除会话').props.disabled, true);
  await mountedRunning.findButton('停止').props.onClick({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(dispatched, [{ type: 'stop_session', projectId: 'p1', sessionId: 'chat-1' }]);

  dispatched.length = 0;
  await mountedRunning.findButton('暂停').props.onClick({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(dispatched, [{ type: 'pause_session', projectId: 'p1', sessionId: 'chat-1' }]);

  const queuedHtml = renderToStaticMarkup(createElement(SessionPane, {
    snapshot: createSnapshot({ sessions: [{ ...baseSession, status: 'queued' }] }),
    sessionId: 'chat-1', runtime: null, execute: async () => null, busy: false, error: null, onError() {},
  }));
  assert.match(queuedHtml, /<button[^>]*>停止<\/button>/);
  assert.match(queuedHtml, /<button[^>]*disabled=""[^>]*>删除会话<\/button>/);

  const idleSnapshot = createSnapshot();
  const idleHtml = renderToStaticMarkup(createElement(SessionPane, {
    snapshot: idleSnapshot, sessionId: 'chat-1', runtime: null,
    execute: async () => null, busy: false, error: null, onError() {},
  }));
  assert.doesNotMatch(idleHtml, /<button[^>]*>停止<\/button>/);
  assert.doesNotMatch(idleHtml, /<button[^>]*disabled=""[^>]*>删除会话<\/button>/);

  dispatched.length = 0;
  const mountedIdle = mountInteractive(() => createElement(SessionPane, {
    snapshot: idleSnapshot, sessionId: 'chat-1', runtime: null,
    execute: async command => {
      dispatched.push(command);
      return { snapshot: { projects: [projectSummary], selected: idleSnapshot, runtime: null } };
    },
    busy: false, error: null, onError() {},
  }));
  assert.equal(Boolean(mountedIdle.findButton('删除会话').props.disabled), false);
  mountedIdle.findButton('重命名').props.onClick();
  mountedIdle.render();
  const renameInput = mountedIdle.findAll(n => n.type === 'input' && n.props['aria-label'] === '会话名称')[0];
  assert.ok(renameInput);
  renameInput.props.onChange({ target: { value: '重构讨论' }, currentTarget: { value: '重构讨论' } });
  mountedIdle.render();
  const renameForm = mountedIdle.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('session-rename-form'))[0];
  assert.ok(renameForm);
  await renameForm.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(dispatched, [{
    type: 'save_session',
    projectId: 'p1',
    session: { id: 'chat-1', revision: 1, name: '重构讨论' },
  }]);

  dispatched.length = 0;
  mountedIdle.render();
  mountedIdle.findButton('删除会话').props.onClick();
  mountedIdle.render();
  await mountedIdle.findButton('确认删除').props.onClick();
  assert.deepEqual(dispatched, [{ type: 'delete_session', projectId: 'p1', sessionId: 'chat-1' }]);
});

test('unstarted Issue draft mode allows pre-configuring capabilities and dispatches send_message with issueId on first send', async () => {
  const issueForDraft = {
    id: 'issue-42',
    number: 42,
    title: '实现单会话控制栏',
    acceptance: '支持停止当前回合与惰性创建专属会话',
  };
  const emptySessionsSnapshot = createSnapshot({ sessions: [] });
  const draftHtml = renderToStaticMarkup(createElement(SessionPane, {
    snapshot: emptySessionsSnapshot,
    sessionId: null,
    issueForDraft,
    runtime: null,
    execute: async () => null,
    busy: false,
    error: null,
    onError() {},
  }));
  assert.match(draftHtml, /I-42/);
  assert.match(draftHtml, /实现单会话控制栏/);
  assert.match(draftHtml, /支持停止当前回合与惰性创建专属会话/);
  assert.match(draftHtml, /class="reference-editor-input"/);
  assert.doesNotMatch(draftHtml, /<button[^>]*>删除会话<\/button>/);

  const dispatched: AppCommand[] = [];
  const mounted = mountInteractive(() => createElement(SessionPane, {
    snapshot: emptySessionsSnapshot,
    sessionId: null,
    issueForDraft,
    runtime: null,
    execute: async command => {
      dispatched.push(command);
      return { snapshot: { projects: [projectSummary], selected: emptySessionsSnapshot, runtime: null } };
    },
    busy: false,
    error: null,
    onError() {},
  }));

  const editor = mounted.findAll(n => n.type === ReferenceEditor)[0];
  assert.ok(editor, 'Expected ReferenceEditor in unstarted Issue draft mode');
  editor.props.onChange('请先阅读验收条件并给出实施步骤');
  mounted.render();

  const composerForm = mounted.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('task-composer'))[0];
  assert.ok(composerForm, 'Expected task-composer form in unstarted Issue draft mode');
  await composerForm.props.onSubmit({ preventDefault() {} });

  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0], {
    type: 'send_message',
    projectId: 'p1',
    issueId: 'issue-42',
    input: [{ type: 'text', text: '请先阅读验收条件并给出实施步骤', text_elements: [] }],
    mode: 'codex',
    work_context: { primaryIssueId: 'issue-42', references: [] },
  });
  assert.equal(Object.hasOwn(dispatched[0], 'sessionId'), false);

  // Also verify pre-configuring model/skills in config tab before first send
  dispatched.length = 0;
  const mountedPreconfig = mountInteractive(() => createElement(SessionPane, {
    snapshot: emptySessionsSnapshot,
    sessionId: null,
    issueForDraft,
    runtime: null,
    execute: async command => {
      dispatched.push(command);
      return {
        snapshot: { projects: [projectSummary], selected: emptySessionsSnapshot, runtime: null },
        catalog: { models: [{ id: 'gpt-5', name: 'GPT-5' }], skills: [{ name: 'TDD', path: 'G:/skills/tdd' }], plugins: [], errors: [] },
      };
    },
    busy: false,
    error: null,
    onError() {},
  }));
  mountedPreconfig.findButton('配置').props.onClick();
  mountedPreconfig.render();
  const modelSelect = mountedPreconfig.findAll(n => n.type === 'select' && n.props['aria-label'] === '模型')[0];
  assert.ok(modelSelect);
  modelSelect.props.onChange({ target: { value: 'gpt-5' } });
  mountedPreconfig.render();

  mountedPreconfig.findButton('会话').props.onClick();
  mountedPreconfig.render();
  const preconfigEditor = mountedPreconfig.findAll(n => n.type === ReferenceEditor)[0];
  preconfigEditor.props.onChange('使用预选模型启动');
  mountedPreconfig.render();
  const preconfigForm = mountedPreconfig.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('task-composer'))[0];
  await preconfigForm.props.onSubmit({ preventDefault() {} });

  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[0].type, 'save_session');
  if (dispatched[0].type === 'save_session') {
    assert.equal(dispatched[0].session.kind, 'issue');
    assert.equal(dispatched[0].session.primaryIssueId, 'issue-42');
    assert.equal(dispatched[0].session.model, 'gpt-5');
  }
  assert.equal(dispatched[1].type, 'send_message');
  if (dispatched[1].type === 'send_message') {
    assert.equal(dispatched[1].issueId, 'issue-42');
  }
});

test('pre-configured Issue draft preserves unsent prompt and clears onDirty when save_session succeeds but send_message fails, and blank draft names fall back to Issue title', async t => {
  const hadWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const hadDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { hasFocus: () => false, hidden: false, addEventListener() {}, removeEventListener() {} },
  });
  t.after(() => {
    if (hadWindow) Object.defineProperty(globalThis, 'window', hadWindow); else delete (globalThis as any).window;
    if (hadDocument) Object.defineProperty(globalThis, 'document', hadDocument); else delete (globalThis as any).document;
  });

  const issueForDraft = {
    id: 'issue-99',
    number: 99,
    title: '保障草稿态半途失败恢复',
    acceptance: '保留未发送输入且不卡死未保存标记',
  };
  let liveSnapshot = createSnapshot({ sessions: [] });
  let selectedSessionId: string | null = null;
  let failSend = true;
  let dirtyState = false;
  const dispatched: AppCommand[] = [];

  const mounted = mountInteractive(() => createElement(SessionPane, {
    snapshot: liveSnapshot,
    sessionId: selectedSessionId,
    issueForDraft,
    runtime: null,
    onSelect: id => { selectedSessionId = id; },
    onDirty: dirty => { dirtyState = dirty; },
    execute: async command => {
      dispatched.push(command);
      if (command.type === 'save_session') {
        const created: SessionView = {
          ...baseSession,
          id: 'issue-session-99',
          kind: 'issue',
          primaryIssueId: issueForDraft.id,
          name: command.session.name || 'I-99 保障草稿态半途失败恢复',
          model: command.session.model ?? null,
        };
        liveSnapshot = { ...liveSnapshot, sessions: [created] };
        return { snapshot: { projects: [projectSummary], selected: liveSnapshot, runtime: null } };
      }
      if (command.type === 'send_message' && failSend) {
        return null;
      }
      return {
        snapshot: { projects: [projectSummary], selected: liveSnapshot, runtime: null },
        catalog: { models: [{ id: 'gpt-5', name: 'GPT-5' }], skills: [], plugins: [], errors: [] },
      };
    },
    busy: false,
    error: null,
    onError() {},
  }), { runEffects: true });

  assert.equal(dirtyState, false);

  // Switch to config, clear name to whitespace/empty, and verify heading + composer target fall back cleanly
  mounted.findButton('配置').props.onClick();
  mounted.render();
  const nameInput = mounted.findAll(n => n.type === 'input' && (n.props['aria-label'] === '会话名称' || n.props.maxLength === 80))[0];
  assert.ok(nameInput);
  nameInput.props.onChange({ target: { value: '   ' } });
  const modelSelect = mounted.findAll(n => n.type === 'select' && n.props['aria-label'] === '模型')[0];
  assert.ok(modelSelect);
  modelSelect.props.onChange({ target: { value: 'gpt-5' } });
  mounted.render();

  const heading = mounted.findAll(n => n.type === 'h2')[0];
  assert.equal(mounted.textOf(heading), 'I-99 保障草稿态半途失败恢复');
  const composerTarget = mounted.findAll(n => n.type === 'strong' && n.props.title === 'I-99 保障草稿态半途失败恢复')[0];
  assert.ok(composerTarget, 'Blank config draft name must fall back to default Issue session name in composer target');
  assert.equal(dirtyState, true);

  // Switch back to conversation, type prompt, and submit while send_message fails after save_session succeeds
  mounted.findButton('会话').props.onClick();
  mounted.render();
  mounted.findAll(n => n.type === ReferenceEditor)[0].props.onChange('这是不能丢失的首条指令');
  mounted.render();

  const form = mounted.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('task-composer'))[0];
  await form.props.onSubmit({ preventDefault() {} });
  mounted.render();

  // Session has materialized, selectedSessionId updated, and typed prompt is preserved on the materialized session!
  assert.equal(selectedSessionId, 'issue-session-99');
  const materializedEditor = mounted.findAll(n => n.type === ReferenceEditor)[0];
  assert.equal(materializedEditor.props.value, '这是不能丢失的首条指令');
  assert.equal(dirtyState, true);

  // Clearing the editor clears dirtyState to false (no orphaned issue-draft key wedging onDirty(true))
  materializedEditor.props.onChange('');
  mounted.render();
  assert.equal(dirtyState, false);

  // Re-typing and retrying send when send_message succeeds also clears the draft and resets onDirty(false)
  mounted.findAll(n => n.type === ReferenceEditor)[0].props.onChange('重试发送成功');
  mounted.render();
  assert.equal(dirtyState, true);
  failSend = false;
  dispatched.length = 0;
  await mounted.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('task-composer'))[0].props.onSubmit({ preventDefault() {} });
  mounted.render();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'send_message');
  if (dispatched[0].type === 'send_message') {
    assert.equal(dispatched[0].sessionId, 'issue-session-99');
  }
  assert.equal(mounted.findAll(n => n.type === ReferenceEditor)[0].props.value, '');
  assert.equal(dirtyState, false);
});

test('unconfigured Issue draft first send clears composer and resets onDirty(false) when subscription snapshot delivers created session before send_message resolves', async t => {
  const hadWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const hadDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { hasFocus: () => false, hidden: false, addEventListener() {}, removeEventListener() {} },
  });
  t.after(() => {
    if (hadWindow) Object.defineProperty(globalThis, 'window', hadWindow); else delete (globalThis as any).window;
    if (hadDocument) Object.defineProperty(globalThis, 'document', hadDocument); else delete (globalThis as any).document;
  });

  const issueForDraft = {
    id: 'issue-108',
    number: 108,
    title: '订阅快照早于发送返回',
    acceptance: '已发送首条消息不得残留草稿或卡死 dirty',
  };
  let liveSnapshot = createSnapshot({ sessions: [] });
  let selectedSessionId: string | null = null;
  let dirtyState = false;
  const sendResolvers: Array<(reply: { snapshot: AppSnapshot } | null) => void> = [];

  const mounted = mountInteractive(() => createElement(SessionPane, {
    snapshot: liveSnapshot,
    sessionId: selectedSessionId,
    issueForDraft,
    runtime: null,
    onSelect: id => { selectedSessionId = id; },
    onDirty: dirty => { dirtyState = dirty; },
    execute: command => {
      if (command.type === 'send_message') {
        return new Promise(resolve => { sendResolvers.push(resolve); });
      }
      return Promise.resolve({
        snapshot: { projects: [projectSummary], selected: liveSnapshot, runtime: null },
      });
    },
    busy: false,
    error: null,
    onError() {},
  }), { runEffects: true });

  mounted.findAll(n => n.type === ReferenceEditor)[0].props.onChange('并发快照下的首条指令');
  mounted.render();
  assert.equal(dirtyState, true);

  const form = mounted.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('task-composer'))[0];
  const submitPromise = form.props.onSubmit({ preventDefault() {} });
  assert.equal(sendResolvers.length, 1, 'Expected send_message to be in flight');

  // Simulate engine_subscribe delivering the newly created 'issue' session while send_message is still pending
  const createdSession: SessionView = {
    ...baseSession,
    id: 'issue-session-108',
    kind: 'issue',
    primaryIssueId: issueForDraft.id,
    name: 'I-108 订阅快照早于发送返回',
    status: 'running',
  };
  liveSnapshot = { ...liveSnapshot, sessions: [createdSession] };
  mounted.render();

  // Now resolve the in-flight send_message command
  sendResolvers.shift()!({ snapshot: { projects: [projectSummary], selected: liveSnapshot, runtime: null } });
  await submitPromise;
  mounted.render();

  assert.equal(selectedSessionId, 'issue-session-108');
  assert.equal(mounted.findAll(n => n.type === ReferenceEditor)[0].props.value, '');
  assert.equal(dirtyState, false);

  // Also verify that if a mid-flight snapshot materializes the session and send_message subsequently fails (returns null),
  // the migration effect reconciles once sendingMessage flips back to false so the unsent prompt is preserved and clearable.
  const failedIssueForDraft = {
    id: 'issue-109',
    number: 109,
    title: '订阅快照早于失败返回',
    acceptance: '发送失败时在落盘会话保留草稿',
  };
  liveSnapshot = createSnapshot({ sessions: [] });
  selectedSessionId = null;

  const mountedFail = mountInteractive(() => createElement(SessionPane, {
    snapshot: liveSnapshot,
    sessionId: selectedSessionId,
    issueForDraft: failedIssueForDraft,
    runtime: null,
    onSelect: id => { selectedSessionId = id; },
    onDirty: dirty => { dirtyState = dirty; },
    execute: command => {
      if (command.type === 'send_message') {
        return new Promise(resolve => { sendResolvers.push(resolve); });
      }
      return Promise.resolve({
        snapshot: { projects: [projectSummary], selected: liveSnapshot, runtime: null },
      });
    },
    busy: false,
    error: null,
    onError() {},
  }), { runEffects: true });

  mountedFail.findAll(n => n.type === ReferenceEditor)[0].props.onChange('并发快照下失败需保留');
  mountedFail.render();
  assert.equal(dirtyState, true);

  const failSubmit = mountedFail.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('task-composer'))[0]
    .props.onSubmit({ preventDefault() {} });
  assert.equal(sendResolvers.length, 1);

  liveSnapshot = {
    ...liveSnapshot,
    sessions: [{
      ...baseSession,
      id: 'issue-session-109',
      kind: 'issue',
      primaryIssueId: failedIssueForDraft.id,
      name: 'I-109 订阅快照早于失败返回',
      status: 'idle',
    }],
  };
  mountedFail.render();

  sendResolvers.shift()!(null);
  await failSubmit;
  mountedFail.render();

  assert.equal(selectedSessionId, 'issue-session-109');
  const preservedEditor = mountedFail.findAll(n => n.type === ReferenceEditor)[0];
  assert.equal(preservedEditor.props.value, '并发快照下失败需保留');
  assert.equal(dirtyState, true);
  preservedEditor.props.onChange('');
  mountedFail.render();
  assert.equal(dirtyState, false);
});

test('session configuration retains selected native parameters, omits retired workflow tools, and shows catalog failures', () => {
  const html = renderToStaticMarkup(createElement(CapabilityFields, {
    session: baseSession,
    catalog: { models: [], skills: [], plugins: [], errors: ['model/list: unavailable'] },
    onChange() {},
  }));
  assert.match(html, /value="chosen" selected=""/);
  assert.match(html, /model\/list: unavailable/);
  assert.match(html, /Writing/);
  assert.match(html, /Test/);
  assert.equal((html.match(/role="option" aria-selected="true"/g) ?? []).length, 2);
  assert.match(html, /aria-label="get_project_context" checked=""/);
  assert.doesNotMatch(html, /handoff|update_workflow|complete_task|get_delivery/);
  const config = renderToStaticMarkup(createElement(SessionConfig, {
    project: projectSummary, session: baseSession, tasks: [],
    saving: false, saveFailed: false, onRetry() {}, onDraftChange() {},
  }));
  assert.match(config, /value="默认会话"/);
  assert.match(config, /Write freely/);
  assert.doesNotMatch(config, /配置已保存|class="config-actions"/);
  assert.match(config, /class="visually-hidden"><span class="field-note" role="status"><\/span>/);
});

test('session configuration shows reasoning choices for its selected model and retains explicit saved efforts', () => {
  const catalog: CapabilityCatalog = {
    models: [
      { id: 'chosen', name: 'Chosen model', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Native fast mode' }, { reasoningEffort: 'future-effort', description: 'Native future mode' }, { reasoningEffort: 'max', description: 'Native max mode' }] },
      { id: 'other', name: 'Other model', defaultReasoningEffort: 'other-only', supportedReasoningEfforts: [{ reasoningEffort: 'other-only', description: 'Only for other model' }] },
    ],
    skills: [], plugins: [], errors: [],
  };
  const props = { session: { ...baseSession, reasoningEffort: 'future-effort' }, catalog, onChange() {} };
  const html = renderToStaticMarkup(createElement(CapabilityFields, { ...props, hideReasoningDescription: true }));
  assert.match(html, /aria-label="思考强度"/);
  assert.match(html, /<option value="future-effort" selected="">future-effort/);
  assert.match(html, /<option value="">默认（max）<\/option>/);
  assert.doesNotMatch(html, /Native future mode|Native fast mode|Only for other model/);
  assert.doesNotMatch(html, /<option value="other-only"/);
  const fallback = renderToStaticMarkup(createElement(CapabilityFields, { ...props, session: { ...baseSession, model: 'other', reasoningEffort: null } }));
  assert.match(fallback, /<option value="" selected="">模型默认（other-only）<\/option>/);

  for (const unavailableCatalog of [null, { models: [{ id: 'chosen', name: 'Chosen model' }], skills: [], plugins: [], errors: [] }]) {
    const unavailableHtml = renderToStaticMarkup(createElement(CapabilityFields, { session: { ...baseSession, reasoningEffort: 'saved-effort' }, catalog: unavailableCatalog, onChange() {} }));
    assert.match(unavailableHtml, /<option value="saved-effort" selected="">saved-effort/);
    assert.match(unavailableHtml, /无法验证已保存的思考强度/);
  }
});

test('session configuration prefers explicit model and only reuses provenance receipts from current nativeThreadId', () => {
  const tasks: TaskView[] = [
    ['chat-1', 'current', 'older'], ['chat-1', 'current', 'last-known'],
    ['chat-1', 'current', null], ['other-session', 'current', 'wrong-session'], ['chat-1', 'obsolete', 'wrong-thread'],
  ].map(([sessionId, nativeThreadId, actualModel], index) => ({
    id: String(index), sessionId: sessionId!, nativeThreadId, instruction: '', status: 'completed', turnId: null,
    attempt: 1, input: null, result: null, error: null, createdAt: '', finishedAt: '',
    provenance: { requestedModel: null, actualModel, native: { executable: null, version: null, initialize: null }, skills: [], plugins: [] },
  }));
  const current: SessionView = { ...baseSession, model: null, nativeThreadId: 'current' };
  const catalog = { models: [{ id: 'last-known', name: 'Known model' }], skills: [], plugins: [], errors: [] };
  function render(value: SessionView, available: typeof catalog | null = catalog, loading = false) {
    return renderToStaticMarkup(createElement(SessionConfig, { project: projectSummary, session: value, tasks, catalog: available, loading, saving: false, saveFailed: false, onRetry() {}, onDraftChange() {} }));
  }
  assert.match(render(current), /<option value="last-known" selected="">Known model<\/option>/);
  assert.match(render({ ...current, model: 'chosen' }), /<option value="chosen" selected="">chosen<\/option>/);
  for (const loading of [false, true]) assert.match(render(current, null, loading), /<option value="last-known" selected="">last-known<\/option>/);
  for (const value of [{ ...current, nativeThreadId: null }, { ...current, nativeThreadId: 'unseen' }, { ...current, id: 'unseen' }]) {
    assert.match(render(value), /<option value="" disabled="" hidden="" selected="">选择模型<\/option>/);
  }
});

test('panel addresses support local previews without rewriting explicit schemes', () => {
  assert.equal(panelAddress(' localhost:5173/settings '), 'http://localhost:5173/settings');
  assert.equal(panelAddress('127.0.0.1:3000'), 'http://127.0.0.1:3000');
  assert.equal(panelAddress('[::1]:8080/a'), 'http://[::1]:8080/a');
  assert.equal(panelAddress('example.com/page'), 'https://example.com/page');
  assert.equal(panelAddress('http://example.com'), 'http://example.com');
  for (const value of ['file:///G:/test', 'javascript:alert(1)', 'data:text/plain,hello']) assert.equal(panelAddress(value), value);
});

test('free messages render author, direction and original text with native attachment references', () => {
  const entries: ConversationEntry[] = [
    { id: 'input', seq: 1, sessionId: baseSession.id, taskId: null, nativeThreadId: 'thread', turnId: 'turn', itemId: null, direction: 'input', source: { kind: 'user' }, text: 'User text', content: [{ type: 'localImage', path: 'G:/project/image.png' }], createdAt: '' },
    { id: 'output', seq: 2, sessionId: baseSession.id, taskId: null, nativeThreadId: 'thread', turnId: 'turn', itemId: 'reply', direction: 'output', source: null, text: 'Free reply', content: { type: 'agentMessage', text: 'Free reply' }, createdAt: '' },
  ];
  const html = renderToStaticMarkup(createElement(ConversationFeed, { entries, sessions: [baseSession], onOpen() {} }));
  assert.match(html, /chat-input/); assert.match(html, /chat-output/); assert.match(html, /User text/); assert.match(html, /Free reply/); assert.match(html, /打开附件/);
});

test('system and unknown source labels and unknown time are shared by both timelines', () => {
  const entries: ConversationEntry[] = ['system', 'unknown'].map((kind, seq) => ({
    id: kind, seq, sessionId: baseSession.id, taskId: null, nativeThreadId: null, turnId: null, itemId: null,
    direction: 'input', source: { kind: kind as 'system' | 'unknown' }, text: `${kind} original`, content: null, createdAt: '',
  }));
  for (const projectTimeline of [false, true]) {
    const html = renderToStaticMarkup(createElement(ConversationFeed, { entries, sessions: [baseSession], projectTimeline, onOpen() {} }));
    assert.match(html, /系统续接/); assert.match(html, /原生输入（来源未知）/);
    assert.match(html, /原生历史未提供时间/); assert.match(html, /system original/);
  }
});

test('mixed timestamp ordering and equivalent time tie breakers remain deterministic across session subsets', () => {
  const entries = [
    { id: 'A', seq: 1, sessionId: 'a', createdAt: '2026-01-03' },
    { id: 'B', seq: 2, sessionId: 'b', createdAt: '' },
    { id: 'C', seq: 3, sessionId: 'a', createdAt: '2026-01-01' },
  ] as ConversationEntry[];
  const project = orderedConversation(entries).filter(e => e.sessionId === 'a').map(e => e.id);
  assert.deepEqual(orderedConversation(entries).map(e => e.id), ['C', 'A', 'B']);
  assert.deepEqual(orderedConversation(entries.filter(e => e.sessionId === 'a')).map(e => e.id), project);

  const ties = [
    { id: 'unknown-z', seq: 6, createdAt: 'invalid' },
    { id: 'known-z', seq: 2, createdAt: '2026-01-01T00:00:00Z' },
    { id: 'known-a', seq: 2, createdAt: '2026-01-01T08:00:00+08:00' },
    { id: 'unknown-a', seq: 6, createdAt: '' },
    { id: 'unknown-first', seq: 1, createdAt: '' },
  ] as ConversationEntry[];
  assert.deepEqual(orderedConversation(ties).map(e => e.id), ['known-a', 'known-z', 'unknown-first', 'unknown-a', 'unknown-z']);
});

test('removed session copy accurately states session records were removed while preserving files and Issues, and delete modal re-checks activeWork', async () => {
  const removedHtml = renderToStaticMarkup(createElement(SessionPane, {
    snapshot: createSnapshot(),
    sessionId: 'purged-session-id',
    runtime: null,
    execute: async () => null,
    busy: false,
    error: null,
    onError() {},
  }));
  assert.match(removedHtml, /会话已移除/);
  assert.match(removedHtml, /该会话的消息与任务记录已移除，项目文件与 Issue 仍保留/);
  assert.doesNotMatch(removedHtml, /可从项目会话历史查看已有记录/);

  let currentSnapshot = createSnapshot();
  const dispatched: AppCommand[] = [];
  const mounted = mountInteractive(() => createElement(SessionPane, {
    snapshot: currentSnapshot,
    sessionId: 'chat-1',
    runtime: null,
    execute: async command => {
      dispatched.push(command);
      return { snapshot: { projects: [projectSummary], selected: currentSnapshot, runtime: null } };
    },
    busy: false,
    error: null,
    onError() {},
  }));

  mounted.findButton('删除会话').props.onClick();
  mounted.render();
  assert.equal(Boolean(mounted.findButton('确认删除').props.disabled), false);

  currentSnapshot = createSnapshot({
    sessions: [{ ...baseSession, status: 'running' }],
    tasks: [{
      id: 'task-late', sessionId: 'chat-1', instruction: 'Late turn', status: 'running',
      turnId: 'turn-late', nativeThreadId: 'thread-late', attempt: 1, input: null, result: null, error: null,
      createdAt: '2026-12-31T00:00:00.000Z', finishedAt: null,
    }],
  });
  mounted.render();

  const confirmBtn = mounted.findButton('确认删除');
  assert.equal(confirmBtn.props.disabled, true, '确认删除 button must disable when activeWork becomes true while modal is open');
  await confirmBtn.props.onClick();
  assert.equal(dispatched.length, 0, 'confirmDeleteSession handler must not dispatch delete_session when activeWork is true');
});
