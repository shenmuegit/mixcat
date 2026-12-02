export type MetricDetailRecord = { id: string; title: string; detail?: string };

export const metricRangeIds = ['recent', 'earlier'] as const;
export type MetricRangeId = (typeof metricRangeIds)[number];

export const metricRanges = {
  recent: { label: '12 月 2 日', start: '2026-12-02T09:00:00+08:00', end: '2026-12-02T12:00:00+08:00' },
  earlier: { label: '12 月 1 日', start: '2026-12-01T09:00:00+08:00', end: '2026-12-01T12:00:00+08:00' },
};

export const summaryMetrics = [
  { id: 'questions', title: '待回答', unit: '项', icon: 'note', empty: '这个时间窗内没有待回答事项。' },
  { id: 'reviews', title: '待核对', unit: '项', icon: 'check', empty: '这个时间窗内没有待核对事项。' },
  { id: 'failures', title: '失败运行', unit: '次', icon: 'alert', empty: '这个时间窗内没有失败运行。' },
] as const;

type SummaryMetricId = (typeof summaryMetrics)[number]['id'];
const refundReview = { id: 'REV-014', title: '核对退款样本', detail: '10:20 · 退款流水核对' };

export const summarySamples: Record<MetricRangeId, Record<SummaryMetricId, readonly MetricDetailRecord[] | null>> = {
  recent: {
    questions: [],
    reviews: [refundReview, { id: 'REV-018', title: '复核账单摘要', detail: '11:32 · 月度账单复核' }, refundReview],
    failures: null,
  },
  earlier: {
    questions: [{ id: 'ASK-008', title: '确认账单导出字段', detail: '10:08 · 账单字段对照' }],
    reviews: [],
    failures: [{ id: 'RUN-061', title: '账单对照运行失败', detail: '11:16 · 样例输入缺少账单日期' }],
  },
};

type NodeSample = {
  id: string;
  name: string;
  role: string;
  model: string | null;
  status: '就绪' | '待配置' | '已移除';
  recent: { dateTime: string; label: string } | null;
  config: { effort: string; instructions: string } | null;
};

export const nodeSamples: readonly NodeSample[] = [
  {
    id: 'N-201', name: '运营巡检', role: '跨区域订阅扣费异常复核与历史退款台账一致性检查负责人',
    model: 'gpt-5.4', status: '就绪', recent: { dateTime: '2026-12-02T10:08:00+08:00', label: '12 月 2 日 10:08' },
    config: { effort: '高', instructions: '逐笔核对订阅扣费与退款台账，标记不一致的记录。' },
  },
  {
    id: 'N-202', name: '账单核对', role: '账单差异整理', model: null, status: '待配置', recent: null,
    config: { effort: '中', instructions: '整理导出账单中的金额、日期和币种差异。' },
  },
  {
    id: 'N-203', name: '旧版退款核对', role: '退款原因复核', model: 'gpt-5.2', status: '已移除',
    recent: { dateTime: '2026-11-28T18:10:00+08:00', label: '11 月 28 日 18:10' }, config: null,
  },
];

export const taskStages = [
  { id: 'queued', label: '排队', icon: 'more' },
  { id: 'running', label: '执行', icon: 'play' },
  { id: 'review', label: '待核对', icon: 'check' },
  { id: 'failed', label: '失败', icon: 'alert' },
  { id: 'other', label: '其他明确状态', icon: 'folder', hint: '包含已完成或已取消的任务。' },
  { id: 'unknown', label: '未知', icon: 'alert', hint: '任务记录没有返回可识别状态。' },
] as const;

type TaskStageId = (typeof taskStages)[number]['id'];
type TaskStatus = Exclude<TaskStageId, 'other' | 'unknown'> | 'completed' | 'cancelled' | null;
export type TaskSample = { id: string; title: string; status: TaskStatus };

export const queuedTaskId = 'TASK-104';
export const taskSamples: readonly TaskSample[] = [
  { id: queuedTaskId, title: '整理退款回归样本', status: 'queued' },
  { id: 'TASK-105', title: '执行月度账单对照', status: 'running' },
  { id: 'TASK-107', title: '确认币种差异', status: 'review' },
  { id: 'TASK-109', title: '同步分账结果', status: null },
];

export function taskStage(status: TaskStatus): TaskStageId {
  if (status === null) return 'unknown';
  if (status === 'completed' || status === 'cancelled') return 'other';
  return status;
}

export type RankingNode = { id: string; name: string; archived?: boolean };
export const rankingNodes: readonly RankingNode[] = [
  { id: 'N-102', name: '账单核对' },
  { id: 'N-101', name: '账单核对' },
  { id: 'N-103', name: '优惠券复核', archived: true },
  { id: 'N-104', name: '异常通知' },
  { id: 'N-105', name: '报表合并' },
  { id: 'N-106', name: '交易对账' },
  { id: 'N-107', name: '佣金复核' },
  { id: 'N-108', name: '渠道账单归档' },
];

export type RankingRun = {
  id: string;
  nodeId: string;
  range: MetricRangeId;
  outcome: 'failed' | 'completed';
  time: string;
};

const repeatedRun: RankingRun = { id: 'RUN-106', nodeId: 'N-101', range: 'recent', outcome: 'failed', time: '11:05' };
export const rankingRuns: readonly RankingRun[] = [
  { id: 'RUN-101', nodeId: 'N-101', range: 'recent', outcome: 'failed', time: '09:12' },
  { id: 'RUN-103', nodeId: 'N-101', range: 'recent', outcome: 'failed', time: '09:44' },
  repeatedRun,
  { id: 'RUN-108', nodeId: 'N-101', range: 'recent', outcome: 'completed', time: '11:30' },
  { id: 'RUN-202', nodeId: 'N-102', range: 'recent', outcome: 'failed', time: '09:16' },
  { id: 'RUN-205', nodeId: 'N-102', range: 'recent', outcome: 'failed', time: '10:12' },
  { id: 'RUN-208', nodeId: 'N-102', range: 'recent', outcome: 'failed', time: '11:50' },
  { id: 'RUN-210', nodeId: 'N-102', range: 'recent', outcome: 'completed', time: '11:55' },
  { id: 'RUN-301', nodeId: 'N-103', range: 'recent', outcome: 'failed', time: '09:20' },
  { id: 'RUN-307', nodeId: 'N-103', range: 'recent', outcome: 'failed', time: '10:28' },
  { id: 'RUN-402', nodeId: 'N-104', range: 'recent', outcome: 'completed', time: '09:30' },
  { id: 'RUN-501', nodeId: 'N-105', range: 'recent', outcome: 'completed', time: '09:48' },
  { id: 'RUN-602', nodeId: 'N-106', range: 'recent', outcome: 'completed', time: '10:24' },
  { id: 'RUN-703', nodeId: 'N-107', range: 'recent', outcome: 'completed', time: '10:50' },
  { id: 'RUN-802', nodeId: 'N-108', range: 'recent', outcome: 'completed', time: '11:15' },
  repeatedRun,
  { id: 'RUN-001', nodeId: 'N-104', range: 'earlier', outcome: 'completed', time: '10:10' },
];
