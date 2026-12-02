import { distinctMetricRecords } from '../metrics-data';
import { calendarWeeks, localTimeFormatter, monthEnd, shiftDay, shiftMonth } from './review-dates';

export const trendTimeZone = 'Asia/Shanghai';
export const trendLocalTime = localTimeFormatter(trendTimeZone);

export interface TrendRange {
  start: string;
  end: string;
}

export const trendRangeLabel = ({ start, end }: TrendRange) => start === end ? start : `${start} 至 ${end}`;
export const shortTrendDate = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8))}`;
export const trendWeek = (start: string): TrendRange => ({ start, end: shiftDay(start, 6) });
export const trendDays = (start: string) => Array.from({ length: 7 }, (_, index) => shiftDay(start, index));
const containsDate = (range: TrendRange, date: string) => date >= range.start && date <= range.end;

export const comparisonWeeks = [trendWeek('2026-11-23'), trendWeek('2026-11-16')] as const;
const resultCounts = [
  [4, 6, 0, null, 5, 8, 7],
  [3, 2, 4, 6, 3, 4, 4],
] as const;

export const collectionResultPairs = trendDays(comparisonWeeks[0].start).map((date, index) => ({
  date,
  comparisonDate: shiftDay(comparisonWeeks[1].start, index),
  values: [resultCounts[0][index], resultCounts[1][index]],
}));

// Each known day records the original executions and reruns independently. Null means the day was not captured.
const executionCounts = [
  [[2, 1], [3, 0], [0, 0], null, [1, 1], [2, 0], [1, 0]],
  [[1, 0], [0, 1], [2, 0], [2, 0], [1, 1], [3, 0], [1, 0]],
] as const;

export type ComparisonRun = { id: string; rerun: boolean };

const comparisonRunDays = comparisonWeeks.map(({ start }, weekIndex) => trendDays(start).map((date, index) => {
  const counts = executionCounts[weekIndex][index];
  const runs = counts === null ? null : Array.from({ length: counts[0] + counts[1] }, (_, position) => ({
    id: `COL-${date.slice(5).replace('-', '')}-${position + 1}`,
    rerun: position >= counts[0],
  }));
  return { date, runs };
}));

export function comparisonRunPairs(includeReruns: boolean) {
  const groups = comparisonRunDays.map(week => week.map(({ date, runs }) => ({
    date, runs: runs === null ? null : runs.filter(run => includeReruns || !run.rerun),
  })));
  return groups[0].map((day, index) => [day, groups[1][index]] as const);
}

export type HistoryWindow = 'week' | 'month' | 'year';
type TimestampedRecord = { id: string; timestamp: string };

function datedRecords<T extends TimestampedRecord>(records: readonly T[]) {
  return distinctMetricRecords(records).map(record => ({ ...record, local: trendLocalTime(record.timestamp) }));
}

const historyRuns = datedRecords([
  { id: 'RUN-601', timestamp: '2026-01-15T04:00:00Z' },
  { id: 'RUN-601', timestamp: '2026-01-15T04:00:00Z' },
  { id: 'RUN-610', timestamp: '2026-11-04T04:00:00Z' },
  { id: 'RUN-612', timestamp: '2026-11-17T06:12:00Z' },
  { id: 'RUN-613', timestamp: '2026-11-29T15:09:00Z' },
  { id: 'RUN-614', timestamp: '2026-11-29T16:12:00Z' },
  { id: 'RUN-614', timestamp: '2026-11-29T16:12:00Z' },
  { id: 'RUN-615', timestamp: '2026-11-30T16:05:00Z' },
  { id: 'RUN-615', timestamp: '2026-11-30T16:05:00Z' },
  { id: 'RUN-616', timestamp: '2026-12-02T18:40:00Z' },
  { id: 'RUN-617', timestamp: '2026-12-03T12:15:00Z' },
  { id: 'RUN-618', timestamp: '2026-12-06T15:59:00Z' },
]);
const historyObserved = [
  ...historyRuns.map(run => run.local.date),
  '2026-02-12', '2026-11-10', '2026-12-04', '2026-12-05',
];

export const historyRanges: Record<HistoryWindow, TrendRange> = {
  week: trendWeek('2026-11-30'),
  month: { start: '2026-11-01', end: '2026-11-30' },
  year: { start: '2026-01-01', end: '2026-12-31' },
};

export function historyRunBuckets(window: HistoryWindow) {
  const range = historyRanges[window];
  const periods = window === 'week'
    ? trendDays(range.start).map(date => ({ start: date, end: date }))
    : window === 'month'
      ? calendarWeeks(range.start).map(week => {
        const days = week.filter(date => date !== null);
        return { start: days[0], end: days[days.length - 1] };
      })
      : Array.from({ length: 12 }, (_, index) => {
        const start = shiftMonth(range.start, index);
        return { start, end: monthEnd(start) };
      });

  return periods.map(period => ({
    period,
    runs: historyObserved.some(date => containsDate(period, date))
      ? historyRuns.filter(run => containsDate(period, run.local.date))
      : null,
  }));
}

type TimeInterval = { start: string; end: string };
type DurationRun = TimestampedRecord & {
  status: '已完成' | '已取消';
  execution: TimeInterval;
  review?: TimeInterval;
};

function durationSample(id: string, date: string, execution: number, review?: number,
  status: DurationRun['status'] = '已完成'): DurationRun {
  const start = Date.parse(`${date}T03:00:00Z`);
  const atMinute = (minutes: number) => new Date(start + minutes * 60000).toISOString();
  return {
    id,
    timestamp: atMinute(execution + Math.max(0, review ?? 0)),
    status,
    execution: { start: atMinute(0), end: atMinute(execution) },
    review: review === undefined ? undefined : { start: atMinute(execution), end: atMinute(execution + review) },
  };
}

const durationRuns = datedRecords([
  durationSample('RUN-L01', '2026-09-09', 18, 9),
  durationSample('RUN-L03', '2026-09-25', 12, 5),
  durationSample('RUN-L04', '2026-10-02', 14, 8),
  durationSample('RUN-L05', '2026-10-09', 8),
  durationSample('RUN-L07', '2026-10-22', 10, 5),
  durationSample('RUN-L08', '2026-10-29', 15, 2),
  durationSample('RUN-L21', '2026-11-04', 7),
  durationSample('RUN-L22', '2026-11-12', 46, 14, '已取消'),
  durationSample('RUN-L23', '2026-11-18', 0, 0),
  durationSample('RUN-L24', '2026-11-23', 4, 3),
  durationSample('RUN-L25', '2026-11-25', 10, -1),
  durationSample('RUN-L26', '2026-11-26', 51, 27, '已取消'),
]).map(run => ({
  ...run,
  values: run.status === '已完成' ? [elapsedMinutes(run.execution), elapsedMinutes(run.review)] : [null, null],
}));

function elapsedMinutes(interval?: TimeInterval): number | null {
  if (!interval) return null;
  const elapsed = Date.parse(interval.end) - Date.parse(interval.start);
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed / 60000 : null;
}

function median(values: readonly (number | null)[]): number | null {
  const sorted = values.filter(value => value !== null).sort((left, right) => left - right);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function durationBuckets(weeks: 4 | 12) {
  const lastMonday = '2026-11-23';
  return Array.from({ length: weeks }, (_, index) => {
    const period = trendWeek(shiftDay(lastMonday, (index + 1 - weeks) * 7));
    const runs = durationRuns.filter(run => containsDate(period, run.local.date));
    const completed = runs.filter(run => run.status === '已完成');
    return {
      period, runs, completed,
      medians: [median(completed.map(run => run.values[0])), median(completed.map(run => run.values[1]))],
    };
  });
}

export const outcomeWindow = trendWeek('2026-11-23');
const outcomeSnapshot = '2026-11-29T15:59:00Z';
export const outcomeCutoff = trendLocalTime(outcomeSnapshot);
type OutcomeRun = TimestampedRecord & { endedAt: string; outcome: '成功' | '失败'; retryOf?: string };
const outcomeRuns = datedRecords<OutcomeRun>([
  { id: 'RUN-901', timestamp: '2026-11-24T14:40:00Z', endedAt: '2026-11-24T18:30:00Z', outcome: '失败' },
  { id: 'RUN-902', timestamp: '2026-11-24T04:00:00Z', endedAt: '2026-11-24T04:23:00Z', outcome: '成功' },
  { id: 'RUN-903', timestamp: '2026-11-25T01:15:00Z', endedAt: '2026-11-25T01:43:00Z', outcome: '成功', retryOf: 'RUN-901' },
  { id: 'RUN-904', timestamp: '2026-11-25T04:00:00Z', endedAt: '2026-11-25T04:08:00Z', outcome: '失败' },
  { id: 'RUN-905', timestamp: '2026-11-25T07:05:00Z', endedAt: '2026-11-25T07:19:00Z', outcome: '成功' },
  { id: 'RUN-906', timestamp: '2026-11-27T04:00:00Z', endedAt: '2026-11-27T04:27:00Z', outcome: '成功' },
  { id: 'RUN-907', timestamp: '2026-11-28T08:20:00Z', endedAt: '2026-11-29T16:08:00Z', outcome: '失败' },
  { id: 'RUN-908', timestamp: '2026-11-28T14:12:00Z', endedAt: '2026-11-28T14:18:00Z', outcome: '失败' },
]).map(run => ({
  ...run,
  ended: trendLocalTime(run.endedAt),
  status: run.endedAt <= outcomeSnapshot ? run.outcome : '截止时未结束',
}));
const outcomeObserved = new Set([...outcomeRuns.map(run => run.local.date), outcomeWindow.start, outcomeWindow.end]);

export const outcomeBuckets = trendDays(outcomeWindow.start).map(date => {
  const runs = outcomeRuns.filter(run => run.local.date === date);
  const counts = outcomeObserved.has(date)
    ? [runs.filter(run => run.status === '成功').length, runs.filter(run => run.status === '失败').length]
    : null;
  return { date, counts, runs };
});

export const savedWeeks = [trendWeek('2026-11-16'), trendWeek('2026-11-23'), trendWeek('2026-11-30')];
const savedResults = datedRecords([
  { id: 'SAVE-22', timestamp: '2026-11-18T04:00:00Z', title: '开源工作流周报' },
  { id: 'SAVE-23', timestamp: '2026-11-20T02:20:00Z', title: '工具发布记录' },
  { id: 'SAVE-31', timestamp: '2026-11-29T16:10:00Z', title: '平台更新摘要' },
  { id: 'SAVE-31', timestamp: '2026-11-29T16:10:00Z', title: '平台更新摘要' },
  { id: 'SAVE-32', timestamp: '2026-11-30T15:50:00Z', title: '节点发布清单' },
  { id: 'SAVE-33', timestamp: '2026-11-30T16:08:00Z', title: '采集来源简报' },
  { id: 'SAVE-34', timestamp: '2026-12-03T17:45:00Z', title: '社区讨论摘要' },
  { id: 'SAVE-35', timestamp: '2026-12-05T05:00:00Z', title: '自动化实践笔记' },
  { id: 'SAVE-36', timestamp: '2026-12-05T08:00:00Z', title: '本周文档索引' },
]);
const savedObserved = new Set([...savedResults.map(result => result.local.date), '2026-11-19', '2026-12-02', '2026-12-06']);

export function savedResultBuckets(week: TrendRange) {
  return trendDays(week.start).map(date => ({
    date,
    results: savedObserved.has(date) ? savedResults.filter(result => result.local.date === date) : null,
  }));
}
