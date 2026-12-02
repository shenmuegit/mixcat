import morning from './project-image-assets/song-lake-morning.jpg';
import dusk from './project-image-assets/forest-ridge-dusk.jpg';

export const runScenarios = [
  { id: 'missing-model', label: '无模型' },
  { id: 'queued', label: '排队' },
  { id: 'failed', label: '失败' },
  { id: 'unknown', label: '结果未知' },
  { id: 'succeeded', label: '成功' },
] as const;

export type RunScenario = (typeof runScenarios)[number]['id'];
export type RecordedScenario = Exclude<RunScenario, 'missing-model'>;
export type WorkspaceImage = { id: string; label: string; path: string; source: string };
export type SampleImageRun = {
  id: string;
  title: string;
  status: string;
  scenario: RecordedScenario;
  promptId?: string;
  provider?: string;
  error?: string;
  outputs?: readonly WorkspaceImage[];
  recovered?: readonly WorkspaceImage[];
};

export const imageRuns: Readonly<Record<RecordedScenario, SampleImageRun>> = {
  queued: {
    id: 'RUN-130-029', title: '松湖清晨 · 补充生成', status: '原生队列中', scenario: 'queued',
    promptId: 'PROMPT-130-029-A', provider: '图像供应商样例',
  },
  failed: {
    id: 'RUN-130-025', title: '林脊暮色 · 恢复检查', status: '失败', scenario: 'failed',
    promptId: 'PROMPT-130-025-A', provider: '图像供应商样例',
    error: '供应商返回了中间图像，保存节点没有完成后处理。',
    recovered: [{
      id: 'ASSET-130-025-R', label: '林脊暮色 · 中间产物',
      path: 'recovered/RUN-130-025/林脊暮色-供应商中间产物.jpg', source: dusk,
    }],
  },
  unknown: {
    id: 'RUN-130-023', title: '松湖远景 · 回执待核对', status: '结果待核对', scenario: 'unknown',
    error: '未取得原生运行回执，暂时无法确认工作流是否已执行。',
  },
  succeeded: {
    id: 'RUN-130-021', title: '松湖与林脊', status: '原生工作流完成', scenario: 'succeeded',
    promptId: 'PROMPT-130-021-A', provider: '图像供应商样例',
    outputs: [
      { id: 'ASSET-130-021-A', label: '松湖清晨', path: 'output/RUN-130-021/松湖清晨.jpg', source: morning },
      { id: 'ASSET-130-021-B', label: '林脊暮色', path: 'output/RUN-130-021/林脊暮色.jpg', source: dusk },
    ],
  },
};

export const recordedRuns = Object.values(imageRuns);

export async function loadWorkspaceImage(id: string) {
  for (const run of recordedRuns) {
    const image = [...run.outputs ?? [], ...run.recovered ?? []].find(asset => asset.id === id);
    if (image) return image.source;
  }
  throw new Error('样例成果未找到。');
}
