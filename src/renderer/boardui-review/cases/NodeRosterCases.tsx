import type { ReviewCase } from '../types';
import { CapabilityCheckboxCase } from './CapabilityCheckboxCase';
import { NodeProfileTemplateCase } from './NodeProfileTemplateCase';
import { NodeRosterTemplateCase } from './NodeRosterTemplateCase';
import './node-roster-cases.css';

export const nodeRosterCases: ReviewCase[] = [
  { entryId: 42, caseId: 'checkbox', title: '能力复选框', render: () => <CapabilityCheckboxCase /> },
  { entryId: 126, caseId: 'template-hr', title: '项目节点清单概览', render: () => <NodeRosterTemplateCase /> },
  { entryId: 127, caseId: 'template-medical-profile', title: '单节点摘要与历史', render: () => <NodeProfileTemplateCase /> },
];
