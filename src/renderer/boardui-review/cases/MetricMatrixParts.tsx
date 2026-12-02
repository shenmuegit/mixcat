import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Icon } from '../../Icon';
import type { LocalMetricRun } from './metric-matrix-data';
import './metric-matrix-cases.css';

export const matrixNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export function runCount(count: number | null) {
  return count === null ? '记录缺失' : `${matrixNumber.format(count)} 次`;
}

export function heatLevel(count: number | null) {
  return count === null ? 'missing' : Math.min(count, 4);
}

export function HeatLegend({ missing }: { missing: string }) {
  return <div className="review-matrix-heat-legend" aria-label="运行次数图例">
    <span>运行次数</span>
    {[0, 1, 2, 3, 4].map(count => <span key={count}>
      <i data-heat-level={count} aria-hidden="true" />{count === 4 ? '4+' : count} 次
    </span>)}
    <span><i data-heat-level="missing" aria-hidden="true" />{missing}</span>
  </div>;
}

export function navigatePlot(event: KeyboardEvent<HTMLButtonElement>, target: number | undefined) {
  if (target === undefined) return;
  event.preventDefault();
  const button = event.currentTarget.closest('[data-matrix-navigation]')
    ?.querySelector<HTMLButtonElement>(`button[data-matrix-index="${target}"]`);
  button?.focus();
}

export function navigateSeries(event: KeyboardEvent<HTMLButtonElement>, index: number, length: number) {
  const targets: Record<string, number> = {
    ArrowLeft: Math.max(0, index - 1), ArrowRight: Math.min(length - 1, index + 1), Home: 0, End: length - 1,
  };
  navigatePlot(event, targets[event.key]);
}

export function MetricPlotChange({ revision, duration, reducedMotion, crossfade = true, children }: {
  revision: string | number; duration: number; reducedMotion: boolean; crossfade?: boolean; children: ReactNode;
}) {
  const previous = useRef({ revision, children });
  const [transition, setTransition] = useState<{ revision: string | number; from: typeof previous.current } | null>(null);
  useLayoutEffect(() => {
    if (reducedMotion) setTransition(null);
    else if (previous.current.revision !== revision) setTransition({ revision, from: previous.current });
    previous.current = { revision, children };
  }, [revision, reducedMotion, children]);
  const active = !reducedMotion && transition?.revision === revision ? transition : null;
  return <div className="review-matrix-transition" style={{ '--matrix-change-duration': `${duration}ms` } as CSSProperties}>
    <div className={active ? 'review-matrix-transition-to' : undefined}
      onAnimationEnd={event => { if (event.target === event.currentTarget) setTransition(null); }}>
      {children}
    </div>
    {active && crossfade && <div className="review-matrix-transition-from" key={active.from.revision} inert aria-hidden="true">
      {active.from.children}
    </div>}
  </div>;
}

export type MetricSelection<T> = { item: T; trigger: HTMLButtonElement };
export function MatrixDetail({ title, trigger, onClose, children }: {
  title: string; trigger: HTMLButtonElement; onClose: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    heading.current?.focus();
    return () => { element?.close(); };
  }, []);

  function dismiss() {
    dialog.current?.close();
    onClose();
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  return <dialog ref={dialog} className="review-matrix-dialog" aria-label={title}
    onCancel={event => { event.preventDefault(); dismiss(); }}>
    <div className="review-matrix-dialog-heading">
      <h2 tabIndex={-1} ref={heading}>{title}</h2>
      <button type="button" className="review-button" aria-label="关闭详情" onClick={dismiss}><Icon name="close" size={16} /></button>
    </div>
    {children}
  </dialog>;
}

export function MetricRunList<T extends LocalMetricRun>({ runs, describe }: {
  runs: readonly T[]; describe?: (run: T) => ReactNode;
}) {
  if (!runs.length) return null;
  return <ol className="review-matrix-run-list">
    {runs.map(run => <li key={run.id}>
      <time dateTime={run.timestamp} title={run.timestamp}>{run.date} {run.time} {run.offset}</time>
      <code>{run.id}</code>
      {describe && <span>{describe(run)}</span>}
    </li>)}
  </ol>;
}
