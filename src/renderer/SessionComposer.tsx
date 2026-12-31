import { useLayoutEffect, useRef, type FormEvent, type ReactNode, type RefObject } from 'react';
import type { ItemReference, WorkContext } from '../shared/project-items';
import type { AppCommand, ConversationEntry, NativeInput, SessionView, TaskView } from '../shared/types';
import { describeCurrentActivity, isCurrentActivity } from './Conversation';
import type { Execute } from './execute-command';
import { Icon } from './Icon';
import { PixelIcon } from './PixelIcon';
import { PixelNodeStatus } from './PixelNodeStatus';
import { ReferenceEditor } from './ReferenceEditor';
import { SessionAttachmentsGroup, type AttachmentPreviewTarget } from './SessionAttachments';
import { sessionStatusLabels } from './SessionHeader';
import { SessionMessageQueue } from './SessionMessageQueue';

export function SessionActivityStrip({
  projectId,
  session,
  runningTask,
  sessionEntries,
  foregroundActivity,
}: {
  projectId: string;
  session: SessionView;
  runningTask?: TaskView;
  sessionEntries: readonly ConversationEntry[];
  foregroundActivity: boolean;
}) {
  const ongoing = runningTask && sessionEntries.findLast(entry => entry.direction === 'event' && isCurrentActivity(entry, runningTask, sessionEntries));
  const activityDescription = ongoing ? describeCurrentActivity(ongoing) : '';
  const activitySequence = ongoing?.seq ?? 0;
  const replayedActivity = !!ongoing?.fromHistory;
  const activityText = useRef<HTMLSpanElement>(null);
  const activityFade = useRef<Animation | undefined>(undefined);
  const previousActivity = useRef({
    projectId, sessionId: session.id, taskId: runningTask?.id,
    latestSequence: activitySequence, description: activityDescription, descriptions: new Map<number, string>(),
  });

  useLayoutEffect(() => {
    const previous = previousActivity.current;
    const sameSession = previous.projectId === projectId && previous.sessionId === session.id;
    const sameTask = sameSession && previous.taskId === runningTask?.id;
    const seenSequence = sameTask ? previous.latestSequence : 0;
    const descriptions = sameTask ? previous.descriptions : new Map<number, string>();
    const earlierDescription = descriptions.get(activitySequence);
    const updatedRecord = earlierDescription !== undefined && earlierDescription !== activityDescription;
    const changed = !sameTask || previous.description !== activityDescription;
    if (!foregroundActivity && runningTask && descriptions.size) {
      for (const entry of sessionEntries) {
        if (descriptions.has(entry.seq) && isCurrentActivity(entry, runningTask, sessionEntries)) {
          descriptions.set(entry.seq, describeCurrentActivity(entry));
        }
      }
    }
    if (activitySequence) descriptions.set(activitySequence, activityDescription);
    previousActivity.current = {
      projectId, sessionId: session.id, taskId: runningTask?.id,
      latestSequence: Math.max(seenSequence, activitySequence), description: activityDescription, descriptions,
    };
    if (!sameSession || !foregroundActivity || !activityDescription || replayedActivity
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      activityFade.current?.cancel();
      return;
    }
    if (!changed) return;
    activityFade.current?.cancel();
    if (activitySequence > seenSequence || updatedRecord) {
      activityFade.current = activityText.current?.animate([{ opacity: 0.65 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
    }
  }, [activityDescription, activitySequence, foregroundActivity, sessionEntries, projectId, replayedActivity, runningTask, session.id]);

  useLayoutEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const stopFade = () => { if (motion.matches) activityFade.current?.cancel(); };
    motion.addEventListener('change', stopFade);
    return () => { motion.removeEventListener('change', stopFade); activityFade.current?.cancel(); };
  }, []);

  if (!['starting', 'running', 'pausing', 'paused', 'resuming'].includes(session.status)) return null;
  return <div key={session.id} className="current-activity" role="status" data-status={session.status} data-pulse={foregroundActivity ? '' : undefined}>
    <PixelNodeStatus value={session.status} motion={foregroundActivity ? 'live' : undefined} />
    <span className="activity-label">{sessionStatusLabels[session.status]}</span>
    {activityDescription && <span ref={activityText} className="activity-copy" title={activityDescription}>{activityDescription}</span>}
  </div>;
}

export function SessionComposer({
  projectId,
  selected,
  isIssueDraft,
  issueDraftCode,
  draftKey,
  targetDisplayName,
  hidden,
  busy,
  sendingMessage,
  snapshotReplayEpoch,
  foregroundConversation,
  pendingTasks,
  queuedMessages,
  runningTask,
  deliveryNotice,
  controlFeedback,
  references,
  draftText,
  draftAttachments,
  draftContext,
  tiles,
  attaching,
  importPending,
  attachmentError,
  attachmentErrorId,
  composerRef,
  composerContextRef,
  setJumpTarget,
  execute,
  onSend,
  onDraftTextChange,
  onClearWorkContext,
  onAttach,
  onPreviewAttachment,
  onRemoveAttachment,
  onQueueAction,
  onRetryTask,
}: {
  projectId: string;
  selected?: SessionView;
  isIssueDraft: boolean;
  issueDraftCode: string;
  draftKey: string;
  targetDisplayName: string;
  hidden: boolean;
  busy: boolean;
  sendingMessage: boolean;
  snapshotReplayEpoch: number;
  foregroundConversation: boolean;
  pendingTasks: number;
  queuedMessages: TaskView[];
  runningTask?: TaskView;
  deliveryNotice: string;
  controlFeedback: ReactNode;
  references: ItemReference[];
  draftText: string;
  draftAttachments: NativeInput[];
  draftContext?: WorkContext;
  tiles: readonly { item: NativeInput; departing: boolean }[];
  attaching: boolean;
  importPending: boolean;
  attachmentError?: string;
  attachmentErrorId: string;
  composerRef: RefObject<HTMLFormElement | null>;
  composerContextRef: RefObject<HTMLDivElement | null>;
  setJumpTarget(element: HTMLDivElement | null): void;
  execute: Execute;
  onSend(event: FormEvent): void;
  onDraftTextChange(text: string): void;
  onClearWorkContext(): void;
  onAttach(): void;
  onPreviewAttachment(preview: AttachmentPreviewTarget): void;
  onRemoveAttachment(item: NativeInput, index: number): void;
  onQueueAction(command: AppCommand & { sessionId: string }, trigger: HTMLButtonElement): void;
  onRetryTask(task: TaskView): void;
}) {
  return <form ref={composerRef} data-session-id={draftKey} className="task-composer node-composer" hidden={hidden} onSubmit={onSend}>
    <div className="composer-header">
      <label htmlFor="task-instruction" onClick={() => composerRef.current?.querySelector<HTMLElement>('#task-instruction')?.focus()}>
        发送给 <strong title={targetDisplayName}>{targetDisplayName}</strong>
      </label>
      {pendingTasks > 0 && <span>{pendingTasks} 条排队中</span>}
      <div className="session-jump-slot" ref={setJumpTarget} />
    </div>
    <div ref={composerContextRef} className="session-composer-context">
      {deliveryNotice && <p className="session-delivery-note" role="status"><Icon name="bolt" size={14} />{deliveryNotice}</p>}
      {selected && controlFeedback}
      {selected && (
        <SessionMessageQueue
          messages={queuedMessages}
          active={runningTask}
          paused={['paused', 'pausing', 'resuming'].includes(selected.status)}
          busy={busy}
          scope={`${projectId}:${selected.id}:${snapshotReplayEpoch}`}
          foreground={foregroundConversation}
          onSteer={(task, trigger) => {
            if (runningTask?.turnId) onQueueAction({
              type: 'steer_session_message', projectId, sessionId: selected.id,
              taskId: task.id, activeTaskId: runningTask.id, expectedTurnId: runningTask.turnId,
            }, trigger);
          }}
          onCheck={(_task, trigger) => onQueueAction({ type: 'read_history', projectId, sessionId: selected.id }, trigger)}
          onRetry={onRetryTask}
        />
      )}
      {(references.length > 0 || (selected?.kind !== 'issue' && draftContext?.primaryIssueId)) && <p className="composer-work-context">
        {references.length > 0 && <span>已引用 {references.length} 个工作项</span>}
        {selected?.kind !== 'issue' && draftContext?.primaryIssueId && <>
          <span>已关联 Issue</span><button type="button" className="text-button" onClick={onClearWorkContext}>解除工作关联</button>
        </>}
      </p>}
      {selected && <SessionAttachmentsGroup projectId={projectId} sessionId={selected.id} tiles={tiles} attachments={draftAttachments} onPreview={onPreviewAttachment} onRemove={onRemoveAttachment} />}
      {attachmentError && <p id={attachmentErrorId} className="inline-error session-attachment-error" role="alert">添加附件失败。{attachmentError}</p>}
    </div>
    {attaching && <span className="visually-hidden" role="status">正在选择或导入附件…</span>}
    <div className="session-editor">
      <ReferenceEditor
        key={draftKey}
        submitOnEnter
        id="task-instruction"
        projectId={projectId}
        value={draftText}
        onChange={onDraftTextChange}
        execute={execute}
        label="会话消息"
        placeholder={isIssueDraft ? `围绕 @${issueDraftCode} 输入首条执行指令，@ 引用项目内容` : '输入消息，@ 引用项目内容'}
        rows={3}
      />
      <div className="composer-bottom">
        <button
          type="button"
          className="text-button session-attach"
          disabled={isIssueDraft || importPending}
          title={isIssueDraft ? '发送首条消息创建会话后可添加附件' : undefined}
          aria-describedby={attachmentError ? attachmentErrorId : undefined}
          onClick={onAttach}
        >
          <PixelIcon name="plus" />{attaching ? '添加中…' : '添加附件'}
        </button>
        <button type="submit" className="button primary session-send" disabled={busy || sendingMessage || (!draftText.trim() && !draftAttachments.length)}>
          <PixelIcon name="arrow-up" />{sendingMessage ? '发送中…' : '发送'}
        </button>
      </div>
    </div>
  </form>;
}
