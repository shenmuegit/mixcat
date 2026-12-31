import { type CSSProperties, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { issueProgress, issueTypeOf, itemNumber, type ItemSummary } from '../shared/project-items';
import { Icon } from './Icon';
import { issueOwnerLabel } from './IssueDetailPanel';
import { itemStatuses } from './ProjectMarkdown';

export interface ItemTableRow {
  item: ItemSummary;
  depth: number;
  children: boolean;
  expanded: boolean;
}

export type IssueSortField = 'title' | 'updatedAt';
export type IssueSort = { field: IssueSortField; direction: 'ascending' | 'descending' };

const issueColumns = [
  { label: '标题', sortField: 'title' },
  { label: '状态' },
  { label: '类型' },
  { label: '进度' },
  { label: '优先级' },
  { label: '负责人' },
  { label: '更新时间', sortField: 'updatedAt' },
] as const;

const issueTitleOrder = new Intl.Collator('zh-CN', { numeric: true });
export const compareIssuePositions = (a: ItemSummary, b: ItemSummary) => (a.position ?? 0) - (b.position ?? 0) || a.number - b.number;

export function compareIssuesWithSort(a: ItemSummary, b: ItemSummary, issueSort: IssueSort | null) {
  if (!issueSort) return compareIssuePositions(a, b);
  const difference = issueSort.field === 'title'
    ? issueTitleOrder.compare(a.title, b.title)
    : (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0);
  return (issueSort.direction === 'ascending' ? difference : -difference) || compareIssuePositions(a, b);
}

export interface IssueTreeTableProps {
  items: readonly ItemSummary[];
  issueItems: readonly ItemSummary[];
  issueById: ReadonlyMap<string, ItemSummary>;
  visibleCount: number;
  tableRows: readonly ItemTableRow[];
  matchingIds: ReadonlySet<string>;
  selectedId: string | null;
  loading: boolean;
  searchPending: boolean;
  searchFailed: boolean;
  filtering: boolean;
  pending: boolean;
  issueSort: IssueSort | null;
  draggingTodo: string | null;
  dropTarget: { id: string; position: 'before' | 'inside' | 'after' } | null;
  onChangeSort(field: IssueSortField): void;
  onToggleExpand(id: string): void;
  onOpenIssue(id: string): void;
  onMoveIssue(id: string, parentId: string | null, beforeId?: string | null): void;
  onDragStateChange(draggingId: string | null, dropTarget: { id: string; position: 'before' | 'inside' | 'after' } | null): void;
}

export function IssueTreeTable({
  items,
  issueItems,
  issueById,
  visibleCount,
  tableRows,
  matchingIds,
  selectedId,
  loading,
  searchPending,
  searchFailed,
  filtering,
  pending,
  issueSort,
  draggingTodo,
  dropTarget,
  onChangeSort,
  onToggleExpand,
  onOpenIssue,
  onMoveIssue,
  onDragStateChange,
}: IssueTreeTableProps) {
  const maxDepth = tableRows.reduce((max, row) => Math.max(max, row.depth), 0);
  const todoEditable = !pending;

  let dropIndicator = dropTarget;
  if (dropTarget?.position === 'after') {
    const index = tableRows.findIndex(row => row.item.id === dropTarget.id);
    let last = index;
    while (index >= 0 && last + 1 < tableRows.length && tableRows[last + 1].depth > tableRows[index].depth) last++;
    if (last >= 0) dropIndicator = { ...dropTarget, id: tableRows[last].item.id };
  }

  function rowDropPosition(event: ReactDragEvent) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const offset = (event.clientY - bounds.top) / bounds.height;
    return offset < 0.25 ? 'before' : offset > 0.75 ? 'after' : 'inside';
  }

  function siblingsOf(row: ItemSummary, excludeId?: string) {
    return issueItems.filter(candidate => candidate.id !== excludeId && candidate.parentId === row.parentId).sort(compareIssuePositions);
  }

  function dropTodo(event: ReactDragEvent, row?: ItemSummary) {
    if (!todoEditable) return;
    event.preventDefault();
    event.stopPropagation();
    onDragStateChange(null, null);
    const id = event.dataTransfer.getData('application/x-mixcat-todo');
    if (!id || id === row?.id) return;
    if (!row) { onMoveIssue(id, null); return; }
    const position = rowDropPosition(event);
    if (position === 'inside') { onMoveIssue(id, row.id); return; }
    const siblings = siblingsOf(row, id);
    const index = siblings.findIndex(candidate => candidate.id === row.id);
    onMoveIssue(id, row.parentId, position === 'before' ? row.id : siblings[index + 1]?.id ?? null);
  }

  function moveWithKeyboard(event: ReactKeyboardEvent, row: ItemSummary) {
    if (!todoEditable || !event.altKey || event.ctrlKey || event.metaKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const siblings = siblingsOf(row);
    const index = siblings.findIndex(candidate => candidate.id === row.id);
    if (event.key === 'ArrowUp' && index > 0) onMoveIssue(row.id, row.parentId, siblings[index - 1].id);
    else if (event.key === 'ArrowDown' && index < siblings.length - 1) onMoveIssue(row.id, row.parentId, siblings[index + 2]?.id ?? null);
  }

  return (
    <div className={`item-table-scroll issue-table-scroll${visibleCount ? '' : ' is-compact'}`} role="region" aria-label="Issue 表格" aria-busy={loading || searchPending} tabIndex={0}>
      <table className="item-table issue-table todo-table" aria-label="Issue 列表" style={{ '--issue-tree-indent': `${maxDepth * 18}px` } as CSSProperties}>
        <thead>
          <tr>
            {issueColumns.map((column, index) => {
              const { label } = column;
              const field = 'sortField' in column ? column.sortField : undefined;
              if (!field) return <th key={label} scope="col">{label}</th>;
              const direction = issueSort?.field === field ? issueSort.direction : undefined;
              const sortAction = direction === 'ascending' ? '升序，切换为降序'
                : direction === 'descending' ? '降序，恢复手动顺序'
                : issueSort ? '，按升序排列' : '，当前为手动顺序，按升序排列';
              const rootColumn = index === 0;
              return (
                <th
                  key={label}
                  scope="col"
                  aria-sort={direction}
                  className={rootColumn ? `todo-root-drop${draggingTodo ? ' is-dragging' : ''}` : undefined}
                  title={rootColumn && draggingTodo ? '拖到此处移至根级' : undefined}
                  onDragOver={event => { if (todoEditable && draggingTodo && rootColumn) { event.preventDefault(); onDragStateChange(draggingTodo, null); } }}
                  onDrop={event => { if (rootColumn) dropTodo(event); }}
                >
                  {rootColumn && draggingTodo ? '拖到此处移至根级' : (
                    <button type="button" className="issue-sort-button" aria-label={`${label}${sortAction}`} aria-disabled={pending || undefined} onClick={() => onChangeSort(field)}>
                      {label}
                      <span className="issue-sort-arrow" aria-hidden="true" data-direction={direction}>
                        <Icon name="chevronDown" size={direction ? 14 : 10} />
                        {!direction && <Icon name="chevronDown" size={10} />}
                      </span>
                    </button>
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {!visibleCount && !searchFailed && (
            <tr className="issue-empty-row">
              <td colSpan={7} className="management-empty">
                <span role="status">{searchPending ? '正在搜索 Issue…' : loading ? '正在读取…' : filtering ? '没有匹配的 Issue，请调整搜索或筛选条件。' : '还没有 Issue'}</span>
              </td>
            </tr>
          )}
          {tableRows.map(({ item: row, depth, children, expanded }) => {
            const owner = issueOwnerLabel(row.ownerId);
            const parent = issueById.get(row.parentId ?? '');
            const context = filtering && !matchingIds.has(row.id);
            const progress = issueItems.some(candidate => candidate.parentId === row.id) ? issueProgress(items, row.id) : null;
            const updatedAt = new Date(row.updatedAt).toLocaleString(undefined, { hourCycle: 'h23' });
            const titleButton = (
              <button
                type="button"
                className="item-title issue-title management-row-main"
                data-item-id={row.id}
                data-issue-id={row.id}
                title={`${row.title} · Alt+↑/↓ 调整同级顺序`}
                aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                onKeyDown={event => moveWithKeyboard(event, row)}
                aria-label={`${itemNumber(row)} ${row.title}，第${depth + 1}级${parent ? `，父 Issue ${itemNumber(parent)} ${parent.title}` : ''}${context ? '，匹配结果的上级' : ''}`}
                aria-expanded={selectedId === row.id}
              >
                <strong>{row.title}</strong>
                <span className="issue-title-meta">
                  <span className="item-number issue-number">{itemNumber(row)}</span>
                  {context && <span className="todo-context">上级</span>}
                  <time className="issue-title-updated" dateTime={row.updatedAt} aria-hidden="true">{updatedAt}</time>
                </span>
              </button>
            );
            return (
              <tr
                key={row.id}
                className={`management-row${context ? ' is-ancestor' : ''}${selectedId === row.id ? ' is-selected' : ''}`}
                data-todo-id={row.id}
                data-issue-row={row.id}
                data-drop-position={dropTarget?.id === row.id ? dropTarget.position : undefined}
                data-drop-indicator={dropIndicator?.id === row.id ? dropIndicator.position : undefined}
                draggable={todoEditable}
                onDragStart={event => {
                  if (!todoEditable) return;
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('application/x-mixcat-todo', row.id);
                  onDragStateChange(row.id, dropTarget);
                }}
                onDragEnd={() => onDragStateChange(null, null)}
                onDragOver={event => {
                  if (!todoEditable || !draggingTodo || draggingTodo === row.id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  const position = rowDropPosition(event);
                  if (dropTarget?.id !== row.id || dropTarget.position !== position) {
                    onDragStateChange(draggingTodo, { id: row.id, position });
                  }
                }}
                onDragLeave={event => {
                  if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                    onDragStateChange(draggingTodo, null);
                  }
                }}
                onDrop={event => dropTodo(event, row)}
                onClick={() => onOpenIssue(row.id)}
              >
                <td style={{ paddingLeft: 12 + depth * 18 }}>
                  <div className="todo-title-cell">
                    {children ? (
                      <button
                        type="button"
                        className="tree-toggle"
                        aria-label={`${expanded ? '折叠' : '展开'} ${itemNumber(row)} ${row.title}`}
                        aria-expanded={expanded}
                        disabled={filtering}
                        title={filtering ? '筛选时展示匹配项的上级路径' : undefined}
                        onClick={event => {
                          event.stopPropagation();
                          onToggleExpand(row.id);
                        }}
                      >
                        <Icon name="chevron" size={14} />
                      </button>
                    ) : <span className="tree-toggle" />}
                    {titleButton}
                  </div>
                </td>
                <td><span className="item-status issue-status status-chip" data-status={row.archived ? 'archived' : row.status}>{row.archived ? '已归档' : itemStatuses[row.status]}</span></td>
                <td>{{ task: '普通任务', bug: '缺陷', enhancement: '功能改进', requirement: '需求' }[issueTypeOf(row)]}</td>
                <td><span className="todo-progress">{progress?.total ? `${progress.completed}/${progress.total}` : '—'}</span></td>
                <td><span className={`item-priority issue-priority priority-${row.priority}`}>{{ low: '低', normal: '普通', high: '高' }[row.priority]}</span></td>
                <td title={owner}>{owner}</td>
                <td><time dateTime={row.updatedAt} title={updatedAt}>{updatedAt}</time></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
