import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type Ref } from 'react';
import { Icon } from './Icon';
import { PixelIcon } from './PixelIcon';

const COPY_FEEDBACK_DURATION = 4000;
const COPY_FEEDBACK_EXIT = 160;
const COPY_CONFIRMATION_DURATION = 160;
const CONFIRMATION_ANIMATION = 'copy-notice-confirmation';
const REORDER_ANIMATION = 'copy-notice-reorder';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
type CopyReceipt = {
  id: string; sequence: number; failed: boolean; trigger: WeakRef<HTMLButtonElement>;
  startedAt: number; expiresAt: number; background: boolean; animateConfirmation: boolean;
};

function documentAllowsMotion() {
  return document.hasFocus() && !document.hidden && !window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

function hasVisibleTrigger(trigger: HTMLButtonElement) {
  return trigger.isConnected && !trigger.closest('[hidden], [inert]') &&
    trigger.checkVisibility({ visibilityProperty: true, opacityProperty: true });
}

export function createCopyNoticeDeck() {
  let notices: CopyReceipt[] = [], sequence = 0, resetEpoch = 0, pendingWrites = 0;
  const subscribers = new Set<(announced: boolean) => void>();
  function publish(next: CopyReceipt[], announced: boolean) {
    notices = next;
    subscribers.forEach(listener => listener(announced));
  }
  function announce(id: string, failed: boolean, trigger: HTMLButtonElement, foreground: boolean) {
    const startedAt = performance.now();
    const background = !foreground || !document.hasFocus() || document.hidden || !hasVisibleTrigger(trigger);
    const animateConfirmation = !failed && !background && !window.matchMedia(REDUCED_MOTION_QUERY).matches;
    const next = { id, sequence: ++sequence, failed, trigger: new WeakRef(trigger), background, animateConfirmation,
      startedAt, expiresAt: startedAt + COPY_FEEDBACK_DURATION };
    publish([next, ...notices.filter(receipt => receipt.id !== id && receipt.expiresAt > startedAt)].slice(0, 3), true);
  }
  return {
    read: () => notices,
    hasActivity: () => pendingWrites > 0 || notices.some(receipt => receipt.expiresAt > performance.now()),
    subscribe(listener: (announced: boolean) => void) {
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
    announce,
    beginWrite() {
      const epoch = resetEpoch;
      pendingWrites++;
      return (...receipt: Parameters<typeof announce>) => {
        pendingWrites--;
        if (epoch === resetEpoch) announce(...receipt);
      };
    },
    clear() {
      resetEpoch++;
      if (notices.length) publish([], false);
    },
    remove(receipt: CopyReceipt) {
      publish(notices.filter(item => item !== receipt), false);
    },
  };
}
export type CopyNoticeDeck = ReturnType<typeof createCopyNoticeDeck>;
type LocateCopyTrigger = (id: string) => HTMLButtonElement | null | undefined;

export interface CopyNoticeStackHandle {
  announce(id: string, failed: boolean, trigger: HTMLButtonElement): void;
}

export function CopyNoticeStack({ ref, deck, foreground = true, reducedMotion = false, locateTrigger, hasMessage }: {
  ref?: Ref<CopyNoticeStackHandle>; deck?: CopyNoticeDeck; foreground?: boolean; reducedMotion?: boolean;
  locateTrigger?: LocateCopyTrigger; hasMessage?(id: string): boolean;
}) {
  const [localDeck] = useState(createCopyNoticeDeck);
  const notices = deck ?? localDeck;
  const [mountedAt] = useState(() => performance.now());
  const staticThrough = useRef(mountedAt);
  const stack = useRef<HTMLDivElement>(null);
  const previousPositions = useRef<Map<Element, DOMRect> | null>(null);
  const capturePositions = useCallback(() => {
    const rows = Array.from(stack.current?.children ?? []);
    previousPositions.current = new Map(rows.map(row => [row, row.getBoundingClientRect()]));
  }, []);

  const subscribe = useCallback((notify: () => void) => notices.subscribe(announced => {
    if (announced && stack.current?.scrollLeft) stack.current.scrollLeft = 0;
    capturePositions();
    notify();
  }), [capturePositions, notices]);
  const receipts = useSyncExternalStore(subscribe, notices.read, notices.read);
  useImperativeHandle(ref, () => ({
    announce: (id, failed, trigger) => notices.announce(id, failed, trigger, foreground && !reducedMotion),
  }), [notices, foreground, reducedMotion]);

  useLayoutEffect(() => {
    const container = stack.current;
    if (!container) return;
    const motion = window.matchMedia(REDUCED_MOTION_QUERY);
    const stop = () => {
      for (const animation of container.getAnimations({ subtree: true })) {
        if (animation.id === CONFIRMATION_ANIMATION || animation.id === REORDER_ANIMATION) animation.cancel();
      }
    };
    if (!foreground) staticThrough.current = performance.now();
    if (!foreground || reducedMotion || !documentAllowsMotion()) stop();
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    window.addEventListener('blur', stop, options);
    document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); }, options);
    motion.addEventListener('change', () => { if (motion.matches) stop(); }, options);
    return () => {
      listeners.abort();
      stop();
    };
  }, [foreground, reducedMotion]);

  useLayoutEffect(() => {
    const positions = previousPositions.current;
    previousPositions.current = null;
    if (!positions || !foreground || reducedMotion || !documentAllowsMotion()) return;
    for (const [row, previous] of positions) {
      if (!row.isConnected) continue;
      row.getAnimations().find(animation => animation.id === REORDER_ANIMATION)?.cancel();
      const current = row.getBoundingClientRect();
      const x = previous.left - current.left, y = previous.top - current.top;
      if (x || y) {
        const animation = row.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], { duration: 140, easing: 'ease-out' });
        animation.id = REORDER_ANIMATION;
      }
    }
  }, [receipts, foreground, reducedMotion]);

  return <div ref={stack} className="message-copy-notices" role="region" aria-label="复制通知" aria-live="polite" aria-relevant="additions text" data-reduced-motion={reducedMotion || undefined}
    style={{ '--copy-notice-fade': `${COPY_FEEDBACK_EXIT}ms` } as CSSProperties}>
    {receipts.filter(receipt => receipt.expiresAt > mountedAt && (hasMessage?.(receipt.id) ?? true)).map(receipt => <CopyNotice key={receipt.id}
      receipt={receipt} restored={receipt.background || !foreground || receipt.startedAt <= staticThrough.current} onRemove={notices.remove}
      locateTrigger={locateTrigger} reducedMotion={reducedMotion} />)}
  </div>;
}

function playCopyConfirmation(symbol: HTMLSpanElement) {
  const [check, paper] = symbol.querySelectorAll('svg');
  const frontPage = paper?.querySelector('path:last-child');
  if (!frontPage) return;

  const timing = { duration: COPY_CONFIRMATION_DURATION, fill: 'backwards' } as const;
  const confirmationStart = 100 / COPY_CONFIRMATION_DURATION;
  const animations = [
    paper.animate([
      { opacity: 1, easing: 'step-end' },
      { opacity: 0, offset: confirmationStart },
      { opacity: 0 },
    ], timing),
    frontPage.animate([
      { transform: 'none', easing: 'step-end' },
      { transform: 'translate(-2px, -2px)', offset: 60 / COPY_CONFIRMATION_DURATION },
      { transform: 'translate(-2px, -2px)' },
    ], timing),
    check.animate([
      { clipPath: 'inset(0 100% 0 0)', easing: 'step-end' },
      { clipPath: 'inset(0 8px 0 0)', offset: confirmationStart, easing: 'step-end' },
      { clipPath: 'inset(0)' },
    ], timing),
  ];
  for (const animation of animations) animation.id = CONFIRMATION_ANIMATION;
  return () => animations.forEach(animation => animation.cancel());
}

function CopyNotice({ receipt, restored, onRemove, reducedMotion, locateTrigger }: {
  receipt: CopyReceipt; restored: boolean; onRemove(receipt: CopyReceipt): void; reducedMotion: boolean; locateTrigger?: LocateCopyTrigger;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [leavingReceipt, setLeavingReceipt] = useState<CopyReceipt | null>(null);
  const paused = hovered || focused;
  const leaving = leavingReceipt === receipt;
  const symbol = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const trigger = receipt.trigger.deref();
    if (!restored && receipt.animateConfirmation && symbol.current && trigger && hasVisibleTrigger(trigger) && documentAllowsMotion()) {
      return playCopyConfirmation(symbol.current);
    }
  }, [receipt, restored]);

  useEffect(() => {
    if (leaving) return;
    const remaining = Math.max(0, receipt.expiresAt - performance.now());
    if (paused) {
      receipt.expiresAt = Infinity;
      return () => {
        if (receipt.expiresAt === Infinity) receipt.expiresAt = performance.now() + remaining;
      };
    }
    const timer = window.setTimeout(() => {
      receipt.expiresAt = performance.now();
      setLeavingReceipt(receipt);
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [receipt, paused, leaving]);

  useEffect(() => {
    if (!leaving) return;
    const duration = reducedMotion || window.matchMedia(REDUCED_MOTION_QUERY).matches ? 0 : COPY_FEEDBACK_EXIT;
    const timer = window.setTimeout(() => onRemove(receipt), duration);
    return () => window.clearTimeout(timer);
  }, [leaving, receipt, onRemove, reducedMotion]);

  return <div className="message-copy-notice-row" data-message-id={receipt.id} data-leaving={leaving || undefined} data-restored={restored || undefined}>
    <div className="message-copy-notice-slot">
      <div className="message-copy-notice" data-failed={receipt.failed || undefined} data-leaving={leaving || undefined}
        aria-hidden={leaving || undefined} onPointerEnter={event => { if (event.pointerType !== 'touch') setHovered(true); }}
        onPointerLeave={() => setHovered(false)} onFocus={() => setFocused(true)}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
        <span ref={symbol} className="message-copy-notice-symbol" aria-hidden="true">
          <PixelIcon name={receipt.failed ? 'alert-notice' : 'check-notice'} />
          {!receipt.failed && <PixelIcon name="copy-notice" className="message-copy-notice-paper" />}
        </span>
        <span key={receipt.sequence}>{receipt.failed ? '复制失败，请重试' : '已复制'}</span>
        <button type="button" className="icon-button" aria-label="关闭通知" disabled={leaving} onClick={event => {
          if (document.activeElement === event.currentTarget) (locateTrigger?.(receipt.id) ?? receipt.trigger.deref())?.focus();
          receipt.expiresAt = performance.now();
          setLeavingReceipt(receipt);
        }}><Icon name="close" size={16} /></button>
      </div>
    </div>
  </div>;
}
