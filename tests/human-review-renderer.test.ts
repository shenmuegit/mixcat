import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionConfig } from '../src/renderer/SessionSettings.js';
import { SessionPane } from '../src/renderer/SessionPane.js';
import { ConversationFeed } from '../src/renderer/Conversation.js';
import { HumanReviews } from '../src/renderer/HumanReviews.js';
import { NativeRequestCard } from '../src/renderer/NativeRequests.js';
import { mountInteractive } from './fixtures/interactive-react.js';
import type { AppCommand, HumanReviewView, ProjectSnapshot, SessionView, TaskView } from '../src/shared/types.js';

const designSession: SessionView = {
  id: 'design',
  kind: 'chat',
  primaryIssueId: null,
  name: '设计',
  instructions: '保留职责',
  tools: ['get_project_context'],
  model: 'chosen',
  skills: [{ name: 'Saved skill', path: 'G:/fixture/skill' }],
  plugins: [{ name: 'Saved plugin', id: 'saved@local' }],
  revision: 1,
  nativeThreadId: null,
  status: 'idle',
  createdAt: '2026-10-24T00:00:00Z',
  updatedAt: '2026-10-24T00:00:00Z',
};

const productSession: SessionView = {
  ...designSession,
  id: 'product',
  name: '产品',
  tools: ['request_review'],
};

const sessions = [productSession, designSession];

const snapshot: ProjectSnapshot = {
  project: { id: 'p', name: 'Project', root: 'G:/fixture', mode: 'codex', status: 'blocked', updatedAt: '' },
  sessions: [designSession, productSession],
  tasks: [],
  activities: [],
};

const review: HumanReviewView = {
  id: 'review-2',
  projectId: 'p',
  kind: 'review',
  reviewKey: 'direction',
  version: 2,
  requestId: 'request-2',
  sessionId: 'product',
  taskId: 'origin-task',
  nativeThreadId: 'origin-thread',
  turnId: 'origin-turn',
  callId: 'origin-call',
  title: '需求方案',
  content: '<img src=x onerror="window.injected=true">\n# 原文',
  attachments: [{ artifact_id: 'fixed', name: '需求.md', relativePath: '.mixcat/attachments/fixed.md', sha256: 'fixed-hash', size: 12 }],
  sourceFiles: [{ path: '需求.md', sha256: 'source-hash', size: 12 }],
  bundleHash: 'bundle-2',
  status: 'pending',
  createdAt: '2026-10-24T00:00:00Z',
  decision: null,
  supersededBy: null,
};

test('HumanReviewView without checkpointId renders approve, request-changes, and withdraw controls for kind="review" and dispatches decisions', async () => {
  const older: HumanReviewView = {
    ...review,
    id: 'review-1',
    version: 1,
    status: 'superseded',
    supersededBy: review.id,
    decision: {
      commandId: 'old-decision',
      reviewId: 'review-1',
      version: 1,
      bundleHash: 'old-bundle',
      decision: 'changes_requested',
      comment: '  原始意见\n保留两边空格  ',
      createdAt: review.createdAt,
      continuationTaskId: 'continuation',
    },
  };
  const approved: HumanReviewView = {
    ...review,
    id: 'approved',
    reviewKey: 'ui',
    version: 1,
    status: 'approved',
    decision: { ...older.decision!, reviewId: 'approved', decision: 'approved' },
  };
  const html = renderToStaticMarkup(createElement(HumanReviews, {
    project: snapshot.project,
    reviews: [older, review, approved],
    tasks: [],
    sessions,
    execute: async () => null,
    onOpen() {},
    onError() {},
  }));
  for (const text of [
    '需求方案', '通过', '提出修改', '撤回未决事项', '版本 2', '版本历史',
    '已被替代', '已通过', '  原始意见\n保留两边空格  ', 'bundle-2',
    'origin-thread', 'origin-task', 'origin-turn', 'origin-call', 'request-2',
    'fixed-hash', 'source-hash', '需求.md',
  ]) assert(html.includes(text), text);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img|<script|dangerouslySetInnerHTML|人工核对规则/);

  // Interactive approve, changes_requested, and withdraw flows
  const dispatched: AppCommand[] = [];
  const mountCard = () => mountInteractive(() => createElement(HumanReviews, {
    project: snapshot.project,
    reviews: [review],
    tasks: [],
    sessions,
    execute: async command => {
      dispatched.push(command);
      return { snapshot: { projects: [snapshot.project], selected: snapshot, runtime: null } };
    },
    onOpen() {},
    onError() {},
  }));

  const approveMount = mountCard();
  approveMount.findButton('通过').props.onClick();
  approveMount.render();
  const approveForm = approveMount.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('review-confirm'))[0];
  assert.ok(approveForm);
  await approveForm.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(dispatched.at(-1), {
    type: 'decide_review',
    projectId: 'p',
    reviewId: 'review-2',
    version: 2,
    bundleHash: 'bundle-2',
    decision: 'approved',
    comment: '',
  });

  const changesMount = mountCard();
  changesMount.findButton('提出修改').props.onClick();
  changesMount.render();
  const opinionInput = changesMount.findAll(n => n.type === 'textarea' && n.props['aria-label'] === '原始用户意见')[0];
  assert.ok(opinionInput);
  opinionInput.props.onChange({ target: { value: '  请补充验收用例  ' } });
  changesMount.render();
  const changesForm = changesMount.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('review-confirm'))[0];
  await changesForm.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(dispatched.at(-1), {
    type: 'decide_review',
    projectId: 'p',
    reviewId: 'review-2',
    version: 2,
    bundleHash: 'bundle-2',
    decision: 'changes_requested',
    comment: '  请补充验收用例  ',
  });

  const withdrawMount = mountCard();
  withdrawMount.findButton('撤回未决事项').props.onClick();
  withdrawMount.render();
  const withdrawForm = withdrawMount.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('review-confirm'))[0];
  await withdrawForm.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(dispatched.at(-1), {
    type: 'withdraw_review',
    projectId: 'p',
    reviewId: 'review-2',
    version: 2,
    bundleHash: 'bundle-2',
  });
});

test('HumanReviewView with kind="question" renders standalone option buttons or free-text answer submission without checkpointId', async () => {
  const content = '请确认：你需要的是 A. Windows 桌面程序（推荐），还是 B. 只要界面设计稿，或 C. Windows 浏览器网页？若有喜欢的颜色，也可以告诉我。';
  const render = (body: unknown, status = 'pending' as HumanReviewView['status']) => renderToStaticMarkup(createElement(HumanReviews, {
    project: snapshot.project,
    reviews: [{ ...review, kind: 'question', reviewKey: null, content: body, status }],
    tasks: [],
    sessions,
    execute: async () => null,
    onOpen() {},
    onError() {},
  }));
  const html = render(content);
  assert.equal((html.match(/class="question-option"/g) ?? []).length, 3);
  for (const label of ['A. Windows 桌面程序（推荐）', 'B. 只要界面设计稿', 'C. Windows 浏览器网页']) assert(html.includes(label), label);
  assert(html.includes(content));
  assert.doesNotMatch(html, /<textarea|<input|提交回答|也可以填写回答/);
  assert.equal((render('交付形式：\nA. 桌面程序\nB. 网页').match(/class="question-option"/g) ?? []).length, 2);
  for (const body of ['请告诉我需要的功能。', 'A. 只有一个条目', 'A. 第一项，或 C. 第三项', { question: '现有自定义材料' }]) {
    assert.doesNotMatch(render(body), /class="question-option"/);
  }
  assert.match(render('请告诉我需要的功能。'), /<textarea[^>]*aria-label="你的回答"/);
  assert.doesNotMatch(render(content, 'approved'), /class="question-option"/);

  // Interactive option click and free-text answer submit
  const dispatched: AppCommand[] = [];
  const optionMount = mountInteractive(() => createElement(HumanReviews, {
    project: snapshot.project,
    reviews: [{ ...review, kind: 'question', reviewKey: null, content }],
    tasks: [],
    sessions,
    execute: async command => {
      dispatched.push(command);
      return { snapshot: { projects: [snapshot.project], selected: snapshot, runtime: null } };
    },
    onOpen() {},
    onError() {},
  }));
  await optionMount.findButton('A. Windows 桌面程序（推荐）').props.onClick();
  assert.deepEqual(dispatched.at(-1), {
    type: 'decide_review',
    projectId: 'p',
    reviewId: 'review-2',
    version: 2,
    bundleHash: 'bundle-2',
    decision: 'approved',
    comment: 'A. Windows 桌面程序（推荐）',
  });

  const textMount = mountInteractive(() => createElement(HumanReviews, {
    project: snapshot.project,
    reviews: [{ ...review, kind: 'question', reviewKey: null, content: '请告诉我需要的功能。' }],
    tasks: [],
    sessions,
    execute: async command => {
      dispatched.push(command);
      return { snapshot: { projects: [snapshot.project], selected: snapshot, runtime: null } };
    },
    onOpen() {},
    onError() {},
  }));
  const answerTextarea = textMount.findAll(n => n.type === 'textarea' && n.props['aria-label'] === '你的回答')[0];
  assert.ok(answerTextarea);
  answerTextarea.props.onChange({ target: { value: '需要支持单会话立即停止' } });
  textMount.render();
  const answerForm = textMount.findAll(n => n.type === 'form' && String(n.props.className ?? '').includes('question-answer'))[0];
  await answerForm.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(dispatched.at(-1), {
    type: 'decide_review',
    projectId: 'p',
    reviewId: 'review-2',
    version: 2,
    bundleHash: 'bundle-2',
    decision: 'approved',
    comment: '需要支持单会话立即停止',
  });
});

test('waiting review locks session config autosave while keeping capabilities and message input accessible', () => {
  const task: TaskView = {
    id: 'wait', sessionId: designSession.id, instruction: '后续任务', status: 'waiting_review',
    turnId: null, nativeThreadId: null, attempt: 1, input: null, result: null, error: '等待人工核对通过后继续',
    createdAt: '', finishedAt: null, blockedByReviewIds: ['review-2'],
  };
  const config = renderToStaticMarkup(createElement(SessionConfig, {
    project: snapshot.project, session: designSession, tasks: [task],
    saving: false, saveFailed: false, onRetry() {}, onDraftChange() {},
  }));
  assert.match(config, /等待人工核对/);
  assert.doesNotMatch(config, /<button[^>]*>保存配置/);
  assert.match(config, /自动保存配置/);
  for (const text of ['可继续编辑', 'Saved skill', 'Saved plugin', 'chosen', '保留职责']) assert(config.includes(text));
  assert.doesNotMatch(config, /<textarea[^>]*disabled|<select[^>]*disabled/);

  const paneHtml = renderToStaticMarkup(createElement(SessionPane, {
    snapshot: { ...snapshot, tasks: [task], humanReviews: [{ ...review, sessionId: designSession.id }] },
    sessionId: designSession.id, runtime: null, execute: async () => null, busy: false, error: null, onError() {},
  }));
  assert.doesNotMatch(paneHtml, /人工核对规则/);
  assert.match(paneHtml, /1 条任务等待人工核对/);
  assert.match(paneHtml, /class="session-editor"[^>]*>.*class="reference-editor-input"/);
  assert.match(paneHtml, /输入.*保存.*通过后.*执行/);
});

test('native choices show descriptions and reserve text input for questions without options', () => {
  const html = renderToStaticMarkup(createElement(NativeRequestCard, {
    request: {
      key: 'question', id: 1, method: 'item/tool/requestUserInput',
      params: {
        questions: [
          { id: 'format', question: '交付形式？', options: [{ label: '桌面程序（推荐）', description: 'Windows 上独立运行' }, { label: '网页', description: '浏览器中使用' }] },
          { id: 'notes', question: '补充要求？', options: null },
          { id: 'secret', question: '访问密钥？', isSecret: true },
        ],
      },
    },
    onRespond: async () => {},
    onError() {},
  }));
  assert.equal((html.match(/class="question-option"/g) ?? []).length, 2);
  for (const text of ['交付形式？', 'Windows 上独立运行', '浏览器中使用', '补充要求？', '提交回答', '取消回答']) assert(html.includes(text), text);
  assert.equal((html.match(/<textarea\b/g) ?? []).length, 1);
  assert.equal((html.match(/type="password"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /<datalist|checked=""/);

  const choiceOnly = renderToStaticMarkup(createElement(NativeRequestCard, {
    request: {
      key: 'question', id: 1, method: 'item/tool/requestUserInput',
      params: { questions: [{ id: 'format', question: '交付形式？', options: [{ label: '桌面程序' }, { label: '网页' }] }] },
    },
    onRespond: async () => {},
    onError() {},
  }));
  assert.equal((choiceOnly.match(/class="question-option"/g) ?? []).length, 2);
  assert.doesNotMatch(choiceOnly, /<input|<textarea|提交回答|也可以填写回答/);
});

test('session conversation places its human review question and native request after the latest assistant message', () => {
  const html = renderToStaticMarkup(createElement(SessionPane, {
    snapshot: {
      ...snapshot,
      requests: [{ key: 'latest-native', id: 1, projectId: 'p', sessionId: 'design', method: 'item/tool/requestUserInput', params: { questions: [{ id: 'continue', question: '继续吗？' }] } }],
      humanReviews: [{ ...review, kind: 'question', sessionId: 'design', content: '交付形式：\nA. 桌面程序\nB. 网页' }],
      conversation: [{
        id: 'question-summary', seq: 1, sessionId: 'design', taskId: null, nativeThreadId: null, turnId: null, itemId: null,
        direction: 'output', source: { kind: 'session', sessionId: 'design' }, text: '已提交范围确认。',
        content: { type: 'agentMessage', text: '已提交范围确认。' }, createdAt: review.createdAt,
      }],
    },
    sessionId: 'design',
    runtime: null,
    execute: async () => null,
    busy: false,
    error: null,
    onError() {},
  }));
  const summary = html.indexOf('data-entry-id="question-summary"');
  assert(summary >= 0);
  assert(html.indexOf(`data-review-id="${review.id}"`) > summary);
  assert(html.indexOf('class="native-request"') > html.indexOf(`data-review-id="${review.id}"`));
});

test('material failure evidence remains escaped and failed decisions restore exact opinion and validate 20000-char limit', () => {
  const error = '本事项 direction · 版本 2\n- <script>saved</script>\n+ <img src=x onerror=bad>';
  const actionStore = new Map([[JSON.stringify(['p', review.id]), {
    id: 'failed', state: 'failed' as const, error,
    command: { type: 'decide_review' as const, projectId: 'p', reviewId: review.id, version: review.version, bundleHash: review.bundleHash, decision: 'approved' as const, comment: '' },
  }]]);
  const escaped = renderToStaticMarkup(createElement(HumanReviews, {
    project: snapshot.project, reviews: [review], tasks: [], sessions, actionStore,
    execute: async () => null, onOpen() {}, onError() {},
  }));
  assert.match(escaped, /<pre[^>]*role="alert"/);
  assert.match(escaped, /&lt;script&gt;saved/);
  assert.doesNotMatch(escaped, /<script|<img/);

  for (const decision of ['approved', 'changes_requested'] as const) {
    for (const comment of ['  原始意见\n保留  ', `  ${'长'.repeat(19996)}\n `, `  ${'长'.repeat(19997)}\n `]) {
      const store = new Map([[JSON.stringify(['p', review.id]), {
        id: 'failed-action', state: 'failed' as const, error: 'fixture validation failure',
        command: { type: 'decide_review' as const, projectId: 'p', reviewId: review.id, version: review.version, bundleHash: review.bundleHash, decision, comment },
      }]]);
      const html = renderToStaticMarkup(createElement(HumanReviews, {
        project: snapshot.project, reviews: [review], tasks: [], sessions, actionStore: store,
        execute: async () => null, onOpen() {}, onError() {},
      }));
      assert.match(html, /role="alert"/);
      assert.match(html, /fixture validation failure/);
      assert.match(html, /<textarea/);
      assert(html.includes(comment));
      assert.doesNotMatch(html, /重试原操作|maxlength/);
      assert.match(html, /保留未决，返回/);
      if (comment.length > 20000) {
        assert.match(html, /20000/);
        assert.match(html, /aria-invalid="true"/);
        assert.match(html, /<button[^>]*disabled=""[^>]*>确认(?:提出修改|通过)/);
      } else {
        assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>确认(?:提出修改|通过)/);
      }
    }
  }
});

test('review history keeps original user/system input separate from formal decision controls', () => {
  const comment = '  原始意见\n  不覆盖';
  const entry = {
    id: 'decision-input', seq: 1, sessionId: 'design', taskId: 'continue', nativeThreadId: 'original-thread', turnId: null, itemId: null,
    direction: 'input' as const, source: { kind: 'system' as const }, text: comment,
    content: { type: 'reviewDecision', reviewId: 'review-1', version: 1, comment }, createdAt: review.createdAt,
  };
  const html = renderToStaticMarkup(createElement(ConversationFeed, {
    entries: [entry, { ...entry, id: 'direct-user', seq: 2, source: { kind: 'user' } }],
    sessions,
    onOpen() {},
  }));
  assert(html.includes(comment));
  assert.match(html, /系统续接 → 设计/);
  assert.match(html, /用户 → 设计/);
  assert.doesNotMatch(html, /确认通过|提出修改|decide_review/);
});
