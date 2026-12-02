import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import { issueBoardTypeLabels } from './issue-board-data';
import { denseIssues, workProjects, type DenseIssue, type WorkProject, type WorkState } from './operations-template-data';
import { OperationsDetail, useOperationsFade } from './OperationsTemplateShared';

const states: readonly WorkState[] = ['待处理', '进行中', '阻塞', '已完成'];
const sortFields = { id: '编号', title: '标题', state: '状态', updated: '最近更新' } as const;
type SortField = keyof typeof sortFields;
type SortDirection = 'ascending' | 'descending';
type Sort = { field: SortField; direction: SortDirection };
const collator = new Intl.Collator('zh-CN', { numeric: true });

function IssueState({ state }: { state: WorkState }) {
  return <span className="operations-state" data-tone={
    state === '阻塞' ? 'danger' : state === '已完成' ? 'success' : state === '进行中' ? 'accent' : undefined}>
    {state === '阻塞' ? <Icon name="alert" size={14} /> : state === '已完成' ? <Icon name="check" size={14} /> : null}
    {state}
  </span>;
}

function displayTime(value: string) {
  return value.slice(5, 16).replace('T', ' ');
}

export function DenseIssueTemplateCase({ reducedMotion }: { reducedMotion: boolean }) {
  const [project, setProject] = useState<WorkProject | ''>('');
  const [state, setState] = useState<WorkState | ''>('');
  const [sort, setSort] = useState<Sort | null>(null);
  const [detail, setDetail] = useState<DenseIssue | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const scope = `${project}:${state}`;
  const body = useOperationsFade(`${scope}:${sort?.field}:${sort?.direction}`, reducedMotion, 150);
  const rows = denseIssues.filter(issue => (!project || issue.project === project) && (!state || issue.state === state));
  if (sort) rows.sort((left, right) => {
    const difference = collator.compare(left[sort.field], right[sort.field]);
    return sort.direction === 'ascending' ? difference : -difference;
  });
  useLayoutEffect(() => {
    viewport.current?.scrollTo({ top: 0, left: 0 });
  }, [scope]);

  function changeSort(field: SortField) {
    setSort(current => {
      if (current?.field !== field) return { field, direction: 'ascending' };
      return current.direction === 'ascending' ? { field, direction: 'descending' } : null;
    });
  }

  return <div className="operations-dense" data-reduced-motion={reducedMotion}>
    <div className="operations-controls">
      <label>项目 <select aria-label="项目" className="review-button" value={project}
        onChange={event => setProject(event.currentTarget.value as WorkProject | '')}>
        <option value="">全部项目</option>
        {Object.entries(workProjects).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>状态 <select aria-label="状态" className="review-button" value={state}
        onChange={event => setState(event.currentTarget.value as WorkState | '')}>
        <option value="">全部状态</option>
        {states.map(option => <option value={option} key={option}>{option}</option>)}
      </select></label>
      <button type="button" className="review-button" aria-disabled={!state} onClick={() => setState('')}>清除状态</button>
      <button type="button" className="review-button" aria-disabled={!project && !state}
        onClick={() => { setProject(''); setState(''); }}>重置筛选</button>
    </div>
    <div ref={body} className="operations-report">
      <dl className="operations-metrics operations-dense-metrics" aria-label="工作项摘要">
        <div><dt>匹配工作项</dt><dd>{rows.length}</dd></div>
        <div><dt>阻塞</dt><dd data-tone="danger">{rows.filter(item => item.state === '阻塞').length}</dd></div>
        <div><dt>已完成</dt><dd>{rows.filter(item => item.state === '已完成').length}</dd></div>
      </dl>
      <div ref={viewport} className="operations-table-viewport operations-issue-viewport"
        role="region" tabIndex={0} aria-label="结果滚动区">
        <table className="operations-issue-table" aria-label="工作项列表" data-kind="issues">
          <colgroup><col /><col /><col /><col /><col /><col /><col /></colgroup>
          <thead><tr>{(Object.entries(sortFields) as [SortField, string][]).map(([field, label]) => {
            const direction = sort?.field === field ? sort.direction : 'none';
            return <th key={field} scope="col" aria-sort={direction}>
              <button type="button" className="operations-sort" onClick={() => changeSort(field)}>
                {label}<span className="operations-sort-mark" aria-hidden="true" data-direction={direction}><Icon name="chevronDown" size={12} /></span>
              </button>
            </th>;
          })}<th scope="col">项目</th><th scope="col">负责人</th><th scope="col">类型</th></tr></thead>
          <tbody>{rows.map(issue => <tr key={issue.id}>
            <td className="operations-id">{issue.id}</td>
            <th scope="row"><button type="button" className="operations-text-action" aria-haspopup="dialog" aria-label={`打开工作项 ${issue.id} ${issue.title}`}
              onClick={event => { opener.current = event.currentTarget; setDetail(issue); }}>{issue.title}</button></th>
            <td><IssueState state={issue.state} /></td>
            <td><time dateTime={issue.updated}>{displayTime(issue.updated)}</time></td>
            <td>{workProjects[issue.project]}</td>
            <td>{issue.owner}</td>
            <td>{issueBoardTypeLabels[issue.type]}</td>
          </tr>)}</tbody>
        </table>
        {rows.length === 0 && <p role="status" className="operations-no-results">这个范围内没有工作项。</p>}
      </div>
    </div>
    {detail && <OperationsDetail title={detail.title} onClose={() => setDetail(null)} opener={opener}>
      <dl className="operations-detail-fields">
        <div><dt>编号</dt><dd className="operations-id">{detail.id}</dd></div>
        <div><dt>项目</dt><dd>{workProjects[detail.project]}</dd></div>
        <div><dt>状态</dt><dd><IssueState state={detail.state} /></dd></div>
        <div><dt>负责人</dt><dd>{detail.owner}</dd></div>
        <div><dt>最近更新</dt><dd><time dateTime={detail.updated}>{displayTime(detail.updated)}</time></dd></div>
      </dl>
      <p>{detail.description}</p>
    </OperationsDetail>}
  </div>;
}
