import { EditorView } from '@codemirror/view';
import type { AppSnapshot, DesktopApi } from '../../../src/shared/types.js';
import { verifyWorkbench } from './verify-workbench';

const instruction = '工作台关闭期间继续执行';
const resultText = '独立引擎执行完成';

async function waitFor<T>(read: () => T | null | false, description: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise(done => setTimeout(done, 30));
  }
  throw Error(`工作流验证超时：${description}`);
}

export async function verifyEngineWorkbench(api: DesktopApi, phase: string | null = null) {
  const list = await api.command({ id: crypto.randomUUID(), command: { type: 'snapshot' } });
  const project = list.snapshot.projects.find(item => item.id === 'project-fixture' && !item.unavailable)
    ?? list.snapshot.projects.find(item => !item.unavailable);
  if (!project) throw Error('独立引擎没有返回可读取的项目。');
  const requestId = crypto.randomUUID();
  const reply = await api.command({ id: requestId, command: { type: 'snapshot', projectId: project.id } });
  const selected = reply.snapshot.selected;
  const session = selected?.sessions[0];
  if (!selected || selected.project.id !== project.id || !session) throw Error('独立引擎没有返回所选项目的会话。');
  const receipt = await api.inspect(requestId);
  if (receipt.status !== 'succeeded' || receipt.result?.snapshot.selected?.project.id !== project.id)
    throw Error('独立引擎没有确认项目快照的读取回执。');
  const frontend = await verifyWorkbench({ projectName: project.name, sessionId: session.id, sessionName: session.name });
  const panels = !phase && await (await import('./verify-panels')).verifyPanels(api, project.id, session.id, project.root);
  let workflow;
  const notes = phase === 'notes'
    ? await (await import('./acceptance/notes')).verifyNotes(api, project.id, session.id, project.root)
    : undefined;
  const personalTodos = !phase || phase === 'notes'
    ? await (await import('./acceptance/personal-todos')).verifyPersonalTodos(api, phase ? 'reopen' : 'open')
    : undefined;
  if (phase === 'running' || phase === 'completed') {
    let current: AppSnapshot = reply.snapshot;
    const unsubscribe = api.subscribe(update => {
      if (update.kind === 'full') {
        current = update.snapshot;
      } else if (update.kind === 'delta' && current.selected?.project.id === update.projectId) {
        current = {
          ...current,
          generation: update.generation,
          revision: update.revision,
          projects: update.projects,
          runtime: update.runtime,
          account: update.account,
          agentRuntime: update.agentRuntime,
          selected: {
            ...update.selected,
            conversation: [...(current.selected.conversation ?? []), ...update.entries],
          },
        };
      }
    });
    try {
      if (phase === 'running') {
        const element = document.querySelector<HTMLElement>('.session-pane [role="textbox"][aria-label="会话消息"]');
        const editor = element && EditorView.findFromDOM(element);
        if (!editor) throw Error('无法取得工作台的会话消息编辑器。');
        editor.focus();
        if (!document.execCommand('insertText', false, instruction)) throw Error('工作台没有受理任务输入。');
        const send = await waitFor(() => document.querySelector<HTMLButtonElement>('.session-send:not(:disabled)'), '发送按钮');
        send.click();
      }
      const task = await waitFor(() => current.selected?.tasks.find(task =>
        task.sessionId === session.id && task.instruction === instruction && task.status === phase
          && !!task.nativeThreadId && !!task.turnId) ?? null, `同一任务处于 ${phase}`);
      await waitFor(() => document.querySelector(`.session-node-status[data-status="${phase}"]`), '会话运行状态');
      if (phase === 'completed') {
        await waitFor(() => [...document.querySelectorAll<HTMLElement>('.chat-output')]
          .find(entry => entry.textContent?.includes(resultText)) ?? null, '后台输出正文');
      }
      workflow = {
        phase, taskId: task.id, sessionId: session.id, nativeThreadId: task.nativeThreadId, turnId: task.turnId, status: task.status,
        output: phase === 'completed' ? resultText : null,
      };
    } finally { unsubscribe(); }
  }
  let scheduled;
  if (phase === 'completed' || phase === 'background') {
    const value = await api.command({ id:crypto.randomUUID(), command:{ type:'feed_snapshot' } });
    const collection = value.feed?.snapshot.collections.find(item => item.name === '定时验证');
    if (collection) {
      const collectionId = collection.id;
      const runs = await api.command({ id:crypto.randomUUID(), command:{ type:'list_feed_runs',collectionId } });
      const run = runs.feed?.runs?.items.find(item => item.trigger === 'schedule' && item.status === 'completed');
      if (!run) throw Error('未找到工作台关闭期间完成的定时采集。');
      const results = await api.command({ id:crypto.randomUUID(), command:{ type:'list_feed_results',collectionId,runId:run.id } });
      const entryId = results.feed?.results?.items[0]?.entryId;
      if (!entryId) throw Error('未能回读同一条定时采集的成果。');
      const feed = await waitFor(() => document.querySelector<HTMLButtonElement>('.rail-section[aria-label="信息流"]'), '信息流入口');
      feed.click();
      const card = await waitFor(() => [...document.querySelectorAll<HTMLButtonElement>('.feed-home button')]
        .find(item => item.offsetWidth > 0 && item.textContent?.includes(collection.name)) ?? null, '信息流采集记录');
      card.click();
      await waitFor(() => document.querySelector('.feed-detail-page')?.textContent?.includes('已保存'), '定时任务的原生回复');
      scheduled = { collectionId,runId:run.id,entryId,rendered:true };
    }
  }
  return { ...frontend, scheduled, panels, notes, personalTodos, source: 'rust-engine', engineProject: {
    id: project.id, name: project.name, root: project.root, sessionId: session.id, sessionName: session.name,
    taskIds: selected.tasks.map(task => task.id),
    conversation: (selected.conversation ?? []).map(entry => ({ id: entry.id, text: entry.text })),
  }, receiptStatus: receipt.status, ...(workflow && { workflow }) };
}
