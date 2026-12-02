import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Dialog } from '../../Dialog';
import { Icon } from '../../Icon';
import { NodeAvatar } from '../../NodeAvatar';
import type { ReviewCase, ReviewContext } from '../types';
import { MetricTrendPlot, type TrendPoint, type TrendSeries } from './MetricTrendPlot';
import { nodeSearchCase } from './NodeSearchCase';
import {
  calendarOffset, changeProfileMonth, countKnownRuns, initialProfileCursor, nodeProfiles, profileOffset, profileProject,
  profileTimeZone, profileWindow, profileYear, selectProfileDay, type NodeProfile, type ProfileCursor, type ProfileDay,
} from './node-profile-data';
import './node-profile-cases.css';

const number = new Intl.NumberFormat('en-US');
const dayMoves: Readonly<Record<string, number>> = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 };
const sourceLabel = '样例运行回执';

function amount(value: number | null, unit: '次' | 'token') {
  return value === null ? '未知' : `${number.format(value)} ${unit}`;
}

function runReading(day: ProfileDay) {
  return day.runCount === null ? '运行历史未知' : `${amount(day.runCount, '次')}运行`;
}

function dayTone(count: number | null) {
  return count === null ? 'unknown' : count === 0 ? 'empty' : count === 1 ? 'some' : 'many';
}

function ProfileCalendar({ profile, selected, onSelect, onOpen }: {
  profile: NodeProfile; selected: string;
  onSelect(date: string): void; onOpen(date: string, trigger: HTMLButtonElement): void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const instructions = useId();

  useLayoutEffect(() => {
    const viewport = scroller.current;
    const active = viewport?.querySelector(`[data-day="${selected}"]`);
    if (!viewport || !active) return;
    const reveal = () => {
      const frame = viewport.getBoundingClientRect();
      const bounds = active.getBoundingClientRect();
      if (bounds.left < frame.left + 8 || bounds.right > frame.right - 8) {
        viewport.scrollLeft += bounds.left + bounds.width / 2 - (frame.left + frame.width / 2);
      }
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [profile, selected]);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const delta = dayMoves[event.key];
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? profile.calendar.length - 1
      : delta === undefined ? undefined : Math.max(0, Math.min(profile.calendar.length - 1, index + delta));
    if (target === undefined) return;
    event.preventDefault();
    const date = profile.calendar[target].date;
    scroller.current?.querySelector<HTMLButtonElement>(`[data-day="${date}"]`)?.focus({ preventScroll: true });
  }

  return <section className="node-profile-year" aria-label={`${profileYear} 年度运行`}>
    <header>
      <div><h3>{profileYear} 年度运行</h3><p>每格一天 · 已知运行 {amount(profile.annualRunCount, '次')}</p></div>
      <ul className="node-profile-legend" aria-label="日格图例">
        <li><i data-tone="empty" />0 次</li><li><i data-tone="some" />1 次</li>
        <li><i data-tone="many" />2 次及以上</li><li><i data-tone="unknown" />未知</li>
      </ul>
    </header>
    <div className="node-profile-calendar-scroll" ref={scroller}>
      <div className="node-profile-calendar" role="group" aria-label="年度日格" aria-describedby={instructions}>
        {['一', '三', '五', '日'].map((label, index) => <span key={label} className="node-profile-weekday"
          aria-hidden="true" style={{ gridColumn: 1, gridRow: 2 + index * 2 }}>{label}</span>)}
        {profile.calendar.map((day, index) => {
          const cell = calendarOffset + index;
          const column = Math.floor(cell / 7) + 2;
          const label = `${day.date}，${runReading(day)}`;
          return <button key={day.date} type="button" data-day={day.date} data-tone={dayTone(day.runCount)}
            style={{ gridColumn: column, gridRow: cell % 7 + 2 }} aria-label={label} title={label}
            aria-pressed={selected === day.date} tabIndex={selected === day.date ? 0 : -1}
            onFocus={() => onSelect(day.date)} onKeyDown={event => navigate(event, index)}
            onClick={event => onOpen(day.date, event.currentTarget)} />;
        })}
        {profile.calendar.flatMap(({ date }, index) => date.endsWith('-01') ? [<span key={date} aria-hidden="true"
          className="node-profile-month" style={{ gridColumn: `${Math.floor((calendarOffset + index) / 7) + 2} / span 3` }}>
          {Number(date.slice(5, 7))} 月</span>] : [])}
      </div>
    </div>
    <p id={instructions} className="review-trend__visually-hidden">用上下方向键选择相邻日期，左右方向键前后移动一周，按 Enter 打开运行明细。</p>
    {!profile.coverage && <p className="node-profile-unavailable">没有可用的运行历史</p>}
  </section>;
}

const runSeries: readonly TrendSeries[] = [{ label: '运行数', tone: 'accent', mark: 'solid' }];
const tokenSeries: readonly TrendSeries[] = [{ label: 'token 用量', tone: 'accent', mark: 'square' }];
const runTicks = [0, 1, 2];
const tokenTicks = [0, 500, 1000, 1500];

function ProfileTrends({ context, profile, end, days, selected, detailsId, onSelect, onOpen }: {
  context: ReviewContext; profile: NodeProfile; end: string; days: ProfileDay[]; selected: string; detailsId: string;
  onSelect(date: string): void; onOpen(date: string, trigger: HTMLButtonElement): void;
}) {
  const plotGroup = useRef<HTMLDivElement>(null);
  const lastRange = useRef({ node: profile.id, month: end.slice(0, 7) });
  const plotDays = useMemo(() => {
    function points(metric: 'runCount' | 'tokens'): TrendPoint[] {
      return days.map((day, index) => ({ id: day.date, period: day.date, values: [day[metric]],
        label: index === days.length - 1 || (index % 7 === 0 && index < days.length - 2)
          ? day.date.slice(5).replace('-', '/') : '' }));
    }
    return { count: points('runCount'), token: points('tokens') };
  }, [days]);
  const selectedIndex = Math.max(0, days.findIndex(day => day.date === selected));

  useLayoutEffect(() => {
    const previous = lastRange.current;
    const month = end.slice(0, 7);
    lastRange.current = { node: profile.id, month };
    if (context.reducedMotion || previous.node !== profile.id || previous.month === month) return;
    const animation = plotGroup.current?.animate([{ opacity: 0.55 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
    return () => animation?.cancel();
  }, [profile.id, end, context.reducedMotion]);

  function selectPoint(point: TrendPoint) { onSelect(point.id); }
  function openPoint(point: TrendPoint, trigger: HTMLButtonElement) { onOpen(point.id, trigger); }

  return <div className="node-profile-plots" ref={plotGroup}>
    <section aria-label="30 日运行数" className="node-profile-plot">
      <h4>运行数</h4>
      <div className="node-profile-plot-scroll">
        <MetricTrendPlot kind="bars" unit="次" points={plotDays.count} series={runSeries} ticks={runTicks} barWidth={13}
          theme={context.theme} selected={plotDays.count[selectedIndex]} motionKey="count" detailsId={detailsId}
          onSelect={selectPoint} onOpen={openPoint}
          pointName={point => `${point.id}，${point.values[0] === null ? '运行历史未知' : `${amount(point.values[0], '次')}运行`}`} />
      </div>
    </section>
    <section aria-label="30 日 token 用量" className="node-profile-plot">
      <h4>token 用量</h4>
      <div className="node-profile-plot-scroll">
        <MetricTrendPlot kind="lines" unit="token" points={plotDays.token} series={tokenSeries} ticks={tokenTicks}
          theme={context.theme} selected={plotDays.token[selectedIndex]} motionKey="token" detailsId={detailsId}
          onSelect={selectPoint} onOpen={openPoint} pointName={point => `${point.id}，${amount(point.values[0], 'token')}`} />
      </div>
    </section>
  </div>;
}

function ProfileDetails({ detailsId, days, dateLabel, onClose }: {
  detailsId: string; days: ProfileDay[]; dateLabel: string; onClose(): void;
}) {
  const heading = useRef<HTMLSpanElement>(null);
  const runs = days.flatMap(day => day.runs);
  const count = countKnownRuns(days);
  const tokens = days.every(day => day.tokens !== null) ? days.reduce((sum, day) => sum + (day.tokens ?? 0), 0) : null;
  return <div id={detailsId}>
    <Dialog title="运行明细" titleContent={<span ref={heading} tabIndex={-1}>运行明细</span>} initialFocus={heading}
      onClose={onClose} className="node-profile-dialog">
      <div className="node-profile-detail-head">
        <strong>{dateLabel}</strong>
        <span>{amount(count, '次')}运行 · {amount(tokens, 'token')}</span>
        <span>{profileTimeZone} ({profileOffset}) · {sourceLabel}</span>
      </div>
      {runs.length ? <ul className="node-profile-receipts" aria-label="运行回执">{runs.map(run => <li key={run.id}>
        <time dateTime={run.timestamp}>{days.length > 1 && `${run.date} `}{run.time}</time>
        <span><strong>{run.name}</strong><span>{run.id}</span></span>
        <span>{run.tokens === null ? 'token 未提供' : amount(run.tokens, 'token')}</span>
      </li>)}</ul> : <p className="node-profile-empty">{count === null ? '运行历史不可用' : '当天没有运行记录'}</p>}
    </Dialog>
  </div>;
}

function NodeProfileScreen(context: ReviewContext) {
  const [nodeId, setNodeId] = useState(nodeProfiles[0].id);
  const [cursors, setCursors] = useState<Record<string, ProfileCursor>>({});
  const [inSession, setInSession] = useState(false);
  const [details, setDetails] = useState<{ date: string | null; trigger: HTMLButtonElement } | null>(null);
  const returnButton = useRef<HTMLButtonElement>(null);
  const reopenButton = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef(false);
  const detailsId = useId();
  const profile = nodeProfiles.find(node => node.id === nodeId)!;
  const cursor = cursors[nodeId] ?? initialProfileCursor(profile);
  const days = useMemo(() => profileWindow(profile, cursor.end), [profile, cursor.end]);
  const selected = days.find(day => day.date === cursor.day) ?? days[days.length - 1];
  const rangeLabel = `${days[0].date} 至 ${cursor.end}`;
  const detailsDay = details?.date && days.find(day => day.date === details.date);
  const observedRuns = countKnownRuns(days);
  const currentMonth = cursor.end.slice(5, 7);

  useLayoutEffect(() => {
    if (!pendingFocus.current) return;
    pendingFocus.current = false;
    (inSession ? reopenButton : returnButton).current?.focus({ preventScroll: true });
  }, [inSession]);

  function moveCursor(next: ProfileCursor) {
    if (cursor.end !== next.end || cursor.day !== next.day) setCursors({ ...cursors, [nodeId]: next });
  }

  function selectDay(date: string) { moveCursor(selectProfileDay(cursor, date)); }

  function openDay(date: string, trigger: HTMLButtonElement) {
    selectDay(date);
    setDetails({ date, trigger });
  }

  function closeDetails() {
    const trigger = details?.trigger;
    setDetails(null);
    if (trigger) requestAnimationFrame(() => trigger.focus({ preventScroll: true }));
  }

  function showSession(value: boolean) {
    pendingFocus.current = true;
    setInSession(value);
  }

  const identity = <div className="node-profile-identity">
    <NodeAvatar name={profile.name} nodeId={profile.id} detail />
    <div>
      <div className="node-profile-project">{profileProject}</div>
      <div className="node-profile-name"><h2>{profile.name}</h2><span data-state={profile.state}>{profile.state}</span></div>
      <div className="node-profile-role"><span>{profile.role}</span><span>{profile.id}</span></div>
    </div>
  </div>;

  if (inSession) return <section className="node-profile-session" aria-label="节点会话" data-node={nodeId}>
    <header className="node-profile-cover">
      {identity}
      <button type="button" className="node-profile-button" aria-label="查看节点活动档案" ref={reopenButton}
        onClick={() => showSession(false)}>查看节点活动档案<Icon name="arrow" size={14} /></button>
    </header>
    <section className="node-profile-session-contents"><h3>节点会话</h3>
      {profile.annualRunCount === null ? <p>没有可用的运行历史</p>
        : <p>{profile.calendar.findLast(day => day.runs.length)?.runs.at(-1)?.name}</p>}
    </section>
  </section>;

  return <section className="node-profile" data-node={nodeId} aria-label="节点活动档案">
    <header className="node-profile-cover">
      {identity}
      <button type="button" className="node-profile-button" aria-label="返回会话" ref={returnButton} onClick={() => showSession(true)}>
        <Icon name="back" size={14} />返回会话
      </button>
    </header>
    <div className="node-profile-body">
      <div className="node-profile-toolbar">
        <label>档案<select value={nodeId} onChange={event => setNodeId(event.currentTarget.value)} aria-label="节点档案">
          {nodeProfiles.map(node => <option key={node.id} value={node.id}>{node.name} · {node.state}</option>)}
        </select></label>
        <p>{profileTimeZone} ({profileOffset})</p>
      </div>
      <ProfileCalendar profile={profile} selected={selected.date} onSelect={selectDay} onOpen={openDay} />
      <section className="node-profile-trends" aria-label="30 日趋势">
        <header className="node-profile-range-row">
          <div className="node-profile-range">
            <h3>30 日趋势 <strong className="node-profile-window-total">{amount(observedRuns, '次')}</strong></h3>
            <p><output aria-label="日期范围">{rangeLabel}</output><span>已知运行 · {sourceLabel}</span></p>
          </div>
          <div className="node-profile-actions">
            <div className="node-profile-month-buttons" aria-label="趋势月份">
              <button type="button" className="node-profile-button" aria-label="上月" title="上月" disabled={currentMonth === '01'}
                onClick={() => moveCursor(changeProfileMonth(cursor, -1))}><Icon name="chevron" size={15} /></button>
              <span>{Number(currentMonth)} 月</span>
              <button type="button" className="node-profile-button" aria-label="下月" title="下月" disabled={currentMonth === '12'}
                onClick={() => moveCursor(changeProfileMonth(cursor, 1))}><Icon name="chevron" size={15} /></button>
            </div>
            <button type="button" className="node-profile-button" aria-label="运行明细" aria-controls={detailsId}
              onClick={event => setDetails({ date: null, trigger: event.currentTarget })}>运行明细</button>
          </div>
        </header>
        <ProfileTrends context={context} profile={profile} end={cursor.end} days={days} selected={selected.date}
          detailsId={detailsId} onSelect={selectDay} onOpen={openDay} />
        <p className="node-profile-token-note">token 按项目时区 {profileTimeZone} 归日，以本节点回执 ID 去重合计。当日缺用量显示未知，来源为{sourceLabel}。</p>
        <div className="node-profile-readout" aria-label="所选日期读数">
          <time dateTime={selected.date}>{selected.date}</time>
          <span>运行 <output aria-label="所选日期运行数">{amount(selected.runCount, '次')}</output></span>
          <span>token <output aria-label="所选日期 token 用量">{amount(selected.tokens, 'token')}</output></span>
          <button type="button" className="node-profile-button" onClick={event => openDay(selected.date, event.currentTarget)}>当日明细</button>
        </div>
      </section>
    </div>
    {details && <ProfileDetails detailsId={detailsId} days={detailsDay ? [detailsDay] : days}
      dateLabel={detailsDay ? detailsDay.date : rangeLabel} onClose={closeDetails} />}
  </section>;
}

export const nodeProfileCases: ReviewCase[] = [
  { entryId: 129, caseId: 'template-ai-profile', title: '节点活动档案', render: context => <NodeProfileScreen {...context} /> },
  nodeSearchCase,
];
