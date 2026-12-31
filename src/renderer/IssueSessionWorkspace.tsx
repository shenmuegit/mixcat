import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type FormEvent, type Ref } from 'react';
import {
  issueTypeOf,
  itemNumber,
  type ItemDetail,
  type ItemMutation,
  type ItemSummary,
  type ProjectItem,
} from '../shared/project-items';
import type { AppSnapshot, ProjectSnapshot } from '../shared/types';
import { commandMessage, type Execute } from './execute-command';
import type { ReviewAction } from './HumanReviews';
import {
  draftOf,
  hasDraftChanges,
  IssueDetailPanel,
  issueFieldsChanged,
  issueFilterStatuses,
  mergeOlderItemDetail,
  QuickCreateIssueDialog,
  type ItemDraft,
} from './IssueDetailPanel';
import { itemStatuses, type OpenProjectReference } from './ProjectMarkdown';
import { SessionPane, type SessionPaneHandle, type SessionWorkRequest } from './SessionPane';

interface PendingStatusTransition {
  mode: 'edit' | 'reopen';
  targetStatus: 'open' | 'doing' | 'blocked' | 'done' | 'canceled';
  reason: string;
}

const isEnded = (status: ProjectItem['status']) => status === 'done' || status === 'canceled';

function synthesizeProjectItem(source: ItemSummary | ProjectItem, detail: ItemDetail | null): ProjectItem {
  if (detail && detail.item.id === source.id && detail.item.revision >= source.revision) {
    return detail.item;
  }
  const hasFullFields = 'acceptance' in source && 'comments' in source;
  return {
    ...source,
    body: detail?.item.id === source.id ? detail.item.body : (hasFullFields ? source.body : source.excerpt),
    acceptance: detail?.item.id === source.id ? detail.item.acceptance : (hasFullFields ? source.acceptance : ''),
    comments: detail?.item.id === source.id ? detail.item.comments : (hasFullFields ? source.comments : []),
  };
}

function findUnfinishedDescendants(items: readonly ItemSummary[], rootId: string): ItemSummary[] {
  const active = items.filter(item => item.kind === 'issue' && !item.archived);
  const unfinished: ItemSummary[] = [];
  const queue = [rootId];
  const seen = new Set<string>([rootId]);
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const child of active) {
      if (child.parentId !== parentId || seen.has(child.id)) continue;
      seen.add(child.id);
      if (!isEnded(child.status)) unfinished.push(child);
      queue.push(child.id);
    }
  }
  return unfinished;
}

export interface IssueSessionWorkspaceHandle {
  leave(): boolean;
  busy(): boolean;
}

export interface IssueSessionWorkspaceProps {
  snapshot: ProjectSnapshot;
  snapshotReplayEpoch?: number;
  runtime: AppSnapshot['runtime'];
  issue: ItemSummary | ProjectItem | null;
  chatSessionId?: string | null;
  items: readonly ItemSummary[];
  execute: Execute;
  busy: boolean;
  error: string | null;
  onError(error: string): void;
  obscured?: boolean;
  visible?: boolean;
  workRequest?: SessionWorkRequest;
  reviewActions?: Map<string, ReviewAction>;
  onSelectSession?(sessionId: string): void;
  onSessionDeleted?(sessionId: string): void;
  onReloadItems?(): Promise<void>;
  onOpenReference?: OpenProjectReference;
  onLocateExecution?(taskId: string | undefined, messageId?: string, sessionId?: string): void;
  onDirty?(dirty: boolean): void;
  paneRef?: Ref<SessionPaneHandle>;
  ref?: Ref<IssueSessionWorkspaceHandle>;
}

export function IssueSessionWorkspace({
  snapshot,
  snapshotReplayEpoch = 0,
  runtime,
  issue,
  chatSessionId = null,
  items,
  execute,
  busy,
  error,
  onError,
  obscured = false,
  visible = true,
  workRequest,
  reviewActions,
  onSelectSession,
  onSessionDeleted,
  onReloadItems,
  onOpenReference,
  onLocateExecution,
  onDirty,
  paneRef,
  ref,
}: IssueSessionWorkspaceProps) {
  const projectId = snapshot.project.id;
  const issueId = issue?.id ?? null;

  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [pendingTransitions, setPendingTransitions] = useState<Record<string, PendingStatusTransition>>({});
  const [topBarError, setTopBarError] = useState('');
  const [savingTopBar, setSavingTopBar] = useState(false);
  const [creatingSubIssue, setCreatingSubIssue] = useState(false);

  const [detailDrafts, setDetailDrafts] = useState<Record<string, ItemDraft>>({});
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const [detailError, setDetailError] = useState('');
  const [detailPending, setDetailPending] = useState(false);
  const [sessionDirty, setSessionDirty] = useState(false);

  const savingTopBarRef = useRef(false);
  const detailPendingRef = useRef(false);
  const discardedIssueRef = useRef<string | null>(null);
  const requestEpoch = useRef(0);
  const executor = useRef(execute);
  executor.current = execute;

  const pendingTransition = issueId ? (pendingTransitions[issueId] ?? null) : null;
  const commentDraft = issueId ? (commentDrafts[issueId] ?? '') : '';
  const storedDetailDraft = issueId ? detailDrafts[issueId] : undefined;

  function setIssueTransition(targetId: string, value: PendingStatusTransition | null) {
    if (value) discardedIssueRef.current = null;
    setPendingTransitions(current => {
      if (!value) {
        if (!(targetId in current)) return current;
        const next = { ...current };
        delete next[targetId];
        return next;
      }
      return { ...current, [targetId]: value };
    });
  }

  function setIssueCommentDraft(targetId: string, text: string) {
    if (text.trim()) discardedIssueRef.current = null;
    setCommentDrafts(current => {
      if (!text) {
        if (!(targetId in current)) return current;
        const next = { ...current };
        delete next[targetId];
        return next;
      }
      return { ...current, [targetId]: text };
    });
  }

  const resolvedIssue = useMemo(
    () => (issue ? synthesizeProjectItem(issue, detail) : null),
    [issue, detail],
  );

  const loadIssueDetail = useCallback(async (targetId: string) => {
    const generation = ++requestEpoch.current;
    const reply = await executor.current(
      { type: 'get_project_item', projectId, itemId: targetId },
      undefined,
      { handleFailure: 'caller' },
    ).catch(() => null);
    if (generation !== requestEpoch.current) return;
    const loaded = reply?.projectItem;
    if (!loaded) return;
    setDetail(loaded);
    setDetailDrafts(current => (
      current[targetId] && hasDraftChanges(current[targetId])
        ? current
        : { ...current, [targetId]: draftOf(loaded) }
    ));
  }, [projectId]);

  useEffect(() => {
    discardedIssueRef.current = null;
    setTopBarError('');
    setDetailError('');
    setCreatingSubIssue(false);
    if (!issueId) {
      setDetail(null);
      setDetailsOpen(false);
      return;
    }
    void loadIssueDetail(issueId);
    return () => { requestEpoch.current++; };
  }, [issueId, loadIssueDetail]);

  useEffect(() => {
    if (issueId) void loadIssueDetail(issueId);
  }, [issueId, snapshot.managementRevision, loadIssueDetail]);

  const activeDetailDraft = useMemo<ItemDraft | null>(() => {
    if (!resolvedIssue) return null;
    if (storedDetailDraft && storedDetailDraft.item.id === resolvedIssue.id) return storedDetailDraft;
    return {
      item: structuredClone(resolvedIssue),
      hash: detail?.item.id === resolvedIssue.id ? detail.hash : null,
      dirty: false,
      reason: '',
      path: '',
    };
  }, [resolvedIssue, storedDetailDraft, detail]);

  const isBusy = () => savingTopBarRef.current || detailPendingRef.current;

  function leaveIssueSession(): boolean {
    if (!issueId) return true;
    if (isBusy()) return false;
    if (discardedIssueRef.current === issueId) return true;
    const hasUnsaved = (!!activeDetailDraft && (hasDraftChanges(activeDetailDraft) || !!activeDetailDraft.reason.trim()))
      || !!commentDraft.trim()
      || !!pendingTransition?.reason.trim();
    if (hasUnsaved && !window.confirm('放弃当前 Issue 的未保存内容？')) return false;
    discardedIssueRef.current = issueId;
    requestEpoch.current++;
    setDetailDrafts(current => {
      if (!(issueId in current)) return current;
      const next = { ...current };
      if (detail?.item.id === issueId) next[issueId] = draftOf(detail);
      else delete next[issueId];
      return next;
    });
    setIssueCommentDraft(issueId, '');
    setIssueTransition(issueId, null);
    setTopBarError('');
    setDetailError('');
    setCreatingSubIssue(false);
    return true;
  }

  useImperativeHandle(ref, () => ({ leave: leaveIssueSession, busy: isBusy }));

  const hasUnsavedIssueState = Object.values(detailDrafts).some(d => hasDraftChanges(d) || !!d.reason.trim())
    || Object.values(commentDrafts).some(text => !!text.trim())
    || Object.values(pendingTransitions).some(t => !!t.reason.trim());
  const combinedDirty = sessionDirty || hasUnsavedIssueState;

  useEffect(() => { onDirty?.(combinedDirty); }, [combinedDirty, onDirty]);

  function applySavedDetail(saved: ItemDetail) {
    setDetail(saved);
    setDetailDrafts(current => (
      current[saved.item.id] && hasDraftChanges(current[saved.item.id])
        ? current
        : { ...current, [saved.item.id]: draftOf(saved) }
    ));
  }

  async function handleTopBarStatusChange(nextStatus: PendingStatusTransition['targetStatus']) {
    if (!resolvedIssue || savingTopBarRef.current) return;
    if (nextStatus === resolvedIssue.status) {
      setIssueTransition(resolvedIssue.id, null);
      setTopBarError('');
      return;
    }
    const wasEnded = isEnded(resolvedIssue.status);
    const nextEnded = isEnded(nextStatus);
    if (wasEnded || nextEnded) {
      setIssueTransition(resolvedIssue.id, {
        mode: wasEnded && !nextEnded ? 'reopen' : 'edit',
        targetStatus: nextStatus,
        reason: pendingTransition?.reason ?? '',
      });
      setTopBarError('');
      return;
    }
    setIssueTransition(resolvedIssue.id, null);
    setTopBarError('');
    savingTopBarRef.current = true;
    setSavingTopBar(true);
    try {
      const reply = await execute({
        type: 'update_project_item',
        projectId,
        input: {
          request_id: crypto.randomUUID(),
          operation: 'edit',
          id: resolvedIssue.id,
          expected_revision: resolvedIssue.revision,
          status: nextStatus,
        },
      }, undefined, { handleFailure: 'caller' });
      if (reply?.projectItem) {
        applySavedDetail(reply.projectItem);
        await onReloadItems?.();
      }
    } catch (caught) {
      setTopBarError(commandMessage(caught) || '状态更新未完成，请重试。');
    } finally {
      savingTopBarRef.current = false;
      setSavingTopBar(false);
    }
  }

  async function handleTopBarPriorityChange(nextPriority: ProjectItem['priority']) {
    if (!resolvedIssue || savingTopBarRef.current || nextPriority === resolvedIssue.priority) return;
    setTopBarError('');
    savingTopBarRef.current = true;
    setSavingTopBar(true);
    try {
      const reply = await execute({
        type: 'update_project_item',
        projectId,
        input: {
          request_id: crypto.randomUUID(),
          operation: 'edit',
          id: resolvedIssue.id,
          expected_revision: resolvedIssue.revision,
          priority: nextPriority,
        },
      }, undefined, { handleFailure: 'caller' });
      if (reply?.projectItem) {
        applySavedDetail(reply.projectItem);
        await onReloadItems?.();
      }
    } catch (caught) {
      setTopBarError(commandMessage(caught) || '优先级更新未完成，请重试。');
    } finally {
      savingTopBarRef.current = false;
      setSavingTopBar(false);
    }
  }

  async function submitReasonTransition(event: FormEvent) {
    event.preventDefault();
    if (!resolvedIssue || !pendingTransition || savingTopBarRef.current) return;
    const trimmedReason = pendingTransition.reason.trim();
    if (!trimmedReason) {
      setTopBarError(pendingTransition.mode === 'reopen' ? '重开需要填写处理说明。' : '完成或取消需要填写处理说明。');
      return;
    }
    setTopBarError('');
    savingTopBarRef.current = true;
    setSavingTopBar(true);
    try {
      const input: ItemMutation = pendingTransition.mode === 'reopen' && pendingTransition.targetStatus === 'open'
        ? {
            request_id: crypto.randomUUID(),
            operation: 'reopen',
            id: resolvedIssue.id,
            expected_revision: resolvedIssue.revision,
            reason: trimmedReason,
          }
        : {
            request_id: crypto.randomUUID(),
            operation: 'edit',
            id: resolvedIssue.id,
            expected_revision: resolvedIssue.revision,
            status: pendingTransition.targetStatus,
            reason: trimmedReason,
          };
      const reply = await execute(
        { type: 'update_project_item', projectId, input },
        undefined,
        { handleFailure: 'caller' },
      );
      if (reply?.projectItem) {
        setIssueTransition(resolvedIssue.id, null);
        setTopBarError('');
        applySavedDetail(reply.projectItem);
        await onReloadItems?.();
      }
    } catch (caught) {
      let message = commandMessage(caught) || '状态变更未完成，请核对后重试。';
      if (isEnded(pendingTransition.targetStatus) && message.includes('未完成子项')) {
        const unfinished = findUnfinishedDescendants(items, resolvedIssue.id);
        if (unfinished.length > 0) {
          message = `${message}（${unfinished.map(child => itemNumber(child)).join('、')}）`;
        }
      }
      setTopBarError(message);
    } finally {
      savingTopBarRef.current = false;
      setSavingTopBar(false);
    }
  }

  function editDetailDraft(patch: Partial<ProjectItem>) {
    if (!activeDetailDraft || !resolvedIssue) return;
    discardedIssueRef.current = null;
    const baseline = detail?.item.id === resolvedIssue.id ? detail.item : resolvedIssue;
    const nextItem = { ...activeDetailDraft.item, ...patch };
    setDetailDrafts(current => ({
      ...current,
      [resolvedIssue.id]: {
        ...activeDetailDraft,
        item: nextItem,
        dirty: nextItem.revision !== baseline.revision || issueFieldsChanged(nextItem, baseline),
      },
    }));
  }

  async function mutateDetail(input: Omit<ItemMutation, 'request_id'>): Promise<ItemDetail | null> {
    if (detailPendingRef.current || !resolvedIssue) return null;
    setDetailError('');
    detailPendingRef.current = true;
    setDetailPending(true);
    try {
      const withReason = activeDetailDraft?.reason.trim() && input.reason === undefined
        ? { ...input, reason: activeDetailDraft.reason.trim() }
        : input;
      const reply = await execute(
        { type: 'update_project_item', projectId, input: { ...withReason, request_id: crypto.randomUUID() } },
        undefined,
        { handleFailure: 'caller' },
      );
      const saved = reply?.projectItem ?? null;
      if (saved) {
        setDetail(saved);
        setDetailDrafts(current => ({ ...current, [saved.item.id]: draftOf(saved) }));
        await onReloadItems?.();
      }
      return saved;
    } catch (caught) {
      setDetailError(commandMessage(caught) || '保存未完成，输入仍在当前窗口。');
      return null;
    } finally {
      detailPendingRef.current = false;
      setDetailPending(false);
    }
  }

  async function saveDetailForm(event?: FormEvent) {
    event?.preventDefault();
    if (!activeDetailDraft || detailPending) return;
    const { item } = activeDetailDraft;
    if (!item.title.trim()) {
      setDetailError('请填写标题。');
      return;
    }
    await mutateDetail({
      operation: 'edit',
      id: item.id,
      expected_revision: item.revision,
      title: item.title,
      body: item.body,
      acceptance: item.acceptance,
      ownerId: item.ownerId,
      priority: item.priority,
      issueType: issueTypeOf(item),
      status: item.status,
      ...(activeDetailDraft.reason.trim() ? { reason: activeDetailDraft.reason.trim() } : {}),
    });
  }

  const boundIssueSession = resolvedIssue
    ? snapshot.sessions.find(session => session.kind === 'issue' && session.primaryIssueId === resolvedIssue.id)
    : undefined;
  const issueForDraft = resolvedIssue && !boundIssueSession
    ? {
        id: resolvedIssue.id,
        number: resolvedIssue.number,
        title: resolvedIssue.title,
        acceptance: resolvedIssue.acceptance,
      }
    : undefined;
  const effectiveSessionId = resolvedIssue ? (boundIssueSession?.id ?? null) : chatSessionId;

  const freshDetail = resolvedIssue && detail?.item.id === resolvedIssue.id ? detail : null;
  const conflicted = !!activeDetailDraft
    && hasDraftChanges(activeDetailDraft)
    && !!freshDetail
    && !freshDetail.error
    && freshDetail.item.revision !== activeDetailDraft.item.revision;
  const canManageDetail = !!activeDetailDraft && !detailPending && !activeDetailDraft.dirty;
  const acceptancePreview = resolvedIssue?.acceptance.replace(/\s+/g, ' ').trim() ?? '';

  return (
    <main
      className={`session-workspace${resolvedIssue ? ' issue-session-workspace' : ' chat-session-workspace'}${resolvedIssue && detailsOpen ? ' with-issue-details' : ''}`}
      aria-label={resolvedIssue ? `${itemNumber(resolvedIssue)} 执行工作区` : '临时会话工作区'}
    >
      {resolvedIssue && (
        <header className="issue-session-topbar" aria-label="当前 Issue 上下文">
          <div className="issue-topbar-main">
            <div className="issue-topbar-identity">
              <span className="issue-topbar-code">@{itemNumber(resolvedIssue)}</span>
              <strong className="issue-topbar-title" title={resolvedIssue.title}>{resolvedIssue.title}</strong>
            </div>

            <div className="issue-topbar-controls">
              <label className="issue-topbar-field">
                <span className="visually-hidden">状态</span>
                <select
                  aria-label="Issue 状态"
                  disabled={savingTopBar || resolvedIssue.archived}
                  value={pendingTransition?.targetStatus ?? resolvedIssue.status}
                  onChange={event => void handleTopBarStatusChange(event.target.value as PendingStatusTransition['targetStatus'])}
                >
                  {issueFilterStatuses.map(status => (
                    <option key={status} value={status}>{itemStatuses[status]}</option>
                  ))}
                </select>
              </label>

              {isEnded(resolvedIssue.status) && !pendingTransition && !resolvedIssue.archived && (
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={savingTopBar}
                  onClick={() => {
                    setIssueTransition(resolvedIssue.id, { mode: 'reopen', targetStatus: 'open', reason: '' });
                    setTopBarError('');
                  }}
                >
                  重新打开
                </button>
              )}

              <label className="issue-topbar-field">
                <span className="visually-hidden">优先级</span>
                <select
                  aria-label="Issue 优先级"
                  disabled={savingTopBar || resolvedIssue.archived}
                  value={resolvedIssue.priority}
                  onChange={event => void handleTopBarPriorityChange(event.target.value as ProjectItem['priority'])}
                >
                  <option value="low">低优先级</option>
                  <option value="normal">普通优先级</option>
                  <option value="high">高优先级</option>
                </select>
              </label>

              <span
                className={`issue-topbar-acceptance${acceptancePreview ? '' : ' is-empty'}`}
                title={resolvedIssue.acceptance || undefined}
              >
                {acceptancePreview ? `验收：${acceptancePreview}` : '未填写验收条件'}
              </span>

              <div className="issue-topbar-actions">
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={savingTopBar || resolvedIssue.archived || isEnded(resolvedIssue.status)}
                  onClick={() => setCreatingSubIssue(true)}
                >
                  ＋ 子 Issue
                </button>
                <button
                  type="button"
                  className={`button secondary compact${detailsOpen ? ' active' : ''}`}
                  aria-expanded={detailsOpen}
                  onClick={() => setDetailsOpen(open => !open)}
                >
                  详情与讨论
                </button>
              </div>
            </div>
          </div>

          {pendingTransition && (
            <form
              className="issue-reason-popover"
              aria-label="状态变更处理说明"
              onSubmit={event => void submitReasonTransition(event)}
            >
              <span className="issue-reason-target">
                {pendingTransition.mode === 'reopen'
                  ? '重新打开 Issue'
                  : `切换为「${itemStatuses[pendingTransition.targetStatus]}」`}
              </span>
              <input
                autoFocus
                aria-label="处理说明"
                maxLength={4000}
                placeholder={pendingTransition.mode === 'reopen' ? '填写重新打开的处理说明' : '填写完成或取消的处理说明'}
                value={pendingTransition.reason}
                disabled={savingTopBar}
                onChange={event => {
                  const reason = event.target.value;
                  if (pendingTransition) setIssueTransition(resolvedIssue.id, { ...pendingTransition, reason });
                  if (topBarError) setTopBarError('');
                }}
              />
              <button type="submit" className="button primary compact" disabled={savingTopBar}>
                {savingTopBar ? '提交中…' : '确认'}
              </button>
              <button
                type="button"
                className="button secondary compact"
                disabled={savingTopBar}
                onClick={() => { setIssueTransition(resolvedIssue.id, null); setTopBarError(''); }}
              >
                取消
              </button>
            </form>
          )}

          {topBarError && (
            <p className="inline-error issue-topbar-error" role="alert">{topBarError}</p>
          )}
        </header>
      )}

      <div className="issue-session-body">
        <div className="issue-session-main">
          <SessionPane
            ref={paneRef}
            snapshot={snapshot}
            snapshotReplayEpoch={snapshotReplayEpoch}
            runtime={runtime}
            execute={execute}
            sessionId={effectiveSessionId}
            issueForDraft={issueForDraft}
            busy={busy}
            error={error}
            onError={onError}
            obscured={obscured || creatingSubIssue}
            visible={visible}
            workRequest={workRequest}
            reviewActions={reviewActions}
            onDirty={setSessionDirty}
            onSelect={id => {
              const target = snapshot.sessions.find(s => s.id === id);
              if (id !== boundIssueSession?.id && !(resolvedIssue && (!target || target.primaryIssueId === resolvedIssue.id))) {
                onSelectSession?.(id);
              }
            }}
            onDeleted={id => { if (!resolvedIssue) onSessionDeleted?.(id); }}
          />
        </div>

        {resolvedIssue && detailsOpen && activeDetailDraft && (
          <aside className="issue-session-detail-pane management-detail" aria-label="Issue 详情与讨论">
            <IssueDetailPanel
              snapshot={snapshot}
              items={items}
              draft={activeDetailDraft}
              fresh={freshDetail}
              commentDraft={commentDraft}
              pending={detailPending}
              issueBusy={isBusy()}
              canManage={canManageDetail}
              conflicted={conflicted}
              error={detailError}
              execute={execute}
              onEdit={editDetailDraft}
              onReasonChange={reason => {
                if (reason.trim()) discardedIssueRef.current = null;
                setDetailDrafts(current => ({ ...current, [resolvedIssue.id]: { ...activeDetailDraft, reason } }));
              }}
              onAcceptConflictBaseline={() => {
                if (!freshDetail) return;
                discardedIssueRef.current = null;
                setDetailDrafts(current => ({
                  ...current,
                  [resolvedIssue.id]: {
                    ...activeDetailDraft,
                    item: { ...activeDetailDraft.item, revision: freshDetail.item.revision },
                    hash: freshDetail.hash,
                  },
                }));
              }}
              onSave={saveDetailForm}
              onMoveParent={parentId => {
                if (!canManageDetail) return;
                void mutateDetail({
                  operation: 'move',
                  id: activeDetailDraft.item.id,
                  expected_revision: activeDetailDraft.item.revision,
                  parentId,
                  beforeId: null,
                });
              }}
              onMutate={mutateDetail}
              onCommentChange={text => setIssueCommentDraft(resolvedIssue.id, text)}
              onSubmitComment={async () => {
                if (!commentDraft.trim()) return;
                const saved = await mutateDetail({
                  operation: 'comment',
                  id: activeDetailDraft.item.id,
                  expected_revision: activeDetailDraft.item.revision,
                  body: commentDraft,
                });
                if (saved) setIssueCommentDraft(resolvedIssue.id, '');
              }}
              onLoadOlder={freshDetail?.nextCursor ? async () => {
                const generation = ++requestEpoch.current;
                detailPendingRef.current = true;
                setDetailPending(true);
                try {
                  const reply = await execute({
                    type: 'get_project_item',
                    projectId,
                    itemId: activeDetailDraft.item.id,
                    cursor: freshDetail.nextCursor!,
                  });
                  const older = reply?.projectItem;
                  if (older && generation === requestEpoch.current) {
                    setDetail(current => current?.item.id === activeDetailDraft.item.id ? mergeOlderItemDetail(current, older) : current);
                  }
                } finally {
                  detailPendingRef.current = false;
                  setDetailPending(false);
                }
              } : undefined}
              onCreateChild={() => setCreatingSubIssue(true)}
              onClose={() => setDetailsOpen(false)}
              onOpenReference={onOpenReference ?? (() => {})}
              onLocate={onLocateExecution ?? (() => {})}
            />
          </aside>
        )}
      </div>

      {creatingSubIssue && resolvedIssue && (
        <QuickCreateIssueDialog
          projectId={projectId}
          parentIssue={resolvedIssue}
          execute={execute}
          onClose={() => setCreatingSubIssue(false)}
          onCreated={async () => {
            setCreatingSubIssue(false);
            await onReloadItems?.();
          }}
        />
      )}
    </main>
  );
}
