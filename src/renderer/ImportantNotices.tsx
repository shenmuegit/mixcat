import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './Icon';

const kinds = {
  document: { label: '文档保存失败', icon: 'alert', priority: 0 },
  question: { label: '待回答', icon: 'bolt', priority: 1 },
  review: { label: '待核对', icon: 'note', priority: 2 },
} as const;
const formatNoticeTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function timeValue(time?: string) {
  const timestamp = Date.parse(time ?? '');
  return Number.isFinite(timestamp) ? timestamp : -Infinity;
}

export type ReviewNotice = {
  id: string;
  source: 'request' | 'review';
  kind: 'question' | 'review';
  title: string;
  time?: string;
  unavailableReason?: string;
};

export function ImportantNotice({ kind, title, time, detail, locationError, onLocate, children }: {
  kind: keyof typeof kinds; title: string; time?: string; detail?: string; locationError?: string; onLocate(): void; children?: ReactNode;
}) {
  const labelId = useId(), detailId = `${labelId}-detail`, locationErrorId = `${labelId}-location-error`;
  const description = [labelId, detail && detailId, locationError && locationErrorId].filter(Boolean).join(' ');
  const type = kinds[kind], timestamp = timeValue(time);
  const Row = kind === 'document' ? 'div' : 'li';
  return <Row className={`important-notice${kind === 'document' ? ' document-save-notice' : ''}`} data-kind={kind}>
    <span className="important-notice-icon"><Icon name={type.icon} size={17} /></span>
    <div className="important-notice-content">
      <div className="important-notice-label" id={labelId}><span>{type.label}</span><strong title={kind === 'document' ? title : undefined}>{title}</strong></div>
      {detail && <p id={detailId} role="alert">{detail}</p>}
      {locationError && <p id={locationErrorId} role="status">{locationError}</p>}
    </div>
    <div className="important-notice-actions">
      {timestamp === -Infinity ? <span>时间未知</span> : <time dateTime={time} title={time}>{formatNoticeTime.format(timestamp)}</time>}
      <button type="button" className="important-notice-location" aria-describedby={description} onClick={onLocate}>打开原位置<Icon name="arrow" size={13} /></button>
      {children}
    </div>
  </Row>;
}

function revealFocusedNotice(list: HTMLUListElement) {
  const focused = document.activeElement;
  if (!focused || !list.contains(focused)) return;
  const row = focused.closest('li');
  if (!row) return;
  const rowBounds = row.getBoundingClientRect();
  const bounds = rowBounds.height <= list.clientHeight ? rowBounds : focused.getBoundingClientRect();
  const top = list.getBoundingClientRect().top + list.clientTop, bottom = top + list.clientHeight;
  if (bounds.top < top) list.scrollTop -= Math.ceil(top - bounds.top);
  else if (bounds.bottom > bottom) list.scrollTop += Math.ceil(bounds.bottom - bottom);
}

export function ImportantNotices({ notices, onLocate }: { notices: ReviewNotice[]; onLocate(notice: ReviewNotice): string | undefined }) {
  const headingId = useId();
  const list = useRef<HTMLUListElement>(null);
  const restoreScroll = useRef<number | null>(null);
  const [shaded, setShaded] = useState(false);
  const [failures, setFailures] = useState<Record<string, string>>({});
  const visible = notices.length > 0;
  const ordered = [...notices].sort((a, b) => kinds[a.kind].priority - kinds[b.kind].priority || timeValue(b.time) - timeValue(a.time) || `${a.source}:${a.id}`.localeCompare(`${b.source}:${b.id}`));
  const order = JSON.stringify(ordered.map(notice => [notice.source, notice.id]));
  const previousOrder = useRef(order);

  function measure(element: HTMLUListElement) {
    setShaded(element.scrollHeight - element.clientHeight - element.scrollTop > 1);
  }
  useLayoutEffect(() => {
    const element = list.current;
    const orderChanged = previousOrder.current !== order;
    previousOrder.current = order;
    if (!element) return;
    if (restoreScroll.current != null) {
      element.scrollTop = restoreScroll.current;
      restoreScroll.current = null;
    } else if (orderChanged) {
      revealFocusedNotice(element);
    }
    measure(element);
  });
  useEffect(() => {
    const element = list.current;
    if (!element) return;
    const observer = new ResizeObserver(() => measure(element));
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);

  if (!visible) return null;
  return <section className="important-notices" aria-labelledby={headingId}>
    <h3 id={headingId}>重要提醒</h3>
    <div className="important-notices-scroll" data-shaded={shaded || undefined}>
      <ul ref={list} aria-labelledby={headingId} tabIndex={0} onScroll={event => measure(event.currentTarget)}>
        {ordered.map(notice => {
          const key = `${notice.source}:${notice.id}`;
          return <ImportantNotice key={key} kind={notice.kind} title={notice.title} time={notice.time} locationError={failures[key]} onLocate={() => {
            const reason = onLocate(notice) ?? '';
            if ((failures[key] ?? '') === reason) return;
            restoreScroll.current = list.current?.scrollTop ?? null;
            setFailures(current => ({ ...current, [key]: reason }));
          }} />;
        })}
      </ul>
    </div>
  </section>;
}
