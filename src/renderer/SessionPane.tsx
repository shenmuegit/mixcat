import { useCallback, useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent, type ReactElement, type Ref } from 'react';
import { createPortal, flushSync } from 'react-dom';
import type { AppCommand, AppSnapshot, CapabilityCatalog, NativeInput, NodeView, PendingNativeRequest, ProjectSnapshot, TaskView } from '../shared/types';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { PixelIcon } from './PixelIcon';
import { PixelNodeStatus } from './PixelNodeStatus';
import { NodeAvatar, NodeSource } from './NodeAvatar';
import { NodeDetailsButton } from './NodeDetailsButton';
import { updateScrollEdge } from './ReadingFeedback';
import { NodeConfig, nodeConfigLockReason, nodeConfigModel, type DraftNode } from './NodeSettings';
import { useDocumentAutosave } from './document-autosave';
import { ConversationFeed, describeCurrentActivity, isCurrentActivity } from './Conversation';
import { discardSessionCopyNotices, MessageCopyFeedback, SessionCopyNotices, type MessageCopyFeedbackHandle, type SessionCopyNoticeRegistry } from './MessageCopyFeedback';
import { NativeRequestCard, type NativeQuestionFeedback } from './NativeRequests';
import { NodePanels } from './NodePanels';
import { ReviewCount } from './ReviewCount';
import { ImportantNotices, type ReviewNotice } from './ImportantNotices';
import { HumanReviews, pendingReviewItems, type ReviewAction } from './HumanReviews';
import { classifyNativeRequest, NATIVE_REQUEST_UNAVAILABLE } from '../shared/native-requests';
import { ReferenceEditor } from './ReferenceEditor';
import { referencesIn, type WorkContext } from '../shared/project-items';
import { attachmentPreviewMime } from '../shared/attachment-preview';
import { SessionAttachmentContext, SessionAttachmentImports, type AttachmentSelection } from './session-attachment-imports';
import { ImageAttachmentPreview, type ImagePreviewItem } from './ImageAttachmentPreview';
import { nudgePixelIcon, useArrivingRecords } from './ConversationProcess';
import { SessionMessageQueue } from './SessionMessageQueue';
import { ReferenceNavigation } from './ProjectMarkdown';
import type { WorkbenchRequest } from './ProjectManagement';
import { commandMessage, type Execute } from './execute-command';
const sessionTabs = [['conversation', '会话'], ['config', '配置'], ['panels', '工作面板']] as const;
const reviewFilters = [['all', '全部'], ['questions', '待回答'], ['reviews', '待核对']] as const;
type ReviewFilter = (typeof reviewFilters)[number][0];
type ReviewPosition = Pick<ReviewNotice, 'id' | 'source'> & { offset: number };
const reviewResultRows = '[data-native-request-key], [data-review-id]';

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

const nodeStatusLabels: Record<NodeView['status'], string> = {
  idle: '空闲', starting: '启动中', running: '运行中', pausing: '暂停中', resuming: '等待续接',
  paused: '已暂停', queued: '排队中', blocked: '需处理', completed: '已完成'
};
export interface SessionPaneHandle { history(): void; reviews(nodeId?: string, restoreFocus?: () => void): void; config(): void; conversation(): void; latest(nodeId?: string): void; prepareReset(): (dismissed: boolean) => void; discard(nodeId: string): void; open(path: string): void; }
type SessionDrafts = Record<string, { text: string; attachments: NativeInput[]; context?: WorkContext }>;
type NativeAnswer = { answers: Record<string, string>; feedback?: NativeQuestionFeedback };
type DepartingAttachment = { nodeId: string; item: NativeInput; index: number };
export interface SessionPaneProps {
  snapshot: ProjectSnapshot; runtime: AppSnapshot['runtime']; execute: Execute; nodeId: string; busy: boolean; error: string | null; onError(error: string): void;
  snapshotReplayEpoch?: number; obscured?: boolean; visible?: boolean; resizingDetails?: boolean; onClose(): void; onSelect?(nodeId: string): void; onOpen?(): void;
  copyNoticeTarget: HTMLDivElement | null;
  workRequest?: WorkbenchRequest; reviewActions?: Map<string, ReviewAction>; onDirty?(dirty: boolean): void; onObscured?(obscured: boolean): void;
  ref?: Ref<SessionPaneHandle>;
}
function attachmentLabel(input: NativeInput) {
  if (input.mixcatAttachment?.name) return input.mixcatAttachment.name;
  if (typeof input.path === 'string') return input.path.split(/[\\/]/).at(-1) ?? input.type;
  if (typeof input.text === 'string') return input.text.split('\n')[0].replace(/^附件：/, '');
  return String(input.name ?? input.type);
}

async function readAttachmentMedia(projectId: string, nodeId: string, artifactId: string, thumbnail: boolean) {
  const preview = window.mixcat.previewAttachment;
  if (!preview) throw new Error('附件预览暂不可用。');
  const result = await preview(projectId, nodeId, artifactId, thumbnail);
  if (!result) throw new Error('此附件没有可用的预览。');
  return result;
}

function attachmentPreviewError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^.*?Error: /, '');
}

function useAttachmentMedia(projectId: string, nodeId: string, artifactId: string | undefined, thumbnail: boolean) {
  const [media, setMedia] = useState<{ url: string; mime: string } | { error: string } | null>(null);
  useEffect(() => {
    if (!artifactId) return;
    let cancelled = false;
    void readAttachmentMedia(projectId, nodeId, artifactId, thumbnail).then(result => {
      if (!cancelled) setMedia(result);
    }).catch(error => {
      if (!cancelled) setMedia({ error: attachmentPreviewError(error) });
    });
    return () => { cancelled = true; };
  }, [projectId, nodeId, artifactId, thumbnail]);
  return media;
}

function AttachmentTile({ projectId, nodeId, item, label, ordinal, mime, departing, onPreview, onRemove }: {
  projectId: string; nodeId: string; item: NativeInput; label: string; ordinal?: number; mime?: string; departing: boolean;
  onPreview?(trigger: HTMLButtonElement): void; onRemove(): void;
}) {
  const tile = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const registration = item.mixcatAttachment;
  const image = !!registration && mime?.startsWith('image/');
  useEffect(() => {
    if (!image || !tile.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    });
    observer.observe(tile.current);
    return () => observer.disconnect();
  }, [image]);
  const thumbnail = useAttachmentMedia(projectId, nodeId, visible && image ? registration?.artifact_id : undefined, true);
  const unavailable = thumbnailFailed || !!(thumbnail && 'error' in thumbnail);
  const visual = thumbnail && 'url' in thumbnail && !thumbnailFailed
    ? <img src={thumbnail.url} alt="" onError={() => setThumbnailFailed(true)} />
    : <Icon name={unavailable ? 'alert' : image ? 'canvas' : mime ? 'play' : 'note'} size={onPreview ? 20 : 16} />;
  const duplicateLabel = ordinal ? `同名附件第 ${ordinal} 项 ${label}` : null;
  const ordinalMark = ordinal ? <span className="session-attachment-ordinal" aria-hidden="true">{ordinal}</span> : null;
  const previewLabel = `预览${duplicateLabel ?? ` ${label}`}${unavailable ? '，缩略图不可用' : ''}`;
  const removeLabel = `移除${duplicateLabel ?? `附件 ${label}`}`;
  const name = <span className="session-attachment-label" title={duplicateLabel ?? label}>{!onPreview && ordinalMark}{label}</span>;
  const removeButton = <button type="button" className="icon-button attachment-remove-button"
    title={removeLabel} aria-label={removeLabel} onClick={event => {
      const remove = event.currentTarget;
      if (document.activeElement === remove) {
        const controls = Array.from(remove.closest('.session-attachments')?.querySelectorAll<HTMLButtonElement>('.session-attachment:not([inert]) .attachment-remove-button') ?? []);
        const index = controls.indexOf(remove);
        const next = controls[index + 1] ?? controls[index - 1] ?? remove.form?.querySelector<HTMLElement>('.session-attach:not(:disabled)');
        (next ?? remove.form?.querySelector<HTMLElement>('#task-instruction'))?.focus();
      }
      onRemove();
    }}><Icon name="close" size={14} /></button>;
  return <div className="session-attachment" data-attachment-id={departing ? undefined : registration?.artifact_id} data-file={!onPreview || undefined}
    data-departing={departing || undefined} inert={departing} aria-hidden={departing || undefined} ref={tile}>
    {registration && !departing && <span className="session-attachment-cue" aria-hidden="true" />}
    {onPreview ? <>
      <div className="session-attachment-visual">
        <button type="button" className="session-attachment-surface attachment-preview-button" title={previewLabel}
          data-unavailable={unavailable || undefined} aria-label={previewLabel} onClick={event => onPreview(event.currentTarget)}>{visual}</button>
        {ordinalMark}
        {removeButton}
      </div>
      {name}
    </> : <>{visual}{name}{removeButton}</>}
  </div>;
}

function AttachmentPreviewDialog({ projectId, nodeId, artifactId, label, onClose, onReselect }: {
  projectId: string; nodeId: string; artifactId: string; label: string; onClose(): void; onReselect(): void;
}) {
  const media = useAttachmentMedia(projectId, nodeId, artifactId, false);
  const [decodeFailed, setDecodeFailed] = useState(false);
  const error = decodeFailed ? '无法播放或显示此文件。' : media && 'error' in media ? media.error : undefined;
  return <Dialog title={`预览 ${label}`} onClose={onClose}>
    <div className="session-attachment-preview">
      {error ? <>
        <p className="inline-error" role="alert">{error}</p>
        <button type="button" className="button secondary" onClick={onReselect}>重新选择</button>
      </> : media && 'url' in media ? (
        media.mime.startsWith('image/') ? <img src={media.url} alt={label} onError={() => setDecodeFailed(true)} /> :
        media.mime.startsWith('video/') ? <video src={media.url} aria-label={label} controls onError={() => setDecodeFailed(true)} /> :
        <audio src={media.url} aria-label={label} controls onError={() => setDecodeFailed(true)} />
      ) : <p className="field-note" role="status">正在读取附件…</p>}
    </div>
  </Dialog>;
}
function focusChoice(event: KeyboardEvent<HTMLButtonElement>, index: number, count: number) {
  const destinations: Record<string, number> = { ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 };
  const target = destinations[event.key];
  if (target === undefined || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  event.currentTarget.parentElement?.querySelectorAll('button')[target]?.focus();
  return target;
}

export function SessionPane({ snapshot, snapshotReplayEpoch = 0, runtime, execute, nodeId, busy, error, onError, obscured = false, visible = true, resizingDetails = false, onClose, onSelect, onOpen, copyNoticeTarget, workRequest, reviewActions, onDirty, onObscured, ref }: SessionPaneProps) {
  const { project } = snapshot, mode = project.mode, selected = snapshot.nodes.find(node => node.id === nodeId);
  const detailsOpen = visible, closeDetails = onClose;
  const referenceNavigation = useContext(ReferenceNavigation);
  const setSelectedId = (id: string) => onSelect?.(id), setDetailsOpen = (value: boolean) => { if (value) onOpen?.(); };
  const [latestConversation, setLatestConversation] = useState<{ nodeId: string } | null>(null);
  const [tab, setTab] = useState<(typeof sessionTabs)[number][0]>('conversation');
  const messageStack = useRef<HTMLDivElement>(null);
  const previousConversationNode = useRef(selected?.id);
  const localReviewActions = useRef(new Map<string, ReviewAction>());
  const actionStore = reviewActions ?? localReviewActions.current;
  const [drafts, setDrafts] = useState<SessionDrafts>({});
  const [departingAttachments, setDepartingAttachments] = useState<DepartingAttachment[]>([]);
  const removalTimers = useRef(new Set<number>());
  const composer = useRef<HTMLFormElement>(null);
  const composerContext = useRef<HTMLDivElement>(null);
  const composerNudge = useRef<Animation | undefined>(undefined);
  const sharedImports = useContext(SessionAttachmentContext);
  const [attachmentImports] = useState(() => sharedImports?.imports ?? new SessionAttachmentImports());
  const attachmentNavigationPending = !!sharedImports?.navigationPending;
  const importState = useSyncExternalStore(attachmentImports.subscribe, attachmentImports.getSnapshot, attachmentImports.getSnapshot);
  const attaching = importState.pending?.projectId === project.id;
  const attachmentMotionScope = useRef(0);
  const attachmentOrigins = useRef(new WeakMap<AttachmentSelection, { motionScope: number; trigger?: HTMLButtonElement | null; restoreFocus: boolean }>());
  const attachmentSources = useRef(new WeakMap<NativeInput, AttachmentSelection>());
  const stagedImports = useRef(new WeakSet<AttachmentSelection>());
  const [committedImports, setCommittedImports] = useState<AttachmentSelection[]>([]);
  const attachmentReceipt = useRef<string[]>([]);
  useLayoutEffect(() => {
    attachmentMotionScope.current++;
    attachmentReceipt.current = [];
    return () => composerNudge.current?.cancel();
  }, [project.id, selected?.id, tab, visible, obscured]);
  const attachmentReveal = useRef<{ nodeId: string; selector: string } | null>(null);
  const historyDestination = useRef<string | null>(null);
  const replacementFocus = useRef<{ nodeId: string; artifactId?: string; trigger: HTMLButtonElement } | null>(null);
  const [attachmentErrors, setAttachmentErrors] = useState<Record<string, string | undefined>>({});
  const attachmentErrorId = useId();
  const attachmentError = selected && attachmentErrors[selected.id];
  const [configDrafts, setConfigDrafts] = useState<Record<string, DraftNode>>({});
  const configAutosave = useDocumentAutosave(Object.values(configDrafts).filter(draft => {
    const node = snapshot.nodes.find(node => node.id === draft.id);
    return node && draft.revision === node.revision && draft.name.trim() && nodeConfigModel(node, snapshot.tasks, draft) && !nodeConfigLockReason(node.id, snapshot.tasks);
  }).map(draft => ({ id: draft.id, fingerprint: JSON.stringify(draft) })), busy, saveConfig);
  const configFailure = selected && configAutosave.failure(selected.id);
  const [nativeAnswers, setNativeAnswers] = useState<Record<string, NativeAnswer>>({});
  const [reviewAnswers, setReviewAnswers] = useState<Record<string, string>>({});
  useEffect(() => {
    setNativeAnswers(current => {
      const next = Object.fromEntries(Object.entries(current).filter(([key]) => snapshot.requests?.some(request => request.key === key)));
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
    setReviewAnswers(current => {
      const next = Object.fromEntries(Object.entries(current).filter(([id]) => snapshot.humanReviews?.some(review => review.id === id && review.status === 'pending')));
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [snapshot.requests, snapshot.humanReviews]);
  const hasDraftAttachments = Object.values(drafts).some(draft => draft.attachments.length > 0);
  const dirty = attaching || hasDraftAttachments || Object.keys(configDrafts).length > 0 || Object.values(drafts).some(draft => !!draft.text || !!draft.context)
    || (snapshot.requests ?? []).some(request => Object.values(nativeAnswers[request.key]?.answers ?? {}).some(Boolean))
    || (snapshot.humanReviews ?? []).some(review => review.status === 'pending' && !!reviewAnswers[review.id]);
  useEffect(() => { onDirty?.(dirty); }, [dirty, onDirty]);
  useLayoutEffect(() => {
    attachmentImports.commitDraft(project.id, hasDraftAttachments, attachmentNavigationPending ? [] : committedImports);
    if (committedImports.length && !attachmentNavigationPending) setCommittedImports([]);
  }, [attachmentImports, attachmentNavigationPending, committedImports, hasDraftAttachments, project.id]);
  useLayoutEffect(() => () => attachmentImports.commitDraft(project.id, false), [attachmentImports, project.id]);
  const draft = drafts[selected?.id ?? ''] ?? { text: '', attachments: [] };
  useLayoutEffect(() => {
    const reveal = attachmentReveal.current, context = composerContext.current;
    if (!reveal || reveal.nodeId !== selected?.id || !context?.clientHeight) return;
    const target = context.querySelector(reveal.selector);
    if (!target) return;
    attachmentReveal.current = null;
    if (context.scrollHeight > context.clientHeight) {
      context.scrollTop += target.getBoundingClientRect().top - context.getBoundingClientRect().top;
    }
    const list = target.closest<HTMLElement>('.attachment-list');
    if (list && list.scrollWidth > list.clientWidth) {
      const item = target.getBoundingClientRect(), clip = list.getBoundingClientRect();
      if (item.left < clip.left) list.scrollLeft += item.left - clip.left;
      else if (item.right > clip.right) list.scrollLeft += item.right - clip.right;
    }
  }, [draft.attachments, attachmentErrors, selected?.id, tab, visible]);
  const tiles = draft.attachments.map(item => ({ item, departing: false }));
  for (const leaving of [...departingAttachments].sort((a, b) => a.index - b.index)) {
    if (leaving.nodeId === selected?.id) tiles.splice(leaving.index, 0, { item: leaving.item, departing: true });
  }
  useLayoutEffect(() => {
    setDepartingAttachments(current => current.length ? [] : current);
    const timers = removalTimers.current;
    return () => { for (const timer of timers) window.clearTimeout(timer); timers.clear(); };
  }, [project.id, selected?.id, tab]);
  useLayoutEffect(() => {
    const target = replacementFocus.current;
    if (!target) return;
    replacementFocus.current = null;
    if (selected?.id !== target.nodeId || tab !== 'conversation' || !visible ||
      (document.activeElement !== document.body && document.activeElement !== target.trigger)) return;
    const tile = target.artifactId ? composer.current?.querySelector(`[data-attachment-id="${CSS.escape(target.artifactId)}"]`) : null;
    const control = tile?.querySelector<HTMLButtonElement>('.attachment-preview-button, .attachment-remove-button') ?? composer.current?.querySelector<HTMLButtonElement>('.session-attach');
    control?.focus();
  }, [draft.attachments, selected?.id, tab, visible]);
  const references = useMemo(() => [...new Map([
    ...(draft.context?.references ?? []),
    ...referencesIn(draft.text, project.id)
  ].map(reference => [`${reference.kind}:${reference.id}`, reference])).values()], [draft.context, draft.text, project.id]);
  const [catalog, setCatalog] = useState<CapabilityCatalog | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const catalogRequest = useRef(0);
  const catalogNodeId = useRef<string | null>(selected?.id ?? null);
  catalogNodeId.current = selected?.id ?? null;
  const [historyOpen, setHistoryOpen] = useState(false);
  const [reviewScope, setReviewScope] = useState<{ nodeId?: string; restoreFocus?: () => void } | null>(null);
  const reviewsOpen = reviewScope !== null;
  const reviewNodeId = reviewScope?.nodeId;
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
  }, [reviewFilter, reviewScope]);
  useLayoutEffect(() => {
    const viewport = reviewViewport.current, previous = lastReviewFocus.current;
    if (!reviewNodeId || !viewport || !previous) return;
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
  function closeReviews() {
    setReviewScope(null);
    if (reviewScope?.restoreFocus) requestAnimationFrame(reviewScope.restoreFocus);
  }
  const questions = (snapshot.requests ?? []).filter(request => classifyNativeRequest(request) === 'question' && (!reviewNodeId || request.nodeId === reviewNodeId));
  const inboxArrivals = useArrivingRecords(questions.map(request => request.key), reviewNodeId ?? project.id, reviewsOpen);
  const pendingReviews = pendingReviewItems(snapshot.humanReviews ?? [], reviewNodeId);
  const questionCount = questions.length + pendingReviews.filter(review => review.kind === 'question').length;
  const reviewCount = questions.length + pendingReviews.length - questionCount;
  const reviewTotal = questionCount + reviewCount;
  const reviewSource = reviewNodeId ? snapshot.nodes.find(node => node.id === reviewNodeId)?.name : undefined;
  const reviewTitle = reviewSource ? `${reviewSource} · 待人工核对` : '待人工核对';
  const reviewNotices: ReviewNotice[] = [];
  if (reviewNodeId) {
    if (reviewFilter !== 'reviews') for (const request of questions) {
      const prompt = request.params?.questions?.[0]?.question;
      const feedback = nativeAnswers[request.key]?.feedback;
      const agentLabel = typeof request.params?.agentName === 'string' && request.params.agentName.trim() ? request.params.agentName.trim() : 'Codex';
      reviewNotices.push({ id: request.key, source: 'request', kind: 'question', title: typeof prompt === 'string' && prompt.trim() ? prompt : `${agentLabel} 需要你的回答`,
        time: request.receivedAt, unavailableReason: feedback?.state === 'unavailable' ? feedback.message : undefined });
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
  const nativeResponses = useRef(new Set<string>());
  function setQuestionFeedback(key: string, feedback?: NativeQuestionFeedback) {
    setNativeAnswers(current => current[key] || feedback?.state === 'sending'
      ? { ...current, [key]: { answers: current[key]?.answers ?? {}, feedback } } : current);
  }
  function renderNativeRequest(request: PendingNativeRequest) {
    const question = classifyNativeRequest(request) === 'question';
    const key = JSON.stringify([project.id, request.key]);
    const answer = nativeAnswers[request.key];
    return <NativeRequestCard key={request.key} request={request} questionFeedback={answer?.feedback} answerDraft={answer?.answers ?? {}}
      onAnswerChange={answers => setNativeAnswers(current => ({ ...current, [request.key]: { ...current[request.key], answers } }))}
      item={snapshot.conversation?.find(entry => entry.nodeId === request.nodeId && entry.itemId === request.params?.itemId)?.content}
      onOpenUrl={url => { if (request.nodeId ?? selected?.id) void openResource((request.nodeId ?? selected?.id)!, { url }); }}
      onRespond={async result => {
        if (nativeResponses.current.has(key)) return;
        nativeResponses.current.add(key);
        if (question) setQuestionFeedback(request.key, { state: 'sending' });
        try {
          const reply = await execute({ type: 'respond_native', projectId: project.id, requestKey: request.key, result },
            undefined, question ? { handleFailure: 'caller' } : undefined);
          if (question) setQuestionFeedback(request.key, reply ? undefined : { state: 'failed', message: '回答结果尚未确认。' });
        } catch (error) {
          if (!question) throw error;
          const message = error instanceof Error ? error.message : String(error);
          const unavailable = message.includes(NATIVE_REQUEST_UNAVAILABLE);
          setQuestionFeedback(request.key, { state: unavailable ? 'unavailable' : 'failed', message: unavailable ? NATIVE_REQUEST_UNAVAILABLE : message });
        }
        finally { nativeResponses.current.delete(key); }
      }} onError={onError} />;
  }
  const historyRequest = useRef(0);
  const historyReturnFocus = useRef<HTMLElement | null>(null);
  const historyStatus = useRef<HTMLParagraphElement>(null);
  const historyFeedbackId = useId();
  useEffect(() => () => { historyRequest.current++; }, []);
  const resourceRequest = useRef(0);
  useEffect(() => { resourceRequest.current++; return () => { resourceRequest.current++; }; }, [project.id, selected?.id, tab, detailsOpen, historyOpen, reviewsOpen, obscured]);
  const [resourceIntent, setResourceIntent] = useState<{ nodeId: string; path: string } | null>(null);
  useEffect(() => {
    if (!resourceIntent || obscured || !visible) return;
    setResourceIntent(null); void openResource(resourceIntent.nodeId, { path: resourceIntent.path });
  }, [resourceIntent, obscured, visible]);
  const [historyLoading, setHistoryLoading] = useState<'initial' | 'retry' | null>(null);
  const [historyFailures, setHistoryFailures] = useState<{ nodeId: string; reason: string }[]>([]);
  const loadingInitialHistory = historyLoading === 'initial';
  const [location, setLocation] = useState<{ messageId: string; sourceNodeId?: string; history: boolean } | null>(null);
  useEffect(() => {
    if (!workRequest) return;
    setLatestConversation(workRequest.taskId || workRequest.messageId ? null : { nodeId: workRequest.nodeId }); setSelectedId(workRequest.nodeId); setTab('conversation'); setDetailsOpen(true); setLocation(null);
    if (workRequest.text || workRequest.attachments?.length) setDrafts(current => {
      const previous = current[workRequest.nodeId] ?? { text: '', attachments: [] };
      return { ...current, [workRequest.nodeId]: { ...previous, text: workRequest.text ? (previous.text ? `${previous.text}\n\n${workRequest.text}` : workRequest.text) : previous.text, attachments: [...previous.attachments, ...(workRequest.attachments ?? [])], context: workRequest.context ?? previous.context } };
    });
    if (workRequest.messageId) locateMessage(workRequest.messageId);
    else if (workRequest.taskId && !snapshot.nodes.some(node => node.id === workRequest.nodeId)) void openProjectHistory();
  }, [workRequest?.id]);
  const [retry, setRetry] = useState<TaskView | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [attachmentPreview, setAttachmentPreview] = useState<{ projectId: string; nodeId: string; artifactId: string; label: string; trigger: HTMLButtonElement; images?: ImagePreviewItem[] } | null>(null);
  const activeAttachmentPreview = attachmentPreview?.projectId === project.id && attachmentPreview.nodeId === selected?.id ? attachmentPreview : null;
  useEffect(() => { setAttachmentPreview(null); }, [project.id, selected?.id]);
  const previewNodeId = selected?.id;
  const loadPreviewImage = useCallback(async (artifactId: string) => {
    if (!previewNodeId) throw new Error('附件所在节点已关闭。');
    try {
      const result = await readAttachmentMedia(project.id, previewNodeId, artifactId, false);
      if (!result.mime.startsWith('image/')) throw new Error('此附件没有可用的图片预览。');
      return result.url;
    } catch (error) {
      throw new Error(attachmentPreviewError(error));
    }
  }, [project.id, previewNodeId]);
  const nativeConnected = runtime?.mode !== 'demo' && !!runtime?.connected;
  const reconciliationNodes = new Set(snapshot.tasks.filter(task => task.status === 'needs_reconciliation' && !task.steering).map(task => task.nodeId));
  const reconciliationReason = selected && reconciliationNodes.has(selected.id) ? '上次执行结果待核对，请先查看会话记录，再决定是否重试。' : undefined;
  const historyNodes = [...snapshot.nodes, ...(snapshot.archivedNodes ?? []).map(node => ({ ...node, name: `${node.name}（已移除）`, archived: true }))];
  const entries = snapshot.conversation ?? [];
  const nodeEntries = entries.filter(entry => entry.nodeId === selected?.id);
  const locatedSource = location && entries.find(entry => entry.messageId === location.messageId && entry.nodeId === location.sourceNodeId);
  const locatedEntry = locatedSource || (location?.history ? entries.find(entry => entry.messageId === location.messageId) : undefined);
  const queuedMessages = snapshot.tasks.filter(task => task.nodeId === selected?.id && task.userMessage &&
    (task.status === 'queued' || task.status === 'needs_reconciliation' && !!task.steering));
  const pendingTasks = snapshot.tasks.filter(task => task.nodeId === selected?.id && !task.userMessage && task.status === 'queued').length;
  const queuedInputIds = new Set(queuedMessages.map(task => `input:${task.id}`));
  const taskLocationRequest = !location && workRequest?.taskId && !workRequest.messageId ? workRequest : undefined;
  const taskLocationEntryId = taskLocationRequest && entries.find(entry => entry.taskId === taskLocationRequest.taskId && entry.direction === 'input')?.id;
  const locatedNodeEntryId = location?.history ? undefined : locatedEntry?.id ?? taskLocationEntryId;
  const nodeLocationRequest = location?.history ? undefined : location ?? taskLocationRequest;
  const historyLocationRequest = location?.history ? location : taskLocationRequest;
  const reviewWaits = snapshot.tasks.filter(task => task.nodeId === selected?.id && task.status === 'waiting_review');
  const runningTask = snapshot.tasks.find(task => task.nodeId === selected?.id && task.status === 'running');
  const ongoing = runningTask && nodeEntries.findLast(entry => entry.direction === 'event' && isCurrentActivity(entry, runningTask, nodeEntries));
  const activityDescription = ongoing ? describeCurrentActivity(ongoing) : '';
  const activitySequence = ongoing?.seq ?? 0;
  const replayedActivity = !!ongoing?.fromHistory;
  const activityText = useRef<HTMLSpanElement>(null);
  const activityFade = useRef<Animation | undefined>(undefined);
  const previousActivity = useRef({ projectId: project.id, nodeId: selected?.id, taskId: runningTask?.id,
    latestSequence: activitySequence, description: activityDescription, descriptions: new Map<number, string>() });
  const nodeStatus = selected ? nodeStatusLabels[selected.status] : '';
  const deliveryNotice = selected?.status === 'paused' || selected?.status === 'pausing' ? '消息将排队，启用节点后处理'
    : selected?.status === 'resuming' ? '新消息将在节点续接后处理' : '';
  const showActivity = selected && ['starting', 'running', 'pausing', 'paused', 'resuming'].includes(selected.status);
  const copyFeedback = useRef<MessageCopyFeedbackHandle>(null);
  const sharedCopyNotices = useContext(SessionCopyNotices);
  const [copyNotices] = useState<SessionCopyNoticeRegistry>(() => sharedCopyNotices ?? new Map());
  const [jumpTarget, setJumpTarget] = useState<HTMLDivElement | null>(null);
  const [windowFocused, setWindowFocused] = useState(false);
  useEffect(() => {
    const updateFocus = () => setWindowFocused(document.hasFocus() && !document.hidden);
    updateFocus();
    window.addEventListener('focus', updateFocus);
    window.addEventListener('blur', updateFocus);
    document.addEventListener('visibilitychange', updateFocus);
    return () => {
      window.removeEventListener('focus', updateFocus);
      window.removeEventListener('blur', updateFocus);
      document.removeEventListener('visibilitychange', updateFocus);
    };
  }, []);
  const loadedHistory = useRef(new Set<string>());
  useEffect(() => {
    if (!historyOpen && selected?.threadId && !selected.historyPending && nativeConnected && !loadedHistory.current.has(selected.threadId)) {
      loadedHistory.current.add(selected.threadId);
      void execute({ type: 'read_history', projectId: project.id, nodeId: selected.id }).then(reply => { if (!reply || reply.historyPending) loadedHistory.current.delete(selected.threadId!); });
    }
  }, [historyOpen, selected?.id, selected?.threadId, selected?.historyPending, nativeConnected]);
  useEffect(() => {
    setCatalog(null);
    setCatalogError('');
    if (tab === 'config') void reloadCatalog(selected?.id ?? null);
    else setLoadingCatalog(false);
    return () => { catalogRequest.current++; };
  }, [project.id, project.mode, selected?.id, selected?.threadId, tab]);
  async function reloadCatalog(nodeId: string | null = catalogNodeId.current) {
    const request = ++catalogRequest.current;
    const isCurrent = () => request === catalogRequest.current && nodeId === catalogNodeId.current;
    setCatalogError('');
    setLoadingCatalog(true);
    try {
      const reply = await execute({ type: 'catalog', projectId: project.id, ...(nodeId ? { nodeId } : {}) }, undefined, { handleFailure: 'caller' });
      if (!isCurrent()) return;
      const next = reply?.catalog;
      if (!next || next.errors.length) {
        if (next) {
          // Plugin discovery can succeed while the independent skill or model read fails.
          const pluginsRead = !next.errors.some(error => error.startsWith('plugin/installed:') || error.startsWith('宿主插件目录:'));
          setCatalog(current => {
            if (!current) return next;
            if (pluginsRead) return { ...current, plugins: next.plugins };
            // A partial result still contains verified native states for the plugins it returns.
            const plugins = new Map(current.plugins.map(plugin => [plugin.id, plugin]));
            for (const plugin of next.plugins) {
              if (plugin.installed !== false) plugins.set(plugin.id, plugin);
            }
            return { ...current, plugins: [...plugins.values()] };
          });
        }
        setCatalogError(next ? [...new Set(next.errors)].join('；') : '能力目录未返回结果。');
      } else setCatalog(next);
    } catch (caught) {
      if (isCurrent()) setCatalogError(caught instanceof Error ? caught.message : String(caught));
    }
    finally { if (request === catalogRequest.current) setLoadingCatalog(false); }
  }
  function closeProjectHistory(restoreFocus = false) {
    referenceNavigation?.cancelPending?.();
    historyRequest.current++;
    const trigger = historyReturnFocus.current;
    historyReturnFocus.current = null;
    setHistoryOpen(false);
    if (restoreFocus && trigger) requestAnimationFrame(() => { if (trigger.isConnected) trigger.focus({ preventScroll: true }); });
  }
  async function readProjectHistory(nodeIds: string[], retryButton?: HTMLButtonElement) {
    const request = ++historyRequest.current;
    setHistoryLoading(retryButton ? 'retry' : 'initial');
    const failed: typeof historyFailures = [];
    try {
      for (const nodeId of nodeIds) {
        let reason: string | undefined;
        try {
          const reply = await execute({ type: 'read_history', projectId: project.id, nodeId }, undefined, { handleFailure: 'caller' });
          if (!reply) reason = '未收到原生历史读取结果。';
          else if (reply.historyPending) {
            const runtime = reply.snapshot.selected?.project.id === project.id ? reply.snapshot.runtime : null;
            reason = (runtime?.connected === false && runtime.error) || '等待原生历史可用，可稍后重试。';
          }
        } catch (error) { reason = commandMessage(error) || '原生历史读取失败。'; }
        if (request !== historyRequest.current) return;
        if (reason) failed.push({ nodeId, reason });
      }
      if (!failed.length && retryButton && document.activeElement === retryButton) {
        historyStatus.current?.focus({ preventScroll: true });
      }
      setHistoryFailures(failed);
    } finally { if (request === historyRequest.current) setHistoryLoading(null); }
  }
  function openProjectHistory() {
    if (!historyOpen && document.activeElement instanceof HTMLElement) historyReturnFocus.current = document.activeElement;
    setHistoryOpen(true); setHistoryFailures([]);
    void readProjectHistory(historyNodes.filter(node => node.threadId && !node.threadId.startsWith('demo-')).map(node => node.id));
  }
  function locateMessage(messageId: string) {
    referenceNavigation?.cancelPending?.();
    const sourceNodeId = snapshot.messages?.find(message => message.message_id === messageId)?.fromNodeId
      ?? entries.find(entry => entry.messageId === messageId && entry.direction === 'event')?.nodeId;
    const inNode = snapshot.nodes.some(node => node.id === sourceNodeId) && entries.some(entry => entry.messageId === messageId && entry.nodeId === sourceNodeId);
    setLatestConversation(null);
    setLocation({ messageId, sourceNodeId, history: !inNode });
    if (inNode) openNodeConversation(sourceNodeId!);
    else if (!historyOpen) openProjectHistory();
  }
  function openNodeConversation(id: string) {
    setSelectedId(id); setTab('conversation'); setDetailsOpen(true); closeProjectHistory();
  }
  function returnToNodeConversation(id: string) {
    if (!snapshot.nodes.some(node => node.id === id)) return;
    historyDestination.current = id;
    setLocation(null); setLatestConversation({ nodeId: id }); openNodeConversation(id);
  }
  function updateDraft(patch: Partial<typeof draft>, nodeId = selected?.id) { if (nodeId) setDrafts(current => ({ ...current, [nodeId]: { ...(current[nodeId] ?? { text: '', attachments: [] }), ...patch } })); }
  function updateConfigDraft(nodeId: string, draft: DraftNode | null) {
    setConfigDrafts(current => { const next = { ...current }; if (draft) next[nodeId] = draft; else delete next[nodeId]; return next; });
  }
  function configSaved(submitted: DraftNode, updated: NodeView) {
    // Publish the acknowledged revision before the next editor event builds another draft.
    flushSync(() => setConfigDrafts(current => {
      const next = { ...current }, latest = next[submitted.id];
      if (!latest || latest === submitted) delete next[submitted.id];
      else next[submitted.id] = { ...latest, revision: updated.revision };
      return next;
    }));
  }
  async function saveConfig(id: string) {
    const submitted = configDrafts[id], node = snapshot.nodes.find(node => node.id === id);
    if (!submitted || !node) return false;
    const draft = { ...submitted, model: nodeConfigModel(node, snapshot.tasks, submitted), position: node.position };
    const reply = await execute({ type: 'save_node', projectId: project.id, node: draft }, undefined, { handleFailure: 'caller' });
    const updated = reply?.snapshot.selected?.nodes.find(value => value.id === id);
    if (!updated) return false;
    configSaved(submitted, updated);
    return true;
  }
  const sending = useRef(false);
  const [sendingMessage, setSendingMessage] = useState(false);
  function nudgeComposer(selector: string, transform: string) {
    if (!foregroundConversation) return;
    composerNudge.current?.cancel();
    composerNudge.current = nudgePixelIcon(composer.current?.querySelector(selector), transform, 100);
  }
  async function send(event: FormEvent) {
    event.preventDefault();
    if (busy || sending.current || !selected || (!draft.text.trim() && !draft.attachments.length)) return;
    const nodeId = selected.id; const input: NativeInput[] = [...(draft.text ? [{ type: 'text', text: draft.text, text_elements: [] }] : []), ...draft.attachments];
    const work_context = draft.context || references.length ? { primary_issue_id: draft.context?.primary_issue_id ?? draft.context?.primary_todo_id ?? null, references } : undefined;
    nudgeComposer('.session-send [data-pixel-icon]', 'translateY(-2px)');
    sending.current = true;
    setSendingMessage(true);
    try {
      if (await execute({ type: 'send_message', projectId: project.id, nodeId, input, mode, ...(work_context ? { work_context } : {}) })) {
        const cancelled = attachmentImports.cancelReplacements(project.id, nodeId, draft.attachments);
        setDrafts(current => {
          const latest = current[nodeId];
          if (latest === draft) return { ...current, [nodeId]: { text: '', attachments: [] } };
          if (!latest || !cancelled.length) return current;
          const attachments = latest.attachments.filter(item => {
            const source = attachmentSources.current.get(item);
            return !source || !cancelled.includes(source);
          });
          return attachments.length === latest.attachments.length ? current : { ...current, [nodeId]: { ...latest, attachments } };
        });
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      sending.current = false;
      setSendingMessage(false);
    }
  }
  function queueAction(command: AppCommand & { nodeId: string }, trigger: HTMLButtonElement) {
    const restoreFocus = document.activeElement === trigger;
    void execute(command).finally(() => {
      if (restoreFocus) requestAnimationFrame(() => {
        const active = document.activeElement;
        if (composer.current?.dataset.nodeId !== command.nodeId || composer.current.hidden || (active !== document.body && active !== trigger)) return;
        if (trigger.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
        else composer.current.querySelector<HTMLElement>('#task-instruction')?.focus({ preventScroll: true });
      });
    });
  }
  function removeAttachment(item: NativeInput, index: number) {
    const artifactId = item.mixcatAttachment?.artifact_id;
    if (artifactId && selected) attachmentImports.cancelReplacements(project.id, selected.id, [item]);
    if (artifactId && selected && visible && !document.hidden && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      // The departing tile is visual only. Submission reads the updated attachments immediately.
      const departing = { nodeId: selected.id, item, index };
      setDepartingAttachments(current => [...current, departing]);
      const timer = window.setTimeout(() => {
        removalTimers.current.delete(timer);
        // Keep the original positions until overlapping departures finish.
        if (!removalTimers.current.size) setDepartingAttachments([]);
      }, attachmentPreviewMime(attachmentLabel(item)) ? 140 : 120);
      removalTimers.current.add(timer);
    }
    updateDraft({ attachments: draft.attachments.filter(attachment => artifactId ? attachment.mixcatAttachment?.artifact_id !== artifactId : attachment !== item) });
  }
  function attach(replace?: { artifactId: string; trigger: HTMLButtonElement }) {
    if (!selected) return;
    const nodeId = selected.id;
    const trigger = replace?.trigger ?? composer.current?.querySelector<HTMLButtonElement>('.session-attach');
    const restoreFocus = document.activeElement === trigger;
    const selection = attachmentImports.choose({ projectId: project.id, nodeId, replacementId: replace?.artifactId }, () => {
      if (!replace) nudgeComposer('.session-attach [data-pixel-icon]', 'translateY(2px)');
      return window.mixcat.chooseAttachments(project.id, nodeId);
    });
    if (!selection) return;
    attachmentOrigins.current.set(selection, { motionScope: attachmentMotionScope.current, trigger, restoreFocus });
    setAttachmentErrors(current => current[nodeId] ? { ...current, [nodeId]: undefined } : current);
  }
  function closeAttachmentPreview() {
    const trigger = activeAttachmentPreview?.trigger;
    setAttachmentPreview(null);
    if (trigger) requestAnimationFrame(() => {
      if (trigger.isConnected && document.activeElement === document.body) trigger.focus({ preventScroll: true });
    });
  }
  async function openResource(nodeId: string, resource: { path?: string; url?: string }) {
    const targetNode = snapshot.nodes.find(node => node.id === nodeId) ?? selected;
    if (!targetNode) {
      if (resource.url && window.mixcat.openExternal) {
        try { await window.mixcat.openExternal(resource.url); }
        catch (error) { onError(error instanceof Error ? error.message : String(error)); }
      } else onError('此节点已移除。请先添加一个会话节点，再从项目历史中打开资源；原文件与历史仍然保留。');
      return;
    }
    const request = ++resourceRequest.current;
    try {
      await window.mixcat.panel({ type: 'open', projectId: project.id, nodeId: targetNode.id,
        target: resource.path ? { type: 'file', path: resource.path } : { type: 'url', url: resource.url! } });
      if (request !== resourceRequest.current) return;
      setSelectedId(targetNode.id);
      setTab('panels');
      closeProjectHistory();
      setReviewScope(null);
      setDetailsOpen(true);
    } catch (error) { if (request === resourceRequest.current) onError(error instanceof Error ? error.message : String(error)); }
  }
  const modalOpen = obscured || historyOpen || reviewsOpen || !!retry || attaching || !!activeAttachmentPreview;
  const foregroundConversation = windowFocused && visible && tab === 'conversation' && !modalOpen;
  useLayoutEffect(() => {
    if (!foregroundConversation && !attaching) composerNudge.current?.cancel();
  }, [foregroundConversation, attaching]);
  useLayoutEffect(() => {
    const previous = previousConversationNode.current;
    previousConversationNode.current = selected?.id;
    const stack = messageStack.current;
    if (!stack || !previous || !selected?.id || previous === selected.id) return;
    // Existing questions move with the message region. Only new questions animate on their own.
    for (const animation of stack.getAnimations({ subtree: true })) {
      if (animation instanceof CSSAnimation && animation.animationName === 'review-question-arrive') animation.cancel();
    }
    if (!foregroundConversation || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const fade = stack.animate([{ opacity: 0.8 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
    return () => fade.cancel();
  }, [selected?.id, foregroundConversation]);
  const foregroundActivity = foregroundConversation && nativeConnected && selected?.status === 'running' && !!runningTask?.turnId;
  useLayoutEffect(() => {
    const previous = previousActivity.current;
    const sameNode = previous.projectId === project.id && previous.nodeId === selected?.id;
    const sameTask = sameNode && previous.taskId === runningTask?.id;
    const seenSequence = sameTask ? previous.latestSequence : 0;
    const descriptions = sameTask ? previous.descriptions : new Map<number, string>();
    const earlierDescription = descriptions.get(activitySequence);
    const updatedRecord = earlierDescription !== undefined && earlierDescription !== activityDescription;
    const changed = !sameTask || previous.description !== activityDescription;
    if (!foregroundActivity && runningTask && descriptions.size) {
      // Remember updates to earlier active records while the status strip is in the background.
      for (const entry of nodeEntries) {
        if (descriptions.has(entry.seq) && isCurrentActivity(entry, runningTask, nodeEntries)) {
          descriptions.set(entry.seq, describeCurrentActivity(entry));
        }
      }
    }
    if (activitySequence) descriptions.set(activitySequence, activityDescription);
    previousActivity.current = { projectId: project.id, nodeId: selected?.id, taskId: runningTask?.id,
      latestSequence: Math.max(seenSequence, activitySequence), description: activityDescription, descriptions };
    if (!sameNode || !foregroundActivity || !activityDescription || replayedActivity
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      activityFade.current?.cancel();
      return;
    }
    if (!changed) return;
    activityFade.current?.cancel();
    // An earlier plan can advance while a newer tool is still running. Re-showing an unchanged record stays static.
    if (activitySequence > seenSequence || updatedRecord) {
      activityFade.current = activityText.current?.animate([{ opacity: 0.65 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
    }
  }, [activityDescription, activitySequence, foregroundActivity, nodeEntries, project.id, replayedActivity, runningTask, selected?.id]);
  useLayoutEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const stopFade = () => { if (motion.matches) activityFade.current?.cancel(); };
    motion.addEventListener('change', stopFade);
    return () => { motion.removeEventListener('change', stopFade); activityFade.current?.cancel(); };
  }, []);
  useEffect(() => {
    const destination = historyDestination.current;
    if (!destination || selected?.id !== destination || tab !== 'conversation' || !visible || modalOpen) return;
    const frame = requestAnimationFrame(() => {
      historyDestination.current = null;
      if (composer.current?.dataset.nodeId === destination) composer.current.querySelector<HTMLElement>('#task-instruction')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [selected?.id, tab, visible, modalOpen]);
  useEffect(() => {
    const nodeId = selected?.id;
    if (!nodeId || tab !== 'conversation' || !visible || obscured || attachmentNavigationPending) return;
    for (const { selection, result } of attachmentImports.getSnapshot().receipts) {
      if (selection.projectId !== project.id || selection.nodeId !== nodeId || stagedImports.current.has(selection)
        || attachmentImports.heldByReset(selection)) continue;
      stagedImports.current.add(selection);
      const origin = attachmentOrigins.current.get(selection);
      const sameView = origin?.motionScope === attachmentMotionScope.current;
      attachmentOrigins.current.delete(selection);
      if (result.type === 'cancelled') {
        const trigger = sameView && origin.trigger;
        if (trigger && origin.restoreFocus) requestAnimationFrame(() => {
          if (origin.motionScope === attachmentMotionScope.current && trigger.isConnected && !trigger.disabled
            && document.activeElement === document.body) trigger.focus({ preventScroll: true });
        });
        attachmentImports.acknowledge(project.id, [selection]);
        continue;
      }
      if (result.type === 'failed') {
        attachmentReveal.current = { nodeId, selector: '.session-attachment-error' };
        setAttachmentErrors(current => ({ ...current, [nodeId]: result.reason }));
        attachmentImports.acknowledge(project.id, [selection]);
        continue;
      }
      const { input } = result;
      const { replacementId } = selection;
      if (replacementId && origin && !drafts[nodeId]?.attachments.some(item => item.mixcatAttachment?.artifact_id === replacementId)) {
        attachmentImports.acknowledge(project.id, [selection]);
        continue;
      }
      if (sameView) attachmentReceipt.current.push(...input.flatMap(item => item.mixcatAttachment ? [item.mixcatAttachment.artifact_id] : []));
      if (replacementId && sameView && origin.trigger) {
        replacementFocus.current = { nodeId, trigger: origin.trigger, artifactId: input[0].mixcatAttachment?.artifact_id };
      } else {
        const artifactId = input.at(-1)?.mixcatAttachment?.artifact_id;
        attachmentReveal.current = { nodeId, selector: artifactId
          ? `[data-attachment-id="${CSS.escape(artifactId)}"]` : '.session-attachments' };
      }
      for (const item of input) attachmentSources.current.set(item, selection);
      setDrafts(current => {
        const previous = current[nodeId] ?? { text: '', attachments: [] };
        const replacesExisting = replacementId && previous.attachments.some(item => item.mixcatAttachment?.artifact_id === replacementId);
        if (replacementId && origin && !replacesExisting) return current;
        const attachments = replacesExisting
          ? previous.attachments.flatMap(item => item.mixcatAttachment?.artifact_id === replacementId ? input : [item])
          : [...previous.attachments, ...input];
        return { ...current, [nodeId]: { ...previous, attachments } };
      });
      setCommittedImports(current => [...current, selection]);
    }
  }, [attachmentImports, attachmentNavigationPending, drafts, importState, project.id, selected?.id, tab, visible, obscured]);
  useLayoutEffect(() => {
    if (!foregroundConversation || !attachmentReceipt.current.length) return;
    const ids = attachmentReceipt.current;
    if (!draft.attachments.some(item => item.mixcatAttachment && ids.includes(item.mixcatAttachment.artifact_id))) return;
    attachmentReceipt.current = [];
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    if (motion.matches) return;
    const arrivals = ids.flatMap(id => {
      const tile = composerContext.current?.querySelector<HTMLElement>(`[data-attachment-id="${CSS.escape(id)}"]`);
      const cue = tile?.querySelector('.session-attachment-cue');
      if (!tile || !cue) return [];
      tile.dataset.arriving = '';
      const animation = cue.animate([
        { clipPath: 'inset(0 60% 0 0)', opacity: 1, offset: 0 },
        { clipPath: 'inset(0)', opacity: 1, offset: 0.5 },
        { clipPath: 'inset(0)', opacity: 0, offset: 1 },
      ], { duration: 140, easing: 'steps(2, end)' });
      animation.id = 'pixel-attachment-arrive';
      return [{ animation, tile }];
    });
    const clearArrival = () => arrivals.forEach(({ tile }) => { delete tile.dataset.arriving; });
    void Promise.allSettled(arrivals.map(({ animation }) => animation.finished)).then(clearArrival);
    const stop = () => {
      arrivals.forEach(({ animation }) => animation.cancel());
      clearArrival();
    };
    const reduce = () => { if (motion.matches) stop(); };
    motion.addEventListener('change', reduce);
    return () => { motion.removeEventListener('change', reduce); stop(); };
  }, [draft.attachments, foregroundConversation]);
  function renderAttachments() {
    if (!selected || !tiles.length) return null;
    const nodeId = selected.id;
    const media: ReactElement[] = [], files: ReactElement[] = [];
    const labels = tiles.map(({ item }) => attachmentLabel(item));
    const nameCounts = new Map<string, number>(), ordinals = new Map<string, number>();
    for (const label of labels) nameCounts.set(label, (nameCounts.get(label) ?? 0) + 1);
    for (const [index, { item, departing }] of tiles.entries()) {
      const label = labels[index];
      const ordinal = (ordinals.get(label) ?? 0) + 1;
      ordinals.set(label, ordinal);
      const artifactId = item.mixcatAttachment?.artifact_id;
      const mime = attachmentPreviewMime(label) ?? undefined;
      const preview = artifactId && mime
        ? (trigger: HTMLButtonElement) => {
          const images = mime.startsWith('image/') ? draft.attachments.flatMap(attachment => {
            const imageLabel = attachmentLabel(attachment);
            const id = attachment.mixcatAttachment?.artifact_id;
            return id && attachmentPreviewMime(imageLabel)?.startsWith('image/') ? [{ id, label: imageLabel }] : [];
          }) : undefined;
          setAttachmentPreview({ projectId: project.id, nodeId, artifactId, label, trigger, images });
        }
        : undefined;
      const group = preview ? media : files;
      group.push(<AttachmentTile key={artifactId ?? index} projectId={project.id} nodeId={nodeId} item={item} label={label} mime={mime}
        ordinal={nameCounts.get(label) === 1 ? undefined : ordinal}
        departing={departing} onPreview={preview}
        onRemove={() => removeAttachment(item, index)} />);
    }
    return <div className="session-attachments" role="group" aria-label="已选附件">
      {media.length > 0 && <div className="attachment-list">{media}</div>}
      {files.length > 0 && <div className="attachment-list session-file-attachments">{files}</div>}
    </div>;
  }
  useEffect(() => { if (obscured && historyOpen) closeProjectHistory(); }, [obscured, historyOpen]);
  useEffect(() => { onObscured?.(historyOpen || reviewsOpen || !!retry || attaching || !!activeAttachmentPreview); }, [historyOpen, reviewsOpen, retry, attaching, activeAttachmentPreview, onObscured]);
  useEffect(() => {
    if (workRequest?.nodeId === nodeId && (workRequest.taskId || workRequest.messageId)) return;
    if (location && !location.history && location.sourceNodeId === nodeId) return;
    setLatestConversation({ nodeId });
  }, [nodeId]);
  useImperativeHandle(ref, () => ({
    history: () => { setLocation(null); void openProjectHistory(); },
    reviews: (nodeId, restoreFocus) => {
      reviewPositions.current = {};
      outgoingReviewPositions.current = [];
      readingReviewRow.current = null;
      lastReviewFocus.current = null;
      setReviewFilter('all');
      setReviewScope({ nodeId, restoreFocus });
    }, config: () => setTab('config'), conversation: () => setTab('conversation'),
    latest: (targetId = nodeId) => { setLocation(null); setLatestConversation({ nodeId: targetId }); },
    open: path => setResourceIntent({ nodeId, path }),
    prepareReset: () => {
      const attachmentCutoff = attachmentImports.latestSelection;
      const { pending, receipts } = attachmentImports.getSnapshot();
      const pendingSelections = new Set(receipts.map(receipt => receipt.selection));
      if (pending) pendingSelections.add(pending);
      const originalDrafts = drafts;
      const originalActions = [...actionStore].filter(([, action]) => 'projectId' in action.command && action.command.projectId === project.id);
      return dismissed => {
        loadedHistory.current.clear();
        discardSessionCopyNotices(copyNotices, project.id);
        attachmentImports.discard(project.id, undefined, attachmentCutoff);
        for (const [key, action] of originalActions) if (actionStore.get(key) === action) actionStore.delete(key);
        if (dismissed) {
          // Composer entries edited after dismissal belong to the current session.
          setDrafts(current => {
            const preserved: SessionDrafts = {};
            for (const [id, draft] of Object.entries(current)) {
              const original = originalDrafts[id];
              if (draft === original) continue;
              const attachments = draft.attachments.filter(item => {
                const selection = attachmentSources.current.get(item);
                return !selection || !pendingSelections.has(selection);
              });
              if (attachments.length === draft.attachments.length || draft.text !== (original?.text ?? '') || draft.context !== original?.context
                || attachments.some(item => !original?.attachments.includes(item))) {
                preserved[id] = { ...draft, attachments };
              }
            }
            return preserved;
          });
          return;
        }
        resourceRequest.current++;
        setDrafts({}); setAttachmentErrors({}); setAttachmentPreview(null);
        setRetry(null); setConfirmed(false); setLocation(null); closeProjectHistory();
        setHistoryLoading(null); setHistoryFailures([]); setReviewScope(null); setTab('conversation');
      };
    },
    discard: id => {
      discardSessionCopyNotices(copyNotices, project.id, id);
      attachmentImports.discard(project.id, id);
      updateConfigDraft(id, null);
      setDrafts(current => { const next = { ...current }; delete next[id]; return next; });
      setAttachmentErrors(current => current[id] ? { ...current, [id]: undefined } : current);
    }
  }));
  const nodeControlFeedback = <>
    {reconciliationReason && <p className="field-note" role="status">{reconciliationReason}</p>}
    {selected?.status === 'pausing' && <p className="field-note">正在等待原生轮次停止；可直接启用节点覆盖暂停。</p>}
    {selected?.status === 'resuming' && <p className="field-note">已请求启用，等待原生轮次停止后续接。</p>}
  </>;
  return <div className="session-pane" onKeyDown={event => {
    if (!event.defaultPrevented && event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.stopPropagation();
      if (!modalOpen) onClose();
    }
  }}>
      {runtime?.error && <p className="runtime-error" role="alert">{runtime.error}</p>}
      <div className="detail-heading">
        <div className="session-node-title">
          {selected && <NodeAvatar name={selected.name} nodeId={selected.id} detail />}
          <h2 key={selected?.id} title={selected?.name}>{selected?.name ?? '节点详情'}</h2>
          {selected && <span className="session-node-status status-chip" data-status={selected.status}>
            <PixelNodeStatus value={selected.status} />{nodeStatus}
          </span>}
          <NodeDetailsButton expanded onClick={closeDetails} />
        </div>
        {selected && <>
          <div className="node-controls">
            <div className="workbench-button-group" role="group" aria-label="节点运行控制">
              <button className="button secondary compact" disabled={project.status === 'completed' || !!reconciliationReason || ['paused', 'pausing'].includes(selected.status)} title={reconciliationReason} onClick={() => void execute({ type: 'pause_node', projectId: project.id, nodeId: selected.id })}>暂停节点</button>
              <button className="button secondary compact" disabled={!!reconciliationReason || !['paused', 'pausing'].includes(selected.status)} title={reconciliationReason} onClick={() => void execute({ type: 'resume_node', projectId: project.id, nodeId: selected.id })}>启用节点</button>
            </div>
          </div>
          {tab !== 'conversation' && nodeControlFeedback}
        </>}
      </div>
      {selected ? <>
        <div className="detail-tabs" role="tablist" aria-label="节点详情栏目" data-active-tab={tab}>
          {sessionTabs.map(([value, label], index) => <button key={value} id={`tab-${value}`} type="button" role="tab"
            aria-controls={`node-${value}-panel`} aria-selected={tab === value} tabIndex={tab === value ? 0 : -1}
            className={tab === value ? 'active' : ''} onKeyDown={event => { const target = focusChoice(event, index, sessionTabs.length); if (target !== undefined) setTab(sessionTabs[target][0]); }}
            onClick={() => setTab(value)}>{label}</button>)}
        </div>
        <div id="node-conversation-panel" role="tabpanel" aria-labelledby="tab-conversation" className="session-conversation" hidden={tab !== 'conversation'}>
          <div className="detail-scroll session-scroll scroll-edge" tabIndex={0} role="region" aria-label="节点会话消息" onScroll={updateScrollEdge}>
            <div className="session-message-stack" ref={messageStack}>
              {reviewWaits.length > 0 && <div className="field-note" role="status">
                {reviewWaits.length} 条任务等待人工核对。输入会保存，通过后才执行。
                {reviewWaits.map(task => <p key={task.id}>{task.error}{task.reviewDependencies?.map(dependency => `${snapshot.reviewPolicy?.checkpoints.find(point => point.id === dependency.checkpointId)?.name ?? dependency.checkpointId} · ${dependency.reviewId === null ? '等待首次提交' : `版本 ${dependency.version} 待通过或依据已过期`}`).join('；')}</p>)}
              </div>}
              <ConversationFeed entries={nodeEntries.filter(entry => entry.id === locatedNodeEntryId || !queuedInputIds.has(entry.id))} selectedNodeId={selected.id} latestRequest={latestConversation?.nodeId === selected.id ? latestConversation : undefined}
                jumpTarget={jumpTarget}
                animateLive={foregroundConversation}
                nodes={snapshot.nodes} tasks={snapshot.tasks} messages={snapshot.messages} projectRoot={project.root}
                locatedEntryId={locatedNodeEntryId}
                locationRequest={nodeLocationRequest}
                onLocateMessage={locateMessage} onOpen={openResource} onRetry={task => { setRetry(task); setConfirmed(false); }}
                onCopy={(id, text, trigger) => void copyFeedback.current?.copy(id, text, trigger)} />
              <HumanReviews actionStore={actionStore} project={project} policy={snapshot.reviewPolicy ?? { revision: 0, checkpoints: [] }} reviews={snapshot.humanReviews ?? []}
                tasks={snapshot.tasks} nodes={historyNodes} execute={execute} onOpen={openResource} onError={onError} nodeId={selected.id}
                answerDrafts={reviewAnswers} onAnswerChange={(id, answer) => setReviewAnswers(current => ({ ...current, [id]: answer }))} />
              {(snapshot.requests ?? []).filter(request => !request.nodeId || request.nodeId === selected.id).map(renderNativeRequest)}
            </div>
          </div>
          {copyNoticeTarget && visible && tab === 'conversation' && createPortal(<MessageCopyFeedback key={selected.id} ref={copyFeedback}
            registry={copyNotices} projectId={project.id} nodeId={selected.id} foreground={foregroundConversation}
            hasMessage={id => nodeEntries.some(entry => entry.id === id)}
            locateTrigger={id => messageStack.current?.querySelector(`[data-entry-id="${CSS.escape(id)}"] .chat-copy-button`)} />, copyNoticeTarget)}
        </div>
        <div id="node-config-panel" role="tabpanel" aria-labelledby="tab-config" className="detail-scroll session-config" hidden={tab !== 'config'}>
          <NodeConfig comfy={project.template === 'comfyui'} key={selected.id} project={project} node={selected} draft={configDrafts[selected.id]} onDraftChange={draft => updateConfigDraft(selected.id, draft)}
            tasks={snapshot.tasks} saving={configAutosave.savingId === selected.id} saveFailed={!!configFailure} saveError={configFailure?.message}
            onRetry={() => configAutosave.retry(selected.id)}
            catalog={catalog} catalogError={catalogError} loading={loadingCatalog} onReload={() => void reloadCatalog()} />
        </div>
        <div id="node-panels-panel" role="tabpanel" aria-labelledby="tab-panels" className="panels-container" hidden={tab !== 'panels'}><NodePanels key={selected.id} projectId={project.id} nodeId={selected.id} visible={detailsOpen && tab === 'panels' && !modalOpen && !resizingDetails} /></div>
        {showActivity && tab === 'conversation' && <div key={selected.id} className="current-activity" role="status" data-status={selected.status}
          data-pulse={foregroundActivity ? '' : undefined}>
          <PixelNodeStatus value={selected.status} motion={foregroundActivity ? 'live' : undefined} />
          <span className="activity-label">{nodeStatus}</span>
          {activityDescription && <span ref={activityText} className="activity-copy" title={activityDescription}>{activityDescription}</span>}
        </div>}
        <form ref={composer} data-node-id={selected.id} className="task-composer node-composer" hidden={tab !== 'conversation'} onSubmit={send}>
          <div className="composer-header">
            <label htmlFor="task-instruction" onClick={() => composer.current?.querySelector<HTMLElement>('#task-instruction')?.focus()}>发送给 <strong title={selected.name}>{selected.name}</strong></label>
            {pendingTasks > 0 && <span>{pendingTasks} 条排队中</span>}
            <div className="session-jump-slot" ref={setJumpTarget} />
          </div>
          <div ref={composerContext} className="session-composer-context">
            {deliveryNotice && <p className="session-delivery-note" role="status"><Icon name="bolt" size={14} />{deliveryNotice}</p>}
            {nodeControlFeedback}
            <SessionMessageQueue messages={queuedMessages} active={runningTask} paused={['paused', 'pausing', 'resuming'].includes(selected.status)} busy={busy}
              scope={`${project.id}:${selected.id}:${snapshotReplayEpoch}`} foreground={foregroundConversation}
              onSteer={(task, trigger) => {
                if (runningTask?.turnId) queueAction({ type: 'steer_node_message', projectId: project.id, nodeId: selected.id,
                  taskId: task.id, activeTaskId: runningTask.id, expectedTurnId: runningTask.turnId }, trigger);
              }}
              onCheck={(_task, trigger) => queueAction({ type: 'read_history', projectId: project.id, nodeId: selected.id }, trigger)}
              onRetry={task => { setRetry(task); setConfirmed(false); }} />
            {(references.length > 0 || (draft.context?.primary_issue_id ?? draft.context?.primary_todo_id)) && <p className="composer-work-context">
              {references.length > 0 && <span>已引用 {references.length} 个工作项</span>}
              {(draft.context?.primary_issue_id ?? draft.context?.primary_todo_id) && <>
                <span>已关联 Issue</span><button type="button" className="text-button" onClick={() => updateDraft({ context: undefined })}>解除工作关联</button>
              </>}
            </p>}
            {renderAttachments()}
            {attachmentError && <p id={attachmentErrorId} className="inline-error session-attachment-error" role="alert">添加附件失败。{attachmentError}</p>}
          </div>
          {attaching && <span className="visually-hidden" role="status">正在选择或导入附件…</span>}
          <div className="session-editor">
            <ReferenceEditor key={selected.id} submitOnEnter id="task-instruction" projectId={project.id} value={draft.text} onChange={text => updateDraft({ text })}
              execute={execute} label="节点消息" placeholder="输入消息，@ 引用项目内容" rows={3} />
            <div className="composer-bottom">
              <button type="button" className="text-button session-attach" disabled={!!importState.pending}
                aria-describedby={attachmentError ? attachmentErrorId : undefined} onClick={() => void attach()}>
                <PixelIcon name="plus" />{attaching ? '添加中…' : '添加附件'}
              </button>
              <button type="submit" className="button primary session-send" disabled={busy || sendingMessage || (!draft.text.trim() && !draft.attachments.length)}>
                <PixelIcon name="arrow-up" />{sendingMessage ? '发送中…' : '发送'}
              </button>
            </div>
          </div>
        </form>
      </> : <div className="panel-empty"><h3>{nodeId ? '会话节点已移除' : '添加一个会话节点'}</h3><p>{nodeId ? '可从项目会话历史查看已有记录；请明确选择已有节点继续。' : '在画布空白处右键，选择模型、名称和能力。'}</p></div>}
    {activeAttachmentPreview && (activeAttachmentPreview.images
      ? <ImageAttachmentPreview key={activeAttachmentPreview.artifactId} images={activeAttachmentPreview.images}
        initialId={activeAttachmentPreview.artifactId} loadImage={loadPreviewImage} onClose={closeAttachmentPreview}
        onReselect={artifactId => {
          if (attachmentImports.getSnapshot().pending) return;
          closeAttachmentPreview();
          void attach({ artifactId, trigger: activeAttachmentPreview.trigger });
        }} />
      : <AttachmentPreviewDialog key={activeAttachmentPreview.artifactId} {...activeAttachmentPreview}
        onClose={closeAttachmentPreview} onReselect={() => {
          if (attachmentImports.getSnapshot().pending) return;
          closeAttachmentPreview();
          void attach(activeAttachmentPreview);
        }} />)}
    {reviewsOpen && <Dialog title={`${reviewTitle} ${reviewTotal}`}
      titleContent={<span className="review-inbox-title"><span>{reviewTitle}</span><ReviewCount count={reviewTotal} /></span>}
      onClose={closeReviews}>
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
          {reviewNodeId && <ImportantNotices key={reviewNodeId} notices={reviewNotices} onLocate={locateReviewNotice} />}
          {(reviewFilter === 'all' ? !(questionCount + reviewCount) : reviewFilter === 'questions' ? !questionCount : !reviewCount) &&
            <p className="review-inbox-empty" role="status">{reviewFilter === 'questions' ? '当前没有待回答的问题。' : reviewFilter === 'reviews' ? '当前没有待核对的材料。' : '当前没有待处理的事项。'}</p>}
          <div hidden={reviewFilter === 'reviews'}>
            {questions.map(request => <div className="review-inbox-question" key={request.key} data-native-request-key={request.key} data-arriving={inboxArrivals.has(request.key) || undefined}>
              <header>
                <NodeSource nodes={historyNodes} nodeId={request.nodeId ?? undefined} fallback={request.nodeId ? '节点' : '项目会话'} />
                <strong>待回答</strong>
              </header>
              {renderNativeRequest(request)}
            </div>)}
          </div>
          <HumanReviews nodeId={reviewNodeId} pendingKind={reviewFilter} actionStore={actionStore} project={project}
            policy={snapshot.reviewPolicy ?? { revision: 0, checkpoints: [] }} reviews={pendingReviews} tasks={snapshot.tasks} nodes={historyNodes}
            execute={execute} onOpen={openResource} onError={onError} answerDrafts={reviewAnswers} onAnswerChange={(id, answer) => setReviewAnswers(current => ({ ...current, [id]: answer }))} />
        </div>
      </div>
    </Dialog>}
    {historyOpen && !obscured && createPortal(<Dialog title="项目会话历史" className="project-history-modal" onClose={() => closeProjectHistory(true)}>
      <p className="field-note project-history-status" ref={historyStatus} role="status" tabIndex={-1}>{entries.length} 条记录{historyLoading ? ' · 正在补齐原生历史…' : ''}</p>
      {historyFailures.length > 0 && <div className="inline-warning project-history-feedback">
        <div id={historyFeedbackId} role="alert">
          <p>部分原生历史暂未补齐，已保存的记录仍可查看。</p>
          <ul>{historyFailures.map(({ nodeId, reason }) => <li key={nodeId}>
            <NodeSource nodes={historyNodes} nodeId={nodeId} fallback="节点" />
            <span>{reason}</span>
          </li>)}</ul>
        </div>
        <button className="button secondary" type="button" aria-describedby={historyFeedbackId} aria-disabled={!!historyLoading || undefined}
          onClick={event => { if (!historyLoading) void readProjectHistory(historyFailures.map(({ nodeId }) => nodeId), event.currentTarget); }}>
          {historyLoading ? '正在重试…' : '重试补齐'}
        </button>
      </div>}
      {location?.history && !loadingInitialHistory && <p className="field-note" role="status">{locatedSource ? (snapshot.nodes.some(node => node.id === location.sourceNodeId) ? '已在项目历史定位原消息。' : '来源节点已移除，已在项目历史定位原消息。') : locatedEntry ? '来源节点的原始发送记录缺失，已定位保留的接收记录。' : '未找到原消息记录，当前已保存历史及可读取的原生历史中均无此条目。'}</p>}
      <ConversationFeed entries={entries} nodes={historyNodes} tasks={snapshot.tasks} messages={snapshot.messages} projectRoot={project.root}
        locatedEntryId={loadingInitialHistory ? undefined : location?.history ? locatedEntry?.id : taskLocationEntryId} locationRequest={historyLocationRequest}
        onLocateMessage={locateMessage} onReturnToNode={returnToNodeConversation} projectTimeline onOpen={openResource} />
    </Dialog>, document.body)}
    {retry && <Dialog title="核对任务后重试" onClose={() => setRetry(null)}><div className="form-stack"><p className="inline-warning">请核对上次执行和已有成果，避免重复操作。</p><p>{retry.instruction}</p><label className="confirm-choice"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />我已核对，确认可以重试</label><button className="button primary" disabled={!confirmed || busy} onClick={async () => { if (await execute({ type: 'retry_task', projectId: project.id, taskId: retry.id, confirmed: true })) setRetry(null); }}>确认重试</button></div></Dialog>}
  </div>;
}
