import { useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type Ref } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { classifyNativeRequest, NATIVE_REQUEST_UNAVAILABLE } from '../shared/native-requests';
import { itemNumber, referencesIn, type WorkContext } from '../shared/project-items';
import type { AppCommand, AppSnapshot, CapabilityCatalog, NativeInput, PendingNativeRequest, ProjectSnapshot, SessionSaveInput, SessionView, TaskView } from '../shared/types';
import { ConversationFeed } from './Conversation';
import { nudgePixelIcon } from './ConversationProcess';
import { Dialog } from './Dialog';
import { useDocumentAutosave } from './document-autosave';
import { commandMessage, type Execute } from './execute-command';
import { HumanReviews, pendingReviewItems, type ReviewAction } from './HumanReviews';
import { ImageAttachmentPreview } from './ImageAttachmentPreview';
import { discardSessionCopyNotices, MessageCopyFeedback, SessionCopyNotices, type MessageCopyFeedbackHandle, type SessionCopyNoticeRegistry } from './MessageCopyFeedback';
import { NativeRequestCard, type NativeQuestionFeedback } from './NativeRequests';
import { ReferenceNavigation } from './ProjectMarkdown';
import { updateScrollEdge } from './ReadingFeedback';
import { AttachmentPreviewDialog, useSessionAttachmentController, type SessionDraftMap } from './SessionAttachments';
import { SessionActivityStrip, SessionComposer } from './SessionComposer';
import { SessionHeader, type SessionIssueDraft } from './SessionHeader';
import { SessionPanels } from './SessionPanels';
import { focusChoice, SessionHistoryDialog, SessionReviewInboxDialog } from './SessionReviewInbox';
import { defaultIssueSessionName, defaultSessionTools, SessionConfig, sessionConfigLockReason, sessionConfigModel, type DraftSession } from './SessionSettings';

export type { SessionIssueDraft } from './SessionHeader';

export interface SessionWorkRequest {
  id: string; sessionId?: string | null; issueId?: string; taskId?: string; entryId?: string;
  messageId?: string; text?: string; context?: WorkContext; attachments?: NativeInput[];
}
export type WorkbenchRequest = SessionWorkRequest;

export interface SessionPaneHandle {
  history(): void; reviews(sessionId?: string, restoreFocus?: () => void): void; config(): void; conversation(): void;
  latest(sessionId?: string): void; prepareReset(): (dismissed: boolean) => void; discard(sessionId: string): void;
  open(path: string): void; focusComposer(): void;
}

const sessionTabs = [['conversation', '会话'], ['config', '配置'], ['panels', '工作面板']] as const;
type NativeAnswer = { answers: Record<string, string>; feedback?: NativeQuestionFeedback };

export interface SessionPaneProps {
  snapshot: ProjectSnapshot; runtime: AppSnapshot['runtime']; execute: Execute; sessionId: string | null;
  issueForDraft?: SessionIssueDraft; busy: boolean; error: string | null; onError(error: string): void;
  snapshotReplayEpoch?: number; obscured?: boolean; visible?: boolean; resizingDetails?: boolean;
  onClose?(): void; onSelect?(sessionId: string): void; onDeleted?(sessionId: string): void; onOpen?(): void;
  copyNoticeTarget?: HTMLDivElement | null; workRequest?: SessionWorkRequest; reviewActions?: Map<string, ReviewAction>;
  onDirty?(dirty: boolean): void; onObscured?(obscured: boolean): void; ref?: Ref<SessionPaneHandle>;
}

export function SessionPane({
  snapshot, snapshotReplayEpoch = 0, runtime, execute, sessionId, issueForDraft, busy, error, onError,
  obscured = false, visible = true, resizingDetails = false, onClose, onSelect, onDeleted, onOpen,
  copyNoticeTarget = null, workRequest, reviewActions, onDirty, onObscured, ref,
}: SessionPaneProps) {
  const { project } = snapshot, mode = project.mode;
  const selected = (sessionId ? snapshot.sessions.find(session => session.id === sessionId) : undefined)
    ?? (issueForDraft ? snapshot.sessions.find(session => session.kind === 'issue' && session.primaryIssueId === issueForDraft.id) : undefined);
  const isIssueDraft = !selected && !!issueForDraft;
  const draftKey = selected ? selected.id : issueForDraft ? `issue-draft:${issueForDraft.id}` : '';
  const detailsOpen = visible;
  const referenceNavigation = useContext(ReferenceNavigation);
  const setSelectedId = (id: string) => onSelect?.(id);
  const setDetailsOpen = (value: boolean) => { if (value) onOpen?.(); };
  const [latestConversation, setLatestConversation] = useState<{ sessionId: string } | null>(null);
  const [tab, setTab] = useState<(typeof sessionTabs)[number][0]>('conversation');
  const messageStack = useRef<HTMLDivElement>(null);
  const previousConversationSession = useRef(selected?.id);
  const localReviewActions = useRef(new Map<string, ReviewAction>());
  const actionStore = reviewActions ?? localReviewActions.current;
  const [drafts, setDrafts] = useState<SessionDraftMap>({});
  const composer = useRef<HTMLFormElement>(null);
  const composerContext = useRef<HTMLDivElement>(null);
  const composerNudge = useRef<Animation | undefined>(undefined);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [reviewScope, setReviewScope] = useState<{ sessionId?: string; restoreFocus?: () => void } | null>(null);
  const reviewsOpen = reviewScope !== null;
  const [retry, setRetry] = useState<TaskView | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [headerModalOpen, setHeaderModalOpen] = useState(false);
  const [windowFocused, setWindowFocused] = useState(false);
  const sending = useRef(false);
  const [sendingMessage, setSendingMessage] = useState(false);
  const latestSnapshot = useRef(snapshot);
  latestSnapshot.current = snapshot;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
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

  const modalExtraOpen = obscured || historyOpen || reviewsOpen || !!retry || headerModalOpen;
  const {
    attachmentImports, importState, attaching, hasDraftAttachments, attachmentSources,
    attachmentError, attachmentErrorId, setAttachmentErrors, setAttachmentPreview,
    activeAttachmentPreview, loadPreviewImage, tiles, attach, removeAttachment, closeAttachmentPreview,
  } = useSessionAttachmentController({
    projectId: project.id, selectedSessionId: selected?.id, draftKey, tab, visible, obscured,
    windowFocused, modalExtraOpen, drafts, setDrafts, composerRef: composer, composerContextRef: composerContext,
    onNudgeAttach: () => nudgeComposer('.session-attach [data-pixel-icon]', 'translateY(2px)'),
    onCancelNudge: () => composerNudge.current?.cancel(),
  });

  const modalOpen = modalExtraOpen || attaching || !!activeAttachmentPreview;
  const foregroundConversation = windowFocused && visible && tab === 'conversation' && !modalOpen;

  const draftIssueSession = useMemo<SessionView | undefined>(() => isIssueDraft && issueForDraft ? {
    id: draftKey, kind: 'issue', primaryIssueId: issueForDraft.id, name: defaultIssueSessionName(issueForDraft),
    instructions: '', tools: defaultSessionTools(project.template === 'comfyui'), revision: 0,
    model: null, reasoningEffort: null, skills: [], plugins: [], nativeThreadId: null, status: 'idle',
    createdAt: '', updatedAt: '',
  } : undefined, [isIssueDraft, issueForDraft, draftKey, project.template]);
  const activeConfigSession = selected ?? draftIssueSession;

  const [configDrafts, setConfigDrafts] = useState<Record<string, DraftSession>>({});
  const configAutosave = useDocumentAutosave(Object.values(configDrafts).filter(draft => {
    const session = snapshot.sessions.find(item => item.id === draft.id);
    return session && draft.revision === session.revision && draft.name.trim()
      && !sessionConfigLockReason(session, snapshot.tasks, snapshot.humanReviews ?? [], snapshot.requests ?? []);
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

  const dirty = attaching || hasDraftAttachments || Object.keys(configDrafts).length > 0 || Object.values(drafts).some(item => !!item.text || !!item.context)
    || (snapshot.requests ?? []).some(request => Object.values(nativeAnswers[request.key]?.answers ?? {}).some(Boolean))
    || (snapshot.humanReviews ?? []).some(review => review.status === 'pending' && !!reviewAnswers[review.id]);
  useEffect(() => { onDirty?.(dirty); }, [dirty, onDirty]);

  const legacyIssueDraftKey = selected?.kind === 'issue' && selected.primaryIssueId ? `issue-draft:${selected.primaryIssueId}` : '';
  useEffect(() => {
    if (sendingMessage || sending.current || !selected || !legacyIssueDraftKey) return;
    const hasPendingDraft = Object.hasOwn(drafts, legacyIssueDraftKey);
    const hasPendingConfig = Object.hasOwn(configDrafts, legacyIssueDraftKey);
    if (!hasPendingDraft && !hasPendingConfig) return;
    if (hasPendingConfig) updateConfigDraft(legacyIssueDraftKey, null);
    if (hasPendingDraft) {
      setDrafts(current => {
        const legacy = current[legacyIssueDraftKey];
        if (!legacy) return current;
        const next = { ...current };
        delete next[legacyIssueDraftKey];
        if (!next[selected.id]?.text && !next[selected.id]?.attachments.length && (legacy.text || legacy.attachments.length || legacy.context)) {
          next[selected.id] = legacy;
        }
        return next;
      });
    }
    if (sessionId !== selected.id) onSelect?.(selected.id);
  }, [selected?.id, sessionId, legacyIssueDraftKey, drafts, configDrafts, sendingMessage]);

  const draft = drafts[draftKey] ?? (legacyIssueDraftKey ? drafts[legacyIssueDraftKey] : undefined) ?? { text: '', attachments: [] };
  const references = useMemo(() => [...new Map([
    ...(draft.context?.references ?? []), ...referencesIn(draft.text, project.id),
  ].map(reference => [`${reference.kind}:${reference.id}`, reference])).values()], [draft.context, draft.text, project.id]);

  const [catalog, setCatalog] = useState<CapabilityCatalog | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const catalogRequest = useRef(0);
  const catalogSessionId = useRef<string | null>(selected?.id ?? null);
  catalogSessionId.current = selected?.id ?? null;

  function closeReviews() {
    const restore = reviewScope?.restoreFocus;
    setReviewScope(null);
    if (restore) requestAnimationFrame(restore);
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
      item={snapshot.conversation?.find(entry => entry.sessionId === request.sessionId && entry.itemId === request.params?.itemId)?.content}
      onOpenUrl={url => { if (request.sessionId ?? selected?.id) void openResource((request.sessionId ?? selected?.id)!, { url }); }}
      onRespond={async result => {
        if (nativeResponses.current.has(key)) return;
        nativeResponses.current.add(key);
        if (question) setQuestionFeedback(request.key, { state: 'sending' });
        try {
          const reply = await execute({ type: 'respond_native', projectId: project.id, requestKey: request.key, result },
            undefined, question ? { handleFailure: 'caller' } : undefined);
          if (question) setQuestionFeedback(request.key, reply ? undefined : { state: 'failed', message: '回答结果尚未确认。' });
        } catch (caught) {
          if (!question) throw caught;
          const message = caught instanceof Error ? caught.message : String(caught);
          const unavailable = message.includes(NATIVE_REQUEST_UNAVAILABLE);
          setQuestionFeedback(request.key, { state: unavailable ? 'unavailable' : 'failed', message: unavailable ? NATIVE_REQUEST_UNAVAILABLE : message });
        } finally { nativeResponses.current.delete(key); }
      }} onError={onError} />;
  }

  const historyDestination = useRef<string | null>(null);
  const historyRequest = useRef(0);
  const historyReturnFocus = useRef<HTMLElement | null>(null);
  const historyStatus = useRef<HTMLParagraphElement>(null);
  useEffect(() => () => { historyRequest.current++; }, []);

  const resourceRequest = useRef(0);
  useEffect(() => { resourceRequest.current++; return () => { resourceRequest.current++; }; }, [project.id, selected?.id, tab, detailsOpen, historyOpen, reviewsOpen, obscured]);
  const [resourceIntent, setResourceIntent] = useState<{ sessionId: string; path: string } | null>(null);
  useEffect(() => {
    if (!resourceIntent || obscured || !visible) return;
    setResourceIntent(null);
    void openResource(resourceIntent.sessionId, { path: resourceIntent.path });
  }, [resourceIntent, obscured, visible]);

  const [historyLoading, setHistoryLoading] = useState<'initial' | 'retry' | null>(null);
  const [historyFailures, setHistoryFailures] = useState<{ sessionId: string; reason: string }[]>([]);
  const [location, setLocation] = useState<{ entryId: string; history: boolean } | null>(null);

  useEffect(() => {
    if (!workRequest) return;
    const targetId = workRequest.sessionId ?? selected?.id ?? (workRequest.issueId ? `issue-draft:${workRequest.issueId}` : '');
    if (workRequest.sessionId) setSelectedId(workRequest.sessionId);
    setLatestConversation(workRequest.taskId || workRequest.entryId || workRequest.messageId ? null : (workRequest.sessionId ? { sessionId: workRequest.sessionId } : null));
    setTab('conversation'); setDetailsOpen(true); setLocation(null);
    if (targetId && (workRequest.text || workRequest.attachments?.length || workRequest.context)) {
      setDrafts(current => {
        const previous = current[targetId] ?? { text: '', attachments: [] };
        return {
          ...current,
          [targetId]: {
            ...previous,
            text: workRequest.text ? (previous.text ? `${previous.text}\n\n${workRequest.text}` : workRequest.text) : previous.text,
            attachments: [...previous.attachments, ...(workRequest.attachments ?? [])],
            context: workRequest.context ?? previous.context,
          },
        };
      });
    }
    const targetEntryId = workRequest.entryId ?? workRequest.messageId;
    if (targetEntryId) locateEntry(targetEntryId);
    else if (workRequest.taskId && workRequest.sessionId && !snapshot.sessions.some(s => s.id === workRequest.sessionId)) void openProjectHistory();
  }, [workRequest?.id]);

  const nativeConnected = !!runtime?.connected;
  const reconciliationSessions = new Set(snapshot.tasks.filter(task => task.status === 'needs_reconciliation' && !task.steering).map(task => task.sessionId));
  const reconciliationReason = selected && reconciliationSessions.has(selected.id) ? '上次执行结果待核对，请先查看会话记录，再决定是否重试。' : undefined;
  const entries = snapshot.conversation ?? [];
  const sessionEntries = selected ? entries.filter(entry => entry.sessionId === selected.id) : [];
  const queuedMessages = selected ? snapshot.tasks.filter(task => task.sessionId === selected.id && task.userMessage &&
    (task.status === 'queued' || task.status === 'needs_reconciliation' && !!task.steering)) : [];
  const pendingTasks = selected ? snapshot.tasks.filter(task => task.sessionId === selected.id && !task.userMessage && task.status === 'queued').length : 0;
  const queuedInputIds = new Set(queuedMessages.map(task => `input:${task.id}`));
  const taskLocationRequest = !location && workRequest?.taskId && !workRequest.entryId && !workRequest.messageId ? workRequest : undefined;
  const taskLocationEntryId = taskLocationRequest && entries.find(entry => entry.taskId === taskLocationRequest.taskId && entry.direction === 'input')?.id;
  const locatedSessionEntryId = location?.history ? undefined : location?.entryId ?? taskLocationEntryId;
  const sessionLocationRequest = location?.history ? undefined : location ?? taskLocationRequest;
  const historyLocationRequest = location?.history ? location : taskLocationRequest;
  const reviewWaits = selected ? snapshot.tasks.filter(task => task.sessionId === selected.id && task.status === 'waiting_review') : [];
  const runningTask = selected ? snapshot.tasks.find(task => task.sessionId === selected.id && task.status === 'running') : undefined;
  const deliveryNotice = selected?.status === 'paused' || selected?.status === 'pausing'
    ? '消息将排队，启用会话后处理'
    : selected?.status === 'resuming' ? '新消息将在会话续接后处理' : '';
  const sessionPendingReviewCount = selected
    ? pendingReviewItems(snapshot.humanReviews ?? [], selected.id).length
      + (snapshot.requests ?? []).filter(req => classifyNativeRequest(req) === 'question' && req.sessionId === selected.id).length
    : 0;

  const copyFeedback = useRef<MessageCopyFeedbackHandle>(null);
  const sharedCopyNotices = useContext(SessionCopyNotices);
  const [copyNotices] = useState<SessionCopyNoticeRegistry>(() => sharedCopyNotices ?? new Map());
  const [jumpTarget, setJumpTarget] = useState<HTMLDivElement | null>(null);

  const loadedHistory = useRef(new Set<string>());
  useEffect(() => {
    if (!historyOpen && selected?.nativeThreadId && !selected.historyPending && nativeConnected && !loadedHistory.current.has(selected.nativeThreadId)) {
      loadedHistory.current.add(selected.nativeThreadId);
      void execute({ type: 'read_history', projectId: project.id, sessionId: selected.id }).then(reply => {
        if (!reply || reply.historyPending) loadedHistory.current.delete(selected.nativeThreadId!);
      });
    }
  }, [historyOpen, selected?.id, selected?.nativeThreadId, selected?.historyPending, nativeConnected]);

  useEffect(() => {
    setCatalog(null); setCatalogError('');
    if (tab === 'config') void reloadCatalog(selected?.id ?? null);
    else setLoadingCatalog(false);
    return () => { catalogRequest.current++; };
  }, [project.id, project.mode, selected?.id, selected?.nativeThreadId, isIssueDraft, tab]);

  async function reloadCatalog(targetSessionId: string | null = catalogSessionId.current) {
    const request = ++catalogRequest.current;
    const isCurrent = () => request === catalogRequest.current && targetSessionId === catalogSessionId.current;
    setCatalogError(''); setLoadingCatalog(true);
    try {
      const reply = await execute({ type: 'catalog', projectId: project.id, ...(targetSessionId ? { sessionId: targetSessionId } : {}) }, undefined, { handleFailure: 'caller' });
      if (!isCurrent()) return;
      const next = reply?.catalog;
      if (!next || next.errors.length) {
        if (next) {
          const pluginsRead = !next.errors.some(err => err.startsWith('plugin/installed:') || err.startsWith('宿主插件目录:'));
          setCatalog(current => {
            if (!current) return next;
            if (pluginsRead) return { ...current, plugins: next.plugins };
            const plugins = new Map(current.plugins.map(plugin => [plugin.id, plugin]));
            for (const plugin of next.plugins) if (plugin.installed !== false) plugins.set(plugin.id, plugin);
            return { ...current, plugins: [...plugins.values()] };
          });
        }
        setCatalogError(next ? [...new Set(next.errors)].join('；') : '能力目录未返回结果。');
      } else setCatalog(next);
    } catch (caught) {
      if (isCurrent()) setCatalogError(caught instanceof Error ? caught.message : String(caught));
    } finally { if (request === catalogRequest.current) setLoadingCatalog(false); }
  }

  function closeProjectHistory(restoreFocus = false) {
    referenceNavigation?.cancelPending?.();
    historyRequest.current++;
    const trigger = historyReturnFocus.current;
    historyReturnFocus.current = null;
    setHistoryOpen(false);
    if (restoreFocus && trigger) requestAnimationFrame(() => { if (trigger.isConnected) trigger.focus({ preventScroll: true }); });
  }

  async function readProjectHistory(sessionIds: string[], retryButton?: HTMLButtonElement) {
    const request = ++historyRequest.current;
    setHistoryLoading(retryButton ? 'retry' : 'initial');
    const failed: typeof historyFailures = [];
    try {
      for (const targetId of sessionIds) {
        let reason: string | undefined;
        try {
          const reply = await execute({ type: 'read_history', projectId: project.id, sessionId: targetId }, undefined, { handleFailure: 'caller' });
          if (!reply) reason = '未收到原生历史读取结果。';
          else if (reply.historyPending) {
            const rt = reply.snapshot.selected?.project.id === project.id ? reply.snapshot.runtime : null;
            reason = (rt?.connected === false && rt.error) || '等待原生历史可用，可稍后重试。';
          }
        } catch (caught) { reason = commandMessage(caught) || '原生历史读取失败。'; }
        if (request !== historyRequest.current) return;
        if (reason) failed.push({ sessionId: targetId, reason });
      }
      if (!failed.length && retryButton && document.activeElement === retryButton) historyStatus.current?.focus({ preventScroll: true });
      setHistoryFailures(failed);
    } finally { if (request === historyRequest.current) setHistoryLoading(null); }
  }

  function openProjectHistory() {
    if (!historyOpen && typeof document !== 'undefined' && typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement) historyReturnFocus.current = document.activeElement;
    setHistoryOpen(true); setHistoryFailures([]);
    void readProjectHistory(snapshot.sessions.filter(session => session.nativeThreadId).map(session => session.id));
  }

  function locateEntry(entryId: string) {
    referenceNavigation?.cancelPending?.();
    const match = entries.find(entry => entry.id === entryId);
    const inSession = match && snapshot.sessions.some(session => session.id === match.sessionId);
    setLatestConversation(null);
    setLocation({ entryId, history: !inSession });
    if (inSession && match) openSessionConversation(match.sessionId);
    else if (!historyOpen) openProjectHistory();
  }

  function openSessionConversation(id: string) {
    setSelectedId(id); setTab('conversation'); setDetailsOpen(true); closeProjectHistory();
  }

  function returnToSessionConversation(id: string) {
    if (!snapshot.sessions.some(session => session.id === id)) return;
    historyDestination.current = id;
    setLocation(null); setLatestConversation({ sessionId: id }); openSessionConversation(id);
  }

  function updateDraft(patch: Partial<typeof draft>, targetKey = draftKey) {
    if (!targetKey) return;
    setDrafts(current => {
      const base = current[targetKey] ?? (targetKey === selected?.id && legacyIssueDraftKey ? current[legacyIssueDraftKey] : undefined) ?? { text: '', attachments: [] };
      const next = { ...current, [targetKey]: { ...base, ...patch } };
      if (targetKey === selected?.id && legacyIssueDraftKey) delete next[legacyIssueDraftKey];
      return next;
    });
  }

  function updateConfigDraft(key: string, nextDraft: DraftSession | null) {
    setConfigDrafts(current => { const next = { ...current }; if (nextDraft) next[key] = nextDraft; else delete next[key]; return next; });
  }

  function configSaved(submitted: DraftSession, updated: SessionView) {
    flushSync(() => setConfigDrafts(current => {
      const next = { ...current }, latest = next[submitted.id];
      if (!latest || latest === submitted) delete next[submitted.id];
      else next[submitted.id] = { ...latest, revision: updated.revision };
      return next;
    }));
  }

  async function saveConfig(id: string) {
    const submitted = configDrafts[id], session = snapshot.sessions.find(item => item.id === id);
    if (!submitted || !session) return false;
    const saveInput: SessionSaveInput = {
      id: session.id, kind: session.kind, ...(session.kind === 'issue' ? { primaryIssueId: session.primaryIssueId } : {}),
      name: submitted.name, instructions: submitted.instructions, tools: submitted.tools, revision: submitted.revision,
      model: sessionConfigModel(session, snapshot.tasks, submitted), reasoningEffort: submitted.reasoningEffort ?? null,
      skills: submitted.skills ?? [], plugins: submitted.plugins ?? [],
    };
    const reply = await execute({ type: 'save_session', projectId: project.id, session: saveInput }, undefined, { handleFailure: 'caller' });
    const updated = reply?.snapshot.selected?.sessions.find(value => value.id === id);
    if (!updated) return false;
    configSaved(submitted, updated);
    return true;
  }

  function nudgeComposer(selector: string, transform: string) {
    if (!foregroundConversation) return;
    composerNudge.current?.cancel();
    composerNudge.current = nudgePixelIcon(composer.current?.querySelector(selector), transform, 100);
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    if (busy || sending.current || (!selected && !issueForDraft) || (!draft.text.trim() && !draft.attachments.length)) return;
    const input: NativeInput[] = [...(draft.text ? [{ type: 'text', text: draft.text, text_elements: [] }] : []), ...draft.attachments];
    nudgeComposer('.session-send [data-pixel-icon]', 'translateY(-2px)');
    sending.current = true; setSendingMessage(true);
    try {
      if (!selected && issueForDraft) {
        const preconfig = configDrafts[draftKey];
        let createdSession: SessionView | undefined;
        if (preconfig) {
          const saved = await execute({
            type: 'save_session', projectId: project.id,
            session: {
              kind: 'issue', primaryIssueId: issueForDraft.id,
              name: preconfig.name.trim() || defaultIssueSessionName(issueForDraft),
              instructions: preconfig.instructions, tools: preconfig.tools,
              model: preconfig.model ?? null, reasoningEffort: preconfig.reasoningEffort ?? null,
              skills: preconfig.skills ?? [], plugins: preconfig.plugins ?? [],
            },
          });
          if (!saved) return;
          createdSession = saved.snapshot.selected?.sessions.find(s => s.kind === 'issue' && s.primaryIssueId === issueForDraft.id);
          updateConfigDraft(draftKey, null);
          if (createdSession) {
            const createdId = createdSession.id;
            setDrafts(current => {
              const pendingDraft = current[draftKey];
              const next = { ...current };
              delete next[draftKey];
              if (pendingDraft && (pendingDraft.text || pendingDraft.attachments.length || pendingDraft.context)) {
                next[createdId] = pendingDraft;
              }
              return next;
            });
            onSelect?.(createdId);
          }
        }
        const activeDraftKey = createdSession?.id ?? draftKey;
        const work_context: WorkContext = { primaryIssueId: issueForDraft.id, references };
        const reply = await execute({ type: 'send_message', projectId: project.id, issueId: issueForDraft.id, input, mode, work_context });
        const created = (reply?.snapshot.selected ?? latestSnapshot.current).sessions.find(
          s => s.kind === 'issue' && s.primaryIssueId === issueForDraft.id,
        );
        if (reply) {
          setDrafts(current => {
            const next = { ...current };
            delete next[draftKey];
            delete next[activeDraftKey];
            if (created) delete next[created.id];
            return next;
          });
        }
        if (created && created.id !== createdSession?.id) onSelect?.(created.id);
        return;
      }
      if (!selected) return;
      const targetSessionId = selected.id;
      const primaryIssueId = selected.kind === 'issue' ? selected.primaryIssueId : draft.context?.primaryIssueId ?? null;
      const work_context: WorkContext | undefined = draft.context || references.length ? { primaryIssueId, references } : undefined;
      if (await execute({ type: 'send_message', projectId: project.id, sessionId: targetSessionId, input, mode, ...(work_context ? { work_context } : {}) })) {
        const cancelled = attachmentImports.cancelReplacements(project.id, targetSessionId, draft.attachments);
        setDrafts(current => {
          const latest = current[targetSessionId];
          if (latest === draft) return { ...current, [targetSessionId]: { text: '', attachments: [] } };
          if (!latest || !cancelled.length) return current;
          const attachments = latest.attachments.filter(item => {
            const source = attachmentSources.current.get(item);
            return !source || !cancelled.includes(source);
          });
          return attachments.length === latest.attachments.length ? current : { ...current, [targetSessionId]: { ...latest, attachments } };
        });
      }
    } catch (caught) {
      onError(caught instanceof Error ? caught.message : String(caught));
    } finally { sending.current = false; setSendingMessage(false); }
  }

  function queueAction(command: AppCommand & { sessionId: string }, trigger: HTMLButtonElement) {
    const restoreFocus = typeof document !== 'undefined' && document.activeElement === trigger;
    void execute(command).finally(() => {
      if (restoreFocus) requestAnimationFrame(() => {
        const active = document.activeElement;
        if (composer.current?.dataset.sessionId !== command.sessionId || composer.current.hidden || (active !== document.body && active !== trigger)) return;
        if (trigger.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
        else composer.current.querySelector<HTMLElement>('#task-instruction')?.focus({ preventScroll: true });
      });
    });
  }

  async function openResource(targetSessionId: string, resource: { path?: string; url?: string }) {
    const targetSession = snapshot.sessions.find(session => session.id === targetSessionId) ?? selected;
    if (!targetSession) {
      if (resource.url && window.mixcat.openExternal) {
        try { await window.mixcat.openExternal(resource.url); }
        catch (caught) { onError(caught instanceof Error ? caught.message : String(caught)); }
      } else onError('此会话已移除，其会话记录已清理；项目文件与 Issue 仍保留，请先选择或新建一个会话再打开资源。');
      return;
    }
    const request = ++resourceRequest.current;
    try {
      await window.mixcat.panel({
        type: 'open', projectId: project.id, sessionId: targetSession.id,
        target: resource.path ? { type: 'file', path: resource.path } : { type: 'url', url: resource.url! },
      });
      if (request !== resourceRequest.current) return;
      setSelectedId(targetSession.id); setTab('panels'); closeProjectHistory(); setReviewScope(null); setDetailsOpen(true);
    } catch (caught) { if (request === resourceRequest.current) onError(caught instanceof Error ? caught.message : String(caught)); }
  }

  useLayoutEffect(() => {
    if (!foregroundConversation && !attaching) composerNudge.current?.cancel();
  }, [foregroundConversation, attaching]);

  useLayoutEffect(() => {
    const previous = previousConversationSession.current;
    previousConversationSession.current = selected?.id;
    const stack = messageStack.current;
    if (!stack || !previous || !selected?.id || previous === selected.id) return;
    for (const animation of stack.getAnimations({ subtree: true })) {
      if (animation instanceof CSSAnimation && animation.animationName === 'review-question-arrive') animation.cancel();
    }
    if (!foregroundConversation || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const fade = stack.animate([{ opacity: 0.8 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
    return () => fade.cancel();
  }, [selected?.id, foregroundConversation]);

  const foregroundActivity = foregroundConversation && nativeConnected && selected?.status === 'running' && !!runningTask?.turnId;

  useEffect(() => {
    const destination = historyDestination.current;
    if (!destination || selected?.id !== destination || tab !== 'conversation' || !visible || modalOpen) return;
    const frame = requestAnimationFrame(() => {
      historyDestination.current = null;
      if (composer.current?.dataset.sessionId === destination) composer.current.querySelector<HTMLElement>('#task-instruction')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [selected?.id, tab, visible, modalOpen]);

  useEffect(() => { if (obscured && historyOpen) closeProjectHistory(); }, [obscured, historyOpen]);
  useEffect(() => { onObscured?.(historyOpen || reviewsOpen || !!retry || headerModalOpen || attaching || !!activeAttachmentPreview); }, [historyOpen, reviewsOpen, retry, headerModalOpen, attaching, activeAttachmentPreview, onObscured]);
  useEffect(() => {
    if (!selected?.id) return;
    if (workRequest?.sessionId === selected.id && (workRequest.taskId || workRequest.entryId || workRequest.messageId)) return;
    setLatestConversation({ sessionId: selected.id });
  }, [selected?.id]);

  function discardSessionDrafts(id: string) {
    const targetSession = snapshot.sessions.find(item => item.id === id);
    const issueKeys = [`issue-draft:${id}`, ...(targetSession?.primaryIssueId ? [`issue-draft:${targetSession.primaryIssueId}`] : [])];
    discardSessionCopyNotices(copyNotices, project.id, id);
    attachmentImports.discard(project.id, id);
    updateConfigDraft(id, null);
    for (const key of issueKeys) updateConfigDraft(key, null);
    setDrafts(current => {
      const next = { ...current };
      delete next[id];
      for (const key of issueKeys) delete next[key];
      return next;
    });
    setAttachmentErrors(current => current[id] ? { ...current, [id]: undefined } : current);
  }

  useImperativeHandle(ref, () => ({
    history: () => { setLocation(null); void openProjectHistory(); },
    reviews: (targetSessionId, restoreFocus) => { setReviewScope({ sessionId: targetSessionId, restoreFocus }); },
    config: () => setTab('config'), conversation: () => setTab('conversation'),
    latest: (targetId = selected?.id) => { setLocation(null); if (targetId) setLatestConversation({ sessionId: targetId }); },
    open: path => { if (selected?.id) setResourceIntent({ sessionId: selected.id, path }); },
    focusComposer: () => { setTab('conversation'); requestAnimationFrame(() => composer.current?.querySelector<HTMLElement>('#task-instruction')?.focus({ preventScroll: true })); },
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
          setDrafts(current => {
            const preserved: SessionDraftMap = {};
            for (const [id, currentDraft] of Object.entries(current)) {
              const original = originalDrafts[id];
              if (currentDraft === original) continue;
              const attachments = currentDraft.attachments.filter(item => {
                const selection = attachmentSources.current.get(item);
                return !selection || !pendingSelections.has(selection);
              });
              if (attachments.length === currentDraft.attachments.length || currentDraft.text !== (original?.text ?? '') || currentDraft.context !== original?.context
                || attachments.some(item => !original?.attachments.includes(item))) preserved[id] = { ...currentDraft, attachments };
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
    discard: discardSessionDrafts,
  }));

  const sessionControlFeedback = <>
    {reconciliationReason && <p className="field-note" role="status">{reconciliationReason}</p>}
    {selected?.status === 'pausing' && <p className="field-note">正在等待原生轮次停止；可直接启用会话覆盖暂停。</p>}
    {selected?.status === 'resuming' && <p className="field-note">已请求启用，等待原生轮次停止后续接。</p>}
  </>;
  const issueDraftCode = issueForDraft ? itemNumber({ kind: 'issue', number: issueForDraft.number }) : '';
  const configuredDraftName = (draftKey ? configDrafts[draftKey]?.name.trim() : '') || undefined;
  const targetDisplayName = selected?.name ?? configuredDraftName ?? draftIssueSession?.name ?? '当前会话';

  return <div className="session-pane" onKeyDown={event => {
    if (!event.defaultPrevented && event.key === 'Escape' && !event.nativeEvent.isComposing && onClose) {
      event.stopPropagation();
      if (!modalOpen) onClose();
    }
  }}>
    {runtime?.error && <p className="runtime-error" role="alert">{runtime.error}</p>}
    <SessionHeader project={project} session={selected} issueForDraft={isIssueDraft ? issueForDraft : undefined}
      draftName={isIssueDraft ? configuredDraftName : undefined} tasks={snapshot.tasks}
      humanReviews={snapshot.humanReviews ?? []} requests={snapshot.requests ?? []}
      reconciliationReason={reconciliationReason} pendingReviewCount={sessionPendingReviewCount}
      busy={busy} showControlFeedback={tab !== 'conversation'} controlFeedback={sessionControlFeedback}
      execute={execute} onClose={onClose}
      onOpenReviews={trigger => setReviewScope({ sessionId: selected?.id, restoreFocus: () => trigger.focus({ preventScroll: true }) })}
      onRenamed={updated => { if (configDrafts[updated.id]) updateConfigDraft(updated.id, { ...configDrafts[updated.id], name: updated.name, revision: updated.revision }); }}
      onDeleted={deletedId => { discardSessionDrafts(deletedId); onDeleted?.(deletedId); }}
      onModalChange={setHeaderModalOpen} />
    {selected || isIssueDraft ? <>
      <div className="detail-tabs" role="tablist" aria-label="会话详情栏目" data-active-tab={tab}>
        {sessionTabs.map(([value, label], index) => <button key={value} id={`tab-${value}`} type="button" role="tab"
          aria-controls={`node-${value}-panel`} aria-selected={tab === value} tabIndex={tab === value ? 0 : -1}
          className={tab === value ? 'active' : ''}
          onKeyDown={event => { const target = focusChoice(event, index, sessionTabs.length); if (target !== undefined) setTab(sessionTabs[target][0]); }}
          onClick={() => setTab(value)}>{label}</button>)}
      </div>
      <div id="node-conversation-panel" role="tabpanel" aria-labelledby="tab-conversation" className="session-conversation" hidden={tab !== 'conversation'}>
        <div className="detail-scroll session-scroll scroll-edge" tabIndex={0} role="region" aria-label="会话消息" onScroll={updateScrollEdge}>
          <div className="session-message-stack" ref={messageStack}>
            {selected ? <>
              {reviewWaits.length > 0 && <div className="field-note" role="status">
                {reviewWaits.length} 条任务等待人工核对。输入会保存，通过后才执行。
                {reviewWaits.map(task => task.error ? <p key={task.id}>{task.error}</p> : null)}
              </div>}
              <ConversationFeed entries={sessionEntries.filter(entry => entry.id === locatedSessionEntryId || !queuedInputIds.has(entry.id))}
                selectedSessionId={selected.id} latestRequest={latestConversation?.sessionId === selected.id ? latestConversation : undefined}
                jumpTarget={jumpTarget} animateLive={foregroundConversation} sessions={snapshot.sessions} tasks={snapshot.tasks}
                projectRoot={project.root} locatedEntryId={locatedSessionEntryId} locationRequest={sessionLocationRequest}
                onOpen={openResource} onRetry={task => { setRetry(task); setConfirmed(false); }}
                onCopy={(id, text, trigger) => void copyFeedback.current?.copy(id, text, trigger)} />
              <HumanReviews actionStore={actionStore} project={project} reviews={snapshot.humanReviews ?? []}
                tasks={snapshot.tasks} sessions={snapshot.sessions} execute={execute} onOpen={openResource} onError={onError}
                sessionId={selected.id} answerDrafts={reviewAnswers}
                onAnswerChange={(id, answer) => setReviewAnswers(current => ({ ...current, [id]: answer }))} />
              {(snapshot.requests ?? []).filter(request => !request.sessionId || request.sessionId === selected.id).map(renderNativeRequest)}
            </> : issueForDraft && (
              <div className="panel-empty session-issue-draft-empty">
                <h3>围绕 @{issueDraftCode} {issueForDraft.title} 开始执行会话</h3>
                <p>发送第一条消息时将自动创建并唯一绑定此 Issue 的专属执行会话，自动注入标题、正文与验收条件；也可先切到「配置」选择模型与技能。</p>
                {issueForDraft.acceptance.trim() && <p className="field-note">验收条件：{issueForDraft.acceptance}</p>}
              </div>
            )}
          </div>
        </div>
        {selected && copyNoticeTarget && visible && tab === 'conversation' && createPortal(
          <MessageCopyFeedback key={selected.id} ref={copyFeedback} registry={copyNotices} projectId={project.id}
            sessionId={selected.id} foreground={foregroundConversation}
            hasMessage={id => sessionEntries.some(entry => entry.id === id)}
            locateTrigger={id => messageStack.current?.querySelector(`[data-entry-id="${CSS.escape(id)}"] .chat-copy-button`)} />,
          copyNoticeTarget,
        )}
      </div>
      <div id="node-config-panel" role="tabpanel" aria-labelledby="tab-config" className="detail-scroll session-config" hidden={tab !== 'config'}>
        {activeConfigSession && (
          <SessionConfig comfy={project.template === 'comfyui'} draftOnly={isIssueDraft} key={activeConfigSession.id}
            project={project} session={activeConfigSession} draft={configDrafts[activeConfigSession.id]}
            onDraftChange={nextDraft => updateConfigDraft(activeConfigSession.id, nextDraft)}
            tasks={snapshot.tasks} humanReviews={snapshot.humanReviews ?? []} requests={snapshot.requests ?? []}
            saving={configAutosave.savingId === activeConfigSession.id} saveFailed={!!configFailure}
            saveError={configFailure ? configFailure.message : undefined} onRetry={() => configAutosave.retry(activeConfigSession.id)}
            catalog={catalog} catalogError={catalogError} loading={loadingCatalog} onReload={() => void reloadCatalog()} />
        )}
      </div>
      <div id="node-panels-panel" role="tabpanel" aria-labelledby="tab-panels" className="panels-container" hidden={tab !== 'panels'}>
        {selected
          ? <SessionPanels key={selected.id} projectId={project.id} sessionId={selected.id} visible={detailsOpen && tab === 'panels' && !modalOpen && !resizingDetails} />
          : <div className="panel-empty"><h3>工作面板将在会话创建后可用</h3><p>发送首条消息启动该 Issue 的执行会话后，即可打开网页或项目文件预览。</p></div>}
      </div>
      {selected && tab === 'conversation' && (
        <SessionActivityStrip projectId={project.id} session={selected} runningTask={runningTask} sessionEntries={sessionEntries} foregroundActivity={foregroundActivity} />
      )}
      <SessionComposer projectId={project.id} selected={selected} isIssueDraft={isIssueDraft} issueDraftCode={issueDraftCode}
        draftKey={draftKey} targetDisplayName={targetDisplayName} hidden={tab !== 'conversation'} busy={busy}
        sendingMessage={sendingMessage} snapshotReplayEpoch={snapshotReplayEpoch} foregroundConversation={foregroundConversation}
        pendingTasks={pendingTasks} queuedMessages={queuedMessages} runningTask={runningTask}
        deliveryNotice={deliveryNotice} controlFeedback={sessionControlFeedback} references={references}
        draftText={draft.text} draftAttachments={draft.attachments} draftContext={draft.context} tiles={tiles}
        attaching={attaching} importPending={!!importState.pending} attachmentError={attachmentError}
        attachmentErrorId={attachmentErrorId} composerRef={composer} composerContextRef={composerContext}
        setJumpTarget={setJumpTarget} execute={execute} onSend={send} onDraftTextChange={text => updateDraft({ text })}
        onClearWorkContext={() => updateDraft({ context: undefined })} onAttach={() => void attach()}
        onPreviewAttachment={setAttachmentPreview} onRemoveAttachment={removeAttachment}
        onQueueAction={queueAction} onRetryTask={task => { setRetry(task); setConfirmed(false); }} />
    </> : (
      <div className="panel-empty">
        <h3>{sessionId ? '会话已移除' : '选择或新建一个会话'}</h3>
        <p>{sessionId ? '该会话的消息与任务记录已移除，项目文件与 Issue 仍保留；请从左侧选择或新建会话继续。' : '从左侧选择临时会话或具体 Issue 开始对话。'}</p>
      </div>
    )}
    {activeAttachmentPreview && (activeAttachmentPreview.images
      ? <ImageAttachmentPreview key={activeAttachmentPreview.artifactId} images={activeAttachmentPreview.images}
        initialId={activeAttachmentPreview.artifactId} loadImage={loadPreviewImage} onClose={closeAttachmentPreview}
        onReselect={artifactId => { if (!attachmentImports.getSnapshot().pending) { closeAttachmentPreview(); void attach({ artifactId, trigger: activeAttachmentPreview.trigger }); } }} />
      : <AttachmentPreviewDialog key={activeAttachmentPreview.artifactId} {...activeAttachmentPreview}
        onClose={closeAttachmentPreview}
        onReselect={() => { if (!attachmentImports.getSnapshot().pending) { closeAttachmentPreview(); void attach(activeAttachmentPreview); } }} />)}
    {reviewsOpen && (
      <SessionReviewInboxDialog project={project} sessions={snapshot.sessions} tasks={snapshot.tasks}
        requests={snapshot.requests ?? []} humanReviews={snapshot.humanReviews ?? []} reviewSessionId={reviewScope?.sessionId}
        error={error} actionStore={actionStore} nativeAnswers={nativeAnswers} reviewAnswers={reviewAnswers}
        onReviewAnswerChange={(id, answer) => setReviewAnswers(current => ({ ...current, [id]: answer }))}
        renderNativeRequest={renderNativeRequest} execute={execute} onOpen={openResource} onError={onError} onClose={closeReviews} />
    )}
    {historyOpen && !obscured && (
      <SessionHistoryDialog projectRoot={project.root} entries={entries} sessions={snapshot.sessions} tasks={snapshot.tasks}
        historyStatusRef={historyStatus} historyLoading={historyLoading} historyFailures={historyFailures}
        locatedEntryId={location?.history ? location.entryId : taskLocationEntryId} locationRequest={historyLocationRequest}
        onRetryHistory={(ids, button) => void readProjectHistory(ids, button)}
        onReturnToSession={returnToSessionConversation} onOpen={openResource} onClose={() => closeProjectHistory(true)} />
    )}
    {retry && (
      <Dialog title="核对任务后重试" onClose={() => setRetry(null)}>
        <div className="form-stack">
          <p className="inline-warning">请核对上次执行和已有成果，避免重复操作。</p>
          <p>{retry.instruction}</p>
          <label className="confirm-choice"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />我已核对，确认可以重试</label>
          <button className="button primary" disabled={!confirmed || busy} onClick={async () => {
            if (await execute({ type: 'retry_task', projectId: project.id, taskId: retry.id, confirmed: true })) setRetry(null);
          }}>确认重试</button>
        </div>
      </Dialog>
    )}
  </div>;
}
