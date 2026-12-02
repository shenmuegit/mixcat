import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../../Icon';
import { calendarWeeks, monthStart, shiftDay, shiftMonth } from './review-dates';

const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const arrowDays = new Map([['ArrowLeft', -1], ['ArrowRight', 1], ['ArrowUp', -7], ['ArrowDown', 7]]);
const firstSupportedMonth = '0001-01-01';
const lastSupportedMonth = '9999-12-01';
const twoMonthMinimum = 576;

type DateCalendarProps = {
  today: string;
  selection: string;
  selectionEnd?: string;
  activeDate: string;
  onActiveDateChange: (date: string) => void;
  focusOnMount?: boolean;
  unavailable?: (date: string) => boolean;
  onSelect: (date: string) => void;
};

function labelForMonth(month: string): string {
  return `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月`;
}

function firstVisibleMonth(anchor: string, activeMonth: string): string {
  if (activeMonth === lastSupportedMonth) return shiftMonth(activeMonth, -1);
  if (activeMonth < anchor) return activeMonth;
  if (activeMonth > shiftMonth(anchor, 1)) return shiftMonth(activeMonth, -1);
  return anchor;
}

function focusDay(button: HTMLButtonElement | null) {
  button?.focus({ preventScroll: true });
  button?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

export function DateCalendar({
  today, selection, selectionEnd, activeDate, onActiveDateChange, focusOnMount, unavailable, onSelect,
}: DateCalendarProps) {
  const requestedFocus = useRef(false);
  const activeButton = useRef<HTMLButtonElement>(null);
  const calendar = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState(() => monthStart(activeDate));
  const [wide, setWide] = useState(false);
  const range = selectionEnd !== undefined;
  const activeMonth = monthStart(activeDate);
  const month = wide ? firstVisibleMonth(anchor, activeMonth) : activeMonth;
  const months = wide ? [month, shiftMonth(month, 1)] : [month];

  useLayoutEffect(() => {
    const container = calendar.current;
    if (!range || !container) return;
    let measuredWide = false;
    const measure = () => {
      const nextWide = container.clientWidth >= twoMonthMinimum;
      if (nextWide === measuredWide) return;
      measuredWide = nextWide;
      if (activeButton.current === document.activeElement) requestedFocus.current = true;
      setWide(nextWide);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    measure();
    return () => observer.disconnect();
  }, [range]);

  useLayoutEffect(() => {
    if (!focusOnMount) return;
    // Native popover opening restores its initial focus after beforetoggle.
    const frame = requestAnimationFrame(() => focusDay(activeButton.current));
    return () => cancelAnimationFrame(frame);
  }, [focusOnMount]);

  useLayoutEffect(() => {
    if (requestedFocus.current) focusDay(activeButton.current);
    requestedFocus.current = false;
    if (wide && month !== anchor) setAnchor(month);
  }, [activeDate, anchor, month, wide]);

  function pageMonth(delta: number) {
    if (wide) setAnchor(shiftMonth(month, delta));
    onActiveDateChange(shiftMonth(activeDate, delta));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, date: string) {
    const offset = arrowDays.get(event.key);
    if (offset === undefined) return;
    event.preventDefault();
    const next = shiftDay(date, offset);
    if (next === date) return;
    requestedFocus.current = true;
    onActiveDateChange(next);
  }

  return <div className="review-date-calendar" ref={calendar} data-wide={wide}>
    <div className="review-date-month-nav">
      <button type="button" className="review-button review-date-month-prev" aria-label="上个月"
        disabled={month === firstSupportedMonth} onClick={() => pageMonth(-1)}>
        <Icon name="chevron" size={15} />
      </button>
      <div className="review-date-month-labels" aria-live="polite">
        {months.map(value => <span key={value}>{labelForMonth(value)}</span>)}
      </div>
      <button type="button" className="review-button review-date-month-next" aria-label="下个月"
        disabled={months.at(-1) === lastSupportedMonth} onClick={() => pageMonth(1)}>
        <Icon name="chevron" size={15} />
      </button>
    </div>
    <div className="review-date-months">
      {months.map(value => <table className="review-date-grid" key={value} role="grid" aria-label={`${labelForMonth(value)}日历`}
        aria-multiselectable={range || undefined}>
        <thead><tr>{weekdays.map(day => <th scope="col" key={day}>{day}</th>)}</tr></thead>
        <tbody>{calendarWeeks(value).map((week, index) => <tr key={index}>
          {week.map((date, column) => {
            if (!date) return <td key={column} />;
            const disabled = unavailable?.(date) ?? false;
            const active = date === activeDate;
            const inRange = Boolean(selection && selectionEnd && date >= selection && date <= selectionEnd);
            const edge = inRange && selection !== selectionEnd
              ? date === selection ? 'start' : date === selectionEnd ? 'end' : 'middle'
              : undefined;
            return <td key={column} aria-selected={date === selection || inRange} data-range-edge={edge}>
              <button type="button" className="review-date-day" tabIndex={active ? 0 : -1}
                ref={active ? activeButton : undefined} aria-current={date === today ? 'date' : undefined}
                aria-label={disabled ? `${date}，不可选` : date} aria-disabled={disabled || undefined}
                onKeyDown={event => handleKeyDown(event, date)} onFocus={() => onActiveDateChange(date)}
                onClick={() => { if (!disabled) onSelect(date); }}>
                {Number(date.slice(8))}
              </button>
            </td>;
          })}
        </tr>)}</tbody>
      </table>)}
    </div>
  </div>;
}
