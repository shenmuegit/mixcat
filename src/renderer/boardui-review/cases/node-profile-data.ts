import { distinctMetricRecords } from '../metrics-data';
import { localTimeFormatter, monthEnd, shiftDay, shiftMonth } from './review-dates';

export const profileProject = '发布核对项目';
export const profileTimeZone = 'Asia/Shanghai';
export const profileYear = '2026';
const profileYearStart = `${profileYear}-01-01`;
const profileYearEnd = `${profileYear}-12-31`;
const snapshotDate = `${profileYear}-12-02`;

type NodeState = '活跃' | '已归档' | '历史不可用';
type RunReceipt = { id: string; nodeId: string; timestamp: string; name: string; tokens: number | null };
type NodeSample = {
  id: string; name: string; role: string; state: NodeState; initialDay: string;
  coverage: { start: string; end: string; gap?: string } | null;
};

export type ProfileRun = RunReceipt & { date: string; time: string; offset: string };
export type ProfileDay = { date: string; runCount: number | null; tokens: number | null; runs: ProfileRun[] };
export type ProfileCursor = { end: string; day: string };

const active = 'NODE-129-01';
const archived = 'NODE-129-02';
const nodes: NodeSample[] = [
  { id: active, name: '交付核对', role: '发布质量核对', state: '活跃', initialDay: '2026-11-30',
    coverage: { start: '2026-10-25', end: snapshotDate, gap: '2026-11-19' } },
  { id: archived, name: '交付核对', role: '旧版发布核对', state: '已归档', initialDay: '2026-10-17',
    coverage: { start: '2026-09-01', end: '2026-10-20' } },
  { id: 'NODE-129-03', name: '资料整理', role: '准备发布资料', state: '历史不可用', initialDay: '2026-11-30', coverage: null },
];

const receipts: RunReceipt[] = [
  { id: 'RUN-129-01', nodeId: active, timestamp: '2026-10-29T01:10:00Z', name: '抽查交付文件', tokens: 320 },
  { id: 'RUN-129-02', nodeId: active, timestamp: '2026-11-04T02:04:00Z', name: '核对交付清单', tokens: 1120 },
  { id: 'RUN-129-03', nodeId: active, timestamp: '2026-11-08T05:08:00Z', name: '检查发布记录', tokens: 760 },
  { id: 'RUN-129-04', nodeId: active, timestamp: '2026-11-08T07:20:00Z', name: '整理变更摘要', tokens: 267 },
  { id: 'RUN-129-05', nodeId: active, timestamp: '2026-11-12T00:40:00Z', name: '核对环境配置', tokens: 920 },
  { id: 'RUN-129-06', nodeId: active, timestamp: '2026-11-17T15:55:00Z', name: '校验归档文件', tokens: 480 },
  { id: 'RUN-129-07', nodeId: active, timestamp: '2026-11-17T16:02:00Z', name: '检查回滚清单', tokens: 400 },
  { id: 'RUN-129-07', nodeId: active, timestamp: '2026-11-17T16:02:00Z', name: '重复回执', tokens: 400 },
  { id: 'RUN-129-08', nodeId: active, timestamp: '2026-11-18T01:03:00Z', name: '核对发布负责人', tokens: 750 },
  { id: 'RUN-129-09', nodeId: active, timestamp: '2026-11-22T01:46:00Z', name: '检查交付签收', tokens: 1030 },
  { id: 'RUN-129-10', nodeId: active, timestamp: '2026-11-25T04:09:00Z', name: '检查附件完整性', tokens: null },
  { id: 'RUN-129-11', nodeId: active, timestamp: '2026-11-26T06:45:00Z', name: '核对版本号', tokens: 570 },
  { id: 'RUN-129-12', nodeId: active, timestamp: '2026-11-29T02:34:00Z', name: '核对发布文档', tokens: 1390 },
  { id: 'RUN-129-13', nodeId: active, timestamp: '2026-12-02T07:35:00Z', name: '确认发布完成', tokens: 620 },
  { id: 'ARC-129-01', nodeId: archived, timestamp: '2026-09-15T05:33:00Z', name: '核对旧版清单', tokens: 200 },
  { id: 'ARC-129-02', nodeId: archived, timestamp: '2026-10-09T00:10:00Z', name: '检查分发文件', tokens: 300 },
  { id: 'ARC-129-03', nodeId: archived, timestamp: '2026-10-09T08:15:00Z', name: '确认旧版签收', tokens: 900 },
  { id: 'ARC-129-04', nodeId: archived, timestamp: '2026-10-17T03:25:00Z', name: '归档发布证据', tokens: 345 },
];

const timestampFormatter = localTimeFormatter(profileTimeZone, 'longOffset');
const yearReceipts = distinctMetricRecords(receipts).map(run => ({ ...run, ...timestampFormatter(run.timestamp) }));
export const profileOffset = yearReceipts[0].offset.replace('GMT', 'UTC');
const daysInYear = (Date.parse(profileYearEnd) - Date.parse(profileYearStart)) / 86_400_000 + 1;
const yearDates = Array.from({ length: daysInYear }, (_, index) => shiftDay(profileYearStart, index));
export const calendarOffset = (new Date(profileYearStart).getUTCDay() + 6) % 7;

function makeProfile(node: NodeSample) {
  const windowCoverage = node.coverage;
  const runs = new Map<string, ProfileRun[]>();
  for (const run of yearReceipts) {
    if (run.nodeId !== node.id) continue;
    const daily = runs.get(run.date);
    if (daily) daily.push(run);
    else runs.set(run.date, [run]);
  }
  const calendar = yearDates.map((date): ProfileDay => {
    const runsOnDate = runs.get(date) ?? [];
    const complete = windowCoverage !== null && date >= windowCoverage.start && date <= windowCoverage.end && date !== windowCoverage.gap;
    return { date, runs: runsOnDate, runCount: complete ? runsOnDate.length : null,
      tokens: complete && runsOnDate.every(run => run.tokens !== null)
        ? runsOnDate.reduce((sum, run) => sum + (run.tokens ?? 0), 0) : null };
  });
  return { ...node, calendar, dayByDate: new Map(calendar.map(day => [day.date, day])),
    annualRunCount: windowCoverage ? [...runs.values()].reduce((sum, day) => sum + day.length, 0) : null };
}

export const nodeProfiles = nodes.map(makeProfile);
export type NodeProfile = ReturnType<typeof makeProfile>;

function periodEnd(date: string): string {
  const end = monthEnd(date);
  return date.slice(0, 7) === snapshotDate.slice(0, 7) ? snapshotDate : end;
}

export function initialProfileCursor(profile: NodeProfile): ProfileCursor {
  return { end: periodEnd(profile.initialDay), day: profile.initialDay };
}

export function profileWindowStart(end: string): string {
  return shiftDay(end, -29);
}

function outsideWindow(date: string, end: string) {
  return date < profileWindowStart(end) || date > end;
}

export function selectProfileDay(cursor: ProfileCursor, date: string): ProfileCursor {
  if (date === cursor.day) return cursor;
  if (!outsideWindow(date, cursor.end)) return { end: cursor.end, day: date };
  let end = periodEnd(date);
  if (date < profileWindowStart(end)) end = shiftDay(date, 29);
  if (date > end) end = date;
  return { end, day: date };
}

export function changeProfileMonth(cursor: ProfileCursor, direction: -1 | 1): ProfileCursor {
  const month = shiftMonth(cursor.end, direction);
  if (!month.startsWith(profileYear)) return cursor;
  const end = periodEnd(month);
  return { end, day: outsideWindow(cursor.day, end) ? end : cursor.day };
}

export function profileWindow(profile: NodeProfile, end: string): ProfileDay[] {
  return Array.from({ length: 30 }, (_, index) => {
    const date = shiftDay(profileWindowStart(end), index);
    return profile.dayByDate.get(date) ?? { date, runCount: null, tokens: null, runs: [] };
  });
}

export function countKnownRuns(days: readonly ProfileDay[]): number | null {
  if (!days.some(day => day.runCount !== null || day.runs.length)) return null;
  return days.reduce((sum, day) => sum + day.runs.length, 0);
}
