import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { MatrixDetail, type MetricSelection } from './MetricMatrixParts';
import { monthStart, shiftDay, shiftMonth } from './review-dates';
import {
  activityByDate, activityCalendarMonths, activityDateLabel, activityTimeZone, initialActivityDate,
  linkedActivitySelection, peakActivityDates, type ActivityDay,
} from './activity-metric-data';

const daySteps: Record<string, number | undefined> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
const monthSteps: Record<string, number | undefined> = { PageUp: -1, PageDown: 1 };
const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function monthLabel(month: string) {
  return `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月`;
}

function dayCount(day: ActivityDay) {
  return day.count === null ? '记录缺失' : `${day.count} 次`;
}

function dayLabel(day: ActivityDay) {
  const peak = peakActivityDates.has(day.date) ? '，并列最多' : '';
  const goal = day.goal === null ? '，未设置目标' : '';
  return `${day.date}，${dayCount(day)}${peak}${goal}`;
}

function MiniActivityRing({ day }: { day: ActivityDay }) {
  if (day.count === null || day.goal === null) return null;
  const progress = `${Math.min(100, day.count / day.goal * 100)}%`;
  return <i className="review-activity-progress review-activity-day-ring" data-metric="runs" aria-hidden="true"
    style={{ '--activity-progress': progress } as CSSProperties} />;
}

export function ActiveCalendarMetricCase() {
  const scrollArea = useRef<HTMLDivElement>(null);
  const [focusedDate, setFocusedDate] = useState(initialActivityDate);
  const [selection, setSelection] = useState({ date: initialActivityDate, changed: false });
  const [displayedMonth, setDisplayedMonth] = useState({ date: monthStart(initialActivityDate), changed: false });
  const [detail, setDetail] = useState<MetricSelection<ActivityDay> | null>(null);
  const selected = activityByDate.get(selection.date)!;

  function syncMonth() {
    const area = scrollArea.current;
    if (!area) return;
    const visibleMonth = Array.from(area.querySelectorAll<HTMLElement>('[data-activity-month]'))
      .findLast(group => group.offsetTop <= area.scrollTop + 1)?.dataset.activityMonth;
    if (visibleMonth) setDisplayedMonth(current => current.date === visibleMonth ? current : { date: visibleMonth, changed: true });
  }

  function revealDay(date: string, alignMonth: boolean, focus: boolean) {
    const area = scrollArea.current;
    const target = area?.querySelector<HTMLButtonElement>(`[data-activity-day="${date}"]`);
    const group = target?.closest<HTMLElement>('[data-activity-month]');
    if (!area || !target || !group) return;
    const areaTop = area.getBoundingClientRect().top;
    const box = target.getBoundingClientRect();
    const top = box.top - areaTop + area.scrollTop;
    const bottom = box.bottom - areaTop + area.scrollTop;
    if (alignMonth) area.scrollTop = Math.max(group.offsetTop, bottom - area.clientHeight);
    else if (top < area.scrollTop) area.scrollTop = top;
    else if (bottom > area.scrollTop + area.clientHeight) area.scrollTop = bottom - area.clientHeight;
    if (focus) target.focus({ preventScroll: true });
    syncMonth();
  }

  useLayoutEffect(() => { revealDay(initialActivityDate, false, false); }, []);

  function moveDay(event: KeyboardEvent<HTMLButtonElement>, date: string) {
    const dayStep = daySteps[event.key];
    const monthStep = monthSteps[event.key];
    if (dayStep === undefined && monthStep === undefined) return;
    event.preventDefault();
    const next = monthStep === undefined ? shiftDay(date, dayStep!) : shiftMonth(date, monthStep);
    if (activityByDate.has(next)) revealDay(next, monthStart(next) !== monthStart(date), true);
  }

  function chooseDay(day: ActivityDay) {
    if (monthStart(day.date) !== displayedMonth.date) revealDay(day.date, true, false);
    setFocusedDate(day.date);
    setSelection(current => current.date === day.date ? current : { date: day.date, changed: true });
  }

  function renderDay(day: ActivityDay) {
    const peak = peakActivityDates.has(day.date);
    return <span role="gridcell" aria-selected={day.date === selected.date} key={day.date}>
      <button type="button" className="review-activity-day" aria-label={dayLabel(day)} data-activity-day={day.date}
        tabIndex={day.date === focusedDate ? 0 : -1} onFocus={() => setFocusedDate(day.date)}
        onKeyDown={event => moveDay(event, day.date)} onClick={() => chooseDay(day)}>
        <span className="review-activity-day-date"><MiniActivityRing day={day} />{Number(day.date.slice(8))}</span>
        <span className="review-activity-day-reading" data-peak={peak || undefined}>
          {day.count ?? '—'}{peak && <span>最多</span>}
        </span>
      </button>
    </span>;
  }

  return <div className="review-activity">
    <article className="review-activity-card review-activity-calendar" aria-label="采集活动日期">
      <header className="review-activity-heading">
        <h2 aria-live="polite" aria-atomic="true"><span key={displayedMonth.date} data-month-change={displayedMonth.changed || undefined}>
          {monthLabel(displayedMonth.date)}
        </span></h2>
        <span>采集运行 · UTC+08:00</span>
      </header>
      <div role="grid" aria-label="跨月采集运行日历" className="review-activity-calendar-grid">
        <div role="row" className="review-activity-week review-activity-week-header">
          {weekdays.map(weekday => <span role="columnheader" key={weekday}>{weekday}</span>)}
        </div>
        <div className="review-activity-calendar-scroll" ref={scrollArea} onScroll={syncMonth}>
          {activityCalendarMonths.map(({ month, weeks }) => <div key={month} className="review-activity-month"
            role="rowgroup" aria-label={monthLabel(month)} data-activity-month={month}>
            {weeks.map((week, index) => <div className="review-activity-week" role="row" key={index}>
              {week.map((day, dayIndex) => day ? renderDay(day) : <span key={dayIndex} role="gridcell" aria-disabled="true" />)}
            </div>)}
          </div>)}
        </div>
      </div>
      <footer className="review-activity-calendar-footer">
        <div aria-label="选中日期" aria-live="polite">
          <div key={selected.date} data-selection-change={selection.changed || undefined}>
            <time dateTime={selected.date}>{activityDateLabel(selected.date)}</time>
            <p><strong>{dayCount(selected)}</strong>
              {peakActivityDates.has(selected.date) ? ' · 并列最多' : selected.goal === null ? ' · 未设置目标' : null}</p>
          </div>
        </div>
        <button type="button" className="review-button" aria-haspopup="dialog"
          onClick={event => setDetail({ item: selected, trigger: event.currentTarget })}>查看该日</button>
      </footer>
      {detail && <MatrixDetail title={`${activityDateLabel(detail.item.date, true)}的采集运行`}
        trigger={detail.trigger} onClose={() => setDetail(null)}>
        <div className="review-activity-detail">
          <p>示例项目 · {activityTimeZone}</p>
          <p><strong>{dayCount(detail.item)}</strong> · {detail.item.goal === null ? '未设置目标' : `目标 ${detail.item.goal} 次`}</p>
          {detail.item.records === null ? <p>这一天缺少采集运行记录。</p>
            : detail.item.records.length === 0 ? <p>这一天没有启动采集。</p>
              : <ol className="review-activity-records" aria-label="去重后的采集运行">
                {detail.item.records.map(run => <li key={run.id}>
                  <time dateTime={run.timestamp}>{run.time} {run.offset}</time><code>{run.id}</code>
                </li>)}
              </ol>}
          <a className="review-button review-activity-target-link" href="#/115/activity-rings-card"
            onClick={() => { linkedActivitySelection.targetDate = detail.item.date; }}>在多目标完成环中查看</a>
        </div>
      </MatrixDetail>}
    </article>
  </div>;
}
