import type { IssueType, ItemStatus } from '../../../shared/project-items';

export const issueBoardStatuses = ['todo', 'doing', 'blocked', 'done', 'canceled', 'closed'] as const satisfies readonly ItemStatus[];
export type IssueBoardStatus = typeof issueBoardStatuses[number];
export type IssueBoardSort = 'position' | 'updated' | 'number';

export const issueBoardLabels: Record<IssueBoardStatus, string> = {
  todo: '待处理', doing: '进行中', blocked: '阻塞', done: '已完成', canceled: '已取消', closed: '历史已关闭',
};

export const issueBoardTypeLabels: Record<IssueType, string> = {
  task: '普通任务', bug: '缺陷', requirement: '需求', enhancement: '功能改进',
};

export interface BoardIssue {
  id: string;
  number: string;
  title: string;
  parentId: string | null;
  position: number;
  type: IssueType;
  status: IssueBoardStatus;
  updatedAt: string;
  revision: number;
  description?: string;
  reason?: string;
}

type FixtureRow = readonly [number: string, title: string, status: IssueBoardStatus, type: IssueType, parent?: string, description?: string];
const rows: readonly FixtureRow[] = [
  ['I-101', '整理桌面发布清单', 'todo', 'task', undefined, '汇总本次桌面发布的安装、升级和运行记录验收，完成后将检查结果写入发布说明。'],
  ['I-102', '补齐签名与安装说明', 'todo', 'task', 'I-101'],
  ['I-104', '检查重新打开后的选中节点', 'todo', 'bug', 'I-101'],
  ['I-113', '核对运行记录的文件路径', 'todo', 'task', 'I-101'],
  ['I-114', '写明包下载的校验方式', 'todo', 'enhancement', 'I-101'],
  ['I-110', '检查窄窗下的表头', 'todo', 'bug'],
  ['I-111', '补写分支合并说明', 'todo', 'task'],
  ['I-112', '记录已知的更新限制', 'todo', 'task'],
  ['I-201', '验证桌面快捷键', 'doing', 'task', 'I-101'],
  ['I-202', '核对正式构建编号', 'doing', 'task', 'I-101'],
  ['I-203', '对照升级前后的项目列表', 'doing', 'task', 'I-101'],
  ['I-204', '整理验收截图的文件名', 'doing', 'task'],
  ['I-205', '清点三个主题的读数', 'doing', 'task'],
  ['I-206', '核对节点会话返回位置', 'doing', 'bug'],
  ['I-207', '校对发布归档索引', 'doing', 'enhancement', 'I-101', '更新归档索引中的构建编号和来源，确认记录与发布清单一致。'],
  ['I-208', '检查配置错误的返回入口', 'doing', 'bug'],
  ['I-301', '等待安装器签名回执', 'blocked', 'task', 'I-101'],
  ['I-302', '确认升级所需磁盘容量', 'blocked', 'task', 'I-101'],
  ['I-303', '核对隔离运行的依赖包', 'blocked', 'task'],
  ['I-304', '等待跨版本兼容性核验', 'blocked', 'requirement'],
  ['I-305', '排查升级后的工作流定位', 'blocked', 'bug'],
  ['I-306', '复核待交付的分发目录', 'blocked', 'task'],
  ['I-307', '等待内测设备恢复在线', 'blocked', 'task'],
  ['I-308', '确认窗口缩放的基线', 'blocked', 'task'],
  ['I-401', '验证安装后首次启动', 'done', 'task'],
  ['I-402', '校验已归档的运行结果', 'done', 'task', 'I-401'],
  ['I-501', '评估额外的通知入口', 'canceled', 'requirement'],
  ['I-601', '关闭上期发布跟踪', 'closed', 'task', undefined, '保留旧版记录及其工作项。需要继续工作时，先明确重开上期跟踪。'],
  ['T-014', '复核上期的安装校验单', 'closed', 'task', 'I-601', '已有的历史任务沿用原 T- 编号。'],
];

export const reviewIssues: readonly BoardIssue[] = rows.map(([number, title, status, type, parentId, description], position) => ({
  id: number, number, title, type, status, parentId: parentId ?? null, position,
  updatedAt: `2026-12-02T${position % 2 === 0 ? '10' : '09'}:${String(position * 2).padStart(2, '0')}:00+08:00`,
  revision: 1,
  description,
  reason: status === 'done' ? '发布验证已记录。' : status === 'canceled' ? '与现有通知入口合并。' : status === 'closed' ? '按原发布周期关闭。' : undefined,
}));

export function issueBoardAncestors(issue: BoardIssue, issues: readonly BoardIssue[]) {
  const parents: BoardIssue[] = [];
  let parentId = issue.parentId;
  while (parentId) {
    const parent = issues.find(candidate => candidate.id === parentId);
    if (!parent) break;
    parents.unshift(parent);
    parentId = parent.parentId;
  }
  return parents;
}

export function issueBoardComparator(sort: IssueBoardSort) {
  return (a: BoardIssue, b: BoardIssue) => {
    if (sort === 'updated') return b.updatedAt.localeCompare(a.updatedAt) || a.position - b.position;
    if (sort === 'number') return a.number.localeCompare(b.number, 'en', { numeric: true });
    return a.position - b.position;
  };
}

export function issueBoardTree(issues: readonly BoardIssue[], filter: IssueBoardStatus | '', sort: IssueBoardSort) {
  const matched = filter ? issues.filter(issue => issue.status === filter) : issues;
  const included = new Set(matched.flatMap(issue => [...issueBoardAncestors(issue, issues), issue].map(item => item.id)));
  const output: { issue: BoardIssue; depth: number; context: boolean }[] = [];
  const compare = issueBoardComparator(sort);
  function branch(parentId: string | null, depth: number) {
    for (const issue of issues.filter(item => item.parentId === parentId && included.has(item.id)).sort(compare)) {
      output.push({ issue, depth, context: !!filter && issue.status !== filter });
      branch(issue.id, depth + 1);
    }
  }
  branch(null, 0);
  return output;
}

function ended(status: IssueBoardStatus) {
  return status === 'done' || status === 'canceled' || status === 'closed';
}

export function issueMoveNeedsReason(issue: BoardIssue, destination: IssueBoardStatus) {
  return ended(destination) || ended(issue.status);
}

export function issueMoveBlock(issue: BoardIssue, destination: IssueBoardStatus, issues: readonly BoardIssue[]) {
  if (destination === 'closed') return { message: '历史已关闭仅用于保留旧记录，不能作为迁移目标。' };
  if (destination === issue.status) return { message: '请选择一个不同状态。' };
  if (ended(destination) && issues.some(item => !ended(item.status) && issueBoardAncestors(item, issues).some(parent => parent.id === issue.id))) {
    return { message: '父 Issue 还有未结束的子项。请先处理子项，再完成或取消父 Issue。' };
  }
  if (!ended(destination)) {
    const ancestor = issueBoardAncestors(issue, issues).find(parent => ended(parent.status));
    if (ancestor) return {
      message: `请先重开祖先 ${ancestor.number}「${ancestor.title}」，再重开当前 Issue。`,
      ancestor,
    };
  }
}

export type IssueMove = { issueId: string; expectedRevision: number; destination: IssueBoardStatus; reason: string };

export function applyIssueBoardMove(issues: readonly BoardIssue[], request: IssueMove) {
  const issue = issues.find(item => item.id === request.issueId);
  if (!issue) return { issues, success: false as const, message: '找不到该 Issue，请返回看板。' };
  if (issue.revision !== request.expectedRevision) return {
    issues, success: false as const,
    message: `${issue.number} 的版本已更新。保留「${issueBoardLabels[issue.status]}」。请打开当前版本后重试。`,
  };
  const block = issueMoveBlock(issue, request.destination, issues);
  if (block) return { issues, success: false as const, message: block.message };
  const reason = request.reason.trim();
  if (issueMoveNeedsReason(issue, request.destination) && !reason) {
    return { issues, success: false as const, message: '请填写本次处理说明。' };
  }
  return {
    issues: issues.map(item => item.id === issue.id ? {
      ...item, status: request.destination, revision: item.revision + 1,
      updatedAt: '2026-12-02T11:08:00+08:00', reason: reason || undefined,
    } : item),
    success: true as const, message: `${issue.number} 已移到「${issueBoardLabels[request.destination]}」。`,
  };
}
