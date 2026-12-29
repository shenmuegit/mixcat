import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { agentDisplayName, type AppCommand, type AppReply, type HumanReviewPolicy, type HumanReviewView, type ProjectSummary, type TaskView } from '../shared/types';
import { NodeSource, type NodeIdentityRecord } from './NodeAvatar';
import { reviewDependencies, reviewGate } from '../shared/review-gate';
import { QuestionOptions } from './NativeRequests';
import { useArrivingRecords } from './ConversationProcess';

function letteredChoices(content: unknown): { label: string }[] {
  if (typeof content !== 'string') return [];
  // shortcut: recognize explicit A/B/C lists only; richer choices use native structured questions.
  const markers = [...content.matchAll(/(?:^|[\s，,；;：:])([A-Z])(?:[.．]\s+|、\s*)/g)];
  if (markers.length < 2 || markers.some((marker, index) => marker[1] !== String.fromCharCode(65 + index))) return [];
  const options = markers.map((marker, index) => ({ label: `${marker[1]}. ${content.slice(marker.index + marker[0].length, markers[index + 1]?.index).split(/[？?\n]/)[0].replace(/[，,；;。.]?\s*(?:还是|或者|或)?\s*$/, '').trim()}` }));
  return options.every(option => option.label.length > 3) ? options : [];
}

const reviewLabels = { pending: '待人工核对', approved: '已通过', changes_requested: '已提出修改', withdrawn: '已撤回', superseded: '已被替代' };
export function pendingReviewItems(reviews: readonly HumanReviewView[], nodeId?: string) {
  const latest = new Map<string, HumanReviewView>();
  for (const review of reviews) {
    const current = latest.get(review.checkpointId);
    if (!current || current.version < review.version) latest.set(review.checkpointId, review);
  }
  return [...latest.values()].filter(review => review.status === 'pending' && (!nodeId || review.nodeId === nodeId));
}

export type ReviewAction = { id: string; command: AppCommand; state: 'sending' | 'unknown' | 'failed'; error?: string; retrying?: boolean };
export function HumanReviews({ project, policy, reviews, tasks, nodes, execute, onOpen, onError, nodeId, actionStore, answerDrafts, onAnswerChange, pendingKind }: {
  project: ProjectSummary; policy: HumanReviewPolicy; reviews: HumanReviewView[]; tasks: TaskView[]; nodes: NodeIdentityRecord[];
  execute: (command: AppCommand, actionId?: string) => Promise<AppReply | null>;
  onOpen: (nodeId: string, resource: { path?: string; url?: string }) => void; onError: (error: string) => void; nodeId?: string; actionStore?: Map<string, ReviewAction>;
  answerDrafts?: Record<string, string>; onAnswerChange?: (reviewId: string, answer: string) => void;
  pendingKind?: 'all' | 'questions' | 'reviews';
}) {
  const localActions = useRef(new Map<string, ReviewAction>());
  const actions = actionStore ?? localActions.current;
  const [, refresh] = useState(0);
  const actionKey = (key: string) => JSON.stringify([project.id, key]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function send(key: string, command: AppCommand) {
    key = actionKey(key);
    const previous = actions.get(key);
    if (previous?.state === 'sending') return;
    const action = previous && previous.state !== 'failed' ? previous : { id: crypto.randomUUID(), command, state: 'sending' as const };
    actions.set(key, { ...action, state: 'sending', ...(previous?.state === 'unknown' ? { retrying: true } : {}) });
    refresh(value => value + 1);
    let reply: AppReply | null = null;
    try { reply = await execute(action.command, action.id); }
    catch (error) { if (alive.current) onError(error instanceof Error ? error.message : String(error)); }
    let failure: string | undefined;
    if (!reply) {
      try {
        const receipt = await window.mixcat.inspect(action.id);
        if (receipt.id === action.id && (receipt.status === 'failed' || receipt.status === 'cancelled')) failure = receipt.error || '操作已失败或取消。';
      } catch { /* A missing receipt keeps the original command unresolved. */ }
    }
    actions.set(key, { ...action, state: failure ? 'failed' : 'unknown', ...(failure ? { error: failure } : {}) });
    if (alive.current) refresh(value => value + 1);
  }
  const checkpoints = [...new Set([...policy.checkpoints.map(point => point.id), ...reviews.map(review => review.checkpointId)])];
  const inboxArrivals = useArrivingRecords(reviews.filter(review => review.kind === 'question').map(review => review.id), nodeId ?? project.id, !!pendingKind);
  return <section className="human-reviews" aria-label="人工核对事项">
    {!pendingKind && tasks.filter(task => task.status === 'running' && (!nodeId || task.nodeId === nodeId)).map(task => <RunningReviewWarning key={task.id} task={task} policy={policy} reviews={reviews} />)}
    {checkpoints.map(checkpointId => {
      const versions = reviews.filter(review => review.checkpointId === checkpointId).sort((a, b) => b.version - a.version);
      const current = versions[0];
      if (!current || nodeId && !versions.some(review => review.nodeId === nodeId)) return null;
      const older = versions.slice(1).filter(review => !nodeId || review.nodeId === nodeId);
      const card = (review: HumanReviewView, latest: boolean) => <ReviewCard key={`${project.id}:${review.id}:${review.version}:${review.bundleHash}`} review={review} latest={latest} project={project} nodes={nodes} policy={policy} action={actions.get(actionKey(review.id))} onSend={command => void send(review.id, command)} onOpen={onOpen} answerDraft={answerDrafts?.[review.id]} onAnswerChange={onAnswerChange ? answer => onAnswerChange(review.id, answer) : undefined} arriving={inboxArrivals.has(review.id)} />;
      const hidden = pendingKind != null && pendingKind !== 'all' && (pendingKind === 'questions') !== (current.kind === 'question');
      return <div key={checkpointId} hidden={hidden}>
        {(!nodeId || current.nodeId === nodeId) && card(current, true)}
        {!pendingKind && older.length > 0 && <details className="review-history"><summary>版本历史 · {older.length} 个旧版本</summary>{older.map(review => card(review, false))}</details>}
      </div>;
    })}
    {!pendingKind && tasks.filter(task => task.status === 'waiting_review' && (!nodeId || task.nodeId === nodeId)).map(task => <WaitingReviewTask key={task.id} task={task} action={actions.get(actionKey(task.id))} onSend={() => void send(task.id, { type: 'cancel_review_task', projectId: project.id, taskId: task.id })} />)}
  </section>;
}

function RunningReviewWarning({ task, policy, reviews }: { task: TaskView; policy: HumanReviewPolicy; reviews: HumanReviewView[] }) {
  const state = { reviewPolicy: policy, humanReviews: reviews }, captured = [...(task.reviewDependencies ?? [])];
  const visited = new Set<string>();
  for (let index = 0; index < captured.length; index++) {
    const dependency = captured[index];
    if (!dependency.reviewId || visited.has(dependency.reviewId)) continue;
    visited.add(dependency.reviewId);
    const review = reviews.find(item => item.id === dependency.reviewId && item.version === dependency.version);
    if (review) captured.push(...review.upstreamDependencies);
  }
  const gate = reviewGate(state, task.reviewDependencies ?? []);
  const added = reviewDependencies(state, task.nodeId).filter(dependency => !reviews.some(review => review.id === dependency.reviewId && review.kind === 'question') && !captured.some(item => item.checkpointId === dependency.checkpointId));
  if (gate.state !== 'stale' && !added.length) return null;
  const ids = [...new Set([...(gate.state === 'stale' ? gate.checkpointIds : []), ...added.map(item => item.checkpointId)])];
  return <div className="inline-warning" role="status">运行中任务的核对依据已过期（{task.id}）。实际执行仍在继续；可使用现有暂停或停止控制，重新核对后再安排新任务。
    {ids.map(id => { const dependency = captured.find(item => item.checkpointId === id), point = policy.checkpoints.find(item => item.id === id); return <p key={id}>{point?.name ?? id}：{dependency ? `已捕获版本 ${dependency.version ?? '未提交'}，规则修订 ${dependency.checkpointRevision}` : '新增适用核对规则，任务尚未捕获'}；{point ? `当前规则修订 ${point.revision}` : '规则已移除'}。</p>; })}
  </div>;
}

const confirmingResult = '正在确认结果…';

function ActionStatus({ action, onRetry, inlineConfirmation = false }: {
  action: ReviewAction; onRetry: () => void; inlineConfirmation?: boolean;
}) {
  const sending = action.state === 'sending';
  if (sending && !inlineConfirmation) return <p className="review-action-status" role="status">{confirmingResult}</p>;
  if (sending && !action.retrying) return null;
  return <div className="inline-warning" role="status">
    {sending ? confirmingResult : '结果尚未确认。重试将查询或提交同一决定，不会自动通过。'}
    <button type="button" className="text-button review-retry-action" aria-disabled={sending || undefined}
      tabIndex={sending ? -1 : undefined} onClick={() => { if (!sending) onRetry(); }}>重试原操作</button>
  </div>;
}
function ReviewCard({ review, latest, project, nodes, policy, action, onSend, onOpen, answerDraft, onAnswerChange, arriving }: {
  review: HumanReviewView; latest: boolean; project: ProjectSummary; nodes: NodeIdentityRecord[]; policy: HumanReviewPolicy; action?: ReviewAction;
  onSend: (command: AppCommand) => void; onOpen: (nodeId: string, resource: { path?: string; url?: string }) => void;
  answerDraft?: string; onAnswerChange?: (answer: string) => void; arriving: boolean;
}) {
  const [choice, setChoice] = useState<'approved' | 'changes_requested' | 'withdraw' | null>(() => action?.state === 'failed' && action.command.type === 'decide_review' ? action.command.decision : null);
  const [localComment, setLocalComment] = useState(() => action?.command.type === 'decide_review' ? action.command.comment : '');
  const comment = answerDraft ?? localComment;
  const setComment = onAnswerChange ?? setLocalComment;
  const question = review.kind === 'question', answer = comment;
  const options = question ? letteredChoices(review.content) : [];
  const submitAnswer = (comment: string) => submit({ type: 'decide_review', projectId: project.id, reviewId: review.id, version: review.version, bundleHash: review.bundleHash, decision: 'approved', comment });
  const commentError = comment.length > 20000 ? `意见不能超过 20000 个字符（当前 ${comment.length} 个），请修改后再提交。` : null;
  const commentErrorId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const pending = latest && review.status === 'pending';
  const resolved = action && (review.decision?.commandId === action.id || action.command.type === 'withdraw_review' && review.status === 'withdrawn');
  const awaiting = action && action.state !== 'failed' && !resolved ? action : undefined;
  const submittedAnswer = awaiting?.command.type === 'decide_review' ? awaiting.command.comment : undefined;
  const inlineConfirmation = awaiting?.state === 'sending' && !awaiting.retrying;
  const card = useRef<HTMLElement>(null);
  const submittedFrom = useRef<HTMLElement | null>(null);
  function submit(command: AppCommand) {
    const active = document.activeElement;
    submittedFrom.current = active instanceof HTMLElement && card.current?.contains(active) ? active : null;
    onSend(command);
  }
  useLayoutEffect(() => {
    const container = card.current, source = submittedFrom.current;
    if (!source || !container || !action) return;
    const active = document.activeElement;
    if (resolved) {
      submittedFrom.current = null;
      return;
    }
    if (question && (action.state === 'sending' || action.state === 'failed') && active === source) {
      source.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    if (action.state === 'sending') return;
    submittedFrom.current = null;
    if (active && active !== document.body && active !== container.closest('dialog')) return;
    const command = action.command;
    const failedAnswer = question && action.state === 'failed' && command.type === 'decide_review';
    const answerOption = failedAnswer
      ? [...container.querySelectorAll<HTMLButtonElement>('.question-option')].find(option => option.querySelector('strong')?.textContent === command.comment) : undefined;
    const target = answerOption ?? container.querySelector<HTMLElement>(failedAnswer
      ? '.question-answer button[type=submit]:not(:disabled)' : '.review-retry-action, textarea, .review-confirm .primary');
    target?.focus();
  }, [action, question, resolved]);
  const time = new Date(review.createdAt);
  return <article ref={card} className="review-card" data-review-id={review.id} data-pending-question={question && pending || undefined} data-arriving={arriving || undefined} aria-label={`${review.title} · 版本 ${review.version}`}>
    <div className="feed-meta"><strong>{question ? `${agentDisplayName(project.mode)} 向你提问` : `${policy.checkpoints.find(point => point.id === review.checkpointId)?.name ?? review.checkpointId} · 版本 ${review.version}`}</strong><span>{question && review.status === 'approved' ? '已回答' : question && review.status === 'pending' ? '待回答' : reviewLabels[review.status]}</span></div>
    <h3 tabIndex={-1}>{review.title}</h3>
    <div className="review-source field-note"><span className="feed-visually-hidden">来源 </span><NodeSource nodes={nodes} nodeId={review.nodeId} fallback="节点" />
      {Number.isFinite(time.getTime()) && <time dateTime={review.createdAt} title={review.createdAt}>{time.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}</time>}
    </div>
    <pre className="review-body">{typeof review.content === 'string' ? review.content : JSON.stringify(review.content, null, 2)}</pre>
    {!!review.itemMaterials?.length && <section className="review-materials"><strong>关联工作项（提交时版本）</strong>{review.itemMaterials.map(item => <details key={`${item.id}:${item.commentId ?? "body"}`}><summary>{item.title}{item.commentId ? ` · 评论 · ${item.createdAt}` : ` · 版本 ${item.revision}`}</summary>{item.commentId && <small>评论 {item.commentId} · {item.author?.kind === "user" ? "我" : item.author?.nodeId ?? "节点"}</small>}<pre className="review-body">{item.body}</pre>{item.acceptance && <><strong>验收说明</strong><pre className="review-body">{item.acceptance}</pre></>}</details>)}{review.materialsCurrent === false && <p className="inline-error">关联工作项的材料已更新，需要提交新版本。</p>}</section>}
    {!!review.attachments.length && <div className="review-materials"><strong>固定材料</strong>{review.attachments.map(attachment => <div key={attachment.artifact_id}><button type="button" className="text-button" onClick={() => onOpen(review.nodeId, { path: `${project.root.replace(/[\\/]+$/, '')}/${attachment.relativePath}` })}>打开附件：{attachment.name}</button><small>SHA256 {attachment.sha256} · {attachment.size} 字节</small></div>)}</div>}
    {!question && <details><summary>来源、包哈希与上游依据</summary><dl className="review-evidence"><dt>bundleHash</dt><dd>{review.bundleHash}</dd><dt>提交来源</dt><dd>节点 {review.nodeId} · 任务 {review.taskId} · Thread {review.threadId} · Turn {review.turnId} · Call {review.callId} · 请求 {review.requestId}</dd><dt>源文件</dt><dd>{review.sourceFiles.length ? review.sourceFiles.map(file => <p key={file.path}>{file.path} · SHA256 {file.sha256} · {file.size} 字节</p>) : '无源文件引用'}</dd><dt>上游依据</dt><dd>{review.upstreamDependencies.length ? review.upstreamDependencies.map(dependency => <p key={dependency.checkpointId}>{policy.checkpoints.find(point => point.id === dependency.checkpointId)?.name ?? dependency.checkpointId} · 修订 {dependency.checkpointRevision} · {dependency.reviewId === null ? '等待首次提交' : `${dependency.reviewId} · 版本 ${dependency.version}`}</p>) : '无上游核对'}</dd></dl></details>}
    {review.decision && <div className="review-decision"><strong>{question ? '你的回答' : `用户决定：${reviewLabels[review.decision.decision]}`}</strong><time>{review.decision.createdAt}</time><pre className="review-body">{review.decision.comment}</pre>{!question && <small>决定 {review.decision.commandId} · 续接任务 {review.decision.continuationTaskId}</small>}</div>}
    {review.supersededBy && <p className="field-note">替代事项：{review.supersededBy}。旧版本决定保留，不适用于新版本。</p>}
    {action?.state === 'failed' && !resolved && <pre className="inline-error review-failure review-body" role="alert">{action.error}{'\n'}{question && options.length ? '点击选项可重新发送。' : '可修正问题后重新提交，或返回并撤回未决事项。'}</pre>}
    {pending && question && (options.length ? <QuestionOptions options={options} answer={submittedAnswer} disabled={!!awaiting}
      selectedStatus={inlineConfirmation ? confirmingResult : undefined} onSelect={submitAnswer} /> : <form className="form-stack question-answer" onSubmit={event => {
      event.preventDefault();
      if (!awaiting && answer.trim() && answer.length <= 20000) submitAnswer(answer);
    }}><label>你的回答<textarea className="response-textarea" required aria-label="你的回答" aria-invalid={answer.length > 20000 || undefined}
      aria-describedby={answer.length > 20000 ? commentErrorId : undefined} value={answer} onChange={event => setComment(event.target.value)} rows={3}
      readOnly={!!awaiting} tabIndex={awaiting ? -1 : undefined} /></label>
      {answer.length > 20000 && <p id={commentErrorId} className="inline-error" role="alert">回答不能超过 20000 个字符。</p>}
      <p className="field-note">提交后将回到提问节点的原会话；节点暂停时，回答会排队等待启用。</p>
      <div className="review-actions">
        {inlineConfirmation && <span className="review-action-status" role="status">{confirmingResult}</span>}
        <button type="submit" className="button primary" disabled={!answer.trim() || answer.length > 20000}
          aria-disabled={!!awaiting || undefined} tabIndex={awaiting ? -1 : undefined}>提交回答</button>
      </div></form>)}
    {awaiting ? <ActionStatus action={awaiting} inlineConfirmation={question} onRetry={() => submit(awaiting.command)} /> : pending && !question && <>
      {!choice ? <div className="review-actions"><button type="button" ref={button} className="button primary" onClick={() => setChoice('approved')}>通过</button><button type="button" className="button secondary" onClick={() => setChoice('changes_requested')}>提出修改</button><button type="button" className="text-button" onClick={() => setChoice('withdraw')}>撤回未决事项</button></div> : <form className="form-stack review-confirm" onSubmit={event => {
        event.preventDefault();
        if (choice !== 'withdraw' && (commentError || choice === 'changes_requested' && !comment.trim())) return;
        const identity = { projectId: project.id, reviewId: review.id, version: review.version, bundleHash: review.bundleHash };
        submit(choice === 'withdraw' ? { type: 'withdraw_review', ...identity } : { type: 'decide_review', ...identity, decision: choice, comment });
      }}>
        <p>确认{choice === 'approved' ? '通过' : choice === 'withdraw' ? '撤回' : '提出修改'}版本 {review.version}？仅对当前固定包生效。</p>
        {choice !== 'withdraw' && <><label>原始用户意见{choice === 'changes_requested' ? '（必填）' : '（可选）'}<textarea className="response-textarea" autoFocus aria-label="原始用户意见" aria-invalid={!!commentError} aria-describedby={commentError ? commentErrorId : undefined} required={choice === 'changes_requested'} value={comment} onChange={event => setComment(event.target.value)} rows={3} /></label>{commentError && <p id={commentErrorId} className="inline-error" role="alert">{commentError}</p>}</>}
        <div className="review-actions"><button type="button" className="button secondary" onClick={() => { setChoice(null); requestAnimationFrame(() => button.current?.focus()); }}>保留未决，返回</button><button autoFocus={choice === 'withdraw'} className="button primary" disabled={choice !== 'withdraw' && (!!commentError || choice === 'changes_requested' && !comment.trim())}>确认{choice === 'approved' ? '通过' : choice === 'withdraw' ? '撤回' : '提出修改'}版本 {review.version}</button></div>
      </form>}
    </>}
  </article>;
}
function WaitingReviewTask({ task, action, onSend }: { task: TaskView; action?: ReviewAction; onSend: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return <div className="review-wait"><p>等待任务 {task.id}</p><pre className="review-body">{task.instruction}</pre>{action?.state === 'failed' && <p className="inline-error" role="alert">{action.error}</p>}{action && action.state !== 'failed' ? <ActionStatus action={action} onRetry={onSend} /> : confirm ? <div className="review-actions"><button type="button" className="button secondary" onClick={() => setConfirm(false)}>保留等待任务</button><button type="button" className="button secondary" onClick={onSend}>确认取消等待任务</button></div> : <button type="button" className="text-button" onClick={() => setConfirm(true)}>取消等待任务</button>}</div>;
}
