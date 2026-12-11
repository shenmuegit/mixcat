import type { DesktopApi } from '../../../src/shared/types.js';
import { verifyWorkbench } from './verify-workbench';

export async function verifyEngineWorkbench(api: DesktopApi) {
  const list = await api.command({ id: crypto.randomUUID(), command: { type: 'snapshot' } });
  const project = list.snapshot.projects.find(item => !item.unavailable);
  if (!project) throw Error('独立引擎没有返回可读取的项目。');
  const requestId = crypto.randomUUID();
  const reply = await api.command({ id: requestId, command: { type: 'snapshot', projectId: project.id } });
  const selected = reply.snapshot.selected;
  const node = selected?.nodes[0];
  if (!selected || selected.project.id !== project.id || !node) throw Error('独立引擎没有返回所选项目的会话节点。');
  const receipt = await api.inspect(requestId);
  if (receipt.status !== 'succeeded' || receipt.result?.snapshot.selected?.project.id !== project.id)
    throw Error('独立引擎没有确认项目快照的读取回执。');
  const frontend = await verifyWorkbench({ projectName: project.name, nodeId: node.id, nodeName: node.name });
  return { ...frontend, source: 'rust-engine', engineProject: {
    id: project.id, name: project.name, root: project.root, nodeId: node.id, nodeName: node.name,
    taskIds: selected.tasks.map(task => task.id),
    conversation: (selected.conversation ?? []).map(entry => ({ id: entry.id, text: entry.text })),
  }, receiptStatus: receipt.status };
}
