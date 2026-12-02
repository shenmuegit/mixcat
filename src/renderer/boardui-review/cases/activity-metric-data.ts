import { distinctMetricRecords } from '../metrics-data';
import { calendarWeeks, localTimeFormatter } from './review-dates';

const checks = [
  {
    id: 'files', label: '交付文件', weight: 50,
    items: ['范围说明', '运行记录', '验证结果', '交付清单', '截图索引'],
    passed: 4,
  },
  {
    id: 'format', label: '格式校验', weight: 30,
    items: ['文件编码', '日期格式', '标题层级'],
    passed: 3,
  },
  {
    id: 'review', label: '复核清单', weight: 20,
    items: ['输入来源', '输出边界', '失败回执', '样例记录'],
    passed: 2,
  },
] as const;

export const scoreChecks = checks.map(check => ({
  id: check.id, label: check.label, weight: check.weight,
  records: check.items.map((label, index) => ({
    id: `CHECK-${check.id.toUpperCase()}-${index + 1}`,
    label,
    passed: index < check.passed,
  })),
}));

export function checkBreakdown(missing: string) {
  let weightBefore = 0;
  return scoreChecks.map(check => {
    const start = weightBefore;
    weightBefore += check.weight;
    const records = check.id === missing ? null : check.records;
    const passed = records?.filter(item => item.passed).length ?? null;
    const points = records && passed !== null ? passed / records.length * check.weight : null;
    return { ...check, records, passed, points, start };
  });
}

export const activityTimeZone = 'Asia/Shanghai';
const localTime = localTimeFormatter(activityTimeZone);
export const activityMonths = ['2026-11-01', '2026-12-01'] as const;
export const initialActivityDate = '2026-11-30';
export const linkedActivitySelection = { targetDate: initialActivityDate };
const dailyCounts: Record<string, number | null> = {
  '2026-11-28': 0,
  '2026-11-30': 6,
  '2026-12-01': 6,
  '2026-12-02': null,
};
const ordinaryCounts = [2, 3, 1, 4, 2, 5, 3];

function activityDay(date: string) {
  const dayOfMonth = Number(date.slice(8));
  const sampleCount = date in dailyCounts ? dailyCounts[date] : ordinaryCounts[(dayOfMonth - 1) % ordinaryCounts.length];
  const runs = sampleCount === null ? null : Array.from({ length: sampleCount }, (_, index) => {
    const timestamp = `${date}T${index ? `0${index + 1}:15` : '00:05'}:00+08:00`;
    return { id: `RUN-${date.slice(5).replace('-', '')}-${index + 1}`, timestamp, ...localTime(timestamp) };
  });
  if (date === initialActivityDate && runs?.[0]) runs.push(runs[0]);
  const records = runs ? distinctMetricRecords(runs.filter(run => run.date === date)) : null;
  return { date, records, count: records?.length ?? null, goal: date === '2026-12-03' ? null : 8 };
}

export const activityCalendarMonths = activityMonths.map(month => ({
  month,
  weeks: calendarWeeks(month).map(week => week.map(date => date === null ? null : activityDay(date))),
}));
const activityDays = activityCalendarMonths.flatMap(({ weeks }) => weeks.flat().filter(day => day !== null));
export type ActivityDay = (typeof activityDays)[number];
export const activityByDate = new Map(activityDays.map(day => [day.date, day]));
const mostRuns = Math.max(...activityDays.map(day => day.count ?? 0));
export const peakActivityDates = new Set(activityDays.filter(day => day.count === mostRuns).map(day => day.date));

const dailyGoalSamples = {
  '2026-11-28': { reviews: 0, reviewLimit: 8, deliveries: 1 },
  '2026-11-29': { reviews: 8, reviewLimit: 8, deliveries: 2 },
  '2026-11-30': { reviews: 10, reviewLimit: 8, deliveries: 3 },
  '2026-12-01': { reviews: 5, reviewLimit: null, deliveries: 2 },
};
export const goalSampleDates = Object.keys(dailyGoalSamples);

export function activityGoals(day: ActivityDay) {
  const sample = dailyGoalSamples[day.date as keyof typeof dailyGoalSamples] ?? { reviews: 4, reviewLimit: 8, deliveries: 2 };
  const dateId = day.date.replaceAll('-', '');
  return [
    {
      id: 'reviews', label: '人工核对', unit: '次', limit: sample.reviewLimit,
      observation: { id: `REVIEW-DAY-${dateId}`, label: '项目核对日汇总', count: sample.reviews },
    },
    {
      id: 'runs', label: '采集运行', unit: '次', limit: day.goal,
      observation: { id: `RUN-DAY-${dateId}`, label: '采集运行日汇总', count: day.count },
    },
    {
      id: 'files', label: '交付文件', unit: '件', limit: 4,
      observation: { id: `DELIVERY-DAY-${dateId}`, label: '文件交付日汇总', count: sample.deliveries },
    },
  ].map(({ limit, ...metric }) => ({
    ...metric,
    target: limit === null ? null : { id: `GOAL-${metric.id.toUpperCase()}-${dateId}`, count: limit },
    percentage: metric.observation.count === null || limit === null ? null : metric.observation.count / limit * 100,
  }));
}

export function activityDateLabel(date: string, showYear = false) {
  const prefix = showYear ? `${date.slice(0, 4)} 年 ` : '';
  return `${prefix}${Number(date.slice(5, 7))} 月 ${Number(date.slice(8))} 日`;
}
