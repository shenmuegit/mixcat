import { distinctMetricRecords } from '../metrics-data';

export const flowTimeZone = 'Asia/Shanghai';
export const funnelStages = ['已受理', '已分派', '已交付'] as const;
type FunnelStage = (typeof funnelStages)[number];

type StageEvent = {
  id: string;
  objectId: string;
  stage: FunnelStage;
  timestamp: string;
};

function stageBatch(counts: readonly [number, number, number], day: number): StageEvent[] {
  return funnelStages.flatMap((stage, stageIndex) => Array.from({ length: counts[stageIndex] }, (_, index) => {
    const number = String(index + 1).padStart(2, '0');
    return {
      id: 'ST-' + number + '-' + (stageIndex + 1),
      objectId: 'IN-' + number,
      stage,
      timestamp: '2026-11-' + (day + stageIndex) + 'T10:' + number + ':00+08:00',
    };
  }));
}

const normalEvents = stageBatch([10, 6, 3], 23);
const normalRange = '2026-11-23 至 2026-11-29';

export const funnelCohorts = [
  { id: 'normal', title: '标准批次', range: normalRange, events: [...normalEvents, normalEvents[10]] },
  { id: 'zero', title: '零流转批次', range: '2026-11-16 至 2026-11-22', events: stageBatch([4, 0, 0], 16) },
  { id: 'return', title: '含回流批次', range: normalRange, events: [...normalEvents,
    { id: 'ST-02-R', objectId: 'IN-02', stage: '已受理', timestamp: '2026-11-26T10:30:00+08:00' } as const] },
] as const;
type FunnelCohort = (typeof funnelCohorts)[number];

export function percentage(count: number, total: number) {
  return total === 0 ? null : count / total;
}

const formatPercent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });

export function ratioLabel(ratio: number | null) {
  return ratio === null ? '不适用' : formatPercent.format(ratio);
}

export function funnelMetrics(cohort: FunnelCohort) {
  const events = distinctMetricRecords(cohort.events).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const histories = new Map<string, StageEvent[]>();
  for (const event of events) {
    const history = histories.get(event.objectId);
    if (history) history.push(event);
    else histories.set(event.objectId, [event]);
  }
  const objects = [...histories].map(([id, records]) => ({ id, records }));
  const hasReturn = objects.some(({ records }) => records.some((event, index) =>
    index > 0 && funnelStages.indexOf(event.stage) < funnelStages.indexOf(records[index - 1].stage)));
  const stages = funnelStages.map(stage => objects.filter(({ records }) => records.some(event => event.stage === stage)));
  return { hasReturn, stages: funnelStages.map((name, index) => {
    const count = stages[index].length;
    const first = stages[0].length;
    const previous = index > 0 ? stages[index - 1].length : null;
    return {
      name, count, first, previous, objects: stages[index],
      share: hasReturn ? null : percentage(count, first),
      conversion: hasReturn || previous === null ? null : percentage(count, previous),
    };
  }) };
}
export type FunnelStageMetric = ReturnType<typeof funnelMetrics>['stages'][number];

export const handoffNodes = [
  { id: 'A', name: '策划编辑', archived: true },
  { id: 'B', name: '内容撰写', archived: false },
  { id: 'C', name: '事实核查', archived: false },
] as const;
export type HandoffNode = (typeof handoffNodes)[number];

export const handoffScopes = [
  { id: 'week', label: '近 7 日', start: '2026-11-23', end: '2026-11-29' },
  { id: 'day', label: '近 1 日', start: '2026-11-29', end: '2026-11-29' },
] as const;

export type HandoffRecord = {
  id: string;
  from: HandoffNode['id'];
  to: HandoffNode['id'];
  timestamp: string;
  summary: string;
};

const handoffRecordOne: HandoffRecord = {
  id: 'FLOW-01', from: 'A', to: 'B', timestamp: '2026-11-25T09:30:00+08:00', summary: '下发专题素材和撰写要求。',
};
const handoffRecordTwo: HandoffRecord = {
  id: 'FLOW-02', from: 'A', to: 'B', timestamp: '2026-11-27T14:15:00+08:00', summary: '交付引用核对清单。',
};
const handoffHistory: readonly HandoffRecord[] = [
  { id: 'FLOW-00', from: 'A', to: 'C', timestamp: '2026-11-22T18:00:00+08:00', summary: '核对旧批次素材。' },
  handoffRecordOne, handoffRecordTwo, handoffRecordTwo,
  { id: 'FLOW-03', from: 'B', to: 'A', timestamp: '2026-11-29T10:45:00+08:00', summary: '提交修订稿及待决定的引用。' },
];

export type HandoffDirection = {
  id: string; from: HandoffNode; to: HandoffNode; records: HandoffRecord[];
};

export function handoffMetrics(scope: (typeof handoffScopes)[number]) {
  const records = distinctMetricRecords(handoffHistory).filter(record => {
    const day = record.timestamp.slice(0, 10);
    return day >= scope.start && day <= scope.end;
  });
  const directions = new Map<string, HandoffDirection>();
  for (const record of records) {
    const id = record.from + '-' + record.to;
    const direction = directions.get(id);
    if (direction) direction.records.push(record);
    else directions.set(id, {
      id, from: handoffNodes.find(node => node.id === record.from)!, to: handoffNodes.find(node => node.id === record.to)!,
      records: [record],
    });
  }
  return { total: records.length, directions: [...directions.values()] };
}

export const recordTime = (timestamp: string) => timestamp.slice(0, 16).replace('T', ' ');
