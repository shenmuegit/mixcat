import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import type { ReviewCase } from '../types';
import {
  metricNumber, metricReadout, quotaMetrics, radarAxes, radarQuotaPeriod, radarSeries,
  type QuotaMode, type QuotaReading, type RadarAxis, type RadarMode, type RadarSeriesId,
} from './radar-quota-data';
import './radar-quota-cases.css';
import './usage-cases.css';

const axisPositions = [[50, 7], [87, 34], [75, 86], [25, 86], [13, 34]] as const;
const gridPositions = [0.25, 0.5, 0.75, 1] as const;

function radarPoint(index: number, ratio: number) {
  const angle = index * Math.PI * 2 / axisPositions.length - Math.PI / 2;
  return { x: 108 + 83 * ratio * Math.cos(angle), y: 108 + 83 * ratio * Math.sin(angle) };
}

function coordinates(point: ReturnType<typeof radarPoint>) {
  return `${point.x},${point.y}`;
}

function percent(ratio: number | null) {
  return ratio === null ? '未归一' : `${metricNumber.format(ratio * 100)}%`;
}

function RadarLines({ axes, series, selected }: { axes: readonly RadarAxis[]; series: RadarSeriesId; selected: number }) {
  const points = axes.map(({ values }, index) => {
    const ratio = values[series].ratio;
    return ratio === null ? null : radarPoint(index, ratio);
  });
  const edges = points.flatMap((point, index) => {
    const next = points[(index + 1) % points.length];
    return point && next ? [`M ${coordinates(point)} L ${coordinates(next)}`] : [];
  });
  const area = points.every(point => point !== null) && series === 'a';
  return <g data-series={series}>
    {area && <polygon data-series-area="" points={points.map(coordinates).join(' ')} />}
    <path d={edges.join(' ')} />
    {points.map((point, index) => {
      if (!point) return null;
      const size = 3;
      const state = { 'data-series-point': series, 'data-highlighted': index === selected };
      return series === 'a'
        ? <circle key={axes[index].id} cx={point.x} cy={point.y} r={size} {...state} />
        : <rect key={axes[index].id} x={point.x - size} y={point.y - size} width={2 * size} height={2 * size} {...state} />;
    })}
  </g>;
}

function RadarComparison({ reducedMotion }: { reducedMotion: boolean }) {
  const [mode, setMode] = useState<RadarMode>('complete');
  const [shown, setShown] = useState({ a: true, b: true });
  const [active, setActive] = useState(0);
  const [showValues, setShowValues] = useState(false);
  const [switched, setSwitched] = useState(false);
  const [detailAxis, setDetailAxis] = useState<number | null>(null);
  const axes = radarAxes(mode);
  const series = radarSeries.filter(item => shown[item.id]);
  const activeAxis = axes[active];
  const detail = detailAxis === null ? null : axes[detailAxis];
  const contentId = useId();
  const axisButtons = useRef<Array<HTMLButtonElement | null>>([]);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const detailTrigger = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (detail) detailHeading.current?.focus();
  }, [detailAxis]);

  function navigateAxis(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const moves: Record<string, number> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };
    const step = moves[event.key];
    if (step === undefined) return;
    event.preventDefault();
    axisButtons.current[(index + step + axes.length) % axes.length]?.focus({ preventScroll: true });
  }

  function openDetail(index: number, trigger: HTMLButtonElement) {
    setActive(index);
    detailTrigger.current = trigger;
    if (detailAxis === index) detailHeading.current?.focus();
    setDetailAxis(index);
  }

  function closeDetail() {
    setDetailAxis(null);
    detailTrigger.current?.focus({ preventScroll: true });
  }

  return <section className="review-radar-case" data-reduced-motion={reducedMotion}>
    <div className="review-radar-quota-controls">
      <label>对照数据<select className="review-button" aria-label="对照数据" value={mode}
        onChange={event => { setMode(event.currentTarget.value as RadarMode); setDetailAxis(null); }}>
        <option value="complete">完整比例</option>
        <option value="issues">单位和分母缺项</option>
      </select></label>
    </div>
    <div className="review-radar-card">
      <header className="review-radar-quota-header">
        <h2>节点对照</h2>
        <span>12 月 2 日 <time dateTime={radarQuotaPeriod.range.start}>09:00</time>–<time dateTime={radarQuotaPeriod.range.end}>12:00 · UTC+08:00</time></span>
      </header>
      <div id={contentId} key={String(showValues)} className="review-radar-content" data-changed={switched}>
        {showValues ? <div className="review-radar-table-wrap" tabIndex={0} role="region" aria-label="查阅原始读数">
          <table aria-label="节点对照原值">
            <thead><tr><th scope="col">指标</th>{radarSeries.map(item => <th key={item.id} scope="col">{item.name}</th>)}</tr></thead>
            <tbody>{axes.map((axis, index) => <tr key={axis.id}>
              <th scope="row"><button type="button" className="review-radar-table-axis"
                onClick={event => openDetail(index, event.currentTarget)}>{axis.name}</button></th>
              {radarSeries.map(item => {
                const value = axis.values[item.id];
                return <td key={item.id}>{metricReadout(value.metric)}
                  <small>{value.ratio === null ? value.formula : percent(value.ratio)}</small>
                </td>;
              })}
            </tr>)}</tbody>
          </table>
        </div> : <div className="review-radar-layout">
          <div className="review-radar-plot" role="group" aria-label="雷达图轴">
            <svg viewBox="0 0 216 216" aria-hidden="true">
              <g className="review-radar-grid">{gridPositions.map(ratio => <polygon key={ratio}
                points={axes.map((_, index) => coordinates(radarPoint(index, ratio))).join(' ')} />)}</g>
              {axes.map((axis, index) => {
                const point = radarPoint(index, 1);
                return <line key={axis.id} className="review-radar-spoke" x1="108" y1="108"
                  x2={point.x} y2={point.y} data-highlighted={index === active} />;
              })}
              {series.map(item => <RadarLines key={item.id} axes={axes} selected={active} series={item.id} />)}
            </svg>
            {axes.map((axis, index) => {
              const label = series.map(item => `${item.name} ${percent(axis.values[item.id].ratio)}`).join('，');
              const [x, y] = axisPositions[index];
              return <button key={axis.id} type="button" className="review-radar-axis"
                style={{ '--radar-axis-x': `${x}%`, '--radar-axis-y': `${y}%` } as CSSProperties}
                ref={element => { axisButtons.current[index] = element; }}
                tabIndex={index === active ? 0 : -1}
                data-highlighted={index === active}
                aria-label={`${axis.name}，${label || '系列均已隐藏'}`}
                onFocus={() => setActive(index)} onPointerEnter={() => setActive(index)}
                onKeyDown={event => navigateAxis(event, index)} onClick={event => openDetail(index, event.currentTarget)}>
                {axis.name}
              </button>;
            })}
          </div>
          <div className="review-radar-legend" role="group" aria-label="系列显隐">
            {radarSeries.map(item => <button key={item.id} className="review-button review-radar-series"
              type="button" aria-pressed={shown[item.id]}
              onClick={() => setShown(current => ({ ...current, [item.id]: !current[item.id] }))}>
              <i aria-hidden="true" data-series={item.id} />{item.name}
            </button>)}
          </div>
        </div>}
      </div>
      <footer className="review-radar-footer">
        <div className="review-radar-readout">
          <strong>{activeAxis.name}</strong>
          <span>{series.length ? series.map(item => `${item.name} ${percent(activeAxis.values[item.id].ratio)}`).join(' · ') : '系列均已隐藏'}</span>
        </div>
        <button type="button" className="review-button" aria-controls={contentId} aria-expanded={showValues}
          onClick={() => { setSwitched(true); setShowValues(current => !current); setDetailAxis(null); }}>
          {showValues ? '图形' : '原值表'}
        </button>
      </footer>
    </div>
    {detail && <section className="review-radar-detail" aria-label="轴值明细"
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); closeDetail(); } }}>
      <header className="review-radar-quota-header">
        <h3 ref={detailHeading} tabIndex={-1}>{detail.name}</h3>
        <button type="button" className="review-button" onClick={closeDetail}>收起明细</button>
      </header>
      <dl>{radarSeries.map(item => {
        const value = detail.values[item.id];
        return <div key={item.id}>
          <dt>{item.name}</dt>
          <dd>
            <strong>{metricReadout(value.metric)}</strong>
            <span>{value.metric.source} · {value.formula}</span>
            {value.metric.points.map(point => <code className="review-metric-record-id" key={point.id}>{point.id}</code>)}
          </dd>
        </div>;
      })}</dl>
    </section>}
  </section>;
}

function QuotaRings({ readings, active }: { readings: readonly QuotaReading[]; active: QuotaReading }) {
  return <div className="review-quota-rings">
    <svg viewBox="0 0 152 152" role="img" aria-label="额度环图">
      {readings.map(({ id, ratio }, index) => {
        const radius = 65 - 16 * index;
        const filled = Math.min(1, ratio ?? 0) * 100;
        return <g key={id} className="review-quota-ring" data-reading={id} data-highlighted={active.id === id}>
          <circle cx="76" cy="76" r={radius} className="review-quota-track" />
          <circle cx="76" cy="76" r={radius} pathLength="100" strokeDasharray={`${filled} 100`}
            transform="rotate(-90 76 76)" data-quota-fill={id} />
        </g>;
      })}
    </svg>
    <div className="review-quota-center" aria-hidden="true">
      <span>{active.metric.name}</span>
      <strong>{active.ratio === null ? '上限未提供' : percent(active.ratio)}</strong>
    </div>
  </div>;
}

function LinearQuota({ reading }: { reading: QuotaReading }) {
  const { metric, limit, value, ratio } = reading;
  if (limit === null || value === null || ratio === null) return null;
  const tone = ratio > 1 ? 'danger' : 'accent';
  return <div className="boardui-usage review-quota-linear">
    <span>用量</span>
    <strong>{percent(ratio)}</strong>
    <div className="boardui-usage__track boardui-usage__track--meter" role="meter" aria-label={metric.name}
      aria-valuemin={0} aria-valuemax={limit} aria-valuenow={Math.min(value, limit)}
      aria-valuetext={metricReadout(metric)}>
      <span className="boardui-usage__fill" data-tone={tone} style={{ inlineSize: `${Math.min(ratio, 1) * 100}%` }} />
    </div>
  </div>;
}

function RadialQuotas({ reducedMotion }: { reducedMotion: boolean }) {
  const [mode, setMode] = useState<QuotaMode>('multiple');
  const [pinned, setPinned] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const sourceId = useId();
  const readings = quotaMetrics(mode);
  const known = readings.filter(item => item.ratio !== null);
  const pinnedReading = readings.find(item => item.id === pinned);
  const active = pinnedReading ?? readings.find(item => item.id === preview) ?? known[0];

  return <section className="review-quota-case" data-reduced-motion={reducedMotion}>
    <div className="review-radar-quota-controls">
      <label>额度数据<select className="review-button" aria-label="额度数据" value={mode}
        onChange={event => { setMode(event.currentTarget.value as QuotaMode); setPreview(null); setPinned(null); }}>
        <option value="multiple">两项上限已知</option>
        <option value="single">一项上限未知</option>
        <option value="exceeded">调用超过上限</option>
      </select></label>
    </div>
    <div className="review-quota-card">
      <header className="review-radar-quota-header">
        <h2>采集会话用量</h2>
        <span>节点 A · 当前会话</span>
      </header>
      <div className="review-quota-layout">
        {known.length > 1 ? <QuotaRings readings={known} active={active} />
          : known[0] ? <LinearQuota reading={known[0]} /> : <p>上限未提供</p>}
        <div role="group" aria-label="用量读数" className="review-quota-rows">
          {readings.map(({ id, metric, ratio }) => {
            const status = ratio === null ? '上限未提供' : ratio > 1 ? '超出上限' : null;
            const readout = metricReadout(metric);
            const percentage = ratio === null ? null : percent(ratio);
            const label = [metric.name, readout, percentage, status, metric.source].filter(Boolean).join('，');
            return <button key={id} className="review-quota-row" type="button" data-reading={id}
              data-highlighted={active?.id === id} data-exceeded={ratio !== null && ratio > 1}
              aria-label={label} aria-pressed={pinned === id} aria-controls={pinned === id ? sourceId : undefined}
              onFocus={() => setPreview(id)} onBlur={() => setPreview(null)}
              onPointerEnter={() => setPreview(id)} onPointerLeave={() => setPreview(null)}
              onClick={() => setPinned(previous => previous === id ? null : id)}>
              <i aria-hidden="true" />
              <span className="review-quota-row-text">
                <strong>{metric.name}</strong>
                <span className="review-quota-original">{readout}</span>
                {status && <span className="review-quota-status">{status}</span>}
                <span>{metric.source}</span>
              </span>
            </button>;
          })}
        </div>
      </div>
      <p className="review-quota-observed">观察时间 <time dateTime={radarQuotaPeriod.range.end}>12 月 2 日 12:00</time> · UTC+08:00</p>
    </div>
    {pinnedReading && <section className="review-quota-source" aria-label="用量来源" id={sourceId}>
      <span>样例记录</span>
      {pinnedReading.metric.points.map(point => <code className="review-metric-record-id" key={point.id}>{point.id}</code>)}
    </section>}
  </section>;
}

export const radarQuotaCases: ReviewCase[] = [
  { entryId: 103, caseId: 'radar-chart-card', title: '同量纲节点样例雷达',
    render: context => <RadarComparison reducedMotion={context.reducedMotion} /> },
  { entryId: 104, caseId: 'radial-chart-card', title: '同作用域多额度环',
    render: context => <RadialQuotas reducedMotion={context.reducedMotion} /> },
];
