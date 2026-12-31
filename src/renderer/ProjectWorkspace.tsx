import { useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import type { ItemDetail, ItemReference, ItemSummary } from '../shared/project-items';
import type { AppSnapshot, ProjectSnapshot } from '../shared/types';
import { ComfyWorkspace, type ComfyWorkspaceHandle } from './ComfyWorkspace';
import { commandMessage, type Execute } from './execute-command';
import type { ReviewAction } from './HumanReviews';
import { isNewIssueId } from './IssueDetailPanel';
import { IssueSessionWorkspace, type IssueSessionWorkspaceHandle } from './IssueSessionWorkspace';
import { ProjectManagement, type IssueEditorHandle } from './ProjectManagement';
import { ReferenceNavigation } from './ProjectMarkdown';
import { defaultProjectRoute, normalizeProjectRoute, type ProjectRoute } from './ProjectSidebarNav';
import { SessionAttachmentContext } from './session-attachment-imports';
import type { SessionPaneHandle, SessionWorkRequest } from './SessionPane';

export type WorkbenchRequest = SessionWorkRequest;

export interface ProjectWorkspaceHandle {
  canLeaveCurrentView(): boolean;
  prepareReset(): (dismissed: boolean) => void;
  focusSessionComposer(): void;
  discardSession(sessionId: string): void;
}

export function confirmProjectNavigation() {
  if (typeof window === 'undefined' || typeof Event === 'undefined' || typeof window.dispatchEvent !== 'function') {
    return true;
  }
  return window.dispatchEvent(new Event('mixcat:before-project-navigation', { cancelable: true }));
}

export interface ProjectWorkspaceProps {
  snapshot: ProjectSnapshot;
  snapshotReplayEpoch?: number;
  runtime: AppSnapshot['runtime'];
  execute: Execute;
  busy: boolean;
  pendingExecution?: boolean;
  error: string | null;
  onError(error: string): void;
  reviewActions?: Map<string, ReviewAction>;
  obscured?: boolean;
  settingsOverlayOpen?: boolean;
  fitInitialLayout?: boolean;
  route?: ProjectRoute;
  onRouteChange?(route: ProjectRoute, options?: { skipLeaveCheck?: boolean }): void;
  items?: ItemSummary[];
  documentWarnings?: string[];
  loadingItems?: boolean;
  reloadItems?(): Promise<void>;
  ref?: Ref<ProjectWorkspaceHandle>;
}

export function ProjectWorkspace({
  settingsOverlayOpen = false,
  route: controlledRoute,
  onRouteChange,
  items: controlledItems,
  documentWarnings: controlledWarnings,
  loadingItems: controlledLoading,
  reloadItems: controlledReload,
  ref,
  ...props
}: ProjectWorkspaceProps) {
  const { snapshot } = props, projectId = snapshot.project.id;
  const attachmentImports = useContext(SessionAttachmentContext)?.imports;
  const [localRoute, setLocalRoute] = useState<ProjectRoute>(() => defaultProjectRoute(snapshot));
  const activeRoute = useMemo(
    () => normalizeProjectRoute(controlledRoute ?? localRoute, snapshot),
    [controlledRoute, localRoute, snapshot],
  );
  const commitRoute = useCallback((next: ProjectRoute) => {
    if (onRouteChange) onRouteChange(next, { skipLeaveCheck: true });
    else setLocalRoute(next);
  }, [onRouteChange]);

  const issueEditor = useRef<IssueEditorHandle>(null);
  const issueSessionRef = useRef<IssueSessionWorkspaceHandle>(null);
  const sessionPaneRef = useRef<SessionPaneHandle>(null);
  const comfyRef = useRef<ComfyWorkspaceHandle>(null);
  const [selection, setSelection] = useState<Partial<Record<'issue' | 'document', string>>>({});
  const [localItems, setLocalItems] = useState<ItemSummary[]>([]);
  const [localWarnings, setLocalWarnings] = useState<string[]>([]);
  const [localLoading, setLocalLoading] = useState(false);

  const items = controlledItems ?? localItems;
  const documentWarnings = controlledWarnings ?? localWarnings;
  const loading = controlledLoading ?? localLoading;

  const [sessionRequest, setSessionRequest] = useState<SessionWorkRequest>();
  const [comfyRequest, setComfyRequest] = useState<SessionWorkRequest>();
  const [managementDirty, setManagementDirty] = useState(false);
  const [sessionDirty, setSessionDirty] = useState(false);
  const [comfyDirty, setComfyDirty] = useState(false);
  const dirty = managementDirty || sessionDirty || comfyDirty;

  const [documentMediaPending, setDocumentMediaPending] = useState(false);
  const mediaPendingNow = useRef(false), referenceAttempt = useRef(0);
  const cancelPendingReference = useCallback(() => { referenceAttempt.current++; }, []);
  const openedReference = useRef<ItemDetail | undefined>(undefined);
  const takeOpenedReference = useCallback((id: string) => {
    const detail = openedReference.current;
    if (detail?.item.id !== id) return;
    openedReference.current = undefined;
    return detail;
  }, []);
  const changeDocumentMedia = useCallback((pending: boolean) => {
    mediaPendingNow.current = pending;
    setDocumentMediaPending(pending);
  }, []);
  const [commentFocus, setCommentFocus] = useState<{ itemId: string; commentId: string; token: string }>();
  const executor = useRef(props.execute); executor.current = props.execute;
  const epoch = useRef(0);
  const [navigation, setNavigation] = useState(0);

  useEffect(() => () => { referenceAttempt.current++; }, [projectId]);

  const localReload = useCallback(async () => {
    const generation = ++epoch.current;
    setLocalLoading(true);
    const collected: ItemSummary[] = [], warnings = new Set<string>();
    for (const archived of [false, true]) {
      let cursor: string | undefined;
      do {
        const result = await executor.current({ type: 'search_project_items', projectId, query: { archived, limit: 200, cursor } });
        if (generation !== epoch.current) return;
        if (!result?.projectItems) { setLocalLoading(false); return; }
        collected.push(...result.projectItems.items);
        cursor = result.projectItems.nextCursor ?? undefined;
        result.projectItems.documentWarnings?.forEach((warning: string) => warnings.add(warning));
      } while (cursor);
    }
    if (generation === epoch.current) {
      setLocalItems(collected);
      setLocalWarnings([...warnings]);
      setLocalLoading(false);
    }
  }, [projectId]);

  const reload = controlledReload ?? localReload;

  useEffect(() => {
    if (controlledItems !== undefined) return;
    void localReload();
    return () => { epoch.current++; };
  }, [controlledItems, localReload, snapshot.managementRevision]);

  useEffect(() => {
    if (activeRoute.kind !== 'documents') return;
    const refresh = () => { void reload(); };
    const visible = () => { if (document.visibilityState === 'visible') refresh(); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', visible);
    return () => { window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', visible); };
  }, [reload, activeRoute.kind]);

  useEffect(() => {
    const guard = (event: Event) => {
      const prompt = '当前项目有未发送的消息或未保存的内容。放弃并离开？';
      if (
        documentMediaPending
        || issueEditor.current?.busy()
        || issueSessionRef.current?.busy()
        || (dirty && !window.confirm(prompt))
      ) {
        event.preventDefault();
      }
    };
    window.addEventListener('mixcat:before-project-navigation', guard);
    return () => window.removeEventListener('mixcat:before-project-navigation', guard);
  }, [dirty, documentMediaPending]);

  useEffect(() => {
    if (attachmentImports) attachmentImports.setDraftDirty(projectId, dirty || documentMediaPending);
    else void window.mixcat?.setUnsaved?.(projectId, dirty || documentMediaPending);
  }, [attachmentImports, dirty, documentMediaPending, projectId]);

  useEffect(() => () => {
    if (attachmentImports) attachmentImports.setDraftDirty(projectId, false);
    else void window.mixcat?.setUnsaved?.(projectId, false);
  }, [attachmentImports, projectId]);

  function canLeaveCurrentView() {
    if (documentMediaPending) return false;
    if (activeRoute.kind === 'issues') {
      if (issueEditor.current?.leave() === false) return false;
      if (selection.issue && isNewIssueId(selection.issue)) setSelection(current => ({ ...current, issue: undefined }));
    }
    if (activeRoute.kind === 'issue-session') {
      if (issueSessionRef.current?.leave() === false) return false;
    }
    return true;
  }

  useImperativeHandle(ref, () => ({
    canLeaveCurrentView,
    prepareReset: () => {
      const finishSession = sessionPaneRef.current?.prepareReset();
      const finishComfy = comfyRef.current?.prepareReset();
      return dismissed => {
        finishSession?.(dismissed);
        finishComfy?.(dismissed);
      };
    },
    focusSessionComposer: () => { sessionPaneRef.current?.focusComposer(); },
    discardSession: sessionId => { sessionPaneRef.current?.discard(sessionId); },
  }));

  async function open(reference: ItemReference, { commentId, trigger }: { commentId?: string; trigger?: HTMLElement } = {}): Promise<string | undefined> {
    if (reference.projectId !== projectId || documentMediaPending) return;
    const attempt = ++referenceAttempt.current;
    let resolved: ItemDetail | undefined;
    if (reference.kind === 'document' || commentId || !items.some(item => item.id === reference.id && item.kind === reference.kind)) {
      let reason = '';
      const result = await executor.current({ type: 'get_project_item', projectId, itemId: reference.id, commentId },
        undefined, { handleFailure: 'caller' }).catch((caught: unknown) => {
          reason = commandMessage(caught);
          return null;
        });
      if (attempt !== referenceAttempt.current || mediaPendingNow.current || (trigger && (!trigger.isConnected || trigger.closest('[hidden]')))) return;
      resolved = result?.projectItem;
      if (!resolved || resolved.item.kind !== reference.kind || resolved.error) return reason || resolved?.error || '找不到对应的项目工作项。';
    }
    const targetKind = reference.kind === 'document' ? 'document' : 'issue';
    if (!(activeRoute.kind === 'issues' && targetKind === 'issue' && reference.id === selection.issue) && !canLeaveCurrentView()) return;
    openedReference.current = resolved;
    setNavigation(value => value + 1);
    setSelection(current => ({ ...current, [targetKind]: reference.id }));
    setCommentFocus(commentId ? { itemId: reference.id, commentId, token: crypto.randomUUID() } : undefined);
    commitRoute({ kind: targetKind === 'document' ? 'documents' : 'issues' });
  }

  function locate(taskId: string | undefined, messageId?: string, explicitSessionId?: string) {
    const task = taskId ? snapshot.tasks.find(candidate => candidate.id === taskId) : undefined;
    const targetSessionId = explicitSessionId
      ?? task?.sessionId
      ?? (messageId ? snapshot.conversation?.find(entry => entry.id === messageId)?.sessionId : undefined);
    if (!targetSessionId && !task && !messageId) {
      props.onError('找不到关联执行。');
      return;
    }
    const targetSession = targetSessionId ? snapshot.sessions.find(session => session.id === targetSessionId) : undefined;
    const stayingInSameIssueSession = activeRoute.kind === 'issue-session'
      && targetSession?.kind === 'issue'
      && targetSession.primaryIssueId === activeRoute.issueId;
    if (!stayingInSameIssueSession && !canLeaveCurrentView()) return;
    referenceAttempt.current++;
    const req: SessionWorkRequest = { id: crypto.randomUUID(), sessionId: targetSessionId ?? null, taskId, messageId };
    if (targetSession?.kind === 'comfy' && snapshot.project.template === 'comfyui') {
      setComfyRequest(req);
      commitRoute({ kind: 'comfy' });
      return;
    }
    if (targetSession?.kind === 'issue' && targetSession.primaryIssueId) {
      setSessionRequest(req);
      commitRoute({ kind: 'issue-session', issueId: targetSession.primaryIssueId });
      return;
    }
    const fallbackChat = targetSession?.kind === 'chat'
      ? targetSession.id
      : (snapshot.sessions.find(session => session.kind === 'chat')?.id ?? '');
    setSessionRequest(req);
    commitRoute({ kind: 'chat', sessionId: fallbackChat });
  }

  function enterIssueSession(issueId: string) {
    if (!canLeaveCurrentView()) return;
    referenceAttempt.current++;
    commitRoute({ kind: 'issue-session', issueId });
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => sessionPaneRef.current?.focusComposer());
    }
  }

  function selectSession(sessionId: string) {
    const session = snapshot.sessions.find(candidate => candidate.id === sessionId);
    const next: ProjectRoute = session?.kind === 'comfy'
      ? { kind: 'comfy' }
      : session?.kind === 'issue' && session.primaryIssueId
        ? { kind: 'issue-session', issueId: session.primaryIssueId }
        : { kind: 'chat', sessionId };
    if (JSON.stringify(activeRoute) !== JSON.stringify(next) && !canLeaveCurrentView()) return;
    commitRoute(next);
  }

  const managementKind: 'issue' | 'document' = activeRoute.kind === 'documents' ? 'document' : 'issue';
  const inManagement = activeRoute.kind === 'issues' || activeRoute.kind === 'documents';
  const inSession = activeRoute.kind === 'chat' || activeRoute.kind === 'issue-session';
  const activeIssue = activeRoute.kind === 'issue-session'
    ? (items.find(item => item.kind === 'issue' && item.id === activeRoute.issueId) ?? null)
    : null;

  return (
    <ReferenceNavigation.Provider value={{ projectId, items, open, cancelPending: cancelPendingReference }}>
      <div className="project-workspace" data-view={activeRoute.kind}>
        {snapshot.project.template === 'comfyui' && (
          <div className="workspace-view" hidden={activeRoute.kind !== 'comfy'}>
            <ComfyWorkspace
              {...props}
              ref={comfyRef}
              obscured={props.obscured || activeRoute.kind !== 'comfy'}
              workRequest={comfyRequest}
              onDirty={setComfyDirty}
              onSelectSession={selectSession}
            />
          </div>
        )}
        <div className="workspace-view" hidden={!inSession}>
          <IssueSessionWorkspace
            ref={issueSessionRef}
            snapshot={snapshot}
            snapshotReplayEpoch={props.snapshotReplayEpoch}
            runtime={props.runtime}
            issue={activeIssue}
            chatSessionId={activeRoute.kind === 'chat' ? activeRoute.sessionId : null}
            items={items}
            execute={props.execute}
            busy={props.busy}
            error={props.error}
            onError={props.onError}
            obscured={props.obscured || !inSession}
            visible={inSession}
            workRequest={sessionRequest}
            reviewActions={props.reviewActions}
            onSelectSession={selectSession}
            onSessionDeleted={() => commitRoute(defaultProjectRoute(snapshot))}
            onReloadItems={reload}
            onOpenReference={open}
            onLocateExecution={locate}
            onDirty={setSessionDirty}
            paneRef={sessionPaneRef}
          />
        </div>
        <div className="workspace-view" hidden={!inManagement}>
          <ProjectManagement
            ref={issueEditor}
            searchActive={inManagement && !settingsOverlayOpen}
            navigation={navigation}
            snapshot={snapshot}
            kind={managementKind}
            items={items}
            selectedId={selection[managementKind] ?? null}
            loading={loading}
            documentWarnings={documentWarnings}
            execute={props.execute}
            onSelect={id => {
              referenceAttempt.current++;
              openedReference.current = undefined;
              setNavigation(value => value + 1);
              setSelection(current => ({ ...current, [managementKind]: id }));
              setCommentFocus(undefined);
            }}
            reload={reload}
            onDirty={setManagementDirty}
            onOpen={open}
            onLocate={locate}
            commentFocus={commentFocus}
            takeOpenedReference={takeOpenedReference}
            mediaPending={documentMediaPending}
            onPendingMediaChange={changeDocumentMedia}
            onEnterIssueSession={enterIssueSession}
          />
        </div>
      </div>
    </ReferenceNavigation.Provider>
  );
}
