import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Dialog } from '../../Dialog';
import { Icon } from '../../Icon';
import { distinctMetricRecords } from '../metrics-data';
import type { ReviewCase } from '../types';
import {
  metricRangeIds, metricRanges, nodeSamples, queuedTaskId, rankingNodes, rankingRuns,
  summaryMetrics, summarySamples, taskSamples, taskStage, taskStages,
  type MetricDetailRecord, type MetricRangeId, type RankingNode, type RankingRun, type TaskSample,
} from './metric-card-data';
import './metric-card-cases.css';

type MetricDetail = { trigger: HTMLButtonElement; title: string; content: ReactNode };

function useMetricDetails() {
  const [detail, setDetail] = useState<MetricDetail | null>(null);
  const title = useRef<HTMLSpanElement>(null);

  function show(trigger: HTMLButtonElement, heading: string, content: ReactNode) {
    setDetail({ trigger, title: heading, content });
  }

  function close() {
    if (!detail) return;
    const { trigger } = detail;
    setDetail(null);
    requestAnimationFrame(() => trigger.focus({ preventScroll: true }));
  }

  return {
    show,
    activeTitle: detail?.title,
    dialog: detail && <Dialog className="boardui-metric-cases__dialog" title={detail.title}
      titleContent={<span tabIndex={-1} ref={title}>{detail.title}</span>}
      initialFocus={title} closeLabel="关闭详情" onClose={close}>
      <div className="boardui-metric-cases__detail-body">{detail.content}</div>
    </Dialog>,
  };
}

function MetricRangeOptions({ selected, onChange }: { selected: MetricRangeId; onChange: (id: MetricRangeId) => void }) {
  return <div className="boardui-metric-cases__options" role="group" aria-label="统计时间窗">
    {metricRangeIds.map(id => <button className="boardui-metric-cases__button" key={id} type="button"
      aria-pressed={selected === id} onClick={() => onChange(id)}>
      {metricRanges[id].label}
    </button>)}
  </div>;
}

function MetricRange({ range }: { range: MetricRangeId }) {
  const { label, start, end } = metricRanges[range];
  return <p className="boardui-metric-cases__meta">
    <time dateTime={start}>{label} {start.slice(11, 16)}</time>–<time dateTime={end}>{end.slice(11, 16)}</time> · UTC+08:00
  </p>;
}

function DetailRecords({ records, empty }: { records: readonly MetricDetailRecord[]; empty: string }) {
  if (!records.length) return <p className="boardui-metric-cases__empty">{empty}</p>;
  return <ul className="boardui-metric-cases__records">
    {records.map(record => <li key={record.id}>
      <strong>{record.title}</strong>
      <span className="boardui-metric-cases__meta">
        <code>{record.id}</code>{record.detail && ` · ${record.detail}`}
      </span>
    </li>)}
  </ul>;
}

function ExecutionSummary() {
  const [range, setRange] = useState<MetricRangeId>('recent');
  const [changed, setChanged] = useState(false);
  const headingId = useId();
  const detail = useMetricDetails();

  function selectRange(next: MetricRangeId) {
    if (next !== range) {
      setRange(next);
      setChanged(true);
    }
  }

  return <div className="boardui-metric-cases">
    <div className="boardui-metric-cases__toolbar">
      <MetricRangeOptions selected={range} onChange={selectRange} />
      <button className="boardui-metric-cases__link" type="button" aria-haspopup="dialog" aria-label="统计口径"
        onClick={event => detail.show(event.currentTarget, '统计口径', <>
          <MetricRange range={range} />
          <p>待回答与待核对统计在所选时间窗内进入对应状态、结束时仍处于该状态的唯一事项。</p>
          <p>失败运行按时间窗内以失败结束的唯一运行 ID 计数。记录未取得时显示「暂无数据」。</p>
        </>)}>
        <Icon name="alert" size={16} />统计口径
      </button>
    </div>
    <div className="boardui-metric-cases__stat-grid" key={range} data-changed={changed}>
      {summaryMetrics.map(metric => {
        const source = summarySamples[range][metric.id];
        const records = source === null ? null : distinctMetricRecords(source);
        const id = `${headingId}-${metric.id}`;
        return <article className="boardui-metric-cases__card boardui-metric-cases__stat" aria-labelledby={id} key={metric.id}>
          <h2 id={id}><Icon name={metric.icon} size={18} />{metric.title}</h2>
          <strong className="boardui-metric-cases__reading" data-unavailable={records === null}>
            {records === null ? '暂无数据' : <>{records.length} <small>{metric.unit}</small></>}
          </strong>
          <button className="boardui-metric-cases__link" type="button" aria-haspopup="dialog"
            onClick={event => detail.show(event.currentTarget, metric.title, <>
              <MetricRange range={range} />
              {records === null ? <>
                <strong>暂无数据</strong>
                <p>未取得所选时间窗的失败运行记录，无法确认失败次数。</p>
              </> : <>
                <p>共 {records.length} {metric.unit}</p>
                <DetailRecords records={records} empty={metric.empty} />
              </>}
            </>)}>
            查看{metric.title}<Icon name="arrow" size={15} />
          </button>
          <MetricRange range={range} />
        </article>;
      })}
    </div>
    {detail.dialog}
  </div>;
}

function NodeSummary() {
  const [node, setNode] = useState(nodeSamples[0]);
  const [changed, setChanged] = useState(false);
  const id = useId();
  const detail = useMetricDetails();
  const model = node.model ?? '未分配';
  const config = node.config;

  return <div className="boardui-metric-cases">
    <div className="boardui-metric-cases__options" role="group" aria-label="节点样例">
      {nodeSamples.map(option => <button className="boardui-metric-cases__button" key={option.id} type="button"
        aria-pressed={node.id === option.id} onClick={() => {
          if (option !== node) {
            setNode(option);
            setChanged(true);
          }
        }}>
        {option.name}
      </button>)}
    </div>
    <article className="boardui-metric-cases__card boardui-metric-cases__node" aria-labelledby={id}>
      <header className="boardui-metric-cases__node-heading">
        <span className="boardui-metric-cases__avatar" aria-hidden="true">{node.name[0]}</span>
        <h2 id={id}>{node.name}</h2>
      </header>
      <dl className="boardui-metric-cases__facts boardui-metric-cases__node-facts" key={node.id} data-changed={changed}>
        <div><dt>角色</dt><dd>{node.role}</dd></div>
        <div><dt>模型</dt><dd>{model}</dd></div>
        <div><dt>状态</dt><dd>{node.status}{node.status === '已移除' && <small>保留历史资料</small>}</dd></div>
        <div><dt>最近活动</dt><dd>{node.recent ? <time dateTime={node.recent.dateTime}>{node.recent.label}</time> : '暂未提供'}</dd></div>
      </dl>
      {config && <button className="boardui-metric-cases__link" type="button" aria-haspopup="dialog"
        onClick={event => detail.show(event.currentTarget, `${node.name} · 节点配置`,
          <dl className="boardui-metric-cases__facts">
            <div><dt>节点 ID</dt><dd><code>{node.id}</code></dd></div>
            <div><dt>模型</dt><dd>{model}</dd></div>
            <div><dt>推理强度</dt><dd>{config.effort}</dd></div>
            <div><dt>工作指令</dt><dd>{config.instructions}</dd></div>
          </dl>
        )}>
        <Icon name="settings" size={16} />打开节点配置
      </button>}
    </article>
    {detail.dialog}
  </div>;
}

function SnapshotTime({ moved }: { moved: boolean }) {
  const minute = moved ? '31' : '30';
  return <p className="boardui-metric-cases__meta">
    快照时间 <time dateTime={`2026-12-02T10:${minute}:00+08:00`}>12 月 2 日 10:{minute}</time> · UTC+08:00
  </p>;
}

type TaskStage = (typeof taskStages)[number];

function TaskDistribution() {
  const [available, setAvailable] = useState(true);
  const [tasks, setTasks] = useState(taskSamples);
  const detail = useMetricDetails();
  const moved = tasks.some(task => task.id === queuedTaskId && task.status === 'running');

  function moveTask() {
    if (moved) return;
    setTasks(current => current.map(task => task.id === queuedTaskId ? { ...task, status: 'running' } : task));
  }

  function showTasks(trigger: HTMLButtonElement, records: readonly TaskSample[], stage?: TaskStage) {
    const title = stage ? `${stage.label}任务` : '全部任务';
    const withStatus = records.map(task => ({
      id: task.id, title: task.title, detail: taskStages.find(option => option.id === taskStage(task.status))?.label,
    }));
    detail.show(trigger, title, <>
      <SnapshotTime moved={moved} />
      <p>共 {records.length} 条</p>
      {stage && 'hint' in stage && <p className="boardui-metric-cases__meta">{stage.hint}</p>}
      <DetailRecords records={withStatus} empty="没有符合这个状态的任务。" />
    </>);
  }

  return <div className="boardui-metric-cases">
    <div className="boardui-metric-cases__toolbar">
      <div className="boardui-metric-cases__options" role="group" aria-label="任务快照样例">
        <button className="boardui-metric-cases__button" type="button" aria-pressed={available} onClick={() => setAvailable(true)}>任务快照</button>
        <button className="boardui-metric-cases__button" type="button" aria-pressed={!available} onClick={() => setAvailable(false)}>缺少快照</button>
      </div>
      {available && <button className="boardui-metric-cases__button" type="button" aria-disabled={moved} onClick={moveTask}>
        {moved ? `${queuedTaskId} 已移入执行` : `将 ${queuedTaskId} 移入执行`}
      </button>}
    </div>
    <article className="boardui-metric-cases__card boardui-metric-cases__distribution" aria-label="任务快照">
      {available ? <>
        <header aria-live="polite" aria-atomic="true">
          <SnapshotTime moved={moved} />
          <h2 className="boardui-metric-cases__reading">{tasks.length} <small>条任务</small></h2>
        </header>
        <ul className="boardui-metric-cases__stage-list" aria-label="快照任务状态">
          {taskStages.map(stage => {
            const records = tasks.filter(task => taskStage(task.status) === stage.id);
            return <li key={stage.id}>
              <button className="boardui-metric-cases__stage" type="button" aria-haspopup="dialog"
                aria-label={`查看${stage.label}任务，${records.length} 条，共 ${tasks.length} 条`}
                data-stage={stage.id} data-selected={detail.activeTitle === `${stage.label}任务`}
                onClick={event => showTasks(event.currentTarget, records, stage)}>
                <span className="boardui-metric-cases__stage-label">
                  <Icon name={stage.icon} size={15} />
                  <span>{stage.label}</span>
                  <small>{records.length} / {tasks.length}</small>
                </span>
                <span className="boardui-metric-cases__stage-track" aria-hidden="true">
                  <span style={{ inlineSize: `${records.length / tasks.length * 100}%` }} />
                </span>
              </button>
            </li>;
          })}
        </ul>
        <button className="boardui-metric-cases__link" type="button" aria-haspopup="dialog"
          onClick={event => showTasks(event.currentTarget, tasks)}>
          查看全部<Icon name="arrow" size={15} />
        </button>
      </> : <div className="boardui-metric-cases__no-snapshot" role="status">
        <strong>暂无快照</strong>
        <p className="boardui-metric-cases__empty">尚未取得项目任务快照，无法按状态统计。</p>
      </div>}
    </article>
    {detail.dialog}
  </div>;
}

const rankingTabs = [
  { id: 'all', label: '全部运行' },
  { id: 'failed', label: '失败运行' },
] as const;
type RankingFilter = (typeof rankingTabs)[number]['id'];
type RankingEntry = { node: RankingNode; runs: readonly RankingRun[] };

const visibleRankingRows = 6;
const formatShare = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });

function NodeRanking() {
  const [range, setRange] = useState<MetricRangeId>('recent');
  const [filter, setFilter] = useState<RankingFilter>('all');
  const [expanded, setExpanded] = useState(false);
  const [changed, setChanged] = useState(false);
  const id = useId();
  const tabButtons = useRef<Record<RankingFilter, HTMLButtonElement | null>>({ all: null, failed: null });
  const detail = useMetricDetails();
  const runs = distinctMetricRecords(rankingRuns.filter(run => run.range === range && (filter === 'all' || run.outcome === 'failed')));
  const entries = rankingNodes.map(node => ({ node, runs: runs.filter(run => run.nodeId === node.id) }))
    .filter(entry => entry.runs.length > 0)
    .sort((left, right) => right.runs.length - left.runs.length || left.node.id.localeCompare(right.node.id));
  const remaining = entries.length - visibleRankingRows;

  function selectRange(next: MetricRangeId) {
    if (range === next) return;
    setRange(next);
    setExpanded(false);
    setChanged(true);
  }

  function selectFilter(next: RankingFilter) {
    if (filter === next) return;
    setFilter(next);
    setExpanded(false);
    setChanged(true);
  }

  function moveTab(event: KeyboardEvent<HTMLButtonElement>) {
    let next: RankingFilter;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight': next = filter === 'all' ? 'failed' : 'all'; break;
      case 'Home': next = 'all'; break;
      case 'End': next = 'failed'; break;
      default: return;
    }
    event.preventDefault();
    selectFilter(next);
    tabButtons.current[next]?.focus({ preventScroll: true });
  }

  function showRuns(trigger: HTMLButtonElement, title: string, records: readonly RankingRun[]) {
    detail.show(trigger, title, <>
      <MetricRange range={range} />
      <p>{rankingTabs.find(tab => tab.id === filter)?.label} · {records.length} 次</p>
      <DetailRecords empty="无匹配" records={records.map(run => ({
        id: run.id, title: run.outcome === 'failed' ? '运行失败' : '运行完成', detail: run.time,
      }))} />
    </>);
  }

  function rankingRow({ node, runs: nodeRuns }: RankingEntry) {
    const showId = rankingNodes.some(other => other.name === node.name && other.id !== node.id);
    const share = nodeRuns.length / runs.length;
    const amount = `${nodeRuns.length} 次 · ${formatShare.format(share)}`;
    const title = `${node.name} · ${node.id}${node.archived ? '（已归档）' : ''}`;
    return <li key={node.id}>
      <button className="boardui-metric-cases__ranking-row" type="button" aria-haspopup="dialog"
        aria-label={`${title}，${amount}`} onClick={event => showRuns(event.currentTarget, title, nodeRuns)}>
        <span className="boardui-metric-cases__ranking-bar" style={{ inlineSize: `${share * 100}%` }} aria-hidden="true" />
        <span className="boardui-metric-cases__ranking-name">
          <span>{node.name}</span>
          {showId && <small>{node.id}</small>}
          {node.archived && <small>已归档</small>}
        </span>
        <small>{amount}</small>
      </button>
    </li>;
  }

  return <div className="boardui-metric-cases">
    <MetricRangeOptions selected={range} onChange={selectRange} />
    <article className="boardui-metric-cases__card boardui-metric-cases__ranking" aria-label="节点运行排行">
      <MetricRange range={range} />
      <div className="boardui-metric-cases__ranking-tabs" role="tablist" aria-label="运行类型">
        {rankingTabs.map(tab => <button key={tab.id} type="button" role="tab" id={`${id}-${tab.id}`}
          aria-controls={`${id}-panel-${tab.id}`} aria-selected={filter === tab.id} tabIndex={filter === tab.id ? 0 : -1}
          ref={element => { tabButtons.current[tab.id] = element; }}
          onKeyDown={moveTab} onClick={() => selectFilter(tab.id)}>
          {tab.label}
        </button>)}
      </div>
      {rankingTabs.map(tab => <div role="tabpanel" key={tab.id} id={`${id}-panel-${tab.id}`} aria-labelledby={`${id}-${tab.id}`}
        hidden={filter !== tab.id} tabIndex={filter === tab.id && !entries.length ? 0 : undefined}>
        {filter === tab.id && <div className="boardui-metric-cases__ranking-content" key={range} data-changed={changed}>
          {entries.length ? <ol className="boardui-metric-cases__ranking-list" aria-label={tab.label}>
            {entries.slice(0, visibleRankingRows).map(rankingRow)}
          </ol> : <p className="boardui-metric-cases__empty" role="status">无匹配</p>}
          {remaining > 0 && <>
            <div id={`${id}-more-${tab.id}`} hidden={!expanded}>
              {expanded && <ol className="boardui-metric-cases__ranking-list boardui-metric-cases__ranking-extra"
                start={visibleRankingRows + 1} aria-label="其余排名">
                {entries.slice(visibleRankingRows).map(rankingRow)}
              </ol>}
            </div>
            <button className="boardui-metric-cases__button boardui-metric-cases__ranking-toggle" type="button"
              aria-expanded={expanded} aria-controls={`${id}-more-${tab.id}`} onClick={() => setExpanded(!expanded)}>
              {expanded ? '收起' : `展开其余 ${remaining} 项`}
              <Icon name={expanded ? 'minus' : 'plus'} size={15} />
            </button>
          </>}
        </div>}
      </div>)}
    </article>
    {detail.dialog}
  </div>;
}

export const metricCardCases: ReviewCase[] = [
  { entryId: 86, caseId: 'stat-cards', title: '项目执行摘要', render: () => <ExecutionSummary /> },
  { entryId: 90, caseId: 'patient-info-card', title: '节点摘要', render: () => <NodeSummary /> },
  { entryId: 107, caseId: 'stage-bars-card', title: '项目当前任务分布', render: () => <TaskDistribution /> },
  { entryId: 108, caseId: 'bar-list-card', title: '节点运行排行', render: () => <NodeRanking /> },
];
