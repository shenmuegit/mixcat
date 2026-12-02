import { useId, type FormEvent } from 'react';
import { Icon } from '../../Icon';
import {
  issueBoardAncestors, issueBoardLabels, issueBoardStatuses, issueBoardTypeLabels,
  issueMoveBlock, issueMoveNeedsReason, type BoardIssue, type IssueBoardStatus, type IssueMove,
} from './issue-board-data';

export function IssueBoardStatusLabel({ status }: { status: IssueBoardStatus }) {
  return <span className="issue-board-status-label" data-status={status}>{issueBoardLabels[status]}</span>;
}

export function IssueBoardTime({ value }: { value: string }) {
  return <time dateTime={value} title={value}>{value.slice(5, 16).replace('T', ' ')}</time>;
}

export function IssueBoardDetail({
  issue, issues, edit, saving, onEdit, onClose, onSubmit, onConcurrentEdit, onAncestor,
}: {
  issue: BoardIssue;
  issues: readonly BoardIssue[];
  edit: IssueMove | null;
  saving: boolean;
  onEdit(edit: IssueMove | null): void;
  onClose(): void;
  onSubmit(event: FormEvent<HTMLFormElement>): void;
  onConcurrentEdit(): void;
  onAncestor(issue: BoardIssue): void;
}) {
  const id = useId();
  const ancestors = issueBoardAncestors(issue, issues);
  const block = edit ? issueMoveBlock(issue, edit.destination, issues) : undefined;
  const needsReason = !!edit && issueMoveNeedsReason(issue, edit.destination);
  const currentVersion = !edit || edit.expectedRevision === issue.revision;
  return <aside className="issue-board-detail" aria-labelledby={id}>
    <div className="issue-board-detail-heading">
      <div>
        <span className="issue-board-record-id">{issue.number}</span>
        <h3 id={id} data-board-detail-heading tabIndex={-1}>{issue.title}</h3>
      </div>
      <button type="button" className="review-button issue-board-close" aria-label="关闭详情" onClick={onClose} disabled={saving}>
        <Icon name="close" size={16} />
      </button>
    </div>
    <div className="issue-board-detail-content">
      <div className="issue-board-detail-status">
        <IssueBoardStatusLabel status={issue.status} />
        <span>{issueBoardTypeLabels[issue.type]}</span>
      </div>
      <dl className="issue-board-detail-facts">
        <dt>父级</dt><dd>{ancestors.length ? ancestors.map(item => `${item.number} ${item.title}`).join(' / ') : '根级'}</dd>
        <dt>更新时间</dt><dd><IssueBoardTime value={issue.updatedAt} /></dd>
        <dt>版本</dt><dd>{issue.revision}</dd>
      </dl>
      {issue.description && <p className="issue-board-description">{issue.description}</p>}
      {issue.reason && <div className="issue-board-history"><h4>处理说明</h4><p>{issue.reason}</p></div>}
      {!edit
        ? <button type="button" className="review-button" data-board-start-edit onClick={() => onEdit({
          issueId: issue.id, expectedRevision: issue.revision, destination: issue.status === 'closed' ? 'todo' : issue.status, reason: '',
        })}>更改状态</button>
        : <form className="issue-board-move-form" aria-label="更改 Issue 状态" aria-busy={saving} onSubmit={onSubmit}>
          <label>目标状态
            <select className="review-button" aria-describedby={block ? `${id}-guard` : undefined}
              value={edit.destination} disabled={saving}
              onChange={event => onEdit({ ...edit, destination: event.target.value as IssueBoardStatus })}>
              {issueBoardStatuses.map(status => <option value={status} key={status} disabled={status === 'closed'}>{issueBoardLabels[status]}</option>)}
            </select>
          </label>
          {block && <div className="issue-board-guard">
            <p id={`${id}-guard`} role="status">{block.message}</p>
            {block.ancestor && <button type="button" className="review-button" onClick={() => onAncestor(block.ancestor)} disabled={saving}>
              查看祖先 {block.ancestor.number}
            </button>}
          </div>}
          <label>处理说明{needsReason && <span className="issue-board-needed">必须填写</span>}
            <textarea value={edit.reason} rows={3} maxLength={400} disabled={saving} required={needsReason}
              onChange={event => onEdit({ ...edit, reason: event.target.value })} />
          </label>
          <div className="issue-board-simulation">
            <button type="button" className="review-button" disabled={saving} aria-disabled={!currentVersion}
              onClick={() => { if (currentVersion) onConcurrentEdit(); }}>模拟并行编辑</button>
            {!currentVersion && <p role="status">样例已收到新版本。提交时会核对本次编辑对应的版本。</p>}
          </div>
          <div className="issue-board-move-actions">
            <button type="button" className="review-button" disabled={saving} onClick={() => onEdit(null)}>取消更改</button>
            <button type="submit" className="review-button issue-board-primary"
              disabled={saving || !!block || (needsReason && !edit.reason.trim())}>{saving ? '保存中…' : '确认更改'}</button>
          </div>
        </form>}
    </div>
  </aside>;
}
