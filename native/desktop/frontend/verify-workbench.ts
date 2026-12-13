import { EditorView } from '@codemirror/view';

export interface WorkbenchVerification {
  ok: true;
  canvas: true;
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
  projectName: 'Rust 工作台验证', nodeId: 'conversation', nodeName: '验证会话',
}): Promise<WorkbenchVerification> {
  const card = await waitFor(
    () => [...document.querySelectorAll<HTMLButtonElement>('.project-card')]
      .find(element => element.textContent?.includes(expected.projectName)) ?? null,
    '项目卡片',
  );
  card.click();
  await waitFor(
    () => {
      const node = document.querySelector<HTMLElement>(`.session-workbench .react-flow__node[data-id="${CSS.escape(expected.nodeId)}"]`);
      return node?.textContent?.includes(expected.nodeName) ? node : null;
    },
    '工作流会话节点',
  );
  const element = await waitFor(
    () => document.querySelector<HTMLElement>('[role="textbox"][aria-label="节点消息"]'),
    '节点消息编辑器',
  );
  const editor = EditorView.findFromDOM(element);
  if (!editor) throw Error('无法取得节点消息的 CodeMirror 编辑器。');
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
  return { ok: true, canvas: true, editor: true, text, chromiumVersion };
}
