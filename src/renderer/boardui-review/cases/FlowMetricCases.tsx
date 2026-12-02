import type { ReviewCase } from '../types';
import { FlowFunnelCase } from './FlowFunnelCase';
import { FlowHandoffCase } from './FlowHandoffCase';
import './flow-metric-cases.css';

export const flowMetricCases: ReviewCase[] = [
  {
    entryId: 105, caseId: 'funnel-chart-card', title: '一次性流转漏斗',
    render: ({ reducedMotion }) => <FlowFunnelCase reducedMotion={reducedMotion} />,
  },
  {
    entryId: 106, caseId: 'sankey-chart-card', title: '项目历史交接流向',
    render: ({ reducedMotion }) => <FlowHandoffCase reducedMotion={reducedMotion} />,
  },
];
