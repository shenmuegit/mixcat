import { useId, useState, type ComponentProps, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import {
  issueTypeOf,
  itemNumber,
  type IssueOwnerId,
  type ItemActor,
  type ItemDetail,
  type ItemMutation,
  type ItemReference,
  type ItemSummary,
  type ProjectItem,
} from '../shared/project-items';
import type { ProjectSnapshot, SessionView } from '../shared/types';
import { Dialog } from './Dialog';
import { commandMessage, type Execute } from './execute-command';
import { Icon } from './Icon';
import { LinkAction } from './LinkAction';
import { PathBreadcrumb } from './PathBreadcrumb';
import { itemStatuses, ProjectMarkdown, type OpenProjectReference } from './ProjectMarkdown';
import { referenceIcon } from './ProjectReferenceToken';
import { ReferenceEditor } from './ReferenceEditor';

export interface ItemDraft {
  item: ProjectItem;
  hash: string | null;
  dirty: boolean;
  reason: string;
  path: string;
}

export const issueFilterStatuses = ['open', 'doing', 'blocked', 'done', 'canceled'] as const;
export const unassignedOwner = ':unassigned';
export const newIssueFields = {
  title: '',
  body: '',
  acceptance: '',
  status: 'open',
  priority: 'normal',
  ownerId: null,
  issueType: 'task',
} as const;

export const draftOf = (detail: ItemDetail): ItemDraft => ({
  item: structuredClone(detail.item),
  hash: detail.hash,
  dirty: false,
  reason: '',
  path: detail.item.path ?? '',
});

export function mergeOlderItemDetail(current: ItemDetail, older: ItemDetail): ItemDetail {
  return {
    ...older,
    focusedComment: current.focusedComment,
    item: { ...older.item, comments: [...older.item.comments, ...current.item.comments] },
    references: [...older.references, ...current.references],
    referenceLabels: { ...older.referenceLabels, ...current.referenceLabels },
    backlinks: [...older.backlinks, ...current.backlinks],
    events: [...older.events, ...current.events],
    taskIds: [...older.taskIds, ...current.taskIds],
    referenceErrors: [...(older.referenceErrors ?? []), ...(current.referenceErrors ?? [])],
  };
}

export const isNewIssueId = (id: string) => id.startsWith('new-issue:');

export const hasDraftChanges = (draft?: ItemDraft) =>
  !!draft && (draft.dirty || (!isNewIssueId(draft.item.id) && draft.path !== (draft.item.path ?? '')));

export function issueFieldsChanged(item: ProjectItem, baseline: ProjectItem | typeof newIssueFields) {
  return item.title !== baseline.title
    || item.body !== baseline.body
    || item.acceptance !== baseline.acceptance
    || item.status !== baseline.status
    || item.priority !== baseline.priority
    || item.ownerId !== baseline.ownerId
    || issueTypeOf(item) !== ('kind' in baseline ? issueTypeOf(baseline) : baseline.issueType);
}

export function issueOwnerLabel(id: IssueOwnerId | string | undefined): string {
  if (!id || id === unassignedOwner) return '未分配';
  if (id === 'user') return '我';
  if (id === 'agent') return 'Agent';
  return id;
}

export function issueActorLabel(actor: ItemActor, sessions: readonly SessionView[]): string {
  if (actor.kind === 'user') return '我';
  if (actor.kind === 'external') return '外部工具';
  return sessions.find(session => session.id === actor.sessionId)?.name ?? '已移除会话';
}

export function parseOwnerSelectValue(value: string): IssueOwnerId {
  if (value === 'user' || value === 'agent') return value;
  return null;
}

export function IssueSelect({ children, ...props }: ComponentProps<'select'>) {
  return (
    <span className="issue-select-control">
      <select {...props}>{children}</select>
      <Icon name="chevron" size={14} />
    </span>
  );
}

export function ReferenceAction({
  reference,
  commentId,
  children,
  title,
  presentation = 'sidebar',
  onOpen,
}: {
  reference: ItemReference;
  commentId?: string;
  children: ReactNode;
  title?: string;
  presentation?: 'sidebar' | 'reading' | 'editing';
  onOpen: OpenProjectReference;
}) {
  const [failure, setFailure] = useState('');
  const failureId = useId();
  async function follow(event: MouseEvent<HTMLButtonElement>) {
    const trigger = event.currentTarget;
    const label = trigger.textContent?.trim() || reference.id;
    setFailure('');
    const reason = await onOpen(reference, { commentId, trigger });
    if (reason) setFailure(`无法打开「${label}」。${reason}`);
  }
  const description = failure ? failureId : undefined;
  return <>
    {presentation === 'sidebar'
      ? <LinkAction aria-describedby={description} onClick={follow}>{children}</LinkAction>
      : presentation === 'editing'
        ? (
          <button type="button" className="project-reference-token" data-reference-id={reference.id} title={title} aria-describedby={description} onClick={follow}>
            <Icon name={referenceIcon(reference.kind)} size={16} /><span>{children}</span>
          </button>
        )
        : <button type="button" className="item-reference" title={title} aria-describedby={description} onClick={follow}>{children}</button>}
    {failure && (
      <span id={failureId} className={presentation === 'sidebar' ? 'reference-failure reference-failure-row' : 'reference-failure'} role="alert">
        {failure}
      </span>
    )}
  </>;
}

export function ItemRelationsSection({
  projectId,
  items,
  fresh,
  onOpen,
  onLocate,
}: {
  projectId: string;
  items: readonly ItemSummary[];
  fresh: ItemDetail | null;
  onOpen: OpenProjectReference;
  onLocate(taskId: string | undefined, messageId?: string, sessionId?: string): void;
}) {
  return (
    <section className="item-links">
      <h2>引用了</h2>
      {fresh?.references.length ? fresh.references.map(reference => {
        const target = items.find(item => item.id === reference.id && item.kind === reference.kind);
        const key = `${reference.kind}:${reference.id}`;
        const savedLabel = fresh.referenceLabels?.[key];
        const label = target ? `${itemNumber(target)} ${target.title}${target.archived ? '（已归档）' : ''}` : savedLabel || '查看引用记录';
        return <ReferenceAction key={key} reference={reference} onOpen={onOpen}>{label}</ReferenceAction>;
      }) : <p>暂无已保存引用</p>}
      <h2>被引用</h2>
      {fresh?.backlinks.length ? fresh.backlinks.map(link => {
        const key = link.messageId ?? `${link.kind}:${link.itemId}:${link.commentId ?? ''}`;
        return (link.taskId || link.sessionId)
          ? (
            <LinkAction key={key} data-message-id={link.messageId} icon="back" onClick={() => onLocate(link.taskId, link.messageId, link.sessionId)}>
              {link.title} · 会话消息
            </LinkAction>
          )
          : (
            <ReferenceAction key={key} reference={{ projectId, kind: link.kind, id: link.itemId }} commentId={link.commentId} onOpen={onOpen}>
              {link.title}{link.commentId && ' · 评论'}
            </ReferenceAction>
          );
      }) : <p>暂无反向引用</p>}
      {fresh?.referenceErrors?.map(message => <p className="inline-warning" key={message}>{message}</p>)}
    </section>
  );
}

export interface IssueDetailPanelProps {
  snapshot: ProjectSnapshot;
  items: readonly ItemSummary[];
  draft: ItemDraft;
  fresh: ItemDetail | null;
  commentDraft: string;
  pending: boolean;
  issueBusy: boolean;
  canManage: boolean;
  conflicted: boolean;
  error: string;
  ancestors?: { id: string; label: string; open(): void }[];
  execute: Execute;
  onEdit(patch: Partial<ProjectItem>): void;
  onReasonChange(reason: string): void;
  onAcceptConflictBaseline(): void;
  onSave(event?: FormEvent): void;
  onMoveParent(parentId: string | null): void;
  onMutate(input: Omit<ItemMutation, 'request_id'>): Promise<ItemDetail | null>;
  onCommentChange(text: string): void;
  onSubmitComment(): Promise<void>;
  onLoadOlder?(): Promise<void>;
  onCreateChild?(parentId: string): void;
  onEnterSession?(issueId: string): void;
  onClose?(): void;
  onOpenReference: OpenProjectReference;
  onLocate(taskId: string | undefined, messageId?: string, sessionId?: string): void;
}

export function IssueDetailPanel({
  snapshot,
  items,
  draft,
  fresh,
  commentDraft,
  pending,
  issueBusy,
  canManage,
  conflicted,
  error,
  ancestors = [],
  execute,
  onEdit,
  onReasonChange,
  onAcceptConflictBaseline,
  onSave,
  onMoveParent,
  onMutate,
  onCommentChange,
  onSubmitComment,
  onLoadOlder,
  onCreateChild,
  onEnterSession,
  onClose,
  onOpenReference,
  onLocate,
}: IssueDetailPanelProps) {
  const projectId = snapshot.project.id;
  const { item } = draft;
  const creatingIssue = isNewIssueId(item.id);
  const discussion = fresh
    ? [
        ...(fresh.focusedComment && !fresh.item.comments.some(comment => comment.id === fresh.focusedComment!.id) ? [fresh.focusedComment] : []),
        ...fresh.item.comments,
      ]
    : [];

  return <>
    <div className="item-detail-actions">
      {!creatingIssue && onClose && (
        <PathBreadcrumb
          label="Issue 路径"
          root={{ id: 'issues', label: 'Issue', open: onClose }}
          ancestors={ancestors}
          current={item.title}
        />
      )}
      {creatingIssue
        ? <span className="item-detail-state">{item.parentId ? '新建子 Issue' : '新建 Issue'}</span>
        : item.archived && <span className="item-detail-state">已归档</span>}
      {!creatingIssue && onCreateChild && (
        <button
          type="button"
          className="text-button"
          disabled={!canManage || item.archived || ['done', 'canceled'].includes(item.status)}
          onClick={() => onCreateChild(item.id)}
        >
          ＋ 子 Issue
        </button>
      )}
      {onClose && (
        <button type="button" className="icon-button" disabled={issueBusy} onClick={onClose} aria-label="关闭 Issue 详情" title="关闭详情">
          <Icon name="close" size={16} />
        </button>
      )}
    </div>

    {error && <p className="inline-error" role="alert">{error}</p>}
    {fresh?.error && <p className="inline-error" role="alert">{fresh.error}</p>}

    {conflicted && fresh && (
      <section className="draft-conflict" role="alert">
        <strong>内容已有新版本，当前输入仍在窗口中</strong>
        <details>
          <summary>比较最新内容：{fresh.item.title} · {itemStatuses[fresh.item.status]}</summary>
          <ProjectMarkdown text={`${fresh.item.body}\n\n${fresh.item.acceptance}`} />
        </details>
        <button type="button" className="button secondary" onClick={onAcceptConflictBaseline}>
          已手动合并，更新保存基线
        </button>
      </section>
    )}

    <form className="management-form" key={item.id} onSubmit={event => onSave(event)}>
      <fieldset disabled={issueBusy || item.archived}>
        <label>
          标题
          <input
            aria-label="工作项标题"
            required
            maxLength={200}
            value={item.title}
            onChange={event => onEdit({ title: event.target.value })}
          />
        </label>
        <div className="item-fields">
          <label>
            状态
            <IssueSelect
              aria-label="工作项状态"
              disabled={creatingIssue}
              value={item.status}
              onChange={event => onEdit({ status: event.target.value as ProjectItem['status'] })}
            >
              {issueFilterStatuses.map(status => (
                <option key={status} value={status}>{itemStatuses[status]}</option>
              ))}
            </IssueSelect>
          </label>
          <label>
            优先级
            <select
              aria-label="优先级"
              value={item.priority}
              onChange={event => onEdit({ priority: event.target.value as ProjectItem['priority'] })}
            >
              <option value="low">低</option>
              <option value="normal">普通</option>
              <option value="high">高</option>
            </select>
          </label>
          <label>
            负责人
            <IssueSelect
              aria-label="负责人"
              title={issueOwnerLabel(item.ownerId)}
              value={item.ownerId ?? ''}
              onChange={event => onEdit({ ownerId: parseOwnerSelectValue(event.target.value) })}
            >
              <option value="">未分配</option>
              <option value="user">我</option>
              <option value="agent">Agent</option>
            </IssueSelect>
          </label>
          <label>
            类型
            <select
              aria-label="Issue 类型"
              value={issueTypeOf(item)}
              onChange={event => onEdit({ issueType: event.target.value as ProjectItem['issueType'] })}
            >
              <option value="task">普通任务</option>
              <option value="bug">缺陷</option>
              <option value="enhancement">功能改进</option>
              <option value="requirement">需求</option>
            </select>
          </label>
        </div>

        {!creatingIssue && !item.archived && (
          <div className="todo-structure">
            <label>
              父 Issue
              <select
                aria-label="父 Issue"
                disabled={!canManage}
                value={item.parentId ?? ''}
                onChange={event => onMoveParent(event.target.value || null)}
              >
                <option value="">根级</option>
                {items
                  .filter(other => other.kind === 'issue' && !other.archived && other.id !== item.id)
                  .map(other => (
                    <option key={other.id} value={other.id}>{itemNumber(other)} · {other.title}</option>
                  ))}
              </select>
            </label>
          </div>
        )}

        <label onClick={event => event.currentTarget.querySelector<HTMLElement>('[aria-label=工作项正文][contenteditable=true]')?.focus()}>
          正文
          <ReferenceEditor
            projectId={projectId}
            value={item.body}
            onChange={body => onEdit({ body })}
            execute={execute}
            label="工作项正文"
            rows={7}
            disabled={issueBusy || item.archived}
          />
        </label>
        <label onClick={event => event.currentTarget.querySelector<HTMLElement>('[aria-label=验收说明][contenteditable=true]')?.focus()}>
          验收说明
          <ReferenceEditor
            projectId={projectId}
            value={item.acceptance}
            onChange={acceptance => onEdit({ acceptance })}
            execute={execute}
            label="验收说明"
            rows={3}
            disabled={issueBusy || item.archived}
          />
        </label>
        <label>
          处理说明
          <input
            aria-label="处理说明"
            value={draft.reason}
            placeholder="完成、取消或重开时填写实际依据"
            onChange={event => onReasonChange(event.target.value)}
          />
        </label>

        <div className="item-save-actions">
          <button className="button primary" disabled={pending || item.archived || conflicted || (creatingIssue && !item.title.trim())}>
            {creatingIssue ? '创建 Issue' : '保存'}
          </button>
          {creatingIssue && onClose && (
            <button type="button" className="button secondary" onClick={onClose}>取消</button>
          )}
          {['done', 'canceled'].includes(item.status) && !creatingIssue && (
            <button
              type="button"
              className="button secondary"
              disabled={!canManage}
              onClick={() => void onMutate({ operation: 'reopen', id: item.id, expected_revision: item.revision, reason: draft.reason })}
            >
              重新打开
            </button>
          )}
        </div>
      </fieldset>
    </form>

    {!creatingIssue && <>
      {!item.archived && onEnterSession && (
        <div className="item-dispatch">
          <button
            type="button"
            className="button primary compact"
            disabled={issueBusy}
            onClick={() => onEnterSession(item.id)}
          >
            进入执行会话
          </button>
          <small>打开此 Issue 唯一绑定的专属执行会话</small>
        </div>
      )}

      <ItemRelationsSection projectId={projectId} items={items} fresh={fresh} onOpen={onOpenReference} onLocate={onLocate} />

      {!!fresh?.taskIds.length && (
        <section className="item-links">
          <h2>关联执行</h2>
          {fresh.taskIds.map(id => {
            const task = snapshot.tasks.find(candidate => candidate.id === id);
            const sessionName = snapshot.sessions.find(session => session.id === task?.sessionId)?.name ?? '已移除会话';
            return (
              <button className="text-button" type="button" key={id} onClick={() => onLocate(id, undefined, task?.sessionId)}>
                {sessionName} · {task?.status ?? '未知'}
              </button>
            );
          })}
        </section>
      )}

      <section className="item-comments">
        <h2>讨论</h2>
        {discussion.map(comment => (
          <article tabIndex={-1} id={`comment-${comment.id}`} key={comment.id}>
            <small>{issueActorLabel(comment.author, snapshot.sessions)} · {new Date(comment.createdAt).toLocaleString()}</small>
            <ProjectMarkdown text={comment.body} historical />
          </article>
        ))}
        {!item.archived && <>
          <ReferenceEditor
            key={item.id}
            projectId={projectId}
            label="Issue 评论"
            value={commentDraft}
            onChange={onCommentChange}
            execute={execute}
            rows={3}
            disabled={pending}
          />
          <button
            type="button"
            className="button secondary"
            disabled={!canManage || !commentDraft.trim()}
            onClick={() => void onSubmitComment()}
          >
            发表评论
          </button>
          {draft.dirty && <small>保存修改后可发表评论。</small>}
        </>}
      </section>

      {fresh?.nextCursor && onLoadOlder && (
        <button type="button" className="text-button" disabled={pending} onClick={() => void onLoadOlder()}>
          加载更早的引用、讨论和记录
        </button>
      )}

      <details className="item-history">
        <summary>修改记录（{fresh?.events.length ?? 0}）</summary>
        {fresh?.events.slice().reverse().map(event => (
          <p key={event.id}>
            <strong>{issueActorLabel(event.actor, snapshot.sessions)}</strong>
            {' · '}
            {({
              create: '新建', edit: '编辑', move: '移动', archive: '归档', restore: '恢复',
              reopen: '重开', comment: '发表评论', register: '纳入文档', relink: '重新关联',
              external_edit: '外部修改', delete: '删除',
            } as Record<string, string>)[event.operation] ?? event.operation}
            {' · '}
            {new Date(event.at).toLocaleString()}
            {event.reason && <span> — {event.reason}</span>}
          </p>
        ))}
      </details>

      <div className="item-archive">
        {item.archived ? (
          <button
            type="button"
            className="button secondary"
            disabled={pending}
            onClick={() => void onMutate({ operation: 'restore', id: item.id, expected_revision: item.revision })}
          >
            恢复子树
          </button>
        ) : (
          <button
            type="button"
            className="text-button danger-button"
            disabled={!canManage || conflicted}
            onClick={() => void onMutate({ operation: 'archive', id: item.id, expected_revision: item.revision })}
          >
            归档 Issue
          </button>
        )}
      </div>
    </>}
  </>;
}

export function QuickCreateIssueDialog({
  projectId,
  parentIssue,
  execute,
  onClose,
  onCreated,
}: {
  projectId: string;
  parentIssue?: Pick<ProjectItem, 'id' | 'number' | 'title'> | null;
  execute: Execute;
  onClose(): void;
  onCreated(detail: ItemDetail): void;
}) {
  const [title, setTitle] = useState('');
  const [issueType, setIssueType] = useState<ProjectItem['issueType']>('task');
  const [priority, setPriority] = useState<ProjectItem['priority']>('normal');
  const [ownerId, setOwnerId] = useState<IssueOwnerId>(null);
  const [acceptance, setAcceptance] = useState('');
  const [body, setBody] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [requestId] = useState(() => crypto.randomUUID());

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving || !title.trim()) return;
    setSaving(true);
    setError('');
    try {
      const reply = await execute({
        type: 'update_project_item',
        projectId,
        input: {
          request_id: requestId,
          operation: 'create',
          kind: 'issue',
          parentId: parentIssue?.id ?? null,
          title: title.trim(),
          issueType,
          priority,
          ownerId,
          acceptance,
          body,
        },
      }, undefined, { handleFailure: 'caller' });
      if (reply?.projectItem) {
        onCreated(reply.projectItem);
      } else {
        setError('创建结果尚未确认，请核对后重试。');
      }
    } catch (caught) {
      setError(commandMessage(caught) || '创建 Issue 失败。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      title={parentIssue ? `新建子 Issue（父项 ${itemNumber({ kind: 'issue', number: parentIssue.number })}）` : '新建根级 Issue'}
      closeDisabled={saving}
      onClose={() => { if (!saving) onClose(); }}
    >
      <form className="form-stack" onSubmit={event => void submit(event)}>
        {error && <p className="inline-error" role="alert">{error}</p>}
        <label>
          标题
          <input
            autoFocus
            aria-label="新 Issue 标题"
            required
            maxLength={200}
            value={title}
            placeholder="例如：支持顶栏内联状态变更"
            onChange={event => setTitle(event.target.value)}
          />
        </label>
        <div className="item-fields">
          <label>
            类型
            <select aria-label="新 Issue 类型" value={issueType} onChange={event => setIssueType(event.target.value as ProjectItem['issueType'])}>
              <option value="task">普通任务</option>
              <option value="bug">缺陷</option>
              <option value="enhancement">功能改进</option>
              <option value="requirement">需求</option>
            </select>
          </label>
          <label>
            优先级
            <select aria-label="新 Issue 优先级" value={priority} onChange={event => setPriority(event.target.value as ProjectItem['priority'])}>
              <option value="low">低</option>
              <option value="normal">普通</option>
              <option value="high">高</option>
            </select>
          </label>
          <label>
            负责人
            <select aria-label="新 Issue 负责人" value={ownerId ?? ''} onChange={event => setOwnerId(parseOwnerSelectValue(event.target.value))}>
              <option value="">未分配</option>
              <option value="user">我</option>
              <option value="agent">Agent</option>
            </select>
          </label>
        </div>
        <label>
          验收说明（可选）
          <textarea
            aria-label="新 Issue 验收说明"
            rows={2}
            value={acceptance}
            placeholder="完成后应满足的可核验条件"
            onChange={event => setAcceptance(event.target.value)}
          />
        </label>
        <label>
          补充说明（可选）
          <textarea
            aria-label="新 Issue 正文"
            rows={3}
            value={body}
            placeholder="背景、范围或具体要求"
            onChange={event => setBody(event.target.value)}
          />
        </label>
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={saving} onClick={onClose}>取消</button>
          <button type="submit" className="button primary" disabled={saving || !title.trim()}>
            {saving ? '创建中…' : '创建 Issue'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
