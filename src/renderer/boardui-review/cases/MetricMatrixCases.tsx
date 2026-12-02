import type { ReviewCase } from '../types';
import { AnnualRunCalendar, HourlyRunHeatmap } from './RunHeatmapCases';
import { RunInputScatter, WeeklyRunCombo } from './RunMeasurementCases';

export const metricMatrixCases: ReviewCase[] = [
  { entryId: 102, caseId: 'contributions-card', title: '年度采集运行日历',
    render: context => <AnnualRunCalendar reducedMotion={context.reducedMotion} /> },
  { entryId: 110, caseId: 'combo-chart-card', title: '次数和时长双轴',
    render: context => <WeeklyRunCombo reducedMotion={context.reducedMotion} /> },
  { entryId: 111, caseId: 'scatter-chart-card', title: '运行输入量诊断散点',
    render: context => <RunInputScatter reducedMotion={context.reducedMotion} /> },
  { entryId: 112, caseId: 'heatmap-chart-card', title: '节点×小时运行热图',
    render: context => <HourlyRunHeatmap reducedMotion={context.reducedMotion} /> },
];
