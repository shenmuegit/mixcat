import { useState } from 'react';
import {
  MatrixDetail, MetricPlotChange, navigateSeries, type MetricSelection,
} from './MetricMatrixParts';
import {
  flowTimeZone, funnelCohorts, funnelMetrics, ratioLabel, recordTime, type FunnelStageMetric,
} from './flow-metric-data';

const columns = 3;
const plotWidth = 480;
const plotHeight = 144;

function conversionLabel(stage: FunnelStageMetric) {
  if (stage.previous === null) return '首段';
  if (stage.conversion === null) return '不适用';
  return ratioLabel(stage.conversion) + '（' + stage.count + ' / ' + stage.previous + '）';
}

function FunnelPlot({ stages, active, onFocus, onOpen }: {
  stages: FunnelStageMetric[];
  active: number;
  onFocus(index: number): void;
  onOpen(selection: MetricSelection<FunnelStageMetric>): void;
}) {
  const columnWidth = plotWidth / columns;
  return <div className="review-flow-funnel-chart" role="group" aria-label="阶段流转图" data-matrix-navigation="">
    <svg className="review-flow-funnel-ink" aria-hidden="true" viewBox={'0 0 ' + plotWidth + ' ' + plotHeight} preserveAspectRatio="none">
      {stages.map((stage, index) => {
        const left = index * columnWidth;
        const right = left + columnWidth;
        const leftHalf = (stage.share ?? 0) * (plotHeight / 2 - 4);
        const rightHalf = (stages[index + 1]?.share ?? stage.share ?? 0) * (plotHeight / 2 - 4);
        const center = plotHeight / 2;
        if (leftHalf === 0) return null;
        return <polygon key={stage.name} data-stage={index} points={[
          [left, center - leftHalf], [right, center - rightHalf],
          [right, center + rightHalf], [left, center + leftHalf],
        ].map(point => point.join(',')).join(' ')} />;
      })}
    </svg>
    {stages.map((stage, index) => <button
      key={stage.name} type="button" className="review-flow-funnel-stage"
      data-matrix-index={index} tabIndex={active === index ? 0 : -1}
      aria-label={stage.name + '，' + stage.count + ' 件，占首段 ' + ratioLabel(stage.share) + '，较上一阶段 ' + conversionLabel(stage)}
      aria-haspopup="dialog" onFocus={() => onFocus(index)}
      onKeyDown={event => navigateSeries(event, index, stages.length)}
      onClick={event => onOpen({ item: stage, trigger: event.currentTarget })}
    >
      <span className="review-flow-funnel-shape-label"><span><strong>{ratioLabel(stage.share)}</strong><small>占首段</small></span></span>
      <span className="review-flow-funnel-reading">
        <span>{stage.name} <strong>{stage.count} 件</strong></span>
        <small>{stage.previous === null ? '首段基数' : '较上段 ' + conversionLabel(stage)}</small>
      </span>
    </button>)}
  </div>;
}

export function FlowFunnelCase({ reducedMotion }: { reducedMotion: boolean }) {
  const [cohortId, setCohortId] = useState<(typeof funnelCohorts)[number]['id']>('normal');
  const [active, setActive] = useState(0);
  const [showTable, setShowTable] = useState(false);
  const [selection, setSelection] = useState<MetricSelection<FunnelStageMetric> | null>(null);
  const cohort = funnelCohorts.find(sample => sample.id === cohortId) ?? funnelCohorts[0];
  const { hasReturn, stages } = funnelMetrics(cohort);
  const tableOpen = showTable || hasReturn;
  const detail = selection?.item;
  return <section className="review-flow-case review-flow-funnel" data-reduced-motion={reducedMotion}>
    <div className="review-flow-card">
      <header className="review-flow-header">
        <div className="review-flow-title">
          <h2>审阅队列</h2>
          <p>{cohort.range} · UTC+08:00</p>
        </div>
        <div className="review-flow-controls">
          <select aria-label="样例批次" className="review-button" value={cohortId} onChange={event => {
            const value = funnelCohorts.find(sample => sample.id === event.currentTarget.value);
            if (value) setCohortId(value.id);
            setActive(0);
          }}>
            {funnelCohorts.map(sample => <option key={sample.id} value={sample.id}>{sample.title}</option>)}
          </select>
          {!hasReturn && <button className="review-button review-flow-view-control" type="button"
            aria-controls="review-funnel-table" aria-expanded={showTable}
            onClick={() => setShowTable(!showTable)}>{showTable ? '返回图形' : '阶段明细'}</button>}
        </div>
      </header>
      <MetricPlotChange revision={cohort.id} duration={160} reducedMotion={reducedMotion || hasReturn} crossfade={false}>
        {!tableOpen && <FunnelPlot stages={stages} active={active} onFocus={setActive} onOpen={setSelection} />}
        {hasReturn && <p className="review-flow-warning" role="status">该批次存在回流，不能计算单向转化率。可查阅各阶段原始记录。</p>}
        <div id="review-funnel-table" className="review-flow-table" data-open={tableOpen}>
          <table aria-label="阶段明细">
            <thead><tr><th scope="col">阶段</th><th scope="col">对象数</th><th scope="col">占首段</th><th scope="col">较上一阶段</th></tr></thead>
            <tbody>
              {stages.map(stage => <tr key={stage.name}>
                <th scope="row"><button className="review-flow-table-link" type="button" aria-label={stage.name} aria-haspopup="dialog"
                  onClick={event => setSelection({ item: stage, trigger: event.currentTarget })}>{stage.name}</button></th>
                <td>{stage.count} 件</td>
                <td>{ratioLabel(stage.share)}</td>
                <td>{conversionLabel(stage)}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      </MetricPlotChange>
    </div>
    {selection && detail && <MatrixDetail title={detail.name + ' · 审阅队列记录'} trigger={selection.trigger} onClose={() => setSelection(null)}>
      <p className="review-flow-detail-scope">{cohort.range} · {flowTimeZone}</p>
      <p className="review-flow-detail-summary"><strong>{detail.count} 件</strong>
        {detail.share !== null && ' · 占首段 ' + detail.count + ' / ' + detail.first + '（' + ratioLabel(detail.share) + '）'}
      </p>
      {detail.previous !== null && <p className="review-flow-detail-scope">较上一阶段 {conversionLabel(detail)}</p>}
      {detail.objects.length ? <ol className="review-flow-records">
        {detail.objects.map(object => <li key={object.id}>
          <strong><code>{object.id}</code></strong>
          {object.records.map(record => <p key={record.id}>
            <time dateTime={record.timestamp}>{recordTime(record.timestamp)}</time>
            <span>{record.stage}</span>
            <code>{record.id}</code>
          </p>)}
        </li>)}
      </ol> : <p className="review-flow-detail-scope">此批次没有到达该阶段的对象。</p>}
    </MatrixDetail>}
  </section>;
}
