import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { classifyNativeRequest } from '../shared/native-requests';
import type { ConversationEntry, HumanReviewView, PendingNativeRequest, ProjectSummary, TaskView } from '../shared/types';
import { ConversationFeed } from './Conversation';
import { useArrivingRecords } from './ConversationProcess';
import { Dialog } from './Dialog';
import type { Execute } from './execute-command';
import { HumanReviews, pendingReviewItems, type ReviewAction } from './HumanReviews';
import { ImportantNotices, type ReviewNotice } from './ImportantNotices';
import type { NativeQuestionFeedback } from './NativeRequests';
import { SessionSource, type SessionIdentityRecord } from './NodeAvatar';
import { ReviewCount } from './ReviewCount';

const reviewFilters = [['all', '全部'], ['questions', '待回答'], ['reviews', '待核对']] as const;
export type ReviewFilter = (typeof reviewFilters)[number][0];
type ReviewPosition = Pick<ReviewNotice, 'id' | 'source'> & { offset: number };
const reviewResultRows = '[data-native-request-key], [data-review-id]';

export function focusChoice(event: KeyboardEvent<HTMLButtonElement>, index: number, count: number) {
  const destinations: Record<string, number> = { ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 };
  const target = destinations[event.key];
  if (target === undefined || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  event.currentTarget.parentElement?.querySelectorAll('button')[target]?.focus();
  return target;
}

function reviewResultSelector({ id, source }: Pick<ReviewNotice, 'id' | 'source'>) {
  const attribute = source === 'request' ? 'data-native-request-key' : 'data-review-id';
  return `[${attribute}="${CSS.escape(id)}"]`;
}

function visibleReviewPositions(viewport: HTMLElement, readingRow: HTMLElement | null) {
  const top = viewport.getBoundingClientRect().top + viewport.clientTop, bottom = top + viewport.clientHeight;
  const positions: ReviewPosition[] = [];
  for (const row of viewport.querySelectorAll<HTMLElement>(reviewResultRows)) {
    const bounds = row.getBoundingClientRect();
    if (!bounds.height || bounds.top >= bottom || bounds.bottom <= top) continue;
    const requestKey = row.dataset.nativeRequestKey, id = requestKey ?? row.dataset.reviewId;
    if (id === undefined) continue;
    const position: ReviewPosition = { id, source: requestKey === undefined ? 'review' : 'request', offset: bounds.top - top };
    if (row === readingRow) positions.unshift(position);
    else positions.push(position);
  }
  return positions;
}

function tabIntoVisibleReviewResult(viewport: HTMLElement, readingRow: HTMLElement | null) {
  const top = viewport.getBoundingClientRect().top + viewport.clientTop, bottom = top + viewport.clientHeight;
  const controls = [...viewport.querySelectorAll<HTMLElement>(`.important-notices ul, :is(${reviewResultRows}) :is(button, input, textarea, select, summary, a[href])`)]
    .filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && control.getClientRects().length);
  function isVisible(control: HTMLElement) {
    const bounds = control.getBoundingClientRect();
    return bounds.top >= top - 1 && bounds.bottom <= bottom + 1;
  }
  const first = controls[0];
  if (!first || isVisible(first)) return false;
  const next = controls.find(control => readingRow?.contains(control) && isVisible(control))
    ?? controls.find(isVisible)
    ?? controls.find(control => readingRow?.contains(control));
  if (!next || next === first) return false;
  next.focus({ preventScroll: isVisible(next) });
  return document.activeElement === next;
}

export function SessionReviewInboxDialog({
  project,
  sessions,
  tasks,
  requests,
  humanReviews,
  reviewSessionId,
  error,
  actionStore,
  nativeAnswers,
  reviewAnswers,
  onReviewAnswerChange,
  renderNativeRequest,
  execute,
  onOpen,
  onError,
  onClose,
}: {
  project: ProjectSummary;
  sessions: SessionIdentityRecord[];
  tasks: TaskView[];
  requests: PendingNativeRequest[];
  humanReviews: HumanReviewView[];
  reviewSessionId?: string;
  error: string | null;
  actionStore: Map<string, ReviewAction>;
  nativeAnswers: Record<string, { answers: Record<string, string>; feedback?: NativeQuestionFeedback }>;
  reviewAnswers: Record<string, string>;
  onReviewAnswerChange(reviewId: string, answer: string): void;
  renderNativeRequest(request: PendingNativeRequest): ReactNode;
  execute: Execute;
  onOpen(sessionId: string, resource: { path?: string; url?: string }): void;
  onError(error: string): void;
  onClose(): void;
}) {
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all');
  const reviewViewport = useRef<HTMLDivElement>(null);
  const reviewPositions = useRef<Partial<Record<ReviewFilter, ReviewPosition[]>>>({});
  const outgoingReviewPositions = useRef<ReviewPosition[]>([]);
  const readingReviewRow = useRef<HTMLElement | null>(null);
  const lastReviewFocus = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const viewport = reviewViewport.current;
    if (!viewport) return;
    const [currentPosition, ...nearbyPositions] = outgoingReviewPositions.current;
    const savedPositions = reviewPositions.current[reviewFilter] ?? [];
    const positions = [currentPosition, ...savedPositions, ...nearbyPositions];
    outgoingReviewPositions.current = [];
    for (const position of positions) {
      if (!position) continue;
      const row = viewport.querySelector<HTMLElement>(reviewResultSelector(position));
      if (!row?.getClientRects().length) continue;
      const bounds = row.getBoundingClientRect();
      const offset = position.offset > -bounds.height && position.offset < viewport.clientHeight ? position.offset : 0;
      viewport.scrollTop += bounds.top - viewport.getBoundingClientRect().top - viewport.clientTop - offset;
      readingReviewRow.current = row;
      return;
    }
    viewport.scrollTop = 0;
    readingReviewRow.current = null;
  }, [reviewFilter, reviewSessionId]);

  useLayoutEffect(() => {
    const viewport = reviewViewport.current, previous = lastReviewFocus.current;
    if (!reviewSessionId || !viewport || !previous) return;
    const active = document.activeElement;
    if (active !== document.body && active !== viewport.closest('dialog')) return;
    if (viewport.contains(previous)) {
      if (!previous.matches(':disabled') && previous.getClientRects().length) previous.focus({ preventScroll: true });
    } else {
      viewport.closest('.review-inbox')?.querySelector<HTMLButtonElement>('.review-inbox-filters [aria-pressed=true]')?.focus({ preventScroll: true });
    }
  });

  function filterReviews(filter: ReviewFilter) {
    if (filter === reviewFilter) return;
    const viewport = reviewViewport.current;
    const positions = viewport ? visibleReviewPositions(viewport, readingReviewRow.current) : [];
    reviewPositions.current[reviewFilter] = positions;
    outgoingReviewPositions.current = positions;
    setReviewFilter(filter);
  }

  function reviewFilterKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const target = focusChoice(event, index, reviewFilters.length);
    if (target !== undefined) filterReviews(reviewFilters[target][0]);
    const viewport = reviewViewport.current;
    if (event.key === 'Tab' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && viewport &&
      tabIntoVisibleReviewResult(viewport, readingReviewRow.current)) event.preventDefault();
  }

  const questions = requests.filter(request => classifyNativeRequest(request) === 'question' && (!reviewSessionId || request.sessionId === reviewSessionId));
  const inboxArrivals = useArrivingRecords(questions.map(request => request.key), reviewSessionId ?? project.id, true);
  const pendingReviews = pendingReviewItems(humanReviews, reviewSessionId);
  const questionCount = questions.length + pendingReviews.filter(review => review.kind === 'question').length;
  const reviewCount = questions.length + pendingReviews.length - questionCount;
  const reviewTotal = questionCount + reviewCount;
  const reviewSource = reviewSessionId ? sessions.find(session => session.id === reviewSessionId)?.name : undefined;
  const reviewTitle = reviewSource ? `${reviewSource} · 待人工核对` : '待人工核对';

  const reviewNotices: ReviewNotice[] = [];
  if (reviewSessionId) {
    if (reviewFilter !== 'reviews') for (const request of questions) {
      const prompt = request.params?.questions?.[0]?.question;
      const feedback = nativeAnswers[request.key]?.feedback;
      const agentLabel = typeof request.params?.agentName === 'string' && request.params.agentName.trim() ? request.params.agentName.trim() : 'Codex';
      reviewNotices.push({
        id: request.key, source: 'request', kind: 'question',
        title: typeof prompt === 'string' && prompt.trim() ? prompt : `${agentLabel} 需要你的回答`,
        time: request.receivedAt, unavailableReason: feedback?.state === 'unavailable' ? feedback.message : undefined,
      });
    }
    for (const review of pendingReviews) {
      const kind = review.kind === 'question' ? 'question' : 'review';
      if (reviewFilter === 'all' || reviewFilter === (kind === 'question' ? 'questions' : 'reviews')) {
        reviewNotices.push({ id: review.id, source: 'review', kind, title: review.title, time: review.createdAt });
      }
    }
  }

  function locateReviewNotice(notice: ReviewNotice) {
    if (notice.unavailableReason) return notice.unavailableReason;
    const viewport = reviewViewport.current;
    const card = viewport?.querySelector(reviewResultSelector(notice));
    const heading = card?.querySelector<HTMLElement>(notice.source === 'request' ? '.native-question > legend' : 'h3');
    if (!viewport || !card || !heading?.getClientRects().length) return '原事项当前无法打开。';
    heading.focus({ preventScroll: true });
    viewport.scrollTop += card.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
  }

  return <Dialog title={`${reviewTitle} ${reviewTotal}`}
    titleContent={<span className="review-inbox-title"><span>{reviewTitle}</span><ReviewCount count={reviewTotal} /></span>}
    onClose={onClose}>
    <div className="review-inbox" onFocusCapture={event => {
      const target = event.target;
      const row = target.closest<HTMLElement>(reviewResultRows);
      if (row || target.closest('.important-notices')) readingReviewRow.current = row;
      lastReviewFocus.current = target.closest('.important-notices, .review-inbox-question, .review-card') ? target : null;
    }}>
      <div className="review-inbox-filters" role="group" aria-label="核对事项筛选" data-filter={reviewFilter}>
        {reviewFilters.map(([value, label], index) => {
          const count = value === 'questions' ? questionCount : value === 'reviews' ? reviewCount : undefined;
          return <button type="button" key={value} aria-pressed={reviewFilter === value} tabIndex={reviewFilter === value ? 0 : -1}
            aria-label={count == null ? undefined : `${label} ${count}`}
            onKeyDown={event => reviewFilterKey(event, index)}
            onClick={() => filterReviews(value)}>
            {label}{count != null && <ReviewCount count={count} />}
          </button>;
        })}
      </div>
      <div className="review-inbox-body" ref={reviewViewport}>
        {error && <p className="inline-error" role="alert">{error}</p>}
        {reviewSessionId && <ImportantNotices key={reviewSessionId} notices={reviewNotices} onLocate={locateReviewNotice} />}
        {(reviewFilter === 'all' ? !(questionCount + reviewCount) : reviewFilter === 'questions' ? !questionCount : !reviewCount) &&
          <p className="review-inbox-empty" role="status">{reviewFilter === 'questions' ? '当前没有待回答的问题。' : reviewFilter === 'reviews' ? '当前没有待核对的材料。' : '当前没有待处理的事项。'}</p>}
        <div hidden={reviewFilter === 'reviews'}>
          {questions.map(request => <div className="review-inbox-question" key={request.key} data-native-request-key={request.key} data-arriving={inboxArrivals.has(request.key) || undefined}>
            <header>
              <SessionSource sessions={sessions} sessionId={request.sessionId ?? undefined} fallback={request.sessionId ? '会话' : '项目会话'} />
              <strong>待回答</strong>
            </header>
            {renderNativeRequest(request)}
          </div>)}
        </div>
        <HumanReviews sessionId={reviewSessionId} pendingKind={reviewFilter} actionStore={actionStore} project={project}
          reviews={pendingReviews} tasks={tasks} sessions={sessions}
          execute={execute} onOpen={onOpen} onError={onError} answerDrafts={reviewAnswers} onAnswerChange={onReviewAnswerChange} />
      </div>
    </div>
  </Dialog>;
}

export function SessionHistoryDialog({
  projectRoot,
  entries,
  sessions,
  tasks,
  historyStatusRef,
  historyLoading,
  historyFailures,
  locatedEntryId,
  locationRequest,
  onRetryHistory,
  onReturnToSession,
  onOpen,
  onClose,
}: {
  projectRoot: string;
  entries: ConversationEntry[];
  sessions: SessionIdentityRecord[];
  tasks: TaskView[];
  historyStatusRef: RefObject<HTMLParagraphElement | null>;
  historyLoading: 'initial' | 'retry' | null;
  historyFailures: { sessionId: string; reason: string }[];
  locatedEntryId?: string;
  locationRequest?: object;
  onRetryHistory(sessionIds: string[], retryButton: HTMLButtonElement): void;
  onReturnToSession(sessionId: string): void;
  onOpen(sessionId: string, resource: { path?: string; url?: string }): void;
  onClose(): void;
}) {
  const historyFeedbackId = useId();
  return createPortal(
    <Dialog title="项目会话历史" className="project-history-modal" onClose={onClose}>
      <p className="field-note project-history-status" ref={historyStatusRef} role="status" tabIndex={-1}>{entries.length} 条记录{historyLoading ? ' · 正在补齐原生历史…' : ''}</p>
      {historyFailures.length > 0 && <div className="inline-warning project-history-feedback">
        <div id={historyFeedbackId} role="alert">
          <p>部分原生历史暂未补齐，已保存的记录仍可查看。</p>
          <ul>{historyFailures.map(({ sessionId, reason }) => <li key={sessionId}>
            <SessionSource sessions={sessions} sessionId={sessionId} fallback="会话" />
            <span>{reason}</span>
          </li>)}</ul>
        </div>
        <button className="button secondary" type="button" aria-describedby={historyFeedbackId} aria-disabled={!!historyLoading || undefined}
          onClick={event => { if (!historyLoading) onRetryHistory(historyFailures.map(({ sessionId }) => sessionId), event.currentTarget); }}>
          {historyLoading ? '正在重试…' : '重试补齐'}
        </button>
      </div>}
      <ConversationFeed entries={entries} sessions={sessions} tasks={tasks} projectRoot={projectRoot}
        locatedEntryId={historyLoading === 'initial' ? undefined : locatedEntryId} locationRequest={locationRequest}
        onReturnToSession={onReturnToSession} projectTimeline onOpen={onOpen} />
    </Dialog>,
    document.body,
  );
}
