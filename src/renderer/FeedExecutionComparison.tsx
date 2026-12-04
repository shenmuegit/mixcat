import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { FeedExecutionComparison, FeedExecutionDay, FeedExecutionRun, FeedExecutionWeek, FeedSnapshot } from '../shared/feed';
import { Dialog } from './Dialog';
import { feedRunLabel } from './FeedCollection';

const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
const weekNames = ['本周', '上周'] as const;
const triggerNames: Record<FeedExecutionRun['trigger'], string> = {
  collect: '手动采集', schedule: '定时采集', catchup: '补跑采集', research: '研究采集', message: '对话中采集',
};

const dateText = (date: string) => date.replaceAll('-', '/');
const shortDate = (date: string) => dateText(date).slice(5);
const countText = (count: number) => `${count} 次`;

function periodText(week: FeedExecutionWeek) {
  const sameYear = week.start.slice(0, 4) === week.end.slice(0, 4);
  return `${dateText(week.start)}–${sameYear ? shortDate(week.end) : dateText(week.end)}`;
}

function dayText(day: FeedExecutionDay) {
  if (day.count !== null) return countText(day.count);
  return day.state === 'future' ? '未来' : '无记录';
}

function localCalendar() {
  const formatter = new Intl.DateTimeFormat('zh-CN');
  return { day: formatter.format(new Date()), timeZone: formatter.resolvedOptions().timeZone };
}

async function readComparison(timeZone: string) {
  const reply = await window.mixcat.command({ id: crypto.randomUUID(), command: { type: 'get_feed_execution_comparison', timeZone } });
  if (!reply.feedExecutionComparison) throw new Error('执行统计未返回结果。');
  return reply.feedExecutionComparison;
}

export function useFeedExecutionComparison(snapshot: FeedSnapshot | null, active: boolean) {
  const [calendar, setCalendar] = useState(localCalendar);
  const [lastResult, setLastResult] = useState<FeedExecutionComparison>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [selectedWeekday, selectWeekday] = useState<number | null>(null);
  const generation = snapshot?.generation, revision = snapshot?.revision, storageError = snapshot?.storageError;

  useEffect(() => {
    function updateCalendar() {
      const next = localCalendar();
      setCalendar(current => current.day === next.day && current.timeZone === next.timeZone ? current : next);
    }
    const interval = window.setInterval(updateCalendar, 60_000);
    window.addEventListener('focus', updateCalendar);
    return () => { window.clearInterval(interval); window.removeEventListener('focus', updateCalendar); };
  }, []);

  useEffect(() => {
    if (!active) return;
    let current = true;
    setLoading(true);
    void readComparison(calendar.timeZone).then(reply => {
      if (current) { setLastResult(reply); setError(''); }
    }).catch(caught => {
      if (current) setError(caught instanceof Error ? caught.message : String(caught));
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [active, calendar.day, calendar.timeZone, generation, revision, storageError, retry]);

  const comparison = generation === undefined || lastResult?.generation === generation ? lastResult : undefined;
  return { comparison, loading, error, selectedWeekday, selectWeekday, onRetry: () => setRetry(value => value + 1) };
}

export function FeedExecutionComparisonCard({ comparison, loading, error, selectedWeekday, selectWeekday, onRetry }: ReturnType<typeof useFeedExecutionComparison>) {
  const id = useId();
  return <section className="feed-execution-comparison" aria-labelledby={id}>
    <h3 id={id}>采集执行对比</h3>
    {comparison && (comparison.collectionCount
      ? <ExecutionChart comparison={comparison} selectedWeekday={selectedWeekday} selectWeekday={selectWeekday} />
      : <p className="feed-execution-caption">暂无采集记录</p>)}
    {!comparison && loading && !error && <p className="feed-execution-caption" role="status">正在读取执行统计…</p>}
    {error && <div className="feed-execution-error">
      <p role="alert">执行统计读取失败。{error}{comparison && ' 当前显示上次读取的统计。'}</p>
      <button type="button" className="feed-execution-action" disabled={loading} onClick={onRetry}>{loading ? '正在重试…' : '重试'}</button>
    </div>}
  </section>;
}

function ExecutionChart({ comparison, selectedWeekday, selectWeekday }: {
  comparison: FeedExecutionComparison; selectedWeekday: number | null; selectWeekday(index: number): void;
}) {
  const { weeks, today, timeZone } = comparison;
  const [current, previous] = weeks;
  const [hovered, setHovered] = useState<number | null>(null);
  const [opened, setOpened] = useState<number | null>(null);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const selected = selectedWeekday ?? current.days.findIndex(day => day.date === today);
  const highlighted = hovered ?? selected;
  const peak = Math.max(1, ...weeks.flatMap(week => week.days.map(day => day.count ?? 0)));

  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.nativeEvent.isComposing || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
    event.preventDefault();
    setHovered(null);
    const next = index + (event.key === 'ArrowLeft' ? -1 : 1);
    const button = buttons.current[next];
    if (!button) return;
    selectWeekday(next);
    button.focus();
  }

  function open(index: number, target: HTMLButtonElement) {
    returnFocus.current = target;
    setHovered(null);
    selectWeekday(index);
    setOpened(index);
  }

  function close() {
    setOpened(null);
    requestAnimationFrame(() => {
      const trigger = returnFocus.current;
      if (trigger?.isConnected && !trigger.closest('[hidden], [inert]')) trigger.focus({ preventScroll: true });
    });
  }

  return <div className="feed-execution-data">
    <p className="feed-execution-caption">现有采集 · 已确认执行</p>
    <div className="feed-execution-periods">{weeks.map((week, index) => <div key={weekNames[index]} className="feed-execution-period">
      <span aria-hidden="true" className="feed-execution-swatch" data-series={index} />
      <span>{weekNames[index]}</span><strong>{week.total === null ? '无记录' : countText(week.total)}</strong>
      <span className="feed-execution-dates">{periodText(week)}</span>
    </div>)}</div>
    {comparison.unknownStartCount > 0 && <p className="feed-execution-caption">另有 {countText(comparison.unknownStartCount)}执行日期未确认</p>}
    <div className="feed-execution-axis"><span>{timeZone}</span><span>次</span></div>
    <div className="feed-execution-plot" role="group" aria-label="采集执行次数，使用左右方向键选择日期" onMouseLeave={() => setHovered(null)}>
      {current.days.map((day, index) => <button type="button" key={index} className="feed-execution-day" data-previewed={hovered === index}
        data-user-selected={selectedWeekday === index || undefined}
        ref={button => { buttons.current[index] = button; }} tabIndex={selected === index ? 0 : -1} aria-haspopup="dialog"
        aria-current={selected === index ? 'date' : undefined}
        aria-label={`周${weekdays[index]}，本周 ${dateText(day.date)} ${dayText(day)}，上周 ${dateText(previous.days[index].date)} ${dayText(previous.days[index])}`}
        onMouseEnter={() => setHovered(index)} onKeyDown={event => move(event, index)}
        onClick={event => open(index, event.currentTarget)}>
        <span className="feed-execution-pair" aria-hidden="true">{weeks.map((week, series) => {
          const value = week.days[index];
          return <span key={series} className="feed-execution-bar" data-series={series} data-state={value.count === 0 ? 'zero' : value.state}
            style={value.count ? { height: `${value.count * 100 / peak}%` } : undefined} />;
        })}</span>
        <span className="feed-execution-weekday" aria-hidden="true">{weekdays[index]}</span>
      </button>)}
    </div>
    <div className="feed-execution-readings">{weeks.map((week, index) => <div key={weekNames[index]}>
      <span>{weekNames[index]} <time dateTime={week.days[highlighted].date}>{shortDate(week.days[highlighted].date)}</time></span>
      <strong>{dayText(week.days[highlighted])}</strong>
    </div>)}</div>
    <button type="button" className="feed-execution-action" aria-haspopup="dialog" onClick={event => open(selected, event.currentTarget)}>查看明细</button>
    {opened !== null && <ExecutionDetails index={opened} comparison={comparison} onClose={close} />}
  </div>;
}

function ExecutionDetails({ comparison, index, onClose }: { comparison: FeedExecutionComparison; index: number; onClose(): void }) {
  const descriptionId = useId();
  const { weeks, timeZone } = comparison;
  const time = new Intl.DateTimeFormat('zh-CN', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return <Dialog title="采集执行明细" closeLabel="关闭采集执行明细" onClose={onClose} descriptionId={descriptionId} className="feed-execution-details">
    <p id={descriptionId} className="feed-execution-caption">周{weekdays[index]} · {timeZone} · 现有采集</p>
    <div className="feed-execution-detail-weeks">{weeks.map((week, series) => {
      const day = week.days[index];
      return <section key={weekNames[series]}>
        <h3>{weekNames[series]} <time dateTime={day.date}>{dateText(day.date)}</time></h3>
        <p>{dayText(day)}</p>
        {!!day.runs.length && <ul>{day.runs.map(run => <li key={run.id}>
          <strong>{run.collectionName}</strong>{run.startedAt
            ? <time dateTime={run.startedAt}>{time.format(new Date(run.startedAt))}</time>
            : <small>启动时间未确认</small>}
          <span>{triggerNames[run.trigger]} · {feedRunLabel(run)}</span>
        </li>)}</ul>}
      </section>;
    })}</div>
  </Dialog>;
}
