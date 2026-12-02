import { useId, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icon';
import type { ReviewCase } from '../types';
import { DateCalendar } from './DateCalendar';
import { localTimeFormatter } from './review-dates';
import './date-cases.css';
import './meeting-scheduler-case.css';

const sampleNow = '2026-11-01T05:00:00Z';
const sampleSlots: { timestamp: string; conflict?: boolean }[] = [
  { timestamp: '2026-11-01T04:30:00Z' },
  { timestamp: '2026-11-01T05:30:00Z' },
  { timestamp: '2026-11-01T06:30:00Z' },
  { timestamp: '2026-11-01T07:30:00Z', conflict: true },
  { timestamp: '2026-11-01T08:00:00Z' },
  { timestamp: '2026-11-02T01:00:00Z' },
  { timestamp: '2026-11-02T14:30:00Z' },
];
const timeZones = ['America/New_York', 'Asia/Shanghai'];

type ScheduleChoice = { timestamp: string; timeZone: string; twentyFourHour: boolean };
const initialChoice: ScheduleChoice = { timestamp: '', timeZone: timeZones[0], twentyFourHour: true };
type ScheduleTime = { timestamp: string; date: string; time: string; offset: string };

function displayInZone(timeZone: string) {
  const format = localTimeFormatter(timeZone, 'longOffset');
  return (timestamp: string): ScheduleTime => {
    const local = format(timestamp);
    return { timestamp, ...local, offset: local.offset.replace('GMT', 'UTC') };
  };
}

function clockLabel(time: string, twentyFourHour: boolean): string {
  if (twentyFourHour) return time;
  const [hours, minutes] = time.split(':');
  const hour = Number(hours);
  return `${hour < 12 ? '上午' : '下午'} ${hour % 12 || 12}:${minutes}`;
}

function MeetingTime({ value, twentyFourHour, showDate }: {
  value: ScheduleTime;
  twentyFourHour: boolean;
  showDate?: boolean;
}) {
  return <time dateTime={value.timestamp} className="review-schedule-time">
    {showDate && <><span className="review-schedule-time-date">{value.date}</span>{' '}</>}
    <span className="review-schedule-time-clock">{clockLabel(value.time, twentyFourHour)}</span>{' '}
    <small>{value.offset}</small>
  </time>;
}

function ScheduleEditor({ choice, onConfirm, onCancel }: {
  choice: ScheduleChoice;
  onConfirm: (next: ScheduleChoice) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(choice);
  const { today, slots } = useMemo(() => {
    const display = displayInZone(draft.timeZone);
    return {
      today: display(sampleNow).date,
      slots: sampleSlots.map(({ timestamp, conflict }) => ({
        ...display(timestamp),
        reason: timestamp <= sampleNow ? '已过期' : conflict ? '时段冲突' : '',
      })),
    };
  }, [draft.timeZone]);
  const selected = slots.find(slot => slot.timestamp === draft.timestamp);
  const [date, setDate] = useState(selected?.date ?? today);
  const [activeDate, setActiveDate] = useState(date);
  const visibleSlots = slots.filter(slot => slot.date === date);
  const canConfirm = Boolean(selected && !selected.reason);
  const dateHeading = useId();
  const slotsHeading = useId();
  const summaryHeading = useId();

  function chooseDay(next: string) {
    if (next === date) return;
    setDate(next);
    setDraft(current => ({ ...current, timestamp: '' }));
  }

  function changeTimeZone(timeZone: string) {
    if (draft.timestamp) {
      const nextDate = displayInZone(timeZone)(draft.timestamp).date;
      setDate(nextDate);
      setActiveDate(nextDate);
    }
    setDraft(current => ({ ...current, timeZone }));
  }

  return <form onSubmit={event => {
    event.preventDefault();
    if (canConfirm) onConfirm(draft);
  }}>
    <div className="review-schedule-columns">
      <section aria-labelledby={dateHeading}>
        <h2 id={dateHeading}>选择日期</h2>
        <DateCalendar today={today} selection={date} activeDate={activeDate} onActiveDateChange={setActiveDate}
          onSelect={chooseDay} focusOnMount />
      </section>
      <section aria-labelledby={slotsHeading}>
        <h2 id={slotsHeading}>可用时段</h2>
        <div className="review-schedule-controls">
          <label className="review-schedule-zone">
            时区
            <select className="review-button" aria-label="时区" value={draft.timeZone}
              onChange={event => changeTimeZone(event.currentTarget.value)}>
              {timeZones.map(zone => <option key={zone} value={zone}>{zone}</option>)}
            </select>
          </label>
          <label className="review-schedule-clock-toggle">
            <input type="checkbox" checked={draft.twentyFourHour}
              onChange={event => setDraft({ ...draft, twentyFourHour: event.currentTarget.checked })} />
            24 小时制
          </label>
        </div>
        {visibleSlots.length ? <ul className="review-schedule-slots">
          {visibleSlots.map(slot => <li key={slot.timestamp}>
            <button type="button" className="review-schedule-slot" disabled={Boolean(slot.reason)}
              aria-pressed={draft.timestamp === slot.timestamp}
              onClick={() => setDraft({ ...draft, timestamp: slot.timestamp })}>
              <MeetingTime value={slot} twentyFourHour={draft.twentyFourHour} />
              {slot.reason && <span className="review-schedule-unavailable">{slot.reason}</span>}
              {draft.timestamp === slot.timestamp && <Icon name="check" size={14} />}
            </button>
          </li>)}
        </ul> : <p className="review-schedule-empty" role="status">这一天没有安排时段</p>}
      </section>
      <section className="review-schedule-summary" aria-labelledby={summaryHeading}>
        <h2 id={summaryHeading}>安排摘要</h2>
        <div role="status">
          {selected ? <MeetingTime value={selected} twentyFourHour={draft.twentyFourHour} showDate />
            : <p className="review-schedule-empty">请选择时段</p>}
          <p className="review-schedule-summary-zone">{draft.timeZone}</p>
        </div>
      </section>
    </div>
    <footer className="review-schedule-footer">
      <button type="button" className="review-button" onClick={onCancel}>取消</button>
      <button type="submit" className="review-button review-date-apply" disabled={!canConfirm}>确认示例</button>
    </footer>
  </form>;
}

function MeetingScheduler() {
  const [choice, setChoice] = useState(initialChoice);
  const [open, setOpen] = useState(false);
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const confirmed = choice.timestamp ? displayInZone(choice.timeZone)(choice.timestamp) : undefined;

  function dismiss() {
    popover.current?.hidePopover();
    opener.current?.focus({ preventScroll: true });
  }

  return <div className="review-meeting-scheduler">
    <button type="button" className="review-button review-date-trigger" ref={opener} popoverTarget={id}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id}>
      选择时段 <Icon name="chevronDown" size={14} />
    </button>
    <div id={id} ref={popover} popover="auto" role="dialog" aria-label="单次时段选择" className="review-schedule-popover"
      onBeforeToggle={event => setOpen(event.newState === 'open')}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        dismiss();
      }}>
      {open && <ScheduleEditor choice={choice} onCancel={dismiss} onConfirm={next => {
        setChoice(next);
        dismiss();
      }} />}
    </div>
    <p className="review-schedule-confirmation" role="status" aria-label="已确认时段">
      {confirmed ? <>已确认示例 <MeetingTime value={confirmed} twentyFourHour={choice.twentyFourHour} showDate /></>
        : '尚未确认时段'}
    </p>
  </div>;
}

export const meetingSchedulerCase: ReviewCase = {
  entryId: 73, caseId: 'meeting-scheduler', title: '单次时段选择', render: () => <MeetingScheduler />,
};
