import { EditorView } from '@codemirror/view';

export interface WorkbenchVerification {
  ok: true;
  workspace: true;
  sidebar: true;
  issueWorkspace: true;
  editor: true;
  text: string;
  chromiumVersion: string;
}

async function waitFor<T>(read: () => T | null | false, description: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw Error(`工作台验证超时：${description}`);
}

// Runs only against the controlled workbench fixture. Never change the user's
// login configuration when verifying an installed application.
export async function verifyStartupSettings() {
  const open = async (title: string) => {
    const item = await waitFor(() => [...document.querySelectorAll<HTMLButtonElement>('.settings-navigation button')]
      .find(button => button.textContent === title) ?? null, title);
    item.click();
    await waitFor(() => item.getAttribute('aria-current') === 'page', title + '分区');
  };
  const setting = await waitFor(() => document.querySelector<HTMLButtonElement>('button[aria-label="设置"]'), '设置');
  setting.click();
  const check = (enabled: boolean) => waitFor(() => {
    const control = document.querySelector<HTMLInputElement>('.engine-autostart-control input[role="switch"]');
    return control && !control.disabled && control.checked === enabled && control.offsetWidth > 0 ? control : null;
  }, enabled ? '读取启动登记' : '读取关闭状态');
  await open('启动');
  (await check(false)).click();
  await check(true);
  await open('外观');
  await open('启动');
  (await check(true)).click();
  await check(false);
  const api = window.mixcat;
  const save = api.setEngineAutostart;
  try {
    api.setEngineAutostart = async () => { throw Error('验证写入失败'); };
    (await check(false)).click();
    await waitFor(() => document.querySelector('#startup-heading')?.parentElement?.querySelector('[role="alert"]')
      ?.textContent?.includes('验证写入失败') ?? false, '显示系统写入错误');
    await check(false);
  } finally {
    api.setEngineAutostart = save;
  }
  const click = async (selector: string) => (await waitFor(() => document.querySelector<HTMLButtonElement>(selector), selector)).click();
  const projects = '.icon-rail button[aria-label="项目"]';
  await click(projects);
  await waitFor(() => !document.querySelector('.settings-page'), '关闭设置');
  if (!document.querySelector('.project-card-more')) await click(projects);
  for (const confirm of [false,true]) {
    await click('.project-card-more');
    await click('#project-operations-menu .danger-button');
    const path = await waitFor(() => document.querySelector('.project-action-dialog code'), '确认项目路径');
    if (path.textContent !== 'verification-project') throw Error('项目删除确认目录错误。');
    await click('.project-action-dialog ' + (confirm ? '.danger-button' : '.secondary'));
    await waitFor(() => !document.querySelector('.project-action-dialog'), '关闭项目操作');
    await waitFor(() => !!document.querySelector(confirm ? '.empty-workspace' : '.project-card'), '确认项目列表变更');
  }
  return { enabled: true, reopened: true, disabled: true, writeError: true, deleteCancelled: true, deleteConfirmed: true };
}

/** Called explicitly by the candidate host after its page has loaded. */
export async function verifyWorkbench(expected = {
  projectName: 'Rust 工作台验证', sessionId: 'conversation', sessionName: '验证会话', issueId: 'issue-1',
}): Promise<WorkbenchVerification> {
  const clickReady = async (read: () => HTMLButtonElement | null, description: string) => {
    const button = await waitFor(() => {
      const candidate = read();
      return candidate && !candidate.disabled && candidate.getClientRects().length > 0 ? candidate : null;
    }, description);
    button.click();
    return button;
  };

  await waitFor(
    () => {
      const list = document.querySelector<HTMLElement>('#workspace-sidebar-content[aria-label="当前模块"] #sidebar-project-list');
      return document.querySelectorAll('.workspace-sidebar').length === 1
        && list?.getClientRects().length
        && list.textContent?.includes(expected.projectName)
        && !document.querySelector('#workspace-sidebar-content .project-sidebar-nav')
        ? list
        : null;
    },
    'B1 左侧抽屉项目总览态',
  );

  await clickReady(
    () => [...document.querySelectorAll<HTMLButtonElement>('.project-home button')]
      .find(button => button.textContent?.includes('新建项目')) ?? null,
    '新建项目入口',
  );
  const createDialog = await waitFor(
    () => document.querySelector<HTMLDialogElement>('dialog[open].project-create-dialog'),
    '新建项目弹窗',
  );
  if (createDialog.querySelector('[name="template"], .template-grid, .template-card, .template-choice')
    || createDialog.textContent?.includes('工作流模板')) {
    throw Error('普通新建项目弹窗仍包含已废弃的工作流模板选项。');
  }
  await clickReady(
    () => createDialog.querySelector<HTMLButtonElement>('button[aria-label="关闭新建项目"]'),
    '关闭新建项目按钮',
  );
  await waitFor(() => !document.querySelector('dialog[open].project-create-dialog'), '关闭新建项目弹窗');

  const openProjectCard = () => clickReady(
    () => [...document.querySelectorAll<HTMLButtonElement>('.project-card')]
      .find(element => element.textContent?.includes(expected.projectName)) ?? null,
    '项目卡片',
  );
  await openProjectCard();

  const sidebarSessionSelector = `#workspace-sidebar-content[aria-label="当前模块"] .project-chat-list button[data-sidebar-session-id="${CSS.escape(expected.sessionId)}"]`;
  const sidebarIssueSelector = `#workspace-sidebar-content[aria-label="当前模块"] .project-issue-tree button[data-sidebar-issue-id="${CSS.escape(expected.issueId)}"]`;
  const verifyProjectDrawerState = () => waitFor(
    () => {
      if (document.querySelectorAll('.workspace-sidebar').length !== 1) return null;
      if (document.querySelector('#workspace-sidebar-content #sidebar-project-list')) return null;
      if (document.querySelector('.project-workspace .workspace-sidebar, .project-workspace .project-view-nav, .react-flow')) return null;
      const nav = document.querySelector<HTMLElement>('#workspace-sidebar-content .project-sidebar-nav');
      const item = document.querySelector<HTMLButtonElement>(sidebarSessionSelector);
      const heading = document.querySelector<HTMLElement>('.session-pane .detail-heading h2');
      return nav?.getClientRects().length
        && item?.getAttribute('aria-current') === 'page'
        && item.textContent?.includes(expected.sessionName)
        && heading?.textContent?.includes(expected.sessionName)
        ? item
        : null;
    },
    'B1 左侧抽屉项目工作态与单侧边栏约束',
  );
  await verifyProjectDrawerState();

  await clickReady(
    () => document.querySelector<HTMLButtonElement>('#workspace-sidebar-content button[aria-label="返回全部项目"]'),
    '返回全部项目按钮',
  );
  await waitFor(
    () => document.querySelector<HTMLElement>('#workspace-sidebar-content #sidebar-project-list')?.getClientRects().length
      && !document.querySelector('#workspace-sidebar-content .project-sidebar-nav')
      && !document.querySelector('.project-workspace')
      ? true : null,
    '返回项目总览态恢复项目列表抽屉',
  );
  await openProjectCard();
  await verifyProjectDrawerState();
  await waitFor(() => document.querySelector<HTMLButtonElement>(sidebarIssueSelector), 'B1 侧边栏 Issue 任务树项');

  await clickReady(
    () => document.querySelector<HTMLButtonElement>('#workspace-sidebar-content .project-overview-nav button[aria-label="📋 Issue 总表"]'),
    'Issue 总表导航',
  );
  const issueRow = await waitFor(
    () => document.querySelector('.project-workspace[data-view="issues"]')
      && document.querySelector<HTMLElement>(`.project-management.issue-workspace table[aria-label="Issue 列表"] tr[data-issue-row="${CSS.escape(expected.issueId)}"]`),
    'Issue 总表视图及目标行',
  );
  issueRow.click();
  await clickReady(
    () => [...document.querySelectorAll<HTMLButtonElement>('.project-management .item-dispatch button')]
      .find(button => button.textContent?.includes('进入执行会话')) ?? null,
    '进入执行会话按钮',
  );

  const verifyIssueSessionWorkspace = () => waitFor(
    () => {
      if (!document.querySelector('.project-workspace[data-view="issue-session"]')) return null;
      const topbar = document.querySelector<HTMLElement>('.issue-session-topbar');
      const code = topbar?.querySelector<HTMLElement>('.issue-topbar-code');
      const statusSelect = topbar?.querySelector<HTMLSelectElement>('select[aria-label="Issue 状态"]');
      const prioritySelect = topbar?.querySelector<HTMLSelectElement>('select[aria-label="Issue 优先级"]');
      const detailToggle = topbar && [...topbar.querySelectorAll<HTMLButtonElement>('button')]
        .find(button => button.textContent?.trim() === '详情与讨论');
      const treeActive = document.querySelector<HTMLButtonElement>(sidebarIssueSelector)?.getAttribute('aria-current') === 'page';
      return topbar?.getClientRects().length
        && code?.textContent?.trim() === '@I-1'
        && statusSelect && !statusSelect.disabled
        && prioritySelect && !prioritySelect.disabled
        && detailToggle
        && treeActive
        ? topbar
        : null;
    },
    'Issue 执行工作区顶栏 (@I-1、状态、优先级、详情与讨论)',
  );
  await verifyIssueSessionWorkspace();

  await clickReady(
    () => document.querySelector<HTMLButtonElement>('#workspace-sidebar-content .project-overview-nav button[aria-label="📄 文档库"]'),
    '文档库导航',
  );
  await waitFor(
    () => document.querySelector('.project-workspace[data-view="documents"]')
      && document.querySelector<HTMLElement>('.project-management.document-workspace')?.offsetWidth
      ? true : null,
    '文档库视图',
  );

  await clickReady(
    () => document.querySelector<HTMLButtonElement>(sidebarIssueSelector),
    'B1 侧边栏 Issue 任务树直达入口',
  );
  await verifyIssueSessionWorkspace();

  const sessionButton = await clickReady(
    () => document.querySelector<HTMLButtonElement>(sidebarSessionSelector),
    '切回当前会话导航',
  );
  await waitFor(
    () => document.querySelector('.project-workspace[data-view="chat"]')
      && sessionButton.getAttribute('aria-current') === 'page'
      ? true : null,
    '会话工作区视图',
  );

  const element = await waitFor(
    () => document.querySelector<HTMLElement>('.session-pane [role="textbox"][aria-label="会话消息"]'),
    '会话消息编辑器',
  );
  const editor = EditorView.findFromDOM(element);
  if (!editor) throw Error('无法取得会话消息的 CodeMirror 编辑器。');
  const text = 'Mixcat Rust 工作台输入验证';
  editor.focus();
  if (!document.execCommand('insertText', false, text)) throw Error('网页编辑器没有受理输入。');
  await waitFor(
    () => editor.state.doc.toString() === text
      && element.textContent === text
      && document.querySelector('.session-send:not(:disabled)'),
    '编辑器输入及发送按钮状态',
  );
  editor.dispatch({ selection: { anchor: 0, head: editor.state.doc.length } });
  if (!document.execCommand('delete')) throw Error('网页编辑器没有清空验证输入。');
  await waitFor(
    () => editor.state.doc.length === 0 && document.querySelector('.session-send:disabled'),
    '编辑器清空',
  );
  const agent = (navigator as Navigator & { userAgentData?: {
    getHighEntropyValues(keys: string[]): Promise<{ fullVersionList?: { brand: string; version: string }[] }>;
  } }).userAgentData;
  const versions = await agent?.getHighEntropyValues(['fullVersionList']);
  const chromiumVersion = versions?.fullVersionList?.find(entry => entry.brand === 'Chromium')?.version;
  if (!chromiumVersion || !/^\d+\.\d+\.\d+\.\d+$/.test(chromiumVersion))
    throw Error('实际网页引擎未报告完整的 Chromium 版本。');
  return { ok: true, workspace: true, sidebar: true, issueWorkspace: true, editor: true, text, chromiumVersion };
}
