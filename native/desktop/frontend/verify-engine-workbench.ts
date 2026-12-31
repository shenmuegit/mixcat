import { EditorView } from '@codemirror/view';
import type { AppSnapshot, DesktopApi } from '../../../src/shared/types.js';
import { verifyWorkbench } from './verify-workbench';

const instruction = '工作台关闭期间继续执行';
const issueInstruction = '围绕新 Issue 执行首轮任务';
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

function setControlValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  element.focus();
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(element, value);
  element.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' }));
}

async function clickReady(read: () => HTMLButtonElement | null, description: string) {
  const button = await waitFor(() => {
    const candidate = read();
    return candidate && !candidate.disabled && candidate.getClientRects().length > 0 ? candidate : null;
  }, description);
  button.click();
  return button;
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
  const frontend = await verifyWorkbench({
    projectName: project.name, sessionId: session.id, sessionName: session.name, issueId: 'issue-1',
  });
  const panels = !phase && await (await import('./verify-panels')).verifyPanels(api, project.id, session.id, project.root);
  let workflow;
  let issueExecution;
  let uiCreatedProject;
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

        // 1. Create a brand-new Issue via real CEF UI, enter [data-view="issue-session"],
        //    and send the first message from the unstarted Issue composer to prove lazy 1:1 Issue session binding.
        await clickReady(
          () => document.querySelector<HTMLButtonElement>('#workspace-sidebar-content .project-sidebar-issues button[aria-label="新建根级 Issue"]'),
          '新建根级 Issue 按钮',
        );
        const issueTitleInput = await waitFor(
          () => document.querySelector<HTMLInputElement>('dialog[open] input[aria-label="新 Issue 标题"]'),
          '新 Issue 标题输入框',
        );
        const issueAcceptanceInput = await waitFor(
          () => document.querySelector<HTMLTextAreaElement>('dialog[open] textarea[aria-label="新 Issue 验收说明"]'),
          '新 Issue 验收说明输入框',
        );
        setControlValue(issueTitleInput, 'CEF 惰性创建 Issue 会话');
        setControlValue(issueAcceptanceInput, '首条消息原子绑定 1:1 会话');
        await clickReady(
          () => document.querySelector<HTMLButtonElement>('dialog[open] button[type="submit"]'),
          '提交创建 Issue',
        );
        await waitFor(() => !document.querySelector('dialog[open]'), '关闭新建 Issue 弹窗');

        const activeIssueEntry = await waitFor(
          () => {
            if (!document.querySelector('.project-workspace[data-view="issue-session"]')) return null;
            if (!document.querySelector('.session-issue-draft-empty')) return null;
            const topbar = document.querySelector<HTMLElement>('.issue-session-topbar');
            const entry = document.querySelector<HTMLButtonElement>('#workspace-sidebar-content .project-issue-tree button[data-sidebar-issue-id][aria-current="page"]');
            return topbar?.textContent?.includes('CEF 惰性创建 Issue 会话') && entry?.dataset.sidebarIssueId ? entry : null;
          },
          '新 Issue 未启动空态工作区',
        );
        const createdIssueId = activeIssueEntry.dataset.sidebarIssueId!;
        if (current.selected?.sessions.some(candidate => candidate.kind === 'issue' && candidate.primaryIssueId === createdIssueId)) {
          throw Error('未发送首条消息前不应提前创建 Issue 会话。');
        }

        const issueComposer = await waitFor(
          () => document.querySelector<HTMLElement>('.session-pane [role="textbox"][aria-label="会话消息"]'),
          'Issue 会话消息编辑器',
        );
        const issueEditor = EditorView.findFromDOM(issueComposer);
        if (!issueEditor) throw Error('无法取得 Issue 会话消息的 CodeMirror 编辑器。');
        issueEditor.focus();
        if (!document.execCommand('insertText', false, issueInstruction)) {
          throw Error('Issue 会话编辑器没有受理输入。');
        }
        await clickReady(
          () => document.querySelector<HTMLButtonElement>('.session-pane .session-send'),
          '发送首条 Issue 消息',
        );

        const { issueSession, issueTask } = await waitFor(() => {
          const bound = (current.selected?.sessions ?? []).filter(
            candidate => candidate.kind === 'issue' && candidate.primaryIssueId === createdIssueId,
          );
          if (bound.length > 1) throw Error('同一 Issue 创建了多个重复会话。');
          const createdSession = bound[0];
          const completedTask = createdSession && current.selected?.tasks.find(
            candidate => candidate.sessionId === createdSession.id
              && candidate.instruction === issueInstruction
              && candidate.status === 'completed'
              && !!candidate.nativeThreadId
              && !!candidate.turnId,
          );
          const outputRendered = !document.querySelector('.session-issue-draft-empty')
            && [...document.querySelectorAll<HTMLElement>('.session-pane .chat-output')]
              .some(entry => entry.textContent?.includes(resultText));
          return createdSession?.nativeThreadId && completedTask && outputRendered
            ? { issueSession: createdSession, issueTask: completedTask }
            : null;
        }, '惰性创建 1:1 Issue 专属会话并完成首轮任务');

        issueExecution = {
          issueId: createdIssueId,
          sessionId: issueSession.id,
          sessionKind: issueSession.kind,
          primaryIssueId: issueSession.primaryIssueId,
          nativeThreadId: issueSession.nativeThreadId,
          taskId: issueTask.id,
          status: issueTask.status,
        };

        // 2. Submit template-less CreateProject dialog through real CEF UI -> Tauri IPC -> mixcat-engine -> B1 默认会话.
        const separator = project.root.includes('\\') ? '\\' : '/';
        const workbenchRoot = project.root.slice(0, project.root.lastIndexOf(separator));
        const uiCreatedRoot = `${workbenchRoot}${separator}CEF界面新建项目`;
        await clickReady(
          () => document.querySelector<HTMLButtonElement>('#workspace-sidebar-content button[aria-label="返回全部项目"]'),
          '返回全部项目准备界面建项',
        );
        await clickReady(
          () => [...document.querySelectorAll<HTMLButtonElement>('.project-home button')]
            .find(button => button.textContent?.includes('新建项目')) ?? null,
          '打开新建项目弹窗',
        );
        const createDialog = await waitFor(
          () => document.querySelector<HTMLDialogElement>('dialog[open].project-create-dialog'),
          '新建项目表单弹窗',
        );
        if (createDialog.querySelector('[name="template"], .template-grid, .template-card, .template-choice')
          || createDialog.textContent?.includes('工作流模板')) {
          throw Error('新建项目弹窗仍残留工作流模板字段。');
        }
        const fieldByLabel = (labelText: string) => {
          const label = [...createDialog.querySelectorAll('label')].find(el => el.textContent?.trim() === labelText);
          return label?.htmlFor ? document.getElementById(label.htmlFor) as HTMLInputElement | null : null;
        };
        const nameField = fieldByLabel('项目名称');
        const rootField = fieldByLabel('项目目录');
        if (!nameField || !rootField) throw Error('新建项目弹窗缺少项目名称或项目目录输入框。');
        setControlValue(nameField, 'CEF 界面无模板项目');
        setControlValue(rootField, uiCreatedRoot);
        await clickReady(
          () => createDialog.querySelector<HTMLButtonElement>('button.primary'),
          '提交创建无模板项目',
        );
        const createdProjectId = await waitFor(() => {
          if (document.querySelector('dialog[open], .template-setup')) return null;
          const nav = document.querySelector<HTMLElement>('#workspace-sidebar-content .project-sidebar-nav');
          const switcher = document.querySelector<HTMLSelectElement>('#workspace-sidebar-content select.project-quick-switcher');
          const activeChat = document.querySelector<HTMLButtonElement>('#workspace-sidebar-content .project-chat-list button[data-sidebar-session-id][aria-current="page"]');
          const heading = document.querySelector<HTMLElement>('.session-pane .detail-heading h2');
          return nav?.dataset.projectId
            && switcher?.value === nav.dataset.projectId
            && switcher.selectedOptions[0]?.textContent === 'CEF 界面无模板项目'
            && activeChat?.textContent?.includes('默认会话')
            && heading?.textContent?.trim() === '默认会话'
            ? nav.dataset.projectId
            : null;
        }, '界面新建无模板项目直达 B1 默认会话');

        const createdLanding = (await api.command({
          id: crypto.randomUUID(),
          command: { type: 'snapshot', projectId: createdProjectId, background: true },
        })).snapshot.selected;
        if (!createdLanding
          || createdLanding.project.name !== 'CEF 界面无模板项目'
          || createdLanding.project.template !== undefined
          || createdLanding.sessions.length !== 1
          || createdLanding.sessions[0].kind !== 'chat'
          || createdLanding.sessions[0].name !== '默认会话') {
          throw Error('界面新建无模板项目的引擎状态与 B1 默认会话契约不一致。');
        }

        uiCreatedProject = {
          projectId: createdLanding.project.id,
          name: createdLanding.project.name,
          root: createdLanding.project.root,
          defaultSessionId: createdLanding.sessions[0].id,
          defaultSessionName: createdLanding.sessions[0].name,
        };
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
  }, receiptStatus: receipt.status, ...(workflow && { workflow }), ...(issueExecution && { issueExecution }), ...(uiCreatedProject && { uiCreatedProject }) };
}
