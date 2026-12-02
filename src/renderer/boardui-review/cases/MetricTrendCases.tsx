import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../Icon';
import { totalMetricPoints } from '../metrics-data';
import type { ReviewCase, ReviewContext } from '../types';
import { MetricTrendPlot, type TrendPlotData, type TrendPoint, type TrendSeries } from './MetricTrendPlot';
import {
  collectionResultPairs, comparisonRunPairs, comparisonWeeks, durationBuckets, historyRanges, historyRunBuckets,
  outcomeBuckets, outcomeCutoff, outcomeWindow, savedResultBuckets, savedWeeks, shortTrendDate, trendRangeLabel,
  trendTimeZone, type HistoryWindow, type TrendRange,
} from './metric-trend-data';
import './metric-trend-cases.css';

const serial = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const numberValue = (amount: number, unit: string) => `${serial.format(amount)}${unit === '%' ? '' : ' '}${unit}`;
const valueLabel = (amount: number | null, unit: string) => amount === null ? '无记录' : numberValue(amount, unit);
const datePoint = (id: string, values: readonly (number | null)[], period = id): TrendPoint =>
  ({ id, period, label: shortTrendDate(id), values });
const rangePoint = (period: TrendRange, values: readonly (number | null)[], label?: string): TrendPoint =>
  ({ ...datePoint(period.start, values, trendRangeLabel(period)), label: label ?? shortTrendDate(period.start) });

const COLLECTION_RESULTS = [
  { label: '本期', tone: 'accent', mark: 'solid' },
  { label: '对照', tone: 'muted', mark: 'dash' },
] as const;
const COMPARISON_RUNS = [
  { label: '本周', tone: 'accent', mark: 'solid' },
  { label: '上周', tone: 'muted', mark: 'stripe' },
] as const;
const HISTORY_RUNS = [{ label: '运行', tone: 'accent', mark: 'solid' }] as const;
const RUN_DURATION = [
  { label: '执行耗时', tone: 'accent', mark: 'solid' },
  { label: '等待核对', tone: 'muted', mark: 'square' },
] as const;
const RUN_OUTCOMES = [
  { label: '成功', tone: 'accent', mark: 'solid' },
  { label: '失败', tone: 'danger', mark: 'stripe' },
] as const;
const SAVED_RESULTS = [{ label: '已保存', tone: 'accent', mark: 'solid' }] as const;

function PeriodChoice<T extends string | number>({ label, value, options, onChange }: {
  label: string; value: T; options: readonly (readonly [T, string])[]; onChange(value: T): void;
}) {
  const name = useId();
  return <div className="review-trend__period" role="radiogroup" aria-label={label}>
    {options.map(([option, text]) => <label key={option}>
      <input type="radio" name={name} checked={value === option} onChange={() => onChange(option)} />
      <span>{text}</span>
    </label>)}
  </div>;
}

function SeriesLegend({ data, toggle }: { data: TrendPlotData; toggle?(index: number): void }) {
  const swatch = (series: TrendSeries) => <i aria-hidden="true" data-tone={series.tone} data-mark={series.mark} />;
  return <div className="review-trend__legend" role="group" aria-label="图例">
    {data.series.map((line, index) => toggle
      ? <button type="button" key={line.label} aria-pressed={!data.hiddenSeries?.has(index)} onClick={() => toggle(index)}>
        {swatch(line)}{line.label}
      </button>
      : <span key={line.label}>{swatch(line)}{line.label}</span>)}
  </div>;
}

function TrendTable({ name, columns, rows, selected }: {
  name: string;
  columns: readonly string[];
  rows: readonly { id: string; cells: readonly ReactNode[] }[];
  selected?: string;
}) {
  return <div className="review-trend__table">
    <table>
      <caption className="review-trend__visually-hidden">{name}</caption>
      <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody>{rows.map(({ id, cells }) => <tr key={id} aria-current={id === selected ? 'date' : undefined}>
        {cells.map((cell, index) => index === 0
          ? <th scope="row" key={columns[index]}>{cell}</th>
          : <td key={columns[index]}>{cell}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

type DetailScope = 'selected' | 'window' | 'samples';
type DetailAction = { label: string; scope: DetailScope };

interface TrendCardProps extends ReviewContext {
  kind: string;
  title: string;
  meta: ReactNode;
  plot: TrendPlotData;
  total?: ReactNode;
  controls?: ReactNode;
  missingValue?: string;
  initialPoint?: string;
  motionKey?: string;
  action: DetailAction;
  topAction?: boolean;
  samplesAction?: DetailAction;
  toggleSeries?(index: number): void;
  detail(point: TrendPoint, scope: DetailScope): { title: string; content: ReactNode };
}

function TrendCard({
  kind, title, meta, plot, total, controls, missingValue = '无记录', initialPoint, motionKey = kind,
  action, topAction, samplesAction, toggleSeries, detail, theme, reducedMotion,
}: TrendCardProps) {
  const [selectedId, setSelectedId] = useState(initialPoint);
  const [scope, setScope] = useState<DetailScope | null>(null);
  const selected = plot.points.find(point => point.id === selectedId)
    ?? plot.points.find(point => point.id === initialPoint) ?? plot.points[0];
  const origin = useRef<HTMLButtonElement>(null);
  const chart = useRef<HTMLDivElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const detailsId = `trend-details-${useId()}`;
  const readings = (point: TrendPoint): string[] => {
    if (point.emptyLabel) return [point.emptyLabel];
    const visible = plot.series.filter((_, index) => !plot.hiddenSeries?.has(index));
    if (!visible.length) return ['图例中的系列均已隐藏'];
    return plot.series.flatMap((series, index) => plot.hiddenSeries?.has(index)
      ? []
      : [`${series.label} ${point.values[index] === null ? missingValue : numberValue(point.values[index], plot.unit)}`]);
  };
  const selectedReadout = <p className="review-trend__readout">
    <span>{selected.period}</span>
    {readings(selected).map(value => <strong key={value}>{value}</strong>)}
  </p>;
  const result = scope ? detail(selected, scope) : null;

  function openDetail(nextScope: DetailScope, trigger: HTMLButtonElement) {
    origin.current = trigger;
    setScope(nextScope);
  }

  useLayoutEffect(() => {
    if (scope) detailHeading.current?.focus();
    else if (origin.current) {
      const trigger = origin.current.isConnected ? origin.current
        : chart.current?.querySelector<HTMLButtonElement>('.review-trend__targets button[aria-pressed="true"]');
      trigger?.focus();
      origin.current = null;
    }
  }, [scope]);

  const show = (detailAction: DetailAction) => <button type="button" className="review-button"
    aria-expanded={Boolean(topAction && scope)} aria-controls={detailsId}
    onClick={event => topAction && scope ? setScope(null) : openDetail(detailAction.scope, event.currentTarget)}>
    {topAction && scope ? '返回图表' : detailAction.label}
  </button>;

  return <section className={`review-trend review-trend--${kind}`} aria-labelledby={titleId}
    data-reduce-motion={reducedMotion} onKeyDown={event => {
      if (scope && event.key === 'Escape') {
        event.preventDefault();
        setScope(null);
      }
    }}>
    <header className="review-trend__header">
      <div className="review-trend__heading"><h2 id={titleId}>{title}</h2>{total}</div>
      {controls}
      {topAction && show(action)}
    </header>
    <div className="review-trend__meta">{meta}</div>
    <div className="review-trend__chart" ref={chart} hidden={Boolean(scope)}>
      <MetricTrendPlot {...plot} theme={theme} motionKey={motionKey} selected={selected} detailsId={detailsId}
        pointName={point => [point.period, ...readings(point)].join('，')}
        onSelect={point => setSelectedId(point.id)}
        onOpen={(point, trigger) => {
          setSelectedId(point.id);
          openDetail(topAction ? action.scope : 'selected', trigger);
        }} />
      <div className="review-trend__footer">
        {selectedReadout}
        {plot.series.length > 1 && <SeriesLegend data={plot} toggle={toggleSeries} />}
        {!topAction && <div className="review-trend__actions">
          {samplesAction && show(samplesAction)}
          {show(action)}
        </div>}
      </div>
    </div>
    <div className="review-trend__details" id={detailsId} hidden={!result}>
      {result && <>
        <div className="review-trend__detail-heading">
          <h3 ref={detailHeading} tabIndex={-1}>{result.title}</h3>
          {!topAction && <button type="button" className="review-button" onClick={() => setScope(null)}>返回图表</button>}
        </div>
        {scope !== 'samples' && selectedReadout}
        {result.content}
      </>}
    </div>
  </section>;
}

const rangeMeta = (range: TrendRange, extra?: string) => <>
  <span>{trendRangeLabel(range)}</span><span>{trendTimeZone}</span>{extra && <span>{extra}</span>}
</>;
const comparisonMeta = (labels: readonly string[]) => <>
  {comparisonWeeks.map((range, index) => <span key={range.start}>{labels[index]} {trendRangeLabel(range)}</span>)}
  <span>{trendTimeZone}</span>
</>;
const totalValue = (points: readonly TrendPoint[], index: number, unit: string) =>
  valueLabel(totalMetricPoints(points.map(point => ({ id: point.id, value: point.values[index] }))), unit);

const resultTrendPoints = collectionResultPairs.map(day =>
  datePoint(day.date, day.values, `${day.date} 对照 ${day.comparisonDate}`));

function CollectionResults(context: ReviewContext) {
  return <TrendCard {...context} kind="results" title="本期采集成果" meta={<>{comparisonMeta(['本期', '对照'])}<span>单位 条</span></>}
    plot={{ kind: 'area', points: resultTrendPoints, series: COLLECTION_RESULTS, ticks: [0, 2, 4, 6, 8], unit: '条' }}
    topAction action={{ label: '查看明细', scope: 'window' }}
    detail={point => ({
      title: '采集成果明细',
      content: <TrendTable name="本期与对照采集成果" columns={['本期日期', '对照日期', '本期', '对照']} selected={point.id}
        rows={collectionResultPairs.map(({ date, comparisonDate, values }) => ({
          id: date, cells: [date, comparisonDate, ...values.map(value => valueLabel(value, '条'))],
        }))} />,
    })} />;
}

function CollectionExecutions(context: ReviewContext) {
  const [includeReruns, setIncludeReruns] = useState(false);
  const pairs = comparisonRunPairs(includeReruns);
  const points = pairs.map(([current, previous]) => datePoint(current.date,
    [current.runs?.length ?? null, previous.runs?.length ?? null], `${current.date} 对比 ${previous.date}`));
  return <TrendCard {...context} kind="executions" title="同期执行次数" meta={comparisonMeta(['本周', '上周'])}
    total={<div className="review-trend__paired-totals">{COMPARISON_RUNS.map((series, index) =>
      <span key={series.label}>{series.label} <output>{totalValue(points, index, '次')}</output></span>)}</div>}
    controls={<label className="review-trend__check">
      <input type="checkbox" checked={includeReruns} onChange={event => setIncludeReruns(event.target.checked)} />计入重跑
    </label>}
    plot={{ kind: 'bars', points, series: COMPARISON_RUNS, ticks: [0, 1, 2, 3, 4], unit: '次' }}
    action={{ label: '查看明细', scope: 'selected' }}
    detail={point => ({
      title: '同期执行明细',
      content: <TrendTable name="配对日期的采集执行记录" columns={['区间', '日期', '执行次数', '运行 ID']}
        rows={pairs.find(([day]) => day.date === point.id)!.map(({ date, runs }, index) => ({
          id: date, cells: [COMPARISON_RUNS[index].label, date, valueLabel(runs?.length ?? null, '次'),
            runs === null ? '未采集历史' : runs.length
              ? runs.map(run => <span className="review-trend__record" key={run.id}>{run.id}{run.rerun && '（重跑）'}</span>)
              : '当天无执行'],
        }))} />,
    })} />;
}

function RunHistory(context: ReviewContext) {
  const [window, setWindow] = useState<HistoryWindow>('month');
  const entries = historyRunBuckets(window);
  const points = entries.map(({ period, runs }) => rangePoint(
    period, [runs?.length ?? null], window === 'year' ? `${Number(period.start.slice(5, 7))}月` : undefined,
  ));
  const options = [['week', '按周'], ['month', '按月'], ['year', '按年']] as const;
  return <TrendCard {...context} kind="history" title="累计运行" meta={rangeMeta(historyRanges[window], '— 历史缺失')}
    total={<output className="review-trend__total">{totalValue(points, 0, '次')}</output>}
    controls={<PeriodChoice<HistoryWindow> label="运行统计周期" options={options} value={window} onChange={setWindow} />}
    plot={{ kind: 'bars', points, series: HISTORY_RUNS, ticks: window === 'year' ? [0, 1, 2, 3, 4] : [0, 1, 2, 3], unit: '次' }}
    initialPoint="2026-11-30" motionKey={window} action={{ label: '运行明细', scope: 'selected' }}
    detail={point => {
      const { runs } = entries.find(({ period }) => period.start === point.id)!;
      return {
        title: '运行明细',
        content: runs?.length ? <TrendTable name="按运行 ID 去重的执行记录" columns={['运行 ID', '本地开始时间']}
          rows={runs.map(run => ({ id: run.id, cells: [run.id, `${run.local.date} ${run.local.time}`] }))} />
          : <p>{runs === null ? '该时段的运行历史缺失。' : '该时段已记录，运行 0 次。'}</p>,
      };
    }} />;
}

function RunDuration(context: ReviewContext) {
  const [window, setWindow] = useState<4 | 12>(4);
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
  const weeks = durationBuckets(window);
  const selectedRows = weeks.map(({ period, medians }) => ({
    ...rangePoint(period, medians),
    emptyLabel: medians.every(value => value === null) ? '该周无可计算样本' : undefined,
  }));
  const range = { start: weeks[0].period.start, end: weeks[weeks.length - 1].period.end };
  const sampleCount = weeks.reduce((sum, week) => sum + week.completed.length, 0);
  return <TrendCard {...context} kind="duration" title="已完成运行"
    meta={rangeMeta(range, '按完成日期归周，分别计算中位数。排除取消和无效区间。')}
    total={<output className="review-trend__total">{sampleCount} <span>个样本</span></output>}
    controls={<PeriodChoice<4 | 12> label="运行时长窗口" options={[[4, '4 周'], [12, '12 周']]} value={window}
      onChange={setWindow} />}
    missingValue="该周无可计算样本"
    plot={{
      kind: 'lines', points: selectedRows, series: RUN_DURATION,
      ticks: window === 4 ? [0, 2, 4, 6, 8] : [0, 5, 10, 15, 20], unit: 'min', hiddenSeries: hidden,
    }}
    toggleSeries={index => setHidden(previous => {
      const next = new Set(previous);
      if (!next.delete(index)) next.add(index);
      return next;
    })}
    initialPoint="2026-11-23" motionKey={String(window)} action={{ label: '打开明细', scope: 'selected' }}
    samplesAction={{ label: '核对样本', scope: 'samples' }}
    detail={(point, scope) => {
      const runs = scope === 'samples' ? weeks.flatMap(week => week.runs) : weeks.find(week => week.period.start === point.id)!.completed;
      return {
        title: scope === 'samples' ? '核对样本' : '运行时长明细',
        content: runs.length ? <TrendTable name={scope === 'samples' ? '样本与排除记录' : '完成运行的时长样本'}
          columns={['运行 ID', '归属日期', '状态', '执行耗时', '等待核对']}
          rows={runs.map(run => ({
            id: run.id, cells: [run.id, run.local.date, run.status,
              ...run.values.map(value => value === null ? '未计入' : numberValue(value, 'min'))],
          }))} /> : <p>该周无可计算样本。</p>,
      };
    }} />;
}

function RunOutcome(context: ReviewContext) {
  const [mode, setMode] = useState<'number' | 'composition'>('number');
  const isComposition = mode === 'composition';
  const points = outcomeBuckets.map(({ date, counts }) => {
    const total = counts?.reduce((sum, value) => sum + value, 0);
    const values = isComposition && total
      ? counts!.map(value => 100 * value / total)
      : isComposition || counts === null ? [null, null] : counts;
    return {
      ...datePoint(date, values),
      emptyLabel: counts === null ? '无记录' : isComposition && !total ? '不适用（当天已结束 0 次）' : undefined,
    };
  });
  return <TrendCard {...context} kind="outcome" title="按开始日统计" meta={<>
    {rangeMeta(outcomeWindow, `截止 ${outcomeCutoff.date} ${outcomeCutoff.time}`)}
    <span>重试按自身开始日统计</span>
  </>}
    controls={<PeriodChoice<'number' | 'composition'> label="任务结果显示方式"
      options={[[ 'number', '总量（次）'], ['composition', '构成（%）']]}
      value={mode} onChange={setMode} />}
    plot={{
      kind: 'stacked', points, series: RUN_OUTCOMES,
      ticks: isComposition ? [0, 25, 50, 75, 100] : [0, 1, 2, 3], unit: isComposition ? '%' : '次',
    }}
    initialPoint="2026-11-24" motionKey={mode} action={{ label: '数值明细', scope: 'selected' }}
    detail={point => {
      const { counts, runs } = outcomeBuckets.find(day => day.date === point.id)!;
      return {
        title: '任务结果明细',
        content: runs.length ? <>
          <p>已结束 {counts?.reduce((sum, value) => sum + value, 0)} 次</p>
          <TrendTable name="按开始日统计的任务运行" columns={['运行 ID', '开始 / 结束', '截止状态', '重试来源']}
            rows={runs.map(run => ({
              id: run.id, cells: [run.id, <>
                <span className="review-trend__record">{run.local.date} {run.local.time}</span>
                <span className="review-trend__record">{run.status === '截止时未结束' ? '—' : `${run.ended.date} ${run.ended.time}`}</span>
              </>, run.status, run.retryOf ?? '—'],
            }))} />
        </> : <p>{counts === null ? '当天的任务运行历史缺失。' : '当天已记录，结束 0 次。'}</p>,
      };
    }} />;
}

function SavedResults(context: ReviewContext) {
  const lastWeek = savedWeeks.length - 1;
  const [week, setWeek] = useState(lastWeek);
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const range = savedWeeks[week];
  const days = savedResultBuckets(range);
  const points = days.map(({ date, results }) => datePoint(date, [results?.length ?? null]));
  function moveWeek(to: number) {
    if (to === 0) next.current?.focus();
    if (to === lastWeek) previous.current?.focus();
    setWeek(to);
  }
  return <TrendCard {...context} kind="saved" title="本周已保存成果" meta={rangeMeta(range)}
    total={<output className="review-trend__total">{totalValue(points, 0, '件')}</output>}
    controls={<div className="review-trend__week">
      <button type="button" ref={previous} className="review-button" aria-label="上一周" disabled={week === 0}
        onClick={() => moveWeek(week - 1)}>
        <Icon name="chevron" size={16} />
      </button>
      <button type="button" ref={next} className="review-button" aria-label="下一周" disabled={week === lastWeek}
        onClick={() => moveWeek(week + 1)}><Icon name="chevron" size={16} /></button>
    </div>}
    plot={{ kind: 'bars', points, series: SAVED_RESULTS, ticks: [0, 1, 2], unit: '件', barWidth: 12 }}
    motionKey={range.start} action={{ label: '本周明细', scope: 'window' }}
    detail={(point, scope) => ({
      title: scope === 'window' ? '本周保存明细' : '当日保存明细',
      content: <TrendTable name="按成果 ID 去重的保存记录" columns={['日期', '已保存', '成果']} selected={point.id}
        rows={(scope === 'selected' ? days.filter(day => day.date === point.id) : days).map(({ date, results }) => ({
          id: date, cells: [date, valueLabel(results?.length ?? null, '件'),
            results === null ? '保存历史缺失' : results.length
              ? results.map(result => <span className="review-trend__record" key={result.id}>
                {result.local.time} {result.title} <small>{result.id}</small>
              </span>) : '当天无保存成果'],
        }))} />,
    })} />;
}

export const metricTrendCases: ReviewCase[] = [
  { entryId: 87, caseId: 'revenue-chart-card', title: '采集成果趋势', render: context => <CollectionResults {...context} /> },
  { entryId: 88, caseId: 'orders-chart-card', title: '采集执行对比', render: context => <CollectionExecutions {...context} /> },
  { entryId: 100, caseId: 'earnings-chart-card', title: '周期运行柱图', render: context => <RunHistory {...context} /> },
  { entryId: 101, caseId: 'line-chart-card', title: '项目运行时长趋势', render: context => <RunDuration {...context} /> },
  { entryId: 109, caseId: 'area-chart-card', title: '按运行开始日的任务结果趋势', render: context => <RunOutcome {...context} /> },
  { entryId: 113, caseId: 'steps-card', title: '七日已保存成果', render: context => <SavedResults {...context} /> },
];
