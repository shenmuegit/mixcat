import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  averagedMinutes, completedDuration, matrixTimeZone, scatterRanges, scatterRuns, weeklyDurationBuckets,
  type DurationWeek, type ScatterPoint,
} from './metric-matrix-data';
import {
  MatrixDetail, MetricPlotChange, MetricRunList, matrixNumber, navigateSeries, runCount, type MetricSelection,
} from './MetricMatrixParts';

function durationMinutes(minutes: number | null) {
  return minutes === null ? '无有效时长' : `${matrixNumber.format(minutes)} min`;
}

function weeklyReadout(bucket: DurationWeek) {
  return `${runCount(bucket.count)} · ${durationMinutes(bucket.minutes)} · ${bucket.seconds.length} 个完整样本`;
}

const countTicks = [0, 1, 2, 3, 4];
const durationTicks = [0, 3, 6, 9, 12];
const maxCount = countTicks.at(-1)!;
const maxMinutes = durationTicks.at(-1)!;

type WeeklyPlotMode = 'both' | 'count' | 'duration';

function WeeklyPlot({ mode, buckets, active, onFocus, onOpen }: {
  mode: WeeklyPlotMode; buckets: DurationWeek[]; active: number; onFocus: (index: number) => void;
  onOpen: (bucket: DurationWeek, trigger: HTMLButtonElement) => void;
}) {
  const labels = { both: '次数和时长双轴', count: '每周运行次数', duration: '每周平均时长' };
  const showCount = mode !== 'duration';
  const showDuration = mode !== 'count';
  const countAxis = <div className="review-matrix-combo-axis" aria-hidden="true">
    <strong>次</strong>{[...countTicks].reverse().map(tick => <span key={tick}>{tick}</span>)}
  </div>;
  const durationAxis = <div className="review-matrix-combo-axis review-matrix-combo-duration-axis" aria-hidden="true">
    <strong>min</strong>{[...durationTicks].reverse().map(tick => <span key={tick}>{tick}</span>)}
  </div>;
  return <div className="review-matrix-combo-plot" data-combo-mode={mode} role="group" aria-label={labels[mode]}
    data-matrix-navigation="" style={{ '--matrix-buckets': buckets.length } as CSSProperties}>
    {showCount ? countAxis : durationAxis}
    <div className="review-matrix-combo-mid">
      <div className="review-matrix-combo-chart">
        <div className="review-matrix-combo-guides" aria-hidden="true">
          {countTicks.map(tick => <i key={tick} />)}
        </div>
        {showDuration && <svg aria-hidden="true" className="review-matrix-combo-line" viewBox="0 0 1000 100" preserveAspectRatio="none">
          {buckets.slice(0, -1).map((bucket, index) => {
            const next = buckets[index + 1];
            if (bucket.minutes === null || next.minutes === null) return null;
            return <line key={bucket.start} x1={(index + 0.5) * 1000 / buckets.length} y1={100 - bucket.minutes * 100 / maxMinutes}
              x2={(index + 1.5) * 1000 / buckets.length} y2={100 - next.minutes * 100 / maxMinutes} vectorEffect="non-scaling-stroke" />;
          })}
        </svg>}
        <div className="review-matrix-combo-columns">
          {buckets.map((bucket, index) => <button type="button" key={bucket.start} data-matrix-index={index}
            tabIndex={index === active ? 0 : -1} aria-current={index === active ? 'true' : undefined} aria-haspopup="dialog"
            aria-label={`${bucket.start}，${weeklyReadout(bucket)}`} title={`${bucket.start} · ${weeklyReadout(bucket)}`}
            onFocus={() => onFocus(index)}
            onKeyDown={event => navigateSeries(event, index, buckets.length)} onClick={event => onOpen(bucket, event.currentTarget)}>
            {showCount && <span className="review-matrix-combo-bar" aria-hidden="true" style={{ height: `${bucket.count * 100 / maxCount}%` }} />}
            {showDuration && bucket.minutes !== null && <i className="review-matrix-combo-diamond" aria-hidden="true"
              style={{ bottom: `${bucket.minutes * 100 / maxMinutes}%` }} />}
          </button>)}
        </div>
      </div>
      <div className="review-matrix-combo-dates" aria-hidden="true">
        {buckets.map(bucket => <span key={bucket.start}>{bucket.start.slice(5)}</span>)}
      </div>
    </div>
    {mode === 'both' && durationAxis}
  </div>;
}

export function WeeklyRunCombo({ reducedMotion }: { reducedMotion: boolean }) {
  const [weeks, setWeeks] = useState(2);
  const [active, setActive] = useState(0);
  const [stacked, setStacked] = useState(false);
  const [detail, setDetail] = useState<MetricSelection<DurationWeek> | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const buckets = useMemo(() => weeklyDurationBuckets(weeks), [weeks]);
  const completeSeconds = buckets.flatMap(bucket => bucket.seconds);
  const total = buckets.reduce((count, bucket) => count + bucket.count, 0);
  const current = buckets[active];

  useLayoutEffect(() => {
    const element = card.current;
    if (!element) return;
    const sync = () => setStacked(element.getBoundingClientRect().width < 480);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  function openWeek(item: DurationWeek, trigger: HTMLButtonElement) {
    setActive(buckets.indexOf(item));
    setDetail({ item, trigger });
  }
  const plotProps = { buckets, active, onFocus: setActive, onOpen: openWeek };
  return <section className="review-matrix-case review-matrix-combo">
    <div ref={card} className="review-matrix-card" data-stacked={stacked}>
      <header className="review-matrix-card-header">
        <div className="review-matrix-heading-line"><h2>每周采集运行</h2><p className="review-matrix-scope">{matrixTimeZone}</p></div>
        <div className="review-matrix-controls">
          <label>范围<select className="review-button" aria-label="范围" value={weeks} onChange={event => {
            const next = Number(event.currentTarget.value);
            setActive(Math.max(0, active + next - weeks));
            setWeeks(next);
          }}><option value={2}>近 2 周</option><option value={4}>近 4 周</option></select></label>
          <button type="button" className="review-button" aria-haspopup="dialog" onClick={event => openWeek(current, event.currentTarget)}>明细</button>
        </div>
      </header>
      <MetricPlotChange revision={weeks} duration={160} reducedMotion={reducedMotion}>
        <div className="review-matrix-combo-series">
          <WeeklyPlot mode={stacked ? 'count' : 'both'} {...plotProps} />
          {stacked && <WeeklyPlot mode="duration" {...plotProps} />}
        </div>
      </MetricPlotChange>
      <div className="review-matrix-combo-meta">
        <div className="review-matrix-series-legend">
          <span><i className="review-matrix-legend-bar" aria-hidden="true" />运行次数（次）</span>
          <span><i className="review-matrix-legend-diamond" aria-hidden="true" />完成运行平均时长（min，{completeSeconds.length} 个样本）</span>
        </div>
        <p className="review-matrix-readout">{current.start}–{current.end.slice(5)} <strong>{weeklyReadout(current)}</strong></p>
      </div>
      <dl className="review-matrix-combo-summary" aria-label="范围汇总">
        <div><dt>运行总次数</dt><dd>{runCount(total)}</dd></div>
        <div><dt>总体平均时长</dt><dd>{durationMinutes(averagedMinutes(completeSeconds))}</dd><small>{completeSeconds.length} 个完整样本</small></div>
      </dl>
    </div>
    {detail && <MatrixDetail title={`${detail.item.start}–${detail.item.end.slice(5)} · 采集运行`}
      trigger={detail.trigger} onClose={() => setDetail(null)}>
      <p className="review-matrix-scope">{matrixTimeZone}</p>
      <p className="review-matrix-detail-value">{weeklyReadout(detail.item)}</p>
      <MetricRunList runs={detail.item.runs} describe={run => {
        const seconds = completedDuration(run);
        return seconds !== null ? durationMinutes(seconds / 60) : run.status === '已完成' ? '耗时缺失' : run.status;
      }} />
    </MatrixDetail>}
  </section>;
}

type PlottedRun = ScatterPoint & { tokens: number };
const maxTokens = Math.max(1, ...scatterRuns.map(run => run.tokens ?? 0));
const maxSeconds = Math.max(1, ...scatterRuns.filter(run => run.tokens !== null).map(run => run.seconds));
const tokenTicks = Array.from({ length: 5 }, (_, index) => maxTokens * index / 4);
const secondsTicks = Array.from({ length: 5 }, (_, index) => maxSeconds * index / 4);

function scatterValues(run: ScatterPoint) {
  return `${run.tokens === null ? '缺少输入 token' : `${matrixNumber.format(run.tokens)} token`} · ${matrixNumber.format(run.seconds)} s`;
}

function ScatterPlot({ points, active, onFocus, onOpen }: {
  points: PlottedRun[]; active: number; onFocus: (index: number) => void;
  onOpen: (point: ScatterPoint, trigger: HTMLButtonElement) => void;
}) {
  const selected = points[active];
  return <div className="review-matrix-scatter-plot" role="group" aria-label="输入 token 与运行耗时" data-matrix-navigation="">
    <div className="review-matrix-scatter-meta">
      <p>运行耗时（s）</p>
      {selected && <p className="review-matrix-readout"><code>{selected.id}</code> <strong>{scatterValues(selected)}</strong></p>}
    </div>
    <div className="review-matrix-scatter-body">
      <div className="review-matrix-scatter-y" aria-hidden="true">
        {[...secondsTicks].reverse().map(tick => <span key={tick}>{tick}</span>)}
      </div>
      <div className="review-matrix-scatter-graph">
        <div className="review-matrix-combo-guides" aria-hidden="true">{secondsTicks.map(tick => <i key={tick} />)}</div>
        {points.map((point, index) => <button key={point.id} type="button" className="review-matrix-scatter-point"
          data-series={point.model === '轻量模型' ? 'secondary' : 'primary'} data-matrix-index={index}
          style={{ left: `${point.tokens * 100 / maxTokens}%`, bottom: `${point.seconds * 100 / maxSeconds}%` }}
          aria-label={`${point.id}，${point.model}，${scatterValues(point)}`}
          title={`${point.id} · ${scatterValues(point)}`} aria-haspopup="dialog" aria-current={index === active ? 'true' : undefined}
          tabIndex={index === active ? 0 : -1} onKeyDown={event => navigateSeries(event, index, points.length)}
          onFocus={() => onFocus(index)} onClick={event => onOpen(point, event.currentTarget)} />)}
      </div>
      <div className="review-matrix-scatter-x" aria-hidden="true">
        {tokenTicks.map((tick, index) => <span key={tick} style={{ left: `${index * 100 / (tokenTicks.length - 1)}%` }}>{matrixNumber.format(tick)}</span>)}
      </div>
    </div>
  </div>;
}

export function RunInputScatter({ reducedMotion }: { reducedMotion: boolean }) {
  const [rangeIndex, setRangeIndex] = useState(0);
  const [active, setActive] = useState(0);
  const [tableOpen, setTableOpen] = useState(false);
  const [detail, setDetail] = useState<MetricSelection<ScatterPoint> | null>(null);
  const range = scatterRanges[rangeIndex];
  const records = scatterRuns.filter(run => run.date >= range.start && run.date <= range.end);
  const points = records.filter((run): run is PlottedRun => run.tokens !== null);
  const positions = new Map<string, number>();
  for (const point of points) {
    const key = `${point.tokens}/${point.seconds}`;
    positions.set(key, (positions.get(key) ?? 0) + 1);
  }
  const overlapCount = [...positions.values()].filter(count => count > 1).length;
  function openRun(item: ScatterPoint, trigger: HTMLButtonElement) {
    const index = points.findIndex(point => point.id === item.id);
    if (index >= 0) setActive(index);
    setDetail({ item, trigger });
  }
  return <section className="review-matrix-case review-matrix-scatter">
    <div className="review-matrix-card">
      <header className="review-matrix-card-header">
        <div className="review-matrix-heading-line"><h2>有效样本 {points.length}</h2><p className="review-matrix-scope">{matrixTimeZone}</p></div>
        <div className="review-matrix-controls"><label>范围<select className="review-button" aria-label="范围" value={rangeIndex}
          onChange={event => { setRangeIndex(Number(event.currentTarget.value)); setActive(0); }}>
          {scatterRanges.map(({ label }, index) => <option key={label} value={index}>{label}</option>)}
        </select></label></div>
      </header>
      <MetricPlotChange revision={rangeIndex} duration={150} reducedMotion={reducedMotion}>
        <ScatterPlot points={points} active={active} onFocus={setActive} onOpen={openRun} />
      </MetricPlotChange>
      <div className="review-matrix-card-foot">
        <div className="review-matrix-scatter-key">
          <p>输入 token</p>
          <div className="review-matrix-series-legend">
            <span><i className="review-matrix-legend-dot" aria-hidden="true" />构建模型</span>
            <span><i className="review-matrix-legend-diamond" aria-hidden="true" />轻量模型</span>
            {overlapCount > 0 && <span>{overlapCount} 处重合</span>}
            <span>排除 {records.length - points.length} 条</span>
          </div>
        </div>
        <button type="button" className="review-button" aria-expanded={tableOpen} aria-controls="scatter-run-values"
          onClick={() => setTableOpen(!tableOpen)}>{tableOpen ? '隐藏记录表' : '显示记录表'}</button>
      </div>
    </div>
    {tableOpen && <div id="scatter-run-values" className="review-matrix-scroll review-matrix-value-table"
      role="region" aria-label="按运行 ID 查阅样本" tabIndex={0}>
      <table aria-label="运行输入量记录表">
        <thead><tr><th scope="col">运行 ID</th><th scope="col">启动时间</th><th scope="col">输入 token</th><th scope="col">运行耗时</th></tr></thead>
        <tbody>{records.map(run => <tr key={run.id}>
          <th scope="row"><button type="button" aria-label={run.id} aria-haspopup="dialog"
            onClick={event => openRun(run, event.currentTarget)}>{run.id}</button><small>{run.model}</small></th>
          <td><time dateTime={run.timestamp}>{run.date} {run.time} {run.offset}</time></td>
          <td>{run.tokens === null ? '缺少输入 token' : matrixNumber.format(run.tokens)}</td>
          <td>{run.seconds} s</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {detail && <MatrixDetail title={`${detail.item.id} · 运行记录`} trigger={detail.trigger} onClose={() => setDetail(null)}>
      <p className="review-matrix-scope">{detail.item.model} · {matrixTimeZone}</p>
      <p className="review-matrix-detail-value">{scatterValues(detail.item)}</p>
      <p className="review-matrix-scope">
        <time dateTime={detail.item.timestamp} title={detail.item.timestamp}>{detail.item.date} {detail.item.time} {detail.item.offset}</time>
      </p>
    </MatrixDetail>}
  </section>;
}
