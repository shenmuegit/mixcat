import type { ReviewCase } from '../types';
import { ImageWorkspaceTemplateCase } from './ImageWorkspaceTemplateCase';
import { ProjectHomeTemplateCase } from './ProjectHomeTemplateCase';
import './project-image-template-cases.css';

export const projectAndImageTemplateCases: ReviewCase[] = [
  {
    entryId: 122, caseId: 'template-home-dashboard', title: '项目首页概览',
    render: () => <ProjectHomeTemplateCase />,
  },
  {
    entryId: 130, caseId: 'template-ai-image-generation', title: 'ComfyUI 生成与成果',
    render: () => <ImageWorkspaceTemplateCase />,
  },
];
