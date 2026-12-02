import { useLayoutEffect, useRef, useState } from 'react';
import { ReviewCount } from '../../ReviewCount';
import type { ReviewCase } from '../types';
import '../../ReviewCount.css';
import './CountCases.css';

const trendTargets = [9, 12, 24];
const countDuration = 320;

function useCountUp(target: number, reducedMotion: boolean) {
  const [animated, setAnimated] = useState(target);
  const reading = reducedMotion ? target : animated;
  const committedReading = useRef(reading);

  useLayoutEffect(() => { committedReading.current = reading; }, [reading]);
  useLayoutEffect(() => {
    if (reducedMotion) {
      setAnimated(target);
      return;
    }
    const from = committedReading.current;
    if (from === target) return;

    let startedAt: number | undefined;
    let frame = requestAnimationFrame(tick);
    function tick(time: number) {
      startedAt ??= time;
      const progress = Math.min(1, (time - startedAt) / countDuration);
      const eased = 1 - (1 - progress) ** 3;
      setAnimated(Math.round(from + (target - from) * eased));
      if (progress < 1) frame = requestAnimationFrame(tick);
    }
    return () => cancelAnimationFrame(frame);
  }, [reducedMotion, target]);

  return reading;
}

function CountUpCase({ reducedMotion }: { reducedMotion: boolean }) {
  const [target, setTarget] = useState(trendTargets[0]);
  const trend = useCountUp(target, reducedMotion);

  return <div className="review-count-demo">
    <dl className="review-count-readings">
      <div>
        <dt>趋势读数</dt>
        <dd><span className="review-count-trend-value" aria-hidden="true">{trend}</span>
          <span className="review-count-visually-hidden">{target}</span></dd>
      </div>
      <div>
        <dt>待人工核对</dt>
        <dd><output className="review-count-critical-value" aria-label="待人工核对数量">{target}</output></dd>
      </div>
    </dl>
    <div className="review-count-controls" role="group" aria-label="样例目标">
      <span aria-hidden="true">样例目标</span>
      {trendTargets.map(value => <button key={value} type="button" className="review-button" value={value}
        aria-pressed={target === value} onClick={() => setTarget(value)}>{value}</button>)}
    </div>
  </div>;
}

function CountMarkerCase() {
  const [count, setCount] = useState(0);
  return <div className="review-count-demo">
    <output className="review-count-marker" aria-label={`待核对 ${count}`} aria-atomic="true">
      <span aria-hidden="true">待核对</span><ReviewCount count={count} />
    </output>
    <div className="review-count-controls" role="group" aria-label="样例数量">
      <button type="button" className="review-button" onClick={() => setCount(0)}>清空</button>
      <button type="button" className="review-button" onClick={() => setCount(current => current + 1)}>新增一项</button>
      <button type="button" className="review-button" onClick={() => setCount(128)}>载入积压</button>
    </div>
  </div>;
}

const renderCountMarker = () => <CountMarkerCase />;

export const countCases: ReviewCase[] = [
  { entryId: 12, caseId: 'use-count-up', title: '数字过渡', render: ({ reducedMotion }) => <CountUpCase reducedMotion={reducedMotion} /> },
  { entryId: 58, caseId: 'counter', title: '核对数量标记', render: renderCountMarker },
  { entryId: 59, caseId: 'badge', title: '核对数量标记', render: renderCountMarker },
];
