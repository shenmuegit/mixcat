import type { IssueType } from '../../../shared/project-items';
import { distinctMetricRecords } from '../metrics-data';
import { localTimeFormatter, shiftDay } from './review-dates';

export const collectionNames = { materials: '素材更新', releases: '版本公告', research: '行业资料' } as const;
export type CollectionId = keyof typeof collectionNames;
export type ReportDays = 7 | 30;
export type CollectionRun = {
  id: string;
  collection: CollectionId;
  timestamp: string;
  saved: readonly string[];
  failure?: string;
};

const overnightRun: CollectionRun = {
  id: 'RUN-124-06', collection: 'materials', timestamp: '2026-11-25T16:05:00Z', saved: ['RES-124-05', 'RES-124-06'],
};
const capturedRuns: readonly CollectionRun[] = [
  { id: 'RUN-124-01', collection: 'materials', timestamp: '2026-11-06T09:10:00+08:00', saved: ['RES-124-01'] },
  { id: 'RUN-124-02', collection: 'releases', timestamp: '2026-11-11T11:20:00+08:00', saved: [], failure: '版本页在本次采集窗口内不可读取。' },
  { id: 'RUN-124-03', collection: 'research', timestamp: '2026-11-15T08:30:00+08:00', saved: ['RES-124-02'] },
  { id: 'RUN-124-04', collection: 'materials', timestamp: '2026-11-22T14:40:00+08:00', saved: ['RES-124-03'] },
  { id: 'RUN-124-05', collection: 'releases', timestamp: '2026-11-25T21:45:00+08:00', saved: ['RES-124-04'] },
  overnightRun,
  { id: 'RUN-124-07', collection: 'research', timestamp: '2026-11-27T16:30:00+08:00', saved: ['RES-124-07'] },
  { id: 'RUN-124-08', collection: 'materials', timestamp: '2026-11-28T09:20:00+08:00', saved: [], failure: '两条素材来源均未返回可核对的正文。' },
  { id: 'RUN-124-09', collection: 'releases', timestamp: '2026-11-28T14:05:00+08:00', saved: ['RES-124-08'] },
  overnightRun,
  { id: 'RUN-124-10', collection: 'materials', timestamp: '2026-11-30T23:45:00+08:00', saved: ['RES-124-06', 'RES-124-09'] },
  { id: 'RUN-124-11', collection: 'materials', timestamp: '2026-12-01T10:18:00+08:00', saved: ['RES-124-10'] },
  { id: 'RUN-124-12', collection: 'materials', timestamp: '2026-12-02T09:05:00+08:00', saved: [], failure: '来源目录未在规定时间内返回。' },
];

export const reportTimeZone = 'Asia/Shanghai';
const reportEnd = '2026-12-02';
export const reportLocalTime = localTimeFormatter(reportTimeZone);
const reportRuns = distinctMetricRecords(capturedRuns).map(run => ({ ...run, local: reportLocalTime(run.timestamp) }));

export function collectionReport(days: ReportDays, collection: CollectionId | '') {
  const start = shiftDay(reportEnd, 1 - days);
  const rows = reportRuns.filter(run =>
    run.local.date >= start && run.local.date <= reportEnd && (!collection || run.collection === collection));
  const bucketSize = days === 7 ? 1 : 6;
  const points = Array.from({ length: days / bucketSize }, (_, index) => {
    const bucketStart = shiftDay(start, index * bucketSize);
    const end = shiftDay(bucketStart, bucketSize - 1);
    return {
      start: bucketStart,
      end,
      count: rows.filter(run => run.local.date >= bucketStart && run.local.date <= end).length,
    };
  });
  return {
    start, end: reportEnd, rows, points,
    sources: (Object.keys(collectionNames) as CollectionId[]).map(id => ({
      id, count: rows.filter(run => run.collection === id).length,
    })).filter(source => !collection || source.id === collection),
    saved: new Set(rows.flatMap(run => run.saved)).size,
    failed: rows.filter(run => run.failure).length,
  };
}

export const workProjects = { release: '发布检查', gallery: '素材工作台' } as const;
export type WorkProject = keyof typeof workProjects;
export type WorkState = '待处理' | '进行中' | '阻塞' | '已完成';

export type DenseIssue = {
  id: string;
  project: WorkProject;
  title: string;
  state: WorkState;
  updated: string;
  owner: string;
  type: IssueType;
  description: string;
};

export const denseIssues: readonly DenseIssue[] = [
  { id: 'I-125-108', project: 'release', title: '核对文件签名与安装包清单', state: '阻塞', updated: '2026-12-02T11:20:00+08:00', owner: '发布协调', type: 'task', description: '等待签名后的安装包回执。取得回执后逐个比对清单中的哈希。' },
  { id: 'I-125-211', project: 'gallery', title: '清点活动封面的可用来源', state: '进行中', updated: '2026-12-01T14:10:00+08:00', owner: '素材协调', type: 'task', description: '检查已保存图像的来源和许可范围。' },
  { id: 'I-125-103', project: 'release', title: '补充安装失败后的恢复说明与下载入口', state: '阻塞', updated: '2026-11-28T13:40:00+08:00', owner: '文档整理', type: 'enhancement', description: '待正式包号确认后更新恢复说明里的下载入口。' },
  { id: 'I-125-102', project: 'release', title: '检查版本公告中的功能编号', state: '已完成', updated: '2026-12-01T09:30:00+08:00', owner: '内容核对', type: 'task', description: '逐项比对公告与发布检查记录。' },
  { id: 'I-125-206', project: 'gallery', title: '修正文档中的缩略图链接', state: '阻塞', updated: '2026-11-29T16:25:00+08:00', owner: '素材协调', type: 'bug', description: '依赖更新后的素材目录。' },
  { id: 'I-125-105', project: 'release', title: '登记窄窗下的运行记录截图', state: '进行中', updated: '2026-12-02T10:50:00+08:00', owner: '运行验收', type: 'task', description: '核对窄窗和 125% 缩放下的文件与动作按钮。' },
  { id: 'I-125-101', project: 'release', title: '更新首次启动检查表', state: '待处理', updated: '2026-11-28T11:00:00+08:00', owner: '发布协调', type: 'task', description: '把本轮覆盖的三个启动路径列入检查表。' },
  { id: 'I-125-205', project: 'gallery', title: '保留历史成果的来源记录', state: '待处理', updated: '2026-11-27T15:30:00+08:00', owner: '文档整理', type: 'task', description: '按原记录保留图像 ID 与采集日期。' },
  { id: 'I-125-107', project: 'release', title: '确认帮助文档的正式地址', state: '已完成', updated: '2026-12-01T17:05:00+08:00', owner: '文档整理', type: 'task', description: '重新打开独立帮助页核对首项标题。' },
  { id: 'I-125-209', project: 'gallery', title: '调整不同宽度下的交付图排布', state: '进行中', updated: '2026-11-30T10:00:00+08:00', owner: '素材确认', type: 'enhancement', description: '比对宽窗并排与窄窗顺序。' },
  { id: 'I-125-104', project: 'release', title: '记录两个主题下的文字对比', state: '已完成', updated: '2026-11-26T12:10:00+08:00', owner: '运行验收', type: 'task', description: '核对活动与辅助文字的正确色阶。' },
  { id: 'I-125-106', project: 'release', title: '校对测试项目的父级路径', state: '待处理', updated: '2026-11-29T08:50:00+08:00', owner: '内容核对', type: 'bug', description: '筛选后依旧显示每条 Issue 原来的父级归属。' },
  { id: 'I-125-204', project: 'gallery', title: '归档上周已签收的图像', state: '已完成', updated: '2026-11-30T16:15:00+08:00', owner: '素材确认', type: 'task', description: '把本周用到的引用标记在原始记录。' },
  { id: 'I-125-200', project: 'gallery', title: '核对横版草图的交付范围', state: '已完成', updated: '2026-11-26T14:35:00+08:00', owner: '素材协调', type: 'task', description: '结合用户确认记录保留两种尺寸。' },
];
