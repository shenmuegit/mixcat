import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { ProjectItem } from '../shared/project-items';
import type { HumanReviewView, PendingNativeRequest, ProjectSummary, SessionView, TaskView } from '../shared/types';
import { Dialog } from './Dialog';
import type { Execute } from './execute-command';
import { NodeAvatar } from './NodeAvatar';
import { NodeDetailsButton } from './NodeDetailsButton';
import { PixelIcon } from './PixelIcon';
import { PixelNodeStatus } from './PixelNodeStatus';
import { ReviewCount } from './ReviewCount';
import { defaultIssueSessionName, sessionHasActiveWork } from './SessionSettings';

export type SessionIssueDraft = Pick<ProjectItem, 'id' | 'number' | 'title' | 'acceptance'>;

export const sessionStatusLabels: Record<SessionView['status'], string> = {
  idle: '空闲',
  starting: '启动中',
  running: '运行中',
  pausing: '暂停中',
  resuming: '等待续接',
  paused: '已暂停',
  queued: '排队中',
  blocked: '需处理',
  completed: '已完成',
};

const STOPPABLE_STATUSES = new Set<SessionView['status']>(['starting', 'running', 'pausing', 'resuming', 'queued']);
const STOPPABLE_TASK_STATUSES = new Set<TaskView['status']>(['running', 'queued', 'waiting_review']);

export function canStopSession(session: Pick<SessionView, 'id' | 'status'>, tasks: readonly TaskView[]): boolean {
  if (STOPPABLE_STATUSES.has(session.status)) return true;
  return tasks.some(task => task.sessionId === session.id && STOPPABLE_TASK_STATUSES.has(task.status));
}

export function SessionHeader({
  project,
  session,
  issueForDraft,
  draftName,
  tasks,
  humanReviews = [],
  requests = [],
  reconciliationReason,
  pendingReviewCount = 0,
  busy,
  showControlFeedback,
  controlFeedback,
  execute,
  onClose,
  onOpenReviews,
  onRenamed,
  onDeleted,
  onModalChange,
}: {
  project: ProjectSummary;
  session?: SessionView;
  issueForDraft?: SessionIssueDraft;
  draftName?: string;
  tasks: readonly TaskView[];
  humanReviews?: readonly HumanReviewView[];
  requests?: readonly PendingNativeRequest[];
  reconciliationReason?: string;
  pendingReviewCount?: number;
  busy: boolean;
  showControlFeedback: boolean;
  controlFeedback: ReactNode;
  execute: Execute;
  onClose?(): void;
  onOpenReviews?(trigger: HTMLButtonElement): void;
  onRenamed?(updated: SessionView): void;
  onDeleted?(sessionId: string): void;
  onModalChange?(open: boolean): void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [savingRename, setSavingRename] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    setRenaming(false);
    setConfirmDelete(false);
  }, [project.id, session?.id, issueForDraft?.id]);
  useEffect(() => { onModalChange?.(confirmDelete && !!session); }, [confirmDelete, !!session, onModalChange]);

  const normalizedDraftName = draftName?.trim() || undefined;
  const displayName = (session?.name.trim() || undefined) ?? normalizedDraftName ?? (issueForDraft ? defaultIssueSessionName(issueForDraft) : '会话详情');
  const activeWork = session ? sessionHasActiveWork(session, tasks, humanReviews, requests) : false;
  const activeReason = activeWork ? '会话正在运行或仍有待处理任务、核对事项，请先停止或处理后再操作。' : undefined;
  const stoppable = session ? canStopSession(session, tasks) : false;

  async function submitRename(event: FormEvent) {
    event.preventDefault();
    if (!session || savingRename || !renameValue.trim()) return;
    const trimmed = renameValue.trim();
    if (trimmed === session.name) {
      setRenaming(false);
      return;
    }
    setSavingRename(true);
    try {
      const reply = await execute({
        type: 'save_session',
        projectId: project.id,
        session: { id: session.id, revision: session.revision, name: trimmed },
      });
      const updated = reply?.snapshot.selected?.sessions.find(item => item.id === session.id);
      if (reply) {
        setRenaming(false);
        if (updated) onRenamed?.(updated);
      }
    } finally {
      setSavingRename(false);
    }
  }

  async function confirmDeleteSession() {
    if (!session || deleting || activeWork) return;
    const targetId = session.id;
    setDeleting(true);
    try {
      const reply = await execute({ type: 'delete_session', projectId: project.id, sessionId: targetId });
      if (reply) {
        setConfirmDelete(false);
        onDeleted?.(targetId);
      }
    } finally {
      setDeleting(false);
    }
  }

  return <>
    <div className="detail-heading">
      <div className="session-node-title">
        {(session || issueForDraft) && <NodeAvatar name={displayName} sessionId={session?.id} detail />}
        {renaming && session ? (
          <form className="session-rename-form" onSubmit={event => void submitRename(event)}
            onKeyDown={event => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                if (!savingRename) setRenaming(false);
              }
            }}>
            <input
              autoFocus
              aria-label="会话名称"
              maxLength={80}
              required
              value={renameValue}
              onChange={event => setRenameValue(event.target.value)}
            />
            <button type="submit" className="button primary compact" disabled={!renameValue.trim() || savingRename}>
              {savingRename ? '保存中…' : '保存'}
            </button>
            <button type="button" className="button secondary compact" disabled={savingRename} onClick={() => setRenaming(false)}>取消</button>
          </form>
        ) : (
          <h2 key={session?.id ?? issueForDraft?.id ?? 'empty'} title={displayName}>{displayName}</h2>
        )}
        {session && (
          <span className="session-node-status status-chip" data-status={session.status}>
            <PixelNodeStatus value={session.status} />{sessionStatusLabels[session.status]}
          </span>
        )}
        {!session && issueForDraft && (
          <span className="session-node-status status-chip" data-status="idle">
            <PixelNodeStatus value="idle" />待启动
          </span>
        )}
        {session && pendingReviewCount > 0 && onOpenReviews && (
          <button
            type="button"
            className="node-review-marker status-chip"
            data-status="waiting_review"
            aria-label={`待人工核对 ${pendingReviewCount}`}
            onClick={event => onOpenReviews(event.currentTarget)}
          >
            <PixelIcon name="flag" />待人工核对<ReviewCount count={pendingReviewCount} />
          </button>
        )}
        {onClose && <NodeDetailsButton expanded onClick={onClose} />}
      </div>
      {session && <>
        <div className="node-controls">
          <div className="workbench-button-group" role="group" aria-label="会话运行控制">
            <button
              type="button"
              className="button secondary compact"
              disabled={project.status === 'completed' || !!reconciliationReason || ['paused', 'pausing'].includes(session.status)}
              title={reconciliationReason}
              onClick={() => void execute({ type: 'pause_session', projectId: project.id, sessionId: session.id })}
            >暂停</button>
            <button
              type="button"
              className="button secondary compact"
              disabled={!!reconciliationReason || !['paused', 'pausing'].includes(session.status)}
              title={reconciliationReason}
              onClick={() => void execute({ type: 'resume_session', projectId: project.id, sessionId: session.id })}
            >启用</button>
            {stoppable && (
              <button
                type="button"
                className="button secondary compact"
                onClick={() => void execute({ type: 'stop_session', projectId: project.id, sessionId: session.id })}
              >停止</button>
            )}
            <button
              type="button"
              className="button secondary compact"
              disabled={activeWork || busy}
              title={activeReason}
              onClick={() => { setRenameValue(session.name); setRenaming(true); }}
            >重命名</button>
            {session.kind !== 'comfy' && (
              <button
                type="button"
                className="button secondary compact danger-button"
                disabled={activeWork || busy}
                title={activeReason}
                onClick={() => setConfirmDelete(true)}
              >删除会话</button>
            )}
          </div>
        </div>
        {showControlFeedback && controlFeedback}
      </>}
    </div>
    {confirmDelete && session && (
      <Dialog title="删除会话" onClose={() => { if (!deleting) setConfirmDelete(false); }}>
        <div className="form-stack">
          <p>
            {session.kind === 'issue'
              ? `确认清理会话「${session.name}」的聊天与任务记录？关联的 Issue 本身不会被删除。`
              : `确认删除临时会话「${session.name}」？该会话的消息与任务记录将被一并移除。`}
          </p>
          <div className="modal-actions">
            <button type="button" className="button secondary" disabled={deleting} onClick={() => setConfirmDelete(false)}>取消</button>
            <button type="button" className="button secondary danger-button" disabled={deleting || busy || activeWork} title={activeReason} onClick={() => void confirmDeleteSession()}>
              {deleting ? '删除中…' : '确认删除'}
            </button>
          </div>
        </div>
      </Dialog>
    )}
  </>;
}
