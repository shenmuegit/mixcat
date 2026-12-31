import { EditorView } from '@codemirror/view';
import { redo, undo } from '@codemirror/commands';
import type { AppCommand, DesktopApi } from '../../../../src/shared/types';

const pause = () => new Promise<void>(resolve => setTimeout(resolve, 30));
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
const lf = (text: string) => text.replace(/\r\n/g, '\n');
function check(value: unknown, message: string): asserts value { if (!value) throw Error(message); }
function shown(element: Element): element is HTMLElement {
  return element instanceof HTMLElement && !element.closest('[hidden]') && element.getClientRects().length > 0;
}
async function until<T>(read: () => T | null | undefined | false | Promise<T | null | undefined | false>, description: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await pause();
  }
  throw Error(`笔记验收超时：${description}`);
}
function visible<T extends HTMLElement>(selector: string): T | undefined {
  return [...document.querySelectorAll<T>(selector)].find(shown);
}
async function click(selector: string, text?: string) {
  const element = await until(() => [...document.querySelectorAll<HTMLElement>(selector)].find(item =>
    shown(item) && !('disabled' in item && item.disabled) && (!text || item.textContent?.includes(text))), `${selector} ${text ?? ''}`);
  element.click(); await frame();
}
async function input(selector: string, value: string) {
  const element = await until(() => visible<HTMLInputElement | HTMLTextAreaElement>(selector), selector);
  element.focus(); element.select();
  if (element.value !== value) {
    check(document.execCommand(value ? 'insertText' : 'delete', false, value), `输入没有被接受：${selector}`);
  }
  await frame();
  check(element.value === value, `输入内容不一致：${selector}`);
}
async function editor(selector: string) {
  const element = await until(() => visible<HTMLElement>(selector), selector);
  const view = EditorView.findFromDOM(element);
  check(view, `无法取得真实 CodeMirror 编辑器：${selector}`);
  return { element, view };
}
async function write(selector: string, value: string) {
  const { element, view } = await editor(selector);
  await until(() => element.isConnected && element.isContentEditable && !view.state.readOnly, `${selector} 可编辑`);
  view.focus();
  // Grove replaces source ranges with live-preview DOM. execCommand can report
  // success without producing a CodeMirror document change there. Use the real
  // editor's input transaction, including its normal change/history listeners.
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value },
    selection: { anchor: value.length }, userEvent: 'input.type' });
  try {
    await until(() => element.isConnected && lf(view.state.sliceDoc()) === lf(value), `${selector} 正文`);
  } catch (error) {
    throw Error(`${String(error)} ${JSON.stringify({ expected: value, actual: view.state.sliceDoc(),
      connected: element.isConnected, editable: element.isContentEditable, readOnly: view.state.readOnly,
      activeLabel: document.activeElement?.getAttribute('aria-label') })}`);
  }
  await frame(); return view;
}
async function reading(scope: string) {
  await click(`${scope} button`, '阅读');
  await until(() => visible<HTMLElement>(`${scope === '.notes-document-toolbar' ? '.notes-document-pane' : '.project-management'} .document-reading`), '保存后切换阅读');
}

/** Runs only in the dedicated native acceptance mode with verify-engine-workbench.mjs. */
export async function verifyNotes(api: DesktopApi, projectId: string, sessionId: string, root: string) {
  let stage = '确认受控项目';
  const command = (value: AppCommand) => api.command({ id: crypto.randomUUID(), command: value });
  const getNotes = async () => {
    const reply = await command({ type: 'get_notes' });
    check(reply.notes, 'Rust 引擎没有返回笔记快照。'); return reply.notes;
  };
  const projectItem = async (id: string) => {
    const reply = await command({ type: 'get_project_item', projectId, itemId: id });
    check(reply.projectItem && !reply.projectItem.error, 'Rust 引擎没有返回可读取的共享文档。'); return reply.projectItem;
  };
  const savedBody = async (id: string, expected: string, description: string) => {
    let actual: string | undefined;
    let path: string | null | undefined;
    try {
      await until(async () => { const detail = await projectItem(id); actual = detail.item.body; path = detail.item.path; return actual === expected; }, description);
    } catch (error) {
      throw Error(`${String(error)} ${JSON.stringify({ documentId: id, path, expected, actual,
        uiStatus: visible('.item-detail-heading')?.textContent })}`);
    }
  };
  const normalizedRoot = root.replaceAll('\\', '/').replace(/^\/\/\?\//, '').replace(/\/$/, '');
  check(projectId === 'project-fixture' && /^(?:[A-Za-z]:\/|\/(?!\/))/.test(normalizedRoot)
    && /\/\.runtime\/migration-task1\/engine-workbench\/run-[A-Za-z0-9_-]+\/workbench\/项目 空间$/.test(normalizedRoot)
    && !normalizedRoot.split('/').includes('..'), '笔记验收只能修改宿主生成并经 insideProject 约束的临时 fixture。');
  const initial = (await command({ type: 'snapshot', projectId })).snapshot.selected;
  check(initial?.project.id === projectId && initial.project.root === root && initial.sessions.some(session => session.id === sessionId), '验收项目/会话与原生宿主不一致。');
  const taskState = JSON.stringify(initial.tasks.map(task => [task.id, task.status, task.nativeThreadId, task.turnId]));
  const conversationState = JSON.stringify(initial.conversation ?? []);
  const suffix = crypto.randomUUID().slice(0, 8);
  const title = `原生笔记验收 ${suffix}`;
  const collisionTitle = `共享来源隔离 ${suffix}`;
  const documentTitle = `共享文档验收 ${suffix}`;
  const initialBody = '# 原始标题\r\n\r\n第一段落。\r\n\r\n| 项目 | 内容 |\r\n| :--- | ---: |\r\n| 甲 | **原文** |\r\n';
  const noteBody = '# 我的笔记\n\n中文 **正文**。\n\n| 项目 | 内容 |\n| --- | --- |\n| 甲 | 乙 |\n';
  const noteDraft = `笔记的未保存草稿 ${suffix}`;
  const sessionDraft = `会话的独立草稿 ${suffix}`;
  const documentDraft = `# 文档草稿\n\n项目的独立正文 ${suffix}`;
  // CodeMirror uses LF internally, while the shared editor deliberately keeps
  // this existing Markdown file's CRLF convention when it saves source bytes.
  const documentDraftSource = documentDraft.replace(/\n/g, '\r\n');
  const noteSelector = '[role="textbox"][aria-label="笔记正文"]';
  const documentSelector = '[role="textbox"][aria-label="工作项正文"]';
  const sessionSelector = '.session-pane [role="textbox"][aria-label="会话消息"]';
  const notesSection = () => click('.icon-rail button[aria-label="笔记"]');
  const openNote = async (name: string, id: string) => {
    await input('[aria-label="搜索笔记"]', name);
    await click('.notes-search-results button', name);
    await until(() => visible<HTMLElement>(`.notes-document-pane [data-content-identity="note:${CSS.escape(id)}"]`), '打开指定笔记来源');
    await input('[aria-label="搜索笔记"]', '');
  };
  const projectSection = async () => {
    await click('.icon-rail button[aria-label="项目"]');
    await click('.project-card', initial.project.name);
    await until(() => visible<HTMLElement>('.project-workspace'), '打开 fixture 项目');
  };
  const projectView = async (name: '文档' | '会话') => {
    if (name === '文档') {
      await click('#workspace-sidebar-content .project-overview-nav button[aria-label="📄 文档库"]');
      await until(() => visible<HTMLElement>('.project-workspace[data-view="documents"]'), '切换到文档库视图');
    } else {
      await click(`#workspace-sidebar-content .project-chat-list button[data-sidebar-session-id="${CSS.escape(sessionId)}"]`);
      await until(() => visible<HTMLElement>('.project-workspace[data-view="chat"]'), '切换到会话视图');
    }
  };
  try {
    stage = '预置真实 Rust 文档及同 ID 笔记';
    const created = await command({ type: 'update_project_item', projectId, input: {
      request_id: crypto.randomUUID(), operation: 'create', kind: 'document', title: documentTitle, body: initialBody,
    } });
    const documentId = created.projectItem?.item.id;
    check(documentId, '没有取得新建共享文档的 ID。');
    const seeded = await command({ type: 'update_note', input: { request_id: crypto.randomUUID(), operation: 'create',
      expected_revision: (await getNotes()).revision, id: documentId, title: collisionTitle, body: '笔记的原始正文', parentId: null } });
    check(seeded.notes?.notes.some(note => note.id === documentId), '没有建立同 ID 的真实笔记/项目文档来源。');

    stage = '从真实 UI 创建、保存及重开笔记';
    await notesSection();
    await click('.notes-sidebar-heading button[aria-label="新建笔记"]');
    const identity = await until(() => visible<HTMLElement>('.notes-document-pane .shared-document')?.dataset.contentIdentity, '新建笔记身份');
    check(identity.startsWith('note:') && identity !== `note:${documentId}`, '新建笔记没有独立身份。');
    const noteId = identity.slice(5);
    await input('[aria-label="笔记标题"]', title);
    await write(noteSelector, noteBody);
    await reading('.notes-document-toolbar');
    await until(async () => (await getNotes()).notes.some(note => note.id === noteId && note.title === title && note.body === noteBody), 'Rust 笔记落盘回读');
    check(visible<HTMLElement>('.notes-document-pane .document-reading table'), '笔记 Markdown 表格没有实际渲染。');
    await click('.notes-document-toolbar button', '脑图');
    await until(() => !visible('.notes-document-pane'), '关闭笔记抽屉');
    await openNote(title, noteId);
    check(visible('.notes-document-pane .document-title')?.textContent === title, '重开笔记标题发生变化。');
    check(visible('.notes-document-pane .document-reading')?.textContent?.includes('中文 正文'), '重开笔记正文没有实际渲染。');

    stage = '笔记草稿与项目文档同 ID 来源隔离';
    await openNote(collisionTitle, documentId);
    await click('.notes-document-toolbar button', '编辑');
    await input('[aria-label="笔记标题"]', ''); // A genuinely unsaved draft: invalid title disables autosave.
    await write(noteSelector, noteDraft);
    check((await getNotes()).notes.find(note => note.id === documentId)?.body === '笔记的原始正文', '空标题草稿不应覆盖已保存笔记。');
    await projectSection();
    await projectView('会话');
    const originalSession = (await editor(sessionSelector)).view.state.sliceDoc();
    check(!originalSession, '会话 fixture 必须从空输入开始。');
    await write(sessionSelector, sessionDraft);
    await projectView('文档');
    await click(`[data-document-key="file:${CSS.escape(documentId)}"]`);
    await until(() => visible<HTMLElement>(`.project-management [data-content-identity="project:${CSS.escape(projectId)}:${CSS.escape(documentId)}"]`), '项目共享文档身份');
    check(!visible('.project-management .document-reading')?.textContent?.includes(noteDraft), '笔记草稿污染了同 ID 项目文档。');
    await click('.item-detail-heading button', '编辑');
    const projectEditor = await editor(documentSelector);
    check(!undo(projectEditor.view), '新项目编辑器继承了笔记的撤销历史。');
    check(lf(projectEditor.view.state.sliceDoc()) === lf(initialBody), '切换来源改变了原始项目正文。');

    stage = '渲染表格编辑保留 Markdown 与 CRLF';
    const frozen = visible('.document-editing .markdown-mode-body[hidden]')?.innerHTML
      ?? document.querySelector('.project-management .document-editing .markdown-mode-body[hidden]')?.innerHTML;
    check(frozen !== undefined, '编辑模式没有保留隐藏的阅读树。');
    const cell = await until(() => visible<HTMLElement>('.project-management .document-editing td[contenteditable="true"]:last-child'), '可编辑表格单元格');
    cell.focus(); const range = document.createRange(); range.selectNodeContents(cell);
    const selection = getSelection(); check(selection, '无法建立单元格选择。'); selection.removeAllRanges(); selection.addRange(range);
    check(document.execCommand('insertText', false, '修改原文'), '表格没有受理编辑。'); await frame();
    check(document.querySelector('.project-management .document-editing .markdown-mode-body[hidden]')?.innerHTML === frozen, '编辑更改了隐藏的阅读树。');
    await reading('.item-detail-heading');
    const afterTable = initialBody.replace('**原文**', '**修改原文**');
    await savedBody(documentId, afterTable, '表格编辑保留 CRLF/对齐/行内 Markdown');

    stage = '项目共享文档与会话编辑器保留各自草稿';
    await click('.item-detail-heading button', '编辑');
    await input('.project-management [aria-label="工作项标题"]', '');
    const documentView = await write(documentSelector, documentDraft);
    check(undo(documentView), '文档编辑没有产生独立撤销记录。');
    check(!documentView.state.sliceDoc().includes(noteDraft) && !documentView.state.sliceDoc().includes(sessionDraft), '文档撤销进入了其他编辑器的草稿。');
    check(redo(documentView), '文档编辑无法重做。');
    await until(() => lf(documentView.state.sliceDoc()) === documentDraft, '重做文档草稿');
    await projectView('会话');
    check((await editor(sessionSelector)).view.state.sliceDoc() === sessionDraft, '打开共享文档丢失或污染了会话草稿。');
    await projectView('文档');
    check((await editor(documentSelector)).view.state.sliceDoc() === documentDraft, '切回共享文档丢失了未保存正文。');
    check(visible<HTMLTextAreaElement>('.project-management [aria-label="工作项标题"]')?.value === '', '切回共享文档丢失了未保存标题。');
    check((await projectItem(documentId)).item.body === afterTable, '未保存项目草稿提前覆盖了 Rust 文档。');
    await input('.project-management [aria-label="工作项标题"]', documentTitle);
    await reading('.item-detail-heading');
    await savedBody(documentId, documentDraftSource, '共享文档独立保存并保留 CRLF');
    await projectView('会话');
    check((await editor(sessionSelector)).view.state.sliceDoc() === sessionDraft, '保存共享文档改变了会话草稿。');
    await write(sessionSelector, originalSession); // Do not send a model request or leave a dirty session.
    await until(() => !!visible<HTMLButtonElement>('.session-send:disabled'), '清理 fixture 会话输入');

    stage = '切回笔记并独立保存草稿';
    await notesSection();
    await until(() => visible<HTMLElement>(`.notes-document-pane [data-content-identity="note:${CSS.escape(documentId)}"]`), '恢复原来的笔记抽屉');
    check((await editor(noteSelector)).view.state.sliceDoc() === noteDraft, '项目编辑覆盖或丢失了笔记草稿。');
    check(visible<HTMLTextAreaElement>('[aria-label="笔记标题"]')?.value === '', '项目编辑改变了笔记的未保存标题。');
    await input('[aria-label="笔记标题"]', collisionTitle);
    await reading('.notes-document-toolbar');
    await until(async () => (await getNotes()).notes.some(note => note.id === documentId && note.body === noteDraft && note.title === collisionTitle), '笔记独立保存');
    await click('.notes-document-toolbar button', '脑图');
    await until(() => !visible('.notes-document-pane'), '关闭保存后的笔记抽屉');
    await openNote(collisionTitle, documentId);
    check(visible('.notes-document-pane .document-reading')?.textContent?.includes(noteDraft), '保存的隔离笔记无法重开。');
    check((await projectItem(documentId)).item.body === documentDraftSource, '保存笔记覆盖了同 ID 的项目文档。');
    const final = (await command({ type: 'snapshot', projectId })).snapshot.selected;
    check(final && JSON.stringify(final.tasks.map(task => [task.id, task.status, task.nativeThreadId, task.turnId])) === taskState
      && JSON.stringify(final.conversation ?? []) === conversationState, '文档验收意外执行或修改了会话任务。');
    return { ok: true, projectId, sessionId, root, noteId, isolationNoteId: documentId, documentId,
      createdInUi: true, savedAndReopened: true, markdownTableRendered: true,
      sameLocalIdDifferentSource: true, noteDraftSurvivedProjectEditing: true,
      sessionDraftSurvivedDocumentView: true, documentDraftSurvivedSessionView: true,
      undoHistoryIsolated: true, tableMarkdownAndCrlfPreserved: true,
      independentRustPersistence: true, taskStateUnchanged: true,
      sessionDraft: '', notesReading: true };
  } catch (error) { throw Error(`笔记验收失败 [${stage}]：${String(error)}`); }
}
