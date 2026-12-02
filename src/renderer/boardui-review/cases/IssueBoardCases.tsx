import { useId, useLayoutEffect, useEffect, useRef, useState, type CSSProperties, type DragEvent, type FormEvent, type KeyboardEvent } from 'react';
import { Icon } from '../../Icon';
import type { ReviewCase } from '../types';
import { IssueBoardDetail, IssueBoardStatusLabel, IssueBoardTime } from './IssueBoardDetail';
import {
  applyIssueBoardMove, issueBoardAncestors, issueBoardComparator, issueBoardLabels, issueBoardStatuses,
  issueBoardTree, issueBoardTypeLabels, issueMoveBlock, issueMoveNeedsReason, reviewIssues,
  type BoardIssue, type IssueBoardSort, type IssueBoardStatus, type IssueMove,
} from './issue-board-data';
import './issue-board-cases.css';

type IssueView = 'board' | 'tree';
type ScrollRecord = { left: number; top: number };
const arrowKeys = ['ArrowUp', 'ArrowDown', 'Home', 'End'];

function moveWithinList(event: KeyboardEvent<HTMLButtonElement>, list: HTMLElement) {
  if (!arrowKeys.includes(event.key)) return;
  const buttons = [...list.querySelectorAll<HTMLButtonElement>('button[data-issue-open]')];
  const index = buttons.indexOf(event.currentTarget);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
    : Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)));
  event.preventDefault();
  buttons[next]?.focus();
}

function IssueBoardCase({ template, reducedMotion }: { template: boolean; reducedMotion: boolean }) {
  const [issues, setIssues] = useState(reviewIssues);
  const [view, setView] = useState<IssueView>('board');
  const [viewChanged, setViewChanged] = useState(false);
  const [filter, setFilter] = useState<IssueBoardStatus | ''>('');
  const [sort, setSort] = useState<IssueBoardSort>('position');
  const [detailId, setDetailId] = useState<string | null>(null);
  const [edit, setEdit] = useState<IssueMove | null>(null);
  const [submitted, setSubmitted] = useState<IssueMove | null>(null);
  const [notice, setNotice] = useState<{ success: boolean; message: string } | null>(null);
  const [moved, setMoved] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropStatus, setDropStatus] = useState<IssueBoardStatus | null>(null);
  const [columnFocus, setColumnFocus] = useState<Partial<Record<IssueBoardStatus, string>>>({});
  const [overlay, setOverlay] = useState(true);
  const screen = useRef<HTMLElement>(null);
  const filterControl = useRef<HTMLSelectElement>(null);
  const scroll = useRef(new Map<string, ScrollRecord>());
  const origin = useRef<string | null>(null);
  const restoreAfterClose = useRef<{ id: string | null; reveal: boolean } | null>(null);
  const restoreEditButton = useRef(false);
  const id = useId();
  const detail = issues.find(issue => issue.id === detailId);
  const dragging = issues.find(issue => issue.id === dragId);
  const statuses = filter ? [filter] : issueBoardStatuses;
  const compare = issueBoardComparator(sort);
  const treeRows = issueBoardTree(issues, filter, sort);
  const activeView = () => screen.current?.querySelector<HTMLElement>(`[data-board-view="${view}"]`);

  function rememberScroll() {
    activeView()?.querySelectorAll<HTMLElement>('[data-board-scroll]').forEach(element => {
      scroll.current.set(element.dataset.boardScroll!, { left: element.scrollLeft, top: element.scrollTop });
    });
  }

  function restoreScroll() {
    activeView()?.querySelectorAll<HTMLElement>('[data-board-scroll]').forEach(element => {
      const previous = scroll.current.get(element.dataset.boardScroll!);
      if (previous) element.scrollTo({ ...previous, behavior: 'instant' });
    });
  }

  useLayoutEffect(() => {
    const element = screen.current;
    if (!element) return;
    const measure = () => setOverlay(element.clientWidth < 960);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (detailId) {
      screen.current?.querySelector<HTMLElement>('[data-board-detail-heading]')?.focus({ preventScroll: true });
      return;
    }
    const target = restoreAfterClose.current;
    restoreAfterClose.current = null;
    restoreScroll();
    if (!target) return;
    const button = [...(activeView()?.querySelectorAll<HTMLButtonElement>('[data-issue-open]') ?? [])]
      .find(control => control.dataset.issueOpen === target.id);
    if (button && target.reveal) button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    (button ?? filterControl.current)?.focus({ preventScroll: true });
  }, [detailId, view]);

  const editorOpen = !!edit;
  useLayoutEffect(() => {
    if (editorOpen) screen.current?.querySelector<HTMLSelectElement>('.issue-board-move-form select')?.focus({ preventScroll: true });
    else if (restoreEditButton.current) {
      restoreEditButton.current = false;
      screen.current?.querySelector<HTMLButtonElement>('[data-board-start-edit]')?.focus({ preventScroll: true });
    }
  }, [editorOpen]);

  useEffect(() => {
    if (!submitted) return;
    const timer = window.setTimeout(() => {
      const result = applyIssueBoardMove(issues, submitted);
      const returnId = result.success ? submitted.issueId : origin.current;
      restoreAfterClose.current = { id: returnId, reveal: result.success || sort !== 'position' };
      setIssues(result.issues);
      setNotice(result);
      setMoved(result.success ? submitted.issueId : null);
      setDetailId(null);
      setEdit(null);
      setSubmitted(null);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [issues, submitted, sort]);

  useEffect(() => {
    if (!moved || reducedMotion) return;
    const timer = window.setTimeout(() => setMoved(null), 150);
    return () => window.clearTimeout(timer);
  }, [moved, reducedMotion]);

  function showDetails(issue: BoardIssue, destination?: IssueBoardStatus) {
    rememberScroll();
    origin.current = issue.id;
    setNotice(null);
    setDetailId(issue.id);
    setEdit(destination ? { issueId: issue.id, expectedRevision: issue.revision, destination, reason: '' } : null);
  }

  function closeDetails() {
    if (submitted) return;
    restoreAfterClose.current = { id: origin.current, reveal: false };
    setDetailId(null);
    setEdit(null);
  }

  function updateEdit(next: IssueMove | null) {
    if (!next && edit) restoreEditButton.current = true;
    setEdit(next);
  }

  function submitMove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!detail || !edit || submitted || issueMoveBlock(detail, edit.destination, issues)) return;
    if (issueMoveNeedsReason(detail, edit.destination) && !edit.reason.trim()) return;
    setMoved(null);
    setSubmitted(edit);
  }

  function switchView(next: IssueView) {
    if (next === view) return;
    rememberScroll();
    setView(next);
    setViewChanged(true);
  }

  function startDrag(event: DragEvent, issue: BoardIssue) {
    setDragId(issue.id);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', issue.number);
  }

  function endDrag() {
    setDragId(null);
    setDropStatus(null);
  }

  function drop(event: DragEvent<HTMLElement>, destination: IssueBoardStatus) {
    if (!dragging) return;
    event.preventDefault();
    endDrag();
    if (dragging.status !== destination) showDetails(dragging, destination);
  }

  function moveBetweenCards(event: KeyboardEvent<HTMLButtonElement>, status: IssueBoardStatus) {
    const list = event.currentTarget.closest('ul')!;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
      moveWithinList(event, list);
      return;
    }
    event.preventDefault();
    const direction = event.key === 'ArrowLeft' ? -1 : 1;
    const index = statuses.indexOf(status);
    const adjacent = direction === 1 ? statuses.slice(index + 1) : statuses.slice(0, index).reverse();
    for (const candidate of adjacent) {
      const target = screen.current?.querySelector<HTMLButtonElement>(`[data-issue-board-column="${candidate}"] button[data-issue-open]`);
      if (target) {
        target.focus();
        break;
      }
    }
  }

  return <section className="issue-board-screen" ref={screen} data-template={template} data-overlay={overlay}
    data-reduced-motion={reducedMotion}
    onKeyDown={event => {
      if (event.key !== 'Escape' || !detail || event.defaultPrevented || event.nativeEvent.isComposing) return;
      event.preventDefault();
      if (submitted) return;
      if (edit) updateEdit(null);
      else closeDetails();
    }}>
    <header className="issue-board-topbar">
      <h2>发布检查项目</h2>
      <div className="issue-board-view-switch" role="group" aria-label="Issue 视图">
        <button type="button" className="review-button" aria-pressed={view === 'board'} onClick={() => switchView('board')}>看板</button>
        <button type="button" className="review-button" aria-pressed={view === 'tree'} onClick={() => switchView('tree')}>树表</button>
      </div>
    </header>
    <div className="issue-board-filters">
      <label>筛选
        <select ref={filterControl} className="review-button" aria-label="筛选状态" value={filter}
          onChange={event => setFilter(event.target.value as IssueBoardStatus | '')}>
          <option value="">全部状态</option>
          {issueBoardStatuses.map(status => <option key={status} value={status}>{issueBoardLabels[status]}</option>)}
        </select>
      </label>
      <label>排序
        <select className="review-button" aria-label="排序" value={sort} onChange={event => setSort(event.target.value as IssueBoardSort)}>
          <option value="position">原树序</option><option value="updated">最近更新</option><option value="number">编号</option>
        </select>
      </label>
    </div>
    <div className="issue-board-feedback" aria-live="polite" aria-atomic="true">
      {notice && <p data-error={!notice.success}>{notice.message}</p>}
    </div>
    <div className="issue-board-work" data-detail={!!detail}>
      <div className="issue-board-views" inert={overlay && !!detail}>
        <div className="issue-board-columns" data-board-view="board" data-animate-view={viewChanged} hidden={view !== 'board'}>
          <div data-board-scroll="columns" className="issue-board-column-scroll" role="region" aria-label="Issue 状态看板">
            {statuses.map(status => {
              const cards = issues.filter(issue => issue.status === status).sort(compare);
              const candidate = dragging && dropStatus === status ? dragging : undefined;
              const preview = !!candidate || edit?.destination === status && detail?.status !== status;
              const blocked = candidate ? issueMoveBlock(candidate, status, issues) : preview && detail ? issueMoveBlock(detail, status, issues) : undefined;
              const focused = cards.some(issue => issue.id === columnFocus[status]) ? columnFocus[status] : cards[0]?.id;
              return <section className="issue-board-column" key={status} data-issue-board-column={status}
                data-target={preview ? blocked ? 'blocked' : 'proposed' : undefined} aria-labelledby={`${id}-${status}`}
                onDragOver={event => {
                  if (!dragging) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropStatus(status);
                }}
                onDragLeave={event => { if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget as Node)) setDropStatus(null); }}
                onDrop={event => drop(event, status)}>
                <h3 id={`${id}-${status}`}><IssueBoardStatusLabel status={status} /><span>{cards.length}</span></h3>
                {preview && <p className="issue-board-target-label">
                  {blocked ? blocked.message : `目标状态 ${issueBoardLabels[status]}`}
                </p>}
                <ul className="issue-board-stack" data-board-scroll={status}>
                  {cards.length ? cards.map(issue => {
                    const ancestors = issueBoardAncestors(issue, issues);
                    return <li key={issue.id} data-issue-moved={moved === issue.id} className="issue-board-card">
                      <button type="button" data-issue-open={issue.id} aria-label={`${issue.number} ${issue.title}，查看详情`}
                        aria-expanded={detail?.id === issue.id} draggable onDragStart={event => startDrag(event, issue)} onDragEnd={endDrag}
                        tabIndex={focused === issue.id ? 0 : -1} onFocus={() => setColumnFocus(current => current[status] === issue.id ? current : { ...current, [status]: issue.id })}
                        onKeyDown={event => moveBetweenCards(event, status)} onClick={() => showDetails(issue)}>
                        <span className="issue-board-card-meta"><span className="issue-board-record-id">{issue.number}</span><span>{issueBoardTypeLabels[issue.type]}</span></span>
                        <span className="issue-board-card-title">{issue.title}</span>
                        {ancestors.length > 0 && <span className="issue-board-card-path">{ancestors.map(parent => parent.number).join(' / ')}</span>}
                        <span className="issue-board-card-updated"><IssueBoardTime value={issue.updatedAt} />
                          <Icon name="chevron" size={14} />
                        </span>
                      </button>
                    </li>;
                  }) : <li className="issue-board-column-empty">此状态暂无 Issue</li>}
                </ul>
              </section>;
            })}
          </div>
        </div>
        <div className="issue-board-tree-view" data-board-view="tree" data-animate-view={viewChanged} hidden={view !== 'tree'}>
          <div className="issue-board-tree-scroll" data-board-scroll="tree">
            <table aria-label="Issue 树表">
              <thead><tr><th scope="col">Issue</th><th scope="col">状态</th><th scope="col">父级</th><th scope="col">更新时间</th></tr></thead>
              <tbody>{treeRows.length ? treeRows.map(({ issue, depth, context }) =>
                <tr key={issue.id} data-issue-row={issue.id} data-parent-id={issue.parentId ?? ''} data-depth={depth} data-context={context}>
                  <td>
                    <button className="issue-board-tree-title" type="button" data-issue-open={issue.id}
                      style={{ '--issue-board-depth': depth } as CSSProperties}
                      onKeyDown={event => moveWithinList(event, event.currentTarget.closest('tbody')!)}
                      onClick={() => showDetails(issue)}>
                      <span className="issue-board-record-id">{issue.number}</span><span>{issue.title}</span>
                    </button>
                  </td>
                  <td><IssueBoardStatusLabel status={issue.status} /></td>
                  <td>{issues.find(item => item.id === issue.parentId)?.number ?? '根级'}</td>
                  <td><IssueBoardTime value={issue.updatedAt} /></td>
                </tr>) : <tr><td colSpan={4}>没有符合筛选的 Issue。</td></tr>}</tbody>
            </table>
          </div>
        </div>
      </div>
      {detail && <IssueBoardDetail issue={detail} issues={issues} edit={edit} saving={!!submitted}
        onEdit={updateEdit} onClose={closeDetails} onSubmit={submitMove}
        onAncestor={ancestor => { setDetailId(ancestor.id); setEdit(null); }}
        onConcurrentEdit={() => setIssues(current => current.map(issue => issue.id === detail.id
          ? { ...issue, revision: issue.revision + 1, updatedAt: '2026-12-02T11:04:00+08:00' } : issue))} />}
    </div>
  </section>;
}

export const issueBoardCases: ReviewCase[] = [
  { entryId: 117, caseId: 'project-board', title: 'Issue 状态卡片与迁移', render: ({ reducedMotion }) => <IssueBoardCase template={false} reducedMotion={reducedMotion} /> },
  { entryId: 123, caseId: 'template-project-board', title: 'Issue 看板整页', render: ({ reducedMotion }) => <IssueBoardCase template reducedMotion={reducedMotion} /> },
];
