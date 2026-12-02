import type { ReviewCase } from '../types';
import { ActiveCalendarMetricCase } from './ActiveCalendarMetricCase';
import { ActivityTargetCase, FixedRuleScoreCase } from './ActivityGoalCards';
import './activity-metric-cases.css';

export const activityMetricCases: ReviewCase[] = [
  { entryId: 114, caseId: 'sleep-score-card', title: '固定规则检查分解', render: () => <FixedRuleScoreCase /> },
  { entryId: 115, caseId: 'activity-rings-card', title: '多目标完成环', render: () => <ActivityTargetCase /> },
  { entryId: 116, caseId: 'most-active-days-card', title: '跨月活跃日期', render: () => <ActiveCalendarMetricCase /> },
];
