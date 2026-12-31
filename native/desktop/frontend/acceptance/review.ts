import type {
  AppReply, AppSnapshot, AppUpdate, CommandEnvelope, CommandReceipt, DesktopApi,
  HumanReviewView, PendingNativeRequest, ProjectSnapshot,
} from '../../../../src/shared/types.js';
import { createWorkbenchFixtureApi } from '../workbench-fixture.js';

const projectId = 'rust-workbench';
const sessionId = 'conversation';
const issueId = 'issue-1';
const timestamp = '2026-12-13T00:00:00.000Z';

function material(id: string, overrides: Partial<HumanReviewView> = {}): HumanReviewView {
  return {
    id, projectId, reviewKey: id, version: 1, requestId: `request-${id}`,
    sessionId, taskId: 'review-source', nativeThreadId: 'review-thread', turnId: 'review-turn', callId: `call-${id}`,
    title: '核对交付方案', content: '<img src=x onerror="window.reviewInjected=true">\n固定材料正文',
    attachments: [], sourceFiles: [], bundleHash: `bundle-${id}-1`,
    status: 'pending', createdAt: timestamp, decision: null, supersededBy: null, ...overrides,
  };
}

function question(key: string, questions: unknown[], owner = sessionId): PendingNativeRequest {
  return { key, id: key, projectId, sessionId: owner, method: 'item/tool/requestUserInput', params: { questions }, receivedAt: timestamp };
}

function reviewData(selected: ProjectSnapshot): ProjectSnapshot {
  return {
    ...selected,
    sessions: [
      ...selected.sessions,
      {
        ...selected.sessions[0],
        id: 'review-other',
        kind: 'issue',
        primaryIssueId: issueId,
        name: 'I-1 验证 Issue 执行工作区',
        status: 'blocked',
      },
    ],
    humanReviews: [
      material('material-1'),
      material('saved-question', { kind: 'question', title: '确认交付范围', content: '请选择 A. Windows 桌面程序，或 B. 界面设计稿，或 C. 浏览器网页？' }),
      material('free-question', { kind: 'question', title: '补充交付要求', content: '请补充需要的功能。' }),
      material('other-material', { sessionId: 'review-other', title: '另一个会话的材料' }),
    ],
    requests: [
      question('native-choice', [{ id: 'format', question: '需要桌面程序还是网页？', options: [{ label: '桌面程序', description: 'Windows 客户端' }, { label: '网页', description: '浏览器页面' }] }]),
      question('native-mixed', [{ id: 'format', question: '交付形式？', options: [{ label: '桌面' }, { label: '网页' }] }, { id: 'notes', question: '还需要补充什么？', options: [] }]),
      question('native-cancel', [{ id: 'cancel', question: '可以取消这次回答。', options: [] }]),
      { key: 'approval', id: 'approval', projectId, sessionId: 'review-other', method: 'item/commandExecution/requestApproval', params: { command: 'controlled fixture; never executed' } },
    ],
    tasks: [{ id: 'waiting-review', sessionId, instruction: '等待交付方向核对', status: 'waiting_review', turnId: null, nativeThreadId: null, attempt: 0, input: null, result: null, error: null, createdAt: timestamp, finishedAt: null, blockedByReviewIds: ['material-1'] }],
  };
}

interface ReviewFixture {
  readonly commands: CommandEnvelope[];
  snapshot(): AppSnapshot;
  publish(change: Partial<ProjectSnapshot>, delta?: boolean): void;
  loseDecision: boolean;
  rejectDecision: boolean;
  hold: boolean;
  release(): void;
}
let activeFixture: ReviewFixture | undefined;
let reviewStage = 'initializing';

/** The real App consumes this through the same command/inspect/subscribe contract as the engine. */
export function createReviewFixtureApi(): DesktopApi {
  const base = createWorkbenchFixtureApi();
  const listeners = new Set<(update: AppUpdate) => void>();
  const receipts = new Map<string, CommandReceipt>();
  const commands: CommandEnvelope[] = [];
  let current: AppSnapshot = { generation: 1, revision: 0, projects: [], selected: null, runtime: null };
  let initialized = false, revision = 0;
  const snapshot = () => structuredClone({ ...current, generation: 1, revision });
  const fixture: ReviewFixture = {
    commands, snapshot, loseDecision: false, rejectDecision: false, hold: false, release() {},
    publish(change, delta = false) {
      if (!current.selected) throw Error('请先打开受控核对项目。');
      current.selected = { ...current.selected, ...structuredClone(change) };
      const baseRevision = revision++;
      const state = snapshot();
      const { conversation: _conversation, ...deltaSelected } = state.selected!;
      const update: AppUpdate = delta
        ? { kind: 'delta', generation: 1, revision, baseRevision, projectId, projects: state.projects, runtime: state.runtime, selected: deltaSelected, entries: [] }
        : { kind: 'full', snapshot: state };
      for (const listener of listeners) listener(structuredClone(update));
    },
  };
  activeFixture = fixture;
  return {
    ...base,
    async command(envelope) {
      commands.push(structuredClone(envelope));
      const stored = receipts.get(envelope.id);
      if (stored?.status === 'succeeded') return structuredClone(stored.result!);
      const command = envelope.command;
      if (command.type === 'respond_native' || command.type === 'cancel_review_task') {
        if (command.projectId !== projectId || !current.selected) throw Error('受控项目不存在。');
        if (command.type === 'respond_native') {
          if (!current.selected.requests?.some(request => request.key === command.requestKey)) throw Error('原生请求不存在。');
          fixture.publish({ requests: current.selected.requests.filter(request => request.key !== command.requestKey) });
        } else {
          if (!current.selected.tasks.some(task => task.id === command.taskId && task.status === 'waiting_review')) throw Error('等待核对任务不存在。');
          fixture.publish({ tasks: current.selected.tasks.map(task => task.id === command.taskId ? { ...task, status: 'cancelled' as const } : task) });
        }
        const reply: AppReply = { snapshot: snapshot() };
        receipts.set(envelope.id, { id: envelope.id, status: 'succeeded', result: structuredClone(reply) });
        return reply;
      }
      if (command.type === 'decide_review' || command.type === 'withdraw_review') {
        if (fixture.loseDecision) { fixture.loseDecision = false; throw Error('受控响应在投递前丢失。'); }
        if (fixture.rejectDecision) {
          fixture.rejectDecision = false;
          const error = '受控材料校验失败，请修正后重试。';
          receipts.set(envelope.id, { id: envelope.id, status: 'failed', error });
          throw Error(error);
        }
        const review = current.selected?.humanReviews?.find(item => item.id === command.reviewId);
        if (!review || command.projectId !== projectId || review.version !== command.version || review.bundleHash !== command.bundleHash || review.status !== 'pending')
          throw Error('核对版本与固定材料不匹配。');
        if (fixture.hold) await new Promise<void>(resolve => { fixture.release = () => { fixture.hold = false; resolve(); }; });
        review.status = command.type === 'withdraw_review' ? 'withdrawn' : command.decision;
        if (command.type === 'decide_review') review.decision = {
          commandId: envelope.id, reviewId: review.id, version: review.version, bundleHash: review.bundleHash,
          decision: command.decision, comment: command.comment, createdAt: timestamp, continuationTaskId: `continuation-${envelope.id}`,
        };
        fixture.publish({ humanReviews: current.selected!.humanReviews });
        const reply: AppReply = { snapshot: snapshot() };
        receipts.set(envelope.id, { id: envelope.id, status: 'succeeded', result: structuredClone(reply) });
        return reply;
      }
      const reply = await base.command(envelope);
      current = { ...reply.snapshot, selected: initialized ? current.selected : reply.snapshot.selected };
      if (!initialized && current.selected) {
        current.selected = reviewData(current.selected);
        initialized = true;
      }
      return { ...reply, snapshot: snapshot() };
    },
    async inspect(id) { return structuredClone(receipts.get(id) ?? await base.inspect(id)); },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

function check(value: unknown, description: string): asserts value {
  if (!value) throw Error(`人工核对验收失败：${description}`);
}

async function waitFor<T>(read: () => T | false | null | undefined, description: string): Promise<T> {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const result = read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const diagnostic = typeof document === 'undefined' ? undefined : {
    stage: reviewStage,
    commands: activeFixture?.commands.filter(item => ['decide_review', 'withdraw_review', 'respond_native', 'cancel_review_task'].includes(item.command.type)).map(item => ({ id: item.id, ...item.command })),
    active: document.activeElement instanceof HTMLElement ? { tag: document.activeElement.tagName, text: document.activeElement.textContent?.slice(0, 100), label: document.activeElement.getAttribute('aria-label') } : null,
    dialog: document.querySelector('dialog[open]')?.textContent?.slice(-1800),
    cards: [...document.querySelectorAll<HTMLElement>('dialog[open] [data-review-id]')].map(card => ({
      id: card.dataset.reviewId, visible: !!card.getClientRects().length,
      status: card.querySelector('.review-action-status, .inline-warning, .review-failure')?.textContent?.slice(0, 180),
      buttons: [...card.querySelectorAll<HTMLButtonElement>('button')].map(button => ({ text: button.textContent?.trim(), disabled: button.disabled, ariaDisabled: button.getAttribute('aria-disabled') })),
    })),
  };
  throw Error(`人工核对验收超时：${description}; view=${JSON.stringify(diagnostic)}`);
}

function visible<T extends HTMLElement>(selector: string): T | undefined {
  return [...document.querySelectorAll<T>(selector)].find(element => !!element.getClientRects().length);
}

async function click(selector: string, text?: string, repeat = 1) {
  const button = await waitFor(() => [...document.querySelectorAll<HTMLButtonElement>(selector)]
    .find(element => element.getClientRects().length && !element.disabled && (!text || element.textContent?.trim().startsWith(text))), text ?? selector);
  button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  button.focus();
  for (let index = 0; index < repeat; index++) button.click();
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  return button;
}

async function fill(selector: string, value: string) {
  const input = await waitFor(() => visible<HTMLTextAreaElement>(selector), selector);
  input.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
  await waitFor(() => input.value === value, '原始用户输入');
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  return input;
}

/** Executes the historical review/question journeys in the real, trusted React workbench. */
export async function verifyReview() {
  reviewStage = 'dialog-and-filters';
  const fixture = activeFixture;
  check(fixture, '受控核对 DesktopApi 已安装');
  const record = (id: string) => fixture.snapshot().selected?.humanReviews?.find(review => review.id === id);
  const actions = (type: string) => fixture.commands.filter(envelope => envelope.command.type === type);
  const marker = '.session-pane .node-review-marker';
  const sidebarSession = (id: string) => `#workspace-sidebar-content .project-chat-list button[data-sidebar-session-id="${id}"]`;
  const sidebarIssue = (id: string) => `#workspace-sidebar-content .project-issue-tree button[data-sidebar-issue-id="${id}"]`;
  const inbox = 'dialog[open] .review-inbox-body';
  const card = (id: string) => `${inbox} [data-review-id="${id}"]`;
  const request = (key: string) => `${inbox} [data-native-request-key="${key}"]`;
  const open = async () => {
    await click(marker);
    await waitFor(() => visible('dialog[open] .review-inbox'), '实际核对弹窗');
  };
  const close = async () => {
    await click('dialog[open] button[aria-label="关闭弹窗"]');
    await waitFor(() => !visible('dialog[open]'), '关闭核对弹窗');
  };
  await waitFor(() => visible(marker), '会话待核对标记');
  await waitFor(
    () => visible(`${sidebarSession(sessionId)} .sidebar-attention-flag`)
      && visible(`${sidebarIssue(issueId)} .sidebar-attention-flag`),
    'B1 侧边栏临时会话与 Issue 任务树待处理标记',
  );
  await open();
  check(!document.querySelector('dialog[open]')!.textContent!.includes('另一个会话的材料'), '弹窗按来源会话隔离');
  check(!document.querySelector('dialog[open]')!.textContent!.includes('Codex 请求批准'), '原生审批不混入问题列表');
  check(actions('decide_review').length === 0 && actions('respond_native').length === 0, '打开事项不自动回答');
  check(document.querySelector(`${card('material-1')} .review-body`)?.textContent === record('material-1')!.content, '固定正文按原文显示');
  check(!document.querySelector(`${card('material-1')} .review-body img`), '正文中的 HTML 作为文本显示');
  await click('dialog[open] .review-inbox-filters button', '待核对');
  await waitFor(() => !visible(`${request('native-choice')} .question-option`) && visible(card('material-1')), '只显示待核对材料');
  const filter = await click('dialog[open] .review-inbox-filters button', '待回答');
  await waitFor(() => !visible(card('material-1')) && visible(`${request('native-choice')} .question-option`), '只显示待回答问题');
  filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await waitFor(() => document.activeElement?.getAttribute('aria-label') === '待核对 1', '键盘切换筛选并保持焦点');
  await click('dialog[open] .review-inbox-filters button', '全部');

  const rawOpinion = '  原始用户意见\n保持空格与换行  ';
  reviewStage = 'raw-opinion-and-limit';
  await click(`${card('material-1')} .review-actions button`, '提出修改');
  await fill(`${card('material-1')} textarea`, rawOpinion);
  reviewStage = 'lost-decision';
  await click(`${card('material-1')} .review-confirm button`, '保留未决');
  check(actions('decide_review').length === 0, '取消确认不发送材料决定');
  await click(`${card('material-1')} .review-actions button`, '提出修改');
  check(visible<HTMLTextAreaElement>(`${card('material-1')} textarea`)?.value === rawOpinion, '返回后保留原始意见');
  await fill(`${card('material-1')} textarea`, '长'.repeat(20_001));
  await waitFor(() => visible<HTMLButtonElement>(`${card('material-1')} .review-confirm .primary`)?.disabled, '超长意见阻止提交');
  check(actions('decide_review').length === 0, '超长意见不产生决定');
  await fill(`${card('material-1')} textarea`, rawOpinion);
  fixture.loseDecision = true;
  await click(`${card('material-1')} .review-confirm .primary`);
  await waitFor(() => visible(`${card('material-1')} .review-retry-action`), '丢失回包后显式重试');
  const firstDecision = actions('decide_review').at(-1)!;
  reviewStage = 'reopen-unknown-decision';
  await close();
  await open();
  fixture.hold = true;
  reviewStage = 'retry-held-decision';
  // A second activation in the same turn models the original double click.
  // For a material, ActionStatus then removes the retry control while sending.
  await click(`${card('material-1')} .review-retry-action`, undefined, 2);
  try {
    await waitFor(() => actions('decide_review').length === 2, '原操作重试已发送');
    await waitFor(() => visible(`${card('material-1')} .review-action-status`)?.textContent?.includes('正在确认结果')
      && !visible(`${card('material-1')} .review-retry-action`), '等待回包时隐藏重复提交控件');
    check(actions('decide_review').length === 2, '等待回包时抑制重复点击');
  } finally { fixture.release(); }
  await waitFor(() => record('material-1')?.status === 'changes_requested', '修改意见成功回读');
  const retried = actions('decide_review').at(-1)!;
  check(firstDecision.id === retried.id, '重试复用相同决定 ID');
  check(JSON.stringify(firstDecision.command) === JSON.stringify(retried.command), '重试复用完整决定与版本');
  check(record('material-1')?.decision?.comment === rawOpinion, '回读意见保留原始字符');

  reviewStage = 'saved-questions';
  await click(`${card('saved-question')} .question-option`, 'B. 界面设计稿');
  await waitFor(() => record('saved-question')?.decision?.comment === 'B. 界面设计稿', '字母选项按原文回读');
  const rawAnswer = '  加法和减法\n保留原始回答  ';
  await fill(`${card('free-question')} textarea`, rawAnswer);
  await close();
  await waitFor(() => visible<HTMLTextAreaElement>('.session-pane [data-review-id="free-question"] textarea')?.value === rawAnswer, '弹窗与会话共享回答草稿');
  await open();
  await click(`${card('free-question')} .question-answer .primary`, '提交回答');
  await waitFor(() => record('free-question')?.decision?.comment === rawAnswer, '自由回答按原文回读');

  const beforeMixed = actions('respond_native').length;
  reviewStage = 'native-answers-and-cancel';
  await click(`${request('native-mixed')} .question-option`, '桌面');
  check(actions('respond_native').length === beforeMixed, '多问题等待剩余答案');
  const mixedAnswer = '  补充回滚步骤\n并保留空格  ';
  await fill(`${request('native-mixed')} textarea`, mixedAnswer);
  await click(`${request('native-mixed')} button[type="submit"]`, '提交回答');
  await waitFor(() => !fixture.snapshot().selected?.requests?.some(item => item.key === 'native-mixed'), '多问题提交并移除请求');
  const mixed = actions('respond_native').at(-1)!.command;
  check(mixed.type === 'respond_native' && JSON.stringify(mixed.result) === JSON.stringify({ answers: { format: { answers: ['桌面'] }, notes: { answers: [mixedAnswer] } } }), '结构化 answers 保留全部原始回答');
  await click(`${request('native-choice')} .question-option`, '桌面程序');
  await waitFor(() => !fixture.snapshot().selected?.requests?.some(item => item.key === 'native-choice'), '原生选项请求完成');
  const chosen = actions('respond_native').at(-1)!.command;
  check(chosen.type === 'respond_native' && JSON.stringify(chosen.result) === JSON.stringify({ answers: { format: { answers: ['桌面程序'] } } }), '原生选择提交正确信号');
  await click(`${request('native-cancel')} button`, '取消回答');
  await waitFor(() => !fixture.snapshot().selected?.requests?.some(item => item.key === 'native-cancel'), '原生问题取消');
  const cancelledAnswer = actions('respond_native').at(-1)!.command;
  check(cancelledAnswer.type === 'respond_native' && JSON.stringify(cancelledAnswer.result) === '{"answers":{}}', '取消回答提交空 answers');
  check(fixture.snapshot().selected?.requests?.some(item => item.key === 'approval'), '回答问题不会替用户批准操作');

  const version1 = material('versioned-1', { reviewKey: 'versioned', title: '等待更新的材料' });
  reviewStage = 'full-delta-version-confirmation';
  fixture.publish({ humanReviews: [...fixture.snapshot().selected!.humanReviews!, version1] });
  await click(`${card('versioned-1')} .review-actions button`, '通过');
  await waitFor(() => visible(`${card('versioned-1')} .review-confirm`), '旧版确认表单');
  const oldReviews = fixture.snapshot().selected!.humanReviews!.map(item => item.id === version1.id ? { ...item, status: 'superseded' as const, supersededBy: 'versioned-2' } : item);
  const version2 = material('versioned-2', { reviewKey: 'versioned', version: 2, bundleHash: 'bundle-versioned-2', title: '更新后的固定材料' });
  fixture.publish({ humanReviews: [...oldReviews, version2] }, true);
  await waitFor(() => !visible(card('versioned-1')) && visible(card('versioned-2')), 'delta 更新替换旧版确认');
  await click(`${card('versioned-2')} .review-actions button`, '通过');
  await click(`${card('versioned-2')} .review-confirm .primary`, '确认通过版本 2');
  await waitFor(() => record('versioned-2')?.status === 'approved', '新版通过回读');
  check(record('versioned-1')?.decision === null, '旧版确认没有决定新版');
  const approved = actions('decide_review').at(-1)!.command;
  check(approved.type === 'decide_review' && approved.version === 2 && approved.bundleHash === 'bundle-versioned-2', '通过决定绑定新版固定包');

  fixture.publish({ humanReviews: [...fixture.snapshot().selected!.humanReviews!, material('withdraw-material')] });
  reviewStage = 'withdrawal';
  await click(`${card('withdraw-material')} .review-actions button`, '撤回未决事项');
  const beforeWithdraw = actions('withdraw_review').length;
  await click(`${card('withdraw-material')} .review-confirm button`, '保留未决');
  check(actions('withdraw_review').length === beforeWithdraw, '取消撤回保留未决事项');
  await click(`${card('withdraw-material')} .review-actions button`, '撤回未决事项');
  await click(`${card('withdraw-material')} .review-confirm .primary`, '确认撤回版本 1');
  await waitFor(() => record('withdraw-material')?.status === 'withdrawn', '撤回事项回读');

  fixture.publish({ humanReviews: [...fixture.snapshot().selected!.humanReviews!, material('failed-material')] });
  reviewStage = 'terminal-failure-correction';
  await click(`${card('failed-material')} .review-actions button`, '提出修改');
  await fill(`${card('failed-material')} textarea`, rawOpinion);
  fixture.rejectDecision = true;
  await click(`${card('failed-material')} .review-confirm .primary`);
  await waitFor(() => visible(`${card('failed-material')} .review-failure`), '明确失败回执恢复编辑');
  const failedId = actions('decide_review').at(-1)!.id;
  await close();
  await open();
  check(visible<HTMLTextAreaElement>(`${card('failed-material')} textarea`)?.value === rawOpinion, '失败后重开仍保留原始意见');
  await fill(`${card('failed-material')} textarea`, rawOpinion + '补充修正');
  await click(`${card('failed-material')} .review-confirm .primary`);
  await waitFor(() => record('failed-material')?.status === 'changes_requested', '修正后明确重新提交');
  check(actions('decide_review').at(-1)!.id !== failedId, '明确失败后的修正使用新决定 ID');
  await close();

  reviewStage = 'task-cancel-and-focus';
  await click('.session-pane .review-wait button', '取消等待任务');
  check(actions('cancel_review_task').length === 0, '取消等待任务要求确认');
  await click('.session-pane .review-wait button', '保留等待任务');
  check(actions('cancel_review_task').length === 0, '保留等待不产生取消命令');
  await click('.session-pane .review-wait button', '取消等待任务');
  await click('.session-pane .review-wait button', '确认取消等待任务');
  await waitFor(() => fixture.snapshot().selected?.tasks[0].status === 'cancelled', '等待任务取消回读');
  await click(sidebarIssue(issueId));
  await waitFor(
    () => document.querySelector('.project-workspace[data-view="issue-session"]')
      && document.querySelector(sidebarIssue(issueId))?.getAttribute('aria-current') === 'page'
      && visible('.issue-session-topbar'),
    '切换到 Issue 专属执行工作区',
  );
  await open();
  check(visible(card('other-material')) && !visible(card('material-1')), 'Issue 专属会话只显示自己的材料');
  await close();
  await waitFor(() => document.activeElement?.matches(marker), '关闭弹窗返回来源标记焦点');
  return {
    sessionScope: true, issueSessionScope: true, dialog: true, filterKeyboard: true, literalMaterial: true,
    rawOpinion: true, opinionLimit: true, exactRetry: true, duplicateSuppressed: true, terminalFailureCorrection: true,
    savedChoice: true, sharedAnswerDraft: true,
    typedNativeAnswers: true, nativeCancel: true, fullAndDelta: true, versionConfirmation: true,
    approval: true, withdrawal: true, taskCancellation: true, focusReturn: true,
    commands: fixture.commands.filter(envelope => ['decide_review', 'withdraw_review', 'respond_native', 'cancel_review_task'].includes(envelope.command.type)),
  };
}
