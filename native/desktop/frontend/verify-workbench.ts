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
