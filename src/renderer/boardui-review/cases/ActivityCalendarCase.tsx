import { useLayoutEffect, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { Icon } from '../../Icon';
import type { ReviewCase } from '../types';
import { calendarWeeks, localExecutions, monthStart, shiftDay, shiftMonth, type LocalExecution } from './review-dates';
import './activity-calendar-case.css';

const displayZone = 'America/New_York';
const sampleToday = '2026-03-08';
const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const arrowDays = new Map([['ArrowLeft', -1], ['ArrowRight', 1], ['ArrowUp', -7], ['ArrowDown', 7]]);
const statusLabels = { planned: '计划', completed: '已运行', failed: '运行失败' };
type ActivityStatus = keyof typeof statusLabels;
type ActivityFilter = 'all' | 'plans' | 'runs';

const collections = {
  digest: { name: '行业简报', zone: 'Asia/Shanghai', schedule: '每周日 21:30', content: '汇总本周行业新闻与研究报告。' },
  outlook: { name: '周末资讯', zone: 'Asia/Shanghai', schedule: '每周日 10:30', content: '汇总周末科技新闻与产品发布。' },
  availability: { name: '跨时区巡检', zone: 'America/New_York', schedule: '每日 03:15', content: '检查已订阅信息源的可用性。' },
  markets: { name: '竞品动态', zone: 'America/Los_Angeles', schedule: '每日 00:24', content: '查阅竞品发布日志、产品公告和更新说明。' },
  research: { name: '研究速递', zone: 'Europe/London', schedule: '每周二 09:00', content: '收集已订阅期刊和研究机构的新文章。' },
  releases: { name: '开源周报', zone: 'Asia/Shanghai', schedule: '每周四 20:00', content: '汇总关注的开源项目发布与版本更新。' },
};

type Activity = { id: string; collection: keyof typeof collections; timestamp: string } &
  ({ status: 'planned' | 'completed' } | { status: 'failed'; reason: string });
type CalendarActivity = Activity & LocalExecution;

const fixture: Activity[] = [
  { id: 'weekend-feb-28', collection: 'outlook', timestamp: '2026-03-01T02:30:00Z', status: 'completed' },
  { id: 'digest-mar-01', collection: 'digest', timestamp: '2026-03-01T13:30:00Z', status: 'completed' },
  { id: 'research-mar-03', collection: 'research', timestamp: '2026-03-03T09:00:00Z', status: 'completed' },
  { id: 'releases-mar-05', collection: 'releases', timestamp: '2026-03-05T12:00:00Z', status: 'completed' },
  { id: 'weekend-mar-07', collection: 'outlook', timestamp: '2026-03-08T02:30:00Z', status: 'planned' },
  { id: 'availability-mar-08', collection: 'availability', timestamp: '2026-03-08T07:15:00Z', status: 'planned' },
  { id: 'markets-mar-08', collection: 'markets', timestamp: '2026-03-08T08:24:42.719Z', status: 'failed', reason: '采集来源连接超时，未生成结果。' },
  { id: 'digest-mar-08', collection: 'digest', timestamp: '2026-03-08T13:30:00Z', status: 'completed' },
  { id: 'research-mar-10', collection: 'research', timestamp: '2026-03-10T09:00:00Z', status: 'planned' },
  { id: 'releases-mar-12', collection: 'releases', timestamp: '2026-03-12T12:00:00Z', status: 'planned' },
  { id: 'weekend-mar-14', collection: 'outlook', timestamp: '2026-03-15T02:30:00Z', status: 'planned' },
  { id: 'research-mar-17', collection: 'research', timestamp: '2026-03-17T09:00:00Z', status: 'planned' },
  { id: 'releases-mar-19', collection: 'releases', timestamp: '2026-03-19T12:00:00Z', status: 'planned' },
  { id: 'weekend-mar-21', collection: 'outlook', timestamp: '2026-03-22T02:30:00Z', status: 'planned' },
  { id: 'research-mar-24', collection: 'research', timestamp: '2026-03-24T09:00:00Z', status: 'planned' },
  { id: 'weekend-mar-28', collection: 'outlook', timestamp: '2026-03-29T02:30:00Z', status: 'planned' },
  { id: 'research-mar-31', collection: 'research', timestamp: '2026-03-31T08:00:00Z', status: 'planned' },
  { id: 'releases-apr-02', collection: 'releases', timestamp: '2026-04-02T12:00:00Z', status: 'planned' },
];

const activities = localExecutions(fixture.map(item => ({ name: collections[item.collection].name, timestamp: item.timestamp })), displayZone)
  .map((local, index) => ({ ...fixture[index], ...local }));

function labelForMonth(month: string) {
  return `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月`;
}

function labelForDay(date: string) {
  return `${labelForMonth(date)} ${Number(date.slice(8))} 日`;
}

function exactTime(timestamp: string, timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23', timeZoneName: 'shortOffset',
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond} ${parts.timeZoneName}`;
}

function StatusMark({ status }: { status: ActivityStatus }) {
  return <span className="review-collection-calendar-marker" data-activity-status={status} aria-hidden="true">
    {status === 'failed' && <Icon name="alert" size={13} />}
  </span>;
}

type EventAction = (activity: CalendarActivity, trigger: HTMLButtonElement) => void;
type DayAction = (date: string, trigger: HTMLButtonElement) => void;
type ActivityMonthProps = {
  month: string;
  activeDate: string;
  selectedDate: string;
  dayEvents: Map<string, CalendarActivity[]>;
  activeButton?: Ref<HTMLButtonElement>;
  fading?: boolean;
  onFocusDay: (date: string) => void;
  onDateKey: (event: KeyboardEvent<HTMLButtonElement>, date: string) => void;
  onSelectDay: DayAction;
  onOpenDay: DayAction;
  onEvent: EventAction;
};

function ActivityMonth({ month, activeDate, selectedDate, dayEvents, activeButton, fading,
  onFocusDay, onDateKey, onSelectDay, onOpenDay, onEvent }: ActivityMonthProps) {
  const weeks = calendarWeeks(month);
  const leadingDays = weeks[0].indexOf(month);
  return <table className="review-activity-grid" role={fading ? undefined : 'grid'} aria-label={`${labelForMonth(month)}月历`}>
    <thead><tr>{weekdays.map(day => <th scope="col" key={day}>{day}</th>)}</tr></thead>
    <tbody>{weeks.map((week, row) => <tr key={row}>
      {week.map((day, column) => {
        const offset = row * 7 + column - leadingDays;
        const date = day ?? shiftDay(month, offset);
        if (!day && date === month) return <td key={column} />;
        const entries = dayEvents.get(date) ?? [];
        const statuses = [...new Set(entries.map(entry => entry.status))];
        const description = statuses.map(status => `${statusLabels[status]} ${entries.filter(entry => entry.status === status).length} 条`).join('，');
        const overflow = entries.length - 2;
        const active = !fading && date === activeDate;
        return <td key={column} role={fading ? undefined : 'gridcell'} aria-selected={date === selectedDate}
          data-outside-month={!day}>
          <button type="button" className="review-collection-calendar-day" aria-label={date} aria-description={description || undefined}
            aria-current={date === sampleToday ? 'date' : undefined} tabIndex={active ? 0 : -1} ref={active ? activeButton : undefined}
            onFocus={() => { if (day) onFocusDay(date); }} onKeyDown={event => onDateKey(event, date)}
            onClick={event => onSelectDay(date, event.currentTarget)}>
            {Number(date.slice(8))}
          </button>
          <div className="review-activity-narrow-marks">
            {statuses.map(status => <StatusMark key={status} status={status} />)}
          </div>
          {entries.length > 0 && <div className="review-activity-chips">
            {entries.slice(0, 2).map(entry => <button type="button" key={entry.id} className="review-activity-chip"
              data-activity-status={entry.status} tabIndex={-1} aria-haspopup="dialog"
              aria-label={`${entry.name}，${entry.time}，${statusLabels[entry.status]}`}
              onClick={event => onEvent(entry, event.currentTarget)}>
              <StatusMark status={entry.status} /><span>{entry.name}</span>
            </button>)}
            {overflow > 0 && <button type="button" className="review-activity-more" tabIndex={-1} aria-haspopup="dialog"
              aria-label={`${date} 另有 ${overflow} 条活动`} onClick={event => onOpenDay(date, event.currentTarget)}>
              另有 {overflow} 条
            </button>}
          </div>}
        </td>;
      })}
    </tr>)}</tbody>
  </table>;
}

function DayActivities({ entries, onEvent }: { entries: CalendarActivity[]; onEvent: EventAction }) {
  if (!entries.length) return <p className="review-activity-empty">当天没有符合筛选条件的采集活动。</p>;
  return <ul className="review-activity-list">
    {entries.map(entry => <li key={entry.id}>
      <button type="button" aria-haspopup="dialog" onClick={event => onEvent(entry, event.currentTarget)}>
        <time dateTime={entry.timestamp}>{entry.time}</time>
        <StatusMark status={entry.status} />
        <span className="review-activity-list-name">{entry.name}</span>
        <span className="review-activity-list-status" data-activity-status={entry.status}>{statusLabels[entry.status]}</span>
        <Icon name="chevron" size={14} />
      </button>
    </li>)}
  </ul>;
}

type EventView = { activity: CalendarActivity; fromDay: boolean };
type ActivityView = { kind: 'day'; date: string } | ({ kind: 'event' | 'collection' } & EventView);

function EventDetails({ activity }: { activity: CalendarActivity }) {
  const collection = collections[activity.collection];
  return <>
    <p className="review-activity-detail-status" data-activity-status={activity.status}>
      <StatusMark status={activity.status} /> {statusLabels[activity.status]}
    </p>
    <dl className="review-activity-facts">
      <div><dt>月历时间</dt><dd><time dateTime={activity.timestamp}>{activity.date} {activity.time} {activity.offset}</time>
        <small>{displayZone}</small></dd></div>
      <div><dt>调度时区</dt><dd>{collection.zone}</dd></div>
      <div><dt>{activity.status === 'planned' ? '计划时刻' : '执行时刻'}</dt>
        <dd><time dateTime={activity.timestamp}>{exactTime(activity.timestamp, collection.zone)}</time>
          <small>{activity.timestamp} (UTC)</small></dd></div>
    </dl>
    {activity.status === 'failed' && <div className="review-activity-failure">
      <Icon name="alert" size={16} />
      <div><strong>失败原因</strong><p>{activity.reason}</p></div>
    </div>}
  </>;
}

function CollectionDetails({ activity }: { activity: CalendarActivity }) {
  const collection = collections[activity.collection];
  const lastRun = activities.findLast(item => item.collection === activity.collection && item.status !== 'planned');
  return <dl className="review-activity-facts">
    <div><dt>采集内容</dt><dd>{collection.content}</dd></div>
    <div><dt>执行计划</dt><dd>{collection.schedule}</dd></div>
    <div><dt>调度时区</dt><dd>{collection.zone}</dd></div>
    <div><dt>最近运行</dt><dd>{lastRun ? <>
      <span className="review-activity-detail-status" data-activity-status={lastRun.status}>
        <StatusMark status={lastRun.status} /> {statusLabels[lastRun.status]}
      </span>
      <small><time dateTime={lastRun.timestamp}>{exactTime(lastRun.timestamp, collection.zone)}</time></small>
    </> : '暂无运行记录'}</dd></div>
  </dl>;
}

function ActivityCalendar({ reducedMotion }: { reducedMotion: boolean }) {
  const [activeDate, setActiveDate] = useState(sampleToday);
  const [selectedDate, setSelectedDate] = useState(sampleToday);
  const [filter, setFilter] = useState<ActivityFilter>('all');
  const [previousMonth, setPreviousMonth] = useState<string | null>(null);
  const [view, setView] = useState<ActivityView | null>(null);
  const activeButton = useRef<HTMLButtonElement>(null);
  const dayHeading = useRef<HTMLHeadingElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const dialogHeading = useRef<HTMLHeadingElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const requestedDateFocus = useRef(false);
  const requestedDayFocus = useRef(false);
  const month = monthStart(activeDate);
  const fadingMonth = reducedMotion ? null : previousMonth;
  const dayEvents = new Map<string, CalendarActivity[]>();
  for (const activity of activities) {
    if (filter !== 'all' && (activity.status === 'planned') !== (filter === 'plans')) continue;
    const entries = dayEvents.get(activity.date) ?? [];
    entries.push(activity);
    dayEvents.set(activity.date, entries);
  }

  useLayoutEffect(() => {
    if (!requestedDateFocus.current) return;
    requestedDateFocus.current = false;
    activeButton.current?.focus({ preventScroll: true });
    activeButton.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeDate]);

  useLayoutEffect(() => {
    if (!requestedDayFocus.current) return;
    requestedDayFocus.current = false;
    dayHeading.current?.focus();
  }, [selectedDate]);

  useLayoutEffect(() => {
    if (reducedMotion) setPreviousMonth(null);
  }, [reducedMotion]);

  useLayoutEffect(() => {
    if (!view || !dialog.current) return;
    if (!dialog.current.open) dialog.current.showModal();
    dialogHeading.current?.focus({ preventScroll: true });
  }, [view]);

  function moveTo(date: string) {
    if (monthStart(date) !== month) setPreviousMonth(reducedMotion ? null : month);
    setActiveDate(date);
  }

  function handleDateKey(event: KeyboardEvent<HTMLButtonElement>, date: string) {
    const offset = arrowDays.get(event.key);
    if (offset === undefined) return;
    event.preventDefault();
    const next = shiftDay(date, offset);
    if (next === date) return;
    requestedDateFocus.current = true;
    moveTo(next);
  }

  function openDay(date: string, trigger: HTMLButtonElement) {
    origin.current = trigger;
    setSelectedDate(date);
    moveTo(date);
    setView({ kind: 'day', date });
  }

  function selectDay(date: string, trigger: HTMLButtonElement) {
    if (!dayHeading.current?.getClientRects().length) {
      openDay(date, trigger);
      return;
    }
    moveTo(date);
    if (date === selectedDate) dayHeading.current.focus();
    else {
      requestedDayFocus.current = true;
      setSelectedDate(date);
    }
  }

  function openActivity(activity: CalendarActivity, trigger: HTMLButtonElement) {
    origin.current = trigger;
    setSelectedDate(activity.date);
    moveTo(activity.date);
    setView({ kind: 'event', activity, fromDay: false });
  }

  function closeDetails() {
    dialog.current?.close();
    setView(null);
    const previous = origin.current;
    (previous?.getClientRects().length ? previous : activeButton.current)?.focus({ preventScroll: true });
    origin.current = null;
  }

  const monthProps = { activeDate, selectedDate, dayEvents, onFocusDay: setActiveDate, onDateKey: handleDateKey,
    onSelectDay: selectDay, onOpenDay: openDay, onEvent: openActivity };
  return <div className="review-collection-calendar">
    <header className="review-activity-toolbar">
      <h2 aria-live="polite" aria-atomic="true">{labelForMonth(month)}</h2>
      <div className="review-collection-calendar-controls">
        <div className="review-activity-navigation" role="group" aria-label="月份操作">
          <button type="button" className="review-button" aria-label="上月" title="上月" disabled={month === '0001-01-01'}
            onClick={() => moveTo(shiftMonth(activeDate, -1))}><Icon name="chevron" size={16} /></button>
          <button type="button" className="review-button" aria-label="下月" title="下月" disabled={month === '9999-12-01'}
            onClick={() => moveTo(shiftMonth(activeDate, 1))}><Icon name="chevron" size={16} /></button>
          <button type="button" className="review-button" onClick={() => { moveTo(sampleToday); setSelectedDate(sampleToday); }}>今天</button>
        </div>
        <select className="review-button" aria-label="计划与运行筛选" value={filter}
          onChange={event => setFilter(event.currentTarget.value as ActivityFilter)}>
          <option value="all">计划与运行</option>
          <option value="plans">仅计划</option>
          <option value="runs">仅运行</option>
        </select>
      </div>
    </header>
    <div className="review-activity-meta">
      <span>展示时区 <span>{displayZone}</span></span>
      <ul aria-label="活动状态图例">
        {(['planned', 'completed', 'failed'] as const).map(status => <li key={status}>
          <StatusMark status={status} />{statusLabels[status]}
        </li>)}
      </ul>
    </div>
    <div className="review-collection-calendar-month" data-changing={Boolean(fadingMonth)}>
      <ActivityMonth key={month} month={month} {...monthProps} activeButton={activeButton} />
      {fadingMonth && <div key={fadingMonth} className="review-activity-previous" inert aria-hidden="true"
        onAnimationEnd={() => setPreviousMonth(null)}>
        <ActivityMonth month={fadingMonth} {...monthProps} fading />
      </div>}
    </div>
    <section className="review-activity-day-panel" aria-label="当天采集活动" onKeyDown={event => {
      if (event.key === 'Escape') activeButton.current?.focus();
    }}>
      <h3 ref={dayHeading} tabIndex={-1}>{labelForDay(selectedDate)}</h3>
      <DayActivities entries={dayEvents.get(selectedDate) ?? []} onEvent={openActivity} />
    </section>
    <dialog ref={dialog} className="review-activity-dialog" aria-labelledby="review-activity-dialog-title"
      onCancel={event => { event.preventDefault(); closeDetails(); }}>
      {view && <div className="review-activity-dialog-content" key={view.kind}>
        <header>
          <h2 id="review-activity-dialog-title" ref={dialogHeading} tabIndex={-1}>
            {view.kind === 'day' ? labelForDay(view.date) : view.activity.name}{view.kind === 'collection' && ' · 采集详情'}
          </h2>
          <button type="button" className="review-button" aria-label="关闭详情" onClick={closeDetails}><Icon name="close" size={16} /></button>
        </header>
        {view.kind === 'day' ? <>
          <p className="review-activity-dialog-zone">{displayZone}</p>
          <DayActivities entries={dayEvents.get(view.date) ?? []} onEvent={activity => setView({ kind: 'event', activity, fromDay: true })} />
        </> : view.kind === 'event' ? <>
          <EventDetails activity={view.activity} />
          <footer>
            {view.fromDay && <button type="button" className="review-button"
              onClick={() => setView({ kind: 'day', date: view.activity.date })}>返回当天</button>}
            <button type="button" className="review-button"
              onClick={() => setView({ ...view, kind: 'collection' })}>查看采集 <Icon name="arrow" size={15} /></button>
          </footer>
        </> : <>
          <CollectionDetails activity={view.activity} />
          <footer><button type="button" className="review-button" onClick={() => setView({ ...view, kind: 'event' })}>返回活动</button></footer>
        </>}
      </div>}
    </dialog>
  </div>;
}

export const activityCalendarCase: ReviewCase = {
  entryId: 99,
  caseId: 'calendar',
  title: '采集排期月历',
  render: ({ reducedMotion }) => <ActivityCalendar reducedMotion={reducedMotion} />,
};
