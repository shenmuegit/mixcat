import { useId, useLayoutEffect, useRef, type CSSProperties } from 'react';
import type { ReviewTheme } from '../types';

export interface TrendPoint {
  id: string;
  period: string;
  label: string;
  values: readonly (number | null)[];
  emptyLabel?: string;
}

export interface TrendSeries {
  label: string;
  tone: 'accent' | 'muted' | 'danger';
  mark: 'solid' | 'dash' | 'square' | 'stripe';
}

type PlotKind = 'area' | 'bars' | 'lines' | 'stacked';
export interface TrendPlotData {
  kind: PlotKind;
  points: readonly TrendPoint[];
  series: readonly TrendSeries[];
  ticks: readonly number[];
  unit: string;
  barWidth?: number;
  hiddenSeries?: ReadonlySet<number>;
}

interface PlotProps extends TrendPlotData {
  selected: TrendPoint;
  theme: ReviewTheme;
  motionKey: string;
  detailsId: string;
  pointName(point: TrendPoint): string;
  onSelect(point: TrendPoint): void;
  onOpen(point: TrendPoint, trigger: HTMLButtonElement): void;
}

const topPadding = 8;
const bottomPadding = 2;

type PlotSample = { x: number; upper: number; lower: number };

function samplesBySegment(samples: readonly (PlotSample | null)[]): PlotSample[][] {
  const segments: PlotSample[][] = [];
  let current: PlotSample[] | undefined;
  for (const sample of samples) {
    if (sample === null) {
      current = undefined;
      continue;
    }
    if (!current) {
      current = [];
      segments.push(current);
    }
    current.push(sample);
  }
  return segments;
}

function stripePattern(context: CanvasRenderingContext2D, color: string): CanvasPattern | null {
  const tile = document.createElement('canvas');
  tile.width = tile.height = 6;
  const ink = tile.getContext('2d');
  if (!ink) return null;
  ink.strokeStyle = color;
  ink.lineWidth = 1;
  ink.beginPath();
  ink.moveTo(-1, 5);
  ink.lineTo(5, -1);
  ink.moveTo(1, 9);
  ink.lineTo(9, 1);
  ink.stroke();
  return context.createPattern(tile, 'repeat');
}

function drawMark(context: CanvasRenderingContext2D, sample: PlotSample, series: TrendSeries) {
  if (series.mark === 'square') {
    context.fillRect(sample.x - 2.5, sample.upper - 2.5, 5, 5);
    return;
  }
  context.beginPath();
  context.arc(sample.x, sample.upper, 2.5, 0, Math.PI * 2);
  context.fill();
}

function drawContinuous(
  context: CanvasRenderingContext2D, data: TrendPlotData, colors: Record<TrendSeries['tone'], string>,
  xAt: (index: number) => number, yAt: (value: number) => number,
) {
  data.series.forEach((series, seriesIndex) => {
    if (data.hiddenSeries?.has(seriesIndex)) return;
    const color = colors[series.tone];
    const samples = data.points.map((point, index) => {
      const value = point.values[seriesIndex];
      if (value === null) return null;
      const lower = data.kind === 'stacked'
        ? point.values.slice(0, seriesIndex).reduce<number>((sum, earlier) => sum + (earlier ?? 0), 0)
        : 0;
      return { x: xAt(index), upper: yAt(lower + value), lower: yAt(lower) };
    });
    for (const segment of samplesBySegment(samples)) {
      context.beginPath();
      segment.forEach(({ x, upper }, index) => index === 0 ? context.moveTo(x, upper) : context.lineTo(x, upper));
      if ((data.kind === 'area' && seriesIndex === 0) || data.kind === 'stacked') {
        // Preserve each run of known dates as its own filled area.
        const upperEdge = new Path2D();
        segment.forEach(({ x, upper }, index) => index === 0 ? upperEdge.moveTo(x, upper) : upperEdge.lineTo(x, upper));
        const area = new Path2D(upperEdge);
        for (const { x, lower } of [...segment].reverse()) area.lineTo(x, lower);
        area.closePath();
        context.fillStyle = color;
        context.globalAlpha = data.kind === 'stacked' ? 0.42 : 0.16;
        context.fill(area);
        context.globalAlpha = 1;
        if (series.mark === 'stripe') {
          context.fillStyle = stripePattern(context, color) ?? color;
          context.fill(area);
        }
      }
      if (data.kind !== 'stacked') {
        context.strokeStyle = color;
        context.lineWidth = series.tone === 'accent' ? 2 : 1.5;
        context.setLineDash(series.mark === 'dash' || series.mark === 'square' ? [5, 4] : []);
        context.stroke();
      }
    }
    context.setLineDash([]);
    context.fillStyle = color;
    samples.forEach((sample, index) => {
      if (sample && (data.kind !== 'stacked' || data.points[index].values[seriesIndex] !== 0)) {
        drawMark(context, sample, series);
      }
    });
  });
}

function drawBars(
  context: CanvasRenderingContext2D, data: TrendPlotData, colors: Record<TrendSeries['tone'], string>,
  slot: number, xAt: (index: number) => number, yAt: (value: number) => number,
) {
  const width = Math.min(data.barWidth ?? 22, slot * 0.64 / data.series.length);
  const baseline = yAt(0);
  data.series.forEach((series, seriesIndex) => {
    const color = colors[series.tone];
    const pattern = series.mark === 'stripe' ? stripePattern(context, color) : null;
    data.points.forEach((point, index) => {
      const amount = point.values[seriesIndex];
      const middle = xAt(index) + (seriesIndex - (data.series.length - 1) / 2) * (width + 4);
      if (amount === null || amount === 0) {
        context.fillStyle = colors.muted;
        context.fillText(amount === 0 ? '0' : '—', middle, baseline - 5);
      }
      if (amount === null) return;
      const barTop = amount === 0 ? baseline - 1 : yAt(amount);
      const radius = Math.min(4, (baseline - barTop) / 2, width / 2);
      context.beginPath();
      context.roundRect(middle - width / 2, barTop, width, baseline - barTop, [radius, radius, 0, 0]);
      context.fillStyle = color;
      context.globalAlpha = pattern ? 0.18 : 1;
      context.fill();
      context.globalAlpha = 1;
      if (pattern) {
        context.fillStyle = pattern;
        context.fill();
      }
    });
  });
}

function TrendMarks({ theme, ...data }: TrendPlotData & { theme: ReviewTheme }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current!;
    const paint = () => {
      const { width, height } = canvas.getBoundingClientRect();
      if (!width || !height) return;
      const scale = window.devicePixelRatio;
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const context = canvas.getContext('2d');
      if (!context) return;
      context.scale(canvas.width / width, canvas.height / height);
      const style = getComputedStyle(canvas);
      const colors = {
        accent: style.getPropertyValue('--theme-accent').trim(),
        muted: style.getPropertyValue('--theme-muted').trim(),
        danger: style.getPropertyValue('--theme-danger').trim(),
      };
      const slot = width / data.points.length;
      const baseline = height - bottomPadding;
      const ceiling = data.ticks[data.ticks.length - 1];
      const xAt = (index: number) => slot * (index + 0.5);
      const yAt = (value: number) => baseline - value / ceiling * (baseline - topPadding);
      context.font = '11px "Segoe UI", sans-serif';
      context.textAlign = 'center';
      if (data.kind === 'bars') {
        drawBars(context, data, colors, slot, xAt, yAt);
      } else {
        drawContinuous(context, data, colors, xAt, yAt);
        context.fillStyle = colors.muted;
        data.points.forEach((point, index) => {
          const visible = point.values.filter((_, seriesIndex) => !data.hiddenSeries?.has(seriesIndex));
          if (data.kind === 'stacked') {
            if (visible.every(value => value === 0)) context.fillText('0', xAt(index), baseline - 5);
          } else if (visible.length && (visible.every(value => value === null) || (data.kind === 'area' && visible[0] === null))) {
            context.fillText('—', xAt(index), baseline - 5);
          }
        });
      }
    };
    paint();
    const frame = requestAnimationFrame(paint);
    const observer = new ResizeObserver(paint);
    observer.observe(canvas);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [theme, data.kind, data.points, data.series, data.ticks, data.barWidth, data.hiddenSeries]);
  return <canvas aria-hidden="true" className="review-trend__marks" ref={ref} />;
}

export function MetricTrendPlot({ selected, theme, motionKey, detailsId, pointName, onSelect, onOpen, ...data }: PlotProps) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const instructionsId = useId();
  const ceiling = data.ticks[data.ticks.length - 1];
  return <div className="review-trend__plot">
    <span aria-hidden="true" className="review-trend__axis-unit">{data.unit}</span>
    <div className="review-trend__plot-body">
      <div aria-hidden="true" className="review-trend__grid" style={{ top: topPadding, bottom: bottomPadding }}>
        {data.ticks.map(tick => <div key={tick} className="review-trend__grid-line" style={{ bottom: `${tick / ceiling * 100}%` }}>
          <span>{tick}</span>
        </div>)}
      </div>
      <TrendMarks key={motionKey} theme={theme} {...data} />
      <div className="review-trend__targets" role="group" aria-label="按日期读数" aria-describedby={instructionsId}
        data-dense={data.points.length > 8} style={{ '--trend-points': data.points.length } as CSSProperties}>
        {data.points.map((point, index) => <button type="button" key={point.id}
          ref={button => { buttons.current[index] = button; }}
          aria-label={pointName(point)} aria-pressed={point.id === selected.id} aria-controls={detailsId}
          tabIndex={point.id === selected.id ? 0 : -1}
          onPointerEnter={event => { if (event.pointerType === 'mouse') onSelect(point); }}
          onFocus={() => onSelect(point)}
          onClick={event => {
            onSelect(point);
            if (event.detail === 0) onOpen(point, event.currentTarget);
          }}
          onKeyDown={event => {
            const next = event.key === 'ArrowLeft' ? Math.max(0, index - 1)
              : event.key === 'ArrowRight' ? Math.min(data.points.length - 1, index + 1)
              : event.key === 'Home' ? 0 : event.key === 'End' ? data.points.length - 1 : null;
            if (next === null) return;
            event.preventDefault();
            buttons.current[next]?.focus();
          }}>
          <span aria-hidden="true">{point.label}</span>
        </button>)}
      </div>
      <p className="review-trend__visually-hidden" id={instructionsId}>用左右方向键读数，按 Enter 打开明细。</p>
    </div>
  </div>;
}
