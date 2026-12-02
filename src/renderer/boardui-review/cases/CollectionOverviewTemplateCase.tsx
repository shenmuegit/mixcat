import { useRef, useState, type CSSProperties } from 'react';
import { Icon } from '../../Icon';
import { collectionNames, collectionReport, reportTimeZone, type CollectionId, type ReportDays } from './operations-template-data';
import { OperationsDetail, useOperationsFade } from './OperationsTemplateShared';

const initialReading = '2026-12-02T15:50:00+08:00';
const retriedReading = '2026-12-02T16:00:00+08:00';
const defaultFilters = { days: 30, collection: '' } as const;
type Filters = { days: ReportDays; collection: CollectionId | '' };
type ReportRun = ReturnType<typeof collectionReport>['rows'][number];

function readTime(time: string) {
  return time.slice(5, 16).replace('T', ' ');
}

function CollectionChart({ points, days }: { points: ReturnType<typeof collectionReport>['points']; days: ReportDays }) {
  const limit = Math.max(1, ...points.map(point => point.count));
  return <figure className="operations-collection-chart operations-panel">
    <figcaption><h2>{days === 7 ? '每日运行' : '每六日运行'}</h2><span>运行次数 · 次</span></figcaption>
    <ol className="operations-chart-bars" style={{ '--operations-bar-count': points.length } as CSSProperties}>
      {points.map(point => <li key={point.start}
        aria-label={`${point.start}${days === 30 ? ` 至 ${point.end}` : ''} · ${point.count} 次`}
        title={`${point.start}${days === 30 ? ` 至 ${point.end}` : ''} · ${point.count} 次`}>
        <div className="operations-chart-level" style={{ '--operations-value': `${point.count / limit * 100}%` } as CSSProperties}>
          <span>{point.count}</span>
          <div className="operations-chart-bar" data-zero={point.count === 0 ? '' : undefined} />
        </div>
        <time dateTime={point.start}>{point.start.slice(5)}</time>
      </li>)}
    </ol>
  </figure>;
}

function CollectionRunState({ failure }: { failure?: string }) {
  return <span className="operations-state" data-tone={failure ? 'danger' : 'success'}>
    <Icon name={failure ? 'alert' : 'check'} size={14} />{failure ? '失败' : '完成'}
  </span>;
}

export function CollectionOverviewTemplateCase({ reducedMotion }: { reducedMotion: boolean }) {
  const [filters, setFilters] = useState<Filters>(defaultFilters);
  const [reading, setReading] = useState(initialReading);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [detail, setDetail] = useState<ReportRun | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const sourceFilter = useRef<HTMLSelectElement>(null);
  const report = collectionReport(filters.days, filters.collection);
  const body = useOperationsFade(`${filters.days}:${filters.collection}:${reading}`, reducedMotion, 160);

  function chooseCollection(id: CollectionId) {
    if (filters.collection === id) return;
    sourceFilter.current?.focus({ preventScroll: true });
    setFilters(current => ({ ...current, collection: id }));
  }

  function refresh() {
    if (refreshFailed) setReading(retriedReading);
    setRefreshFailed(!refreshFailed);
  }

  return <div className="operations-overview" data-reduced-motion={reducedMotion}>
    <div className="operations-controls">
      <label>周期 <select aria-label="统计周期" className="review-button" value={filters.days}
        onChange={event => { const days = Number(event.currentTarget.value) as ReportDays; setFilters(current => ({ ...current, days })); }}>
        <option value={7}>最近 7 天</option><option value={30}>最近 30 天</option>
      </select></label>
      <label>采集 <select aria-label="选择采集" className="review-button" ref={sourceFilter} value={filters.collection}
        onChange={event => { const collection = event.currentTarget.value as Filters['collection']; setFilters(current => ({ ...current, collection })); }}>
        <option value="">全部采集</option>
        {Object.entries(collectionNames).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
      </select></label>
      <button type="button" className="review-button" onClick={() => setFilters(defaultFilters)}>清除筛选</button>
      <button type="button" className="review-button operations-refresh" onClick={refresh}>
        {refreshFailed ? '重试刷新' : '模拟刷新失败'}
      </button>
    </div>
    {refreshFailed && <p className="operations-feedback" role="alert">采集摘要刷新失败，当前显示上次更新的记录。</p>}
    <div ref={body} className="operations-report">
      <p className="operations-report-meta">
        <span>{report.start} 至 {report.end} · {reportTimeZone}</span>
        <span>更新于 <time dateTime={reading}>{readTime(reading)}</time></span>
      </p>
      <dl className="operations-metrics" aria-label="采集摘要">
        <div><dt>运行次数</dt><dd>{report.rows.length} <small>次</small></dd></div>
        <div><dt>已保存成果</dt><dd>{report.saved} <small>项</small></dd></div>
        <div><dt>失败次数</dt><dd data-tone="danger"><Icon name="alert" size={15} />{report.failed} <small>次</small></dd></div>
      </dl>
      <div className="operations-chart-and-sources">
        <CollectionChart points={report.points} days={filters.days} />
        <section className="operations-panel operations-sources" aria-label="来源采集">
          <h2>来源采集</h2>
          <table aria-label="来源采集运行次数">
            <thead><tr><th scope="col">采集</th><th scope="col">运行次数</th></tr></thead>
            <tbody>{report.sources.map(source => <tr key={source.id}>
              <th scope="row"><button type="button" className="operations-text-action" aria-pressed={filters.collection === source.id}
                onClick={() => chooseCollection(source.id)}>{collectionNames[source.id]}</button></th>
              <td>{source.count}</td>
            </tr>)}</tbody>
          </table>
        </section>
      </div>
      <section className="operations-panel operations-run-records" aria-label="运行明细">
        <h2>运行明细</h2>
        <div className="operations-table-viewport" role="region" aria-label="运行明细表" tabIndex={0}>
          <table data-kind="runs">
            <thead><tr><th scope="col">编号</th><th scope="col">采集</th><th scope="col">运行时间</th>
              <th scope="col">状态</th><th scope="col">保存成果</th></tr></thead>
            <tbody>{[...report.rows].reverse().map(run => <tr key={run.id}>
              <th scope="row"><button type="button" className="operations-text-action operations-id" aria-haspopup="dialog" aria-label={`查看运行 ${run.id}`}
                onClick={event => { opener.current = event.currentTarget; setDetail(run); }}>{run.id}</button></th>
              <td>{collectionNames[run.collection]}</td>
              <td><time dateTime={run.timestamp}>{run.local.date.slice(5)} {run.local.time}</time></td>
              <td><CollectionRunState failure={run.failure} /></td>
              <td>{run.saved.length}</td>
            </tr>)}</tbody>
          </table>
        </div>
        <p className="operations-report-note">摘要按运行 ID 和成果 ID 分别去重。</p>
      </section>
    </div>
    {detail && <OperationsDetail title={`运行 ${detail.id}`} onClose={() => setDetail(null)} opener={opener}>
      <dl className="operations-detail-fields">
        <div><dt>采集</dt><dd>{collectionNames[detail.collection]}</dd></div>
        <div><dt>运行时间</dt><dd><time dateTime={detail.timestamp}>
          {detail.local.date} {detail.local.time}
        </time> · {reportTimeZone}</dd></div>
        <div><dt>状态</dt><dd><CollectionRunState failure={detail.failure} /></dd></div>
      </dl>
      {detail.failure && <p className="operations-feedback">{detail.failure}</p>}
      {detail.saved.length > 0 && <section aria-label="保存成果">
        <h3>保存成果</h3>
        <ul className="operations-result-ids">{detail.saved.map(id => <li key={id}>{id}</li>)}</ul>
      </section>}
    </OperationsDetail>}
  </div>;
}
