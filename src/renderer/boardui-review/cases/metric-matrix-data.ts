import { distinctMetricRecords } from '../metrics-data';
import { localTimeFormatter, shiftDay } from './review-dates';

export const matrixTimeZone = 'America/New_York';
const localTime = localTimeFormatter(matrixTimeZone);

export type TimedRun = { id: string; timestamp: string };
export type LocalMetricRun<T extends TimedRun = TimedRun> = T & ReturnType<typeof localTime>;

function localRuns<T extends TimedRun>(runs: readonly T[]): LocalMetricRun<T>[] {
  return distinctMetricRecords(runs).map(run => ({ ...run, ...localTime(run.timestamp) }))
    .sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp) || left.id.localeCompare(right.id));
}

export const annualTriggers = ['定时', '手动', '补跑'] as const;
export type AnnualTrigger = (typeof annualTriggers)[number];
type AnnualRun = TimedRun & { trigger: AnnualTrigger; name: string };
const beforeMidnight: AnnualRun = {
  id: 'annual-2359', timestamp: '2026-03-08T04:59:00Z', trigger: '定时', name: '竞品动态',
};
const annualRuns = localRuns<AnnualRun>([
  beforeMidnight, beforeMidnight,
  { id: 'annual-0001', timestamp: '2026-03-08T05:01:00Z', trigger: '手动', name: '行业简报' },
  ...['2025-01-06', '2026-01-05'].flatMap((start, yearIndex) =>
    Array.from({ length: yearIndex ? 46 : 49 }, (_, week) => {
      const count = (week * 7 + week % 5) % 5;
      const date = shiftDay(start, week * 7 + week % 3);
      return Array.from({ length: count }, (_, index) => ({
        id: `annual-${date}-${index + 1}`,
        timestamp: `${date}T${String(14 + index).padStart(2, '0')}:10:00Z`,
        trigger: annualTriggers[(week + index) % annualTriggers.length],
        name: ['行业简报', '竞品动态', '发布日志', '周度回顾'][index],
      }));
    }).flat()),
]);

export type AnnualDay = {
  date: string;
  count: number | null;
  runs: LocalMetricRun<AnnualRun>[];
};

export function annualRunWeeks(year: string, trigger: AnnualTrigger | '全部') {
  const first = `${year}-01-01`;
  const last = `${year}-12-31`;
  const monday = shiftDay(first, -((new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7));
  const knownThrough = year === '2026' ? '2026-12-02' : last;
  const runsByDay = new Map<string, LocalMetricRun<AnnualRun>[]>();
  for (const run of annualRuns) {
    if (!run.date.startsWith(year) || (trigger !== '全部' && run.trigger !== trigger)) continue;
    const dayRuns = runsByDay.get(run.date) ?? [];
    dayRuns.push(run);
    runsByDay.set(run.date, dayRuns);
  }
  return Array.from({ length: 53 }, (_, week) => Array.from({ length: 7 }, (_, weekday): AnnualDay | null => {
    const date = shiftDay(monday, week * 7 + weekday);
    if (date < first || date > last) return null;
    if (date > knownThrough || date === '2026-03-09') return { date, runs: [], count: null };
    const runs = runsByDay.get(date) ?? [];
    return { date, runs, count: runs.length };
  }));
}

type RatedStatus = '已完成' | '运行失败' | '已取消';
type RatedRun = TimedRun & { durationSeconds: number | null; status: RatedStatus };
const ratedRuns = localRuns<RatedRun>([
  { id: 'combo-00', timestamp: '2026-04-02T14:00:00Z', durationSeconds: null, status: '已完成' },
  { id: 'combo-01', timestamp: '2026-04-06T14:00:00Z', durationSeconds: 60, status: '已完成' },
  { id: 'combo-02', timestamp: '2026-04-07T14:00:00Z', durationSeconds: 120, status: '已完成' },
  { id: 'combo-03', timestamp: '2026-04-08T14:00:00Z', durationSeconds: null, status: '已完成' },
  { id: 'combo-04', timestamp: '2026-04-10T14:00:00Z', durationSeconds: 300, status: '运行失败' },
  { id: 'combo-05', timestamp: '2026-04-13T14:00:00Z', durationSeconds: 60, status: '已完成' },
  { id: 'combo-06', timestamp: '2026-04-14T14:00:00Z', durationSeconds: 480, status: '已完成' },
  { id: 'combo-07', timestamp: '2026-04-15T14:00:00Z', durationSeconds: 900, status: '已完成' },
  { id: 'combo-08', timestamp: '2026-04-18T14:00:00Z', durationSeconds: null, status: '已取消' },
]);

export function completedDuration(run: RatedRun) {
  return run.status === '已完成' && run.durationSeconds !== null
    && Number.isFinite(run.durationSeconds) && run.durationSeconds >= 0 ? run.durationSeconds : null;
}

export function averagedMinutes(seconds: readonly number[]) {
  return seconds.length ? seconds.reduce((total, duration) => total + duration, 0) / seconds.length / 60 : null;
}

export function weeklyDurationBuckets(weeks: number) {
  const first = shiftDay('2026-04-13', -(weeks - 1) * 7);
  return Array.from({ length: weeks }, (_, index) => {
    const start = shiftDay(first, index * 7);
    const end = shiftDay(start, 6);
    const runs = ratedRuns.filter(run => run.date >= start && run.date <= end);
    const seconds = runs.map(completedDuration).filter(duration => duration !== null);
    return { start, end, runs, seconds, count: runs.length, minutes: averagedMinutes(seconds) };
  });
}

export type DurationWeek = ReturnType<typeof weeklyDurationBuckets>[number];

type ScatterRun = TimedRun & { model: '构建模型' | '轻量模型'; tokens: number | null; seconds: number };
export const scatterRuns = localRuns<ScatterRun>([
  { id: 'scatter-beta', timestamp: '2026-11-24T16:00:00Z', model: '轻量模型', tokens: 12000, seconds: 6 },
  { id: 'scatter-zero', timestamp: '2026-11-23T16:00:00Z', model: '构建模型', tokens: 0, seconds: 0 },
  { id: 'scatter-alpha', timestamp: '2026-11-24T16:00:00Z', model: '构建模型', tokens: 12000, seconds: 6 },
  { id: 'scatter-extreme', timestamp: '2026-11-26T15:24:00Z', model: '构建模型', tokens: 120000, seconds: 96 },
  { id: 'scatter-missing', timestamp: '2026-11-28T15:24:00Z', model: '轻量模型', tokens: null, seconds: 18 },
  { id: 'scatter-prev-a', timestamp: '2026-11-17T17:35:00Z', model: '轻量模型', tokens: 23000, seconds: 18 },
  { id: 'scatter-prev-b', timestamp: '2026-11-20T20:40:00Z', model: '构建模型', tokens: 71000, seconds: 34 },
]);

export const scatterRanges = [
  { start: '2026-11-23', end: '2026-11-29', label: '11 月 23–29 日' },
  { start: '2026-11-16', end: '2026-11-22', label: '11 月 16–22 日' },
] as const;

export type ScatterPoint = (typeof scatterRuns)[number];

export const hourlyNodes = [{ id: 'node-17', name: '采集整理' }, { id: 'node-42', name: '采集整理' }] as const;
export const hourlyDates = ['2026-11-01', '2026-11-02'] as const;
type HourlyRun = TimedRun & { nodeId: (typeof hourlyNodes)[number]['id'] };

const hourlyRuns = localRuns<HourlyRun>([
  ...hourlyNodes.flatMap(({ id: nodeId }, index) => {
    const prefix = `hourly-${nodeId.slice(-2)}-`;
    const run = (suffix: string, timestamp: string) => ({ id: prefix + suffix, timestamp, nodeId });
    return [
      run('a', '2026-11-01T05:12:00Z'),
      run('b', '2026-11-01T05:52:00Z'),
      run('c', '2026-11-01T06:12:00Z'),
      run('c', '2026-11-01T06:12:00Z'),
      run('d', '2026-11-01T12:30:00Z'),
      run('e', '2026-11-01T22:32:00Z'),
      run('f', '2026-11-02T17:45:00Z'),
      ...(index ? [run('g', '2026-11-01T22:38:00Z')] : [run('previous', '2026-11-01T03:59:00Z')]),
    ];
  }),
]);
export const hourlyIntervals = Array.from({ length: 12 }, (_, index) => {
  const first = String(index * 2).padStart(2, '0');
  const last = String(index * 2 + 2).padStart(2, '0');
  return { start: `${first}:00`, end: `${last}:00` };
});

export const repeatedHourSegments = [
  { label: '00:00–02:00 GMT-4', offset: 'GMT-4' },
  { label: '01:00–02:00 GMT-5', offset: 'GMT-5' },
] as const;

export function hourlyRunMatrix(date: string) {
  return hourlyNodes.map(node => hourlyIntervals.map((interval, column) => {
    const runs = hourlyRuns.filter(run => run.nodeId === node.id && run.date === date
      && run.time >= interval.start && run.time < interval.end);
    return {
      node, interval, runs,
      count: column === 2 || (date === '2026-11-02' && column === 10) ? null : runs.length,
      segments: date === '2026-11-01' && column === 0 ? repeatedHourSegments.map(segment => {
        const records = runs.filter(run => run.offset === segment.offset);
        return { label: segment.label, records };
      }) : [],
    };
  }));
}
export type HourlyCell = ReturnType<typeof hourlyRunMatrix>[number][number];
