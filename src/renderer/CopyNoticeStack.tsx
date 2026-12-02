import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type CSSProperties, type Ref } from 'react';
import { Icon } from './Icon';

const COPY_FEEDBACK_DURATION = 4000;
const COPY_FEEDBACK_EXIT = 160;
type CopyReceipt = { id: string; failed: boolean; trigger: HTMLButtonElement };

export interface CopyNoticeStackHandle {
  announce(id: string, failed: boolean, trigger: HTMLButtonElement): void;
}

export function CopyNoticeStack({ ref, reducedMotion = false }: {
  ref: Ref<CopyNoticeStackHandle>; reducedMotion?: boolean;
}) {
  const [receipts, setReceipts] = useState<CopyReceipt[]>([]);
  const stack = useRef<HTMLDivElement>(null);
  const previousPositions = useRef<Map<Element, DOMRect> | null>(null);
  const capturePositions = useCallback(() => {
    const rows = Array.from(stack.current?.children ?? []);
    previousPositions.current = new Map(rows.map(row => [row, row.getBoundingClientRect()]));
  }, []);

  useImperativeHandle(ref, () => ({
    announce(id, failed, trigger) {
      const container = stack.current;
      if (container?.scrollLeft) container.scrollLeft = 0;
      capturePositions();
      setReceipts(current => [{ id, failed, trigger }, ...current.filter(receipt => receipt.id !== id)].slice(0, 3));
    },
  }), [capturePositions]);

  const remove = useCallback((receipt: CopyReceipt) => {
    capturePositions();
    setReceipts(current => current.filter(item => item !== receipt));
  }, [capturePositions]);

  useLayoutEffect(() => {
    const positions = previousPositions.current;
    previousPositions.current = null;
    if (!positions || reducedMotion || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const [row, previous] of positions) {
      if (!row.isConnected) continue;
      row.getAnimations().find(animation => animation.id === 'copy-notice-reorder')?.cancel();
      const current = row.getBoundingClientRect();
      const x = previous.left - current.left, y = previous.top - current.top;
      if (x || y) {
        const animation = row.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], { duration: 140, easing: 'ease-out' });
        animation.id = 'copy-notice-reorder';
      }
    }
  }, [receipts, reducedMotion]);

  return <div ref={stack} className="message-copy-notices" role="region" aria-label="复制通知" aria-live="polite" aria-relevant="additions text" data-reduced-motion={reducedMotion || undefined}
    style={{ '--copy-notice-fade': `${COPY_FEEDBACK_EXIT}ms` } as CSSProperties}>
    {receipts.map(receipt => <CopyNotice key={receipt.id} receipt={receipt} onRemove={remove} reducedMotion={reducedMotion} />)}
  </div>;
}

function CopyNotice({ receipt, onRemove, reducedMotion }: { receipt: CopyReceipt; onRemove(receipt: CopyReceipt): void; reducedMotion: boolean }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [leavingReceipt, setLeavingReceipt] = useState<CopyReceipt | null>(null);
  const paused = hovered || focused;
  const leaving = leavingReceipt === receipt;
  const clock = useRef({ receipt, remaining: COPY_FEEDBACK_DURATION });

  useEffect(() => {
    if (clock.current.receipt !== receipt) clock.current = { receipt, remaining: COPY_FEEDBACK_DURATION };
    if (paused || leaving) return;
    const timing = clock.current, started = performance.now();
    const timer = window.setTimeout(() => setLeavingReceipt(receipt), timing.remaining);
    return () => {
      window.clearTimeout(timer);
      timing.remaining = Math.max(0, timing.remaining - (performance.now() - started));
    };
  }, [receipt, paused, leaving]);

  useEffect(() => {
    if (!leaving) return;
    const duration = reducedMotion || window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : COPY_FEEDBACK_EXIT;
    const timer = window.setTimeout(() => onRemove(receipt), duration);
    return () => window.clearTimeout(timer);
  }, [leaving, receipt, onRemove, reducedMotion]);

  return <div className="message-copy-notice-row" data-message-id={receipt.id} data-leaving={leaving || undefined}>
    <div className="message-copy-notice-slot">
      <div className="message-copy-notice" data-failed={receipt.failed || undefined} data-leaving={leaving || undefined}
        aria-hidden={leaving || undefined} onPointerEnter={event => { if (event.pointerType !== 'touch') setHovered(true); }}
        onPointerLeave={() => setHovered(false)} onFocus={() => setFocused(true)}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
        <Icon name={receipt.failed ? 'alert' : 'check'} size={16} />
        <span>{receipt.failed ? '复制失败，请重试' : '已复制'}</span>
        <button type="button" className="icon-button" aria-label="关闭通知" disabled={leaving} onClick={event => {
          if (document.activeElement === event.currentTarget) receipt.trigger.focus({ preventScroll: true });
          setLeavingReceipt(receipt);
        }}><Icon name="close" size={16} /></button>
      </div>
    </div>
  </div>;
}
