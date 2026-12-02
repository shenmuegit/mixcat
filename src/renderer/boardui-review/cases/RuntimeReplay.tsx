import { useEffect, useState } from 'react';
import type { ReviewCase } from '../types';
import './runtime-replay.css';

const steps = {
  send: ['发送消息', '本地会话收到「请检查发布材料」'],
  approval: ['响应授权', '样例授权回执已确认'],
  attachment: ['选取附件', '已选入样例附件「发布清单.md」'],
  schedule: ['提交排期', '已记录样例排期「周五 14:00」'],
  image: ['生成图像', '已收到样例图像回执「封面预览」'],
} as const;
type Step = keyof typeof steps;
const storageKey = 'mixcat.boardui-review.runtime-receipts';

function loadReceipts(): Step[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(stored) ? stored.filter((value): value is Step => typeof value === 'string' && Object.hasOwn(steps, value)) : [];
  } catch {
    return [];
  }
}

function RuntimeReplay({ reducedMotion }: { reducedMotion: boolean }) {
  const [receipts, setReceipts] = useState(loadReceipts);
  const [pending, setPending] = useState<Step | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(receipts));
      setSaveFailed(false);
    } catch {
      setSaveFailed(true);
    }
  }, [receipts]);

  useEffect(() => {
    if (!pending) return;
    const finish = () => {
      setReceipts(current => [...current, pending]);
      setPending(null);
    };
    if (reducedMotion) {
      finish();
      return;
    }
    const timer = window.setTimeout(finish, 320);
    return () => window.clearTimeout(timer);
  }, [pending, reducedMotion]);

  return <div className="runtime-replay">
    <section aria-labelledby="review-replay-actions">
      <h2 id="review-replay-actions">样例操作</h2>
      <div className="runtime-replay-buttons">{(Object.keys(steps) as Step[]).map(key =>
        <button type="button" className="review-button" key={key} aria-disabled={pending !== null}
          onClick={() => { if (!pending) setPending(key); }}>{steps[key][0]}</button>)}</div>
      <p className="runtime-replay-status" data-waiting={pending !== null} role="status" aria-atomic="true">
        {pending ? `正在回放${steps[pending][0]}…` : receipts.length ? steps[receipts.at(-1)!][1] : ''}
      </p>
    </section>
    <section aria-labelledby="review-replay-receipts">
      <header><h2 id="review-replay-receipts">样例回执</h2>
        <button type="button" className="review-button" aria-disabled={!receipts.length || pending !== null}
          onClick={() => { if (receipts.length && !pending) setReceipts([]); }}>清除回执</button>
      </header>
      {saveFailed && <p role="alert" className="runtime-replay-error">样例回执保存失败。</p>}
      {receipts.length ? <ol aria-label="已收到的样例回执">{receipts.map((step, index) => <li key={index}><span>{steps[step][0]}</span>{steps[step][1]}</li>)}</ol>
        : <p className="runtime-replay-empty">等待样例操作。</p>}
    </section>
  </div>;
}

export const runtimeReplayCase: ReviewCase = {
  entryId: 74,
  caseId: 'agent-runtime',
  title: '本地运行回放',
  render: ({ reducedMotion }) => <RuntimeReplay reducedMotion={reducedMotion} />,
};
