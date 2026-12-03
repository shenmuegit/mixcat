import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { WorkflowEngine } from '../src/core/engine.ts';
import { CommandDispatcher } from '../src/core/commands.ts';
import { ensureProjectDirectory, insideProject, projectDirectory } from '../src/core/paths.ts';
import { editorText, openRendererFixture } from './human-review-electron-fixture.mjs';
import { openWorkflowCanvasMenu } from './workflow-menu-electron-fixture.mjs';
import { itemLink, itemNumber } from '../src/shared/project-items.ts';

const root = ensureProjectDirectory(resolve('.'));
const evidence = projectDirectory(root, '.runtime', 'implementation', 'project-items');
const fixture = ensureProjectDirectory(mkdtempSync(insideProject(root, join(evidence, 'electron-'))));
const engine = new WorkflowEngine({ workbenchRoot: fixture, executable: 'unused', nativeFactory() { assert.fail('Editing project items must not implicitly start an Agent'); } });
await engine.init();
const project = (await engine.command({ type: 'create_project', root: fixture, name: '项目管理验收', goal: '验证用户与节点共享工作资料' })).snapshot.selected.project;
const switchSnapshot = (await engine.command({ type: 'create_project', root: projectDirectory(fixture, 'switch-target'), name: '切换对照项目', goal: '只读切换控制验收' })).snapshot.selected;
const switchProject = switchSnapshot.project;
for (const node of switchSnapshot.nodes) await engine.command({ type: 'delete_node', projectId: switchProject.id, nodeId: node.id });
let slowReads = false, blockSend = false, cancelSend, lastSentContext, documentSaveGate, keywordSearchGate, projectListGate, rejectIssueCreation = false;
const dispatcher = new CommandDispatcher(engine), issueSaveResults = [], deleteRequests = [];
const bridge = createServer((request, response) => {
  let body = ''; request.on('data', chunk => body += chunk);
  request.on('end', () => { void (async () => {
    try {
      const envelope = JSON.parse(body);
      if (envelope.inspectId) { response.end(JSON.stringify(dispatcher.inspect(envelope.inspectId))); return; }
      if (rejectIssueCreation && envelope.command.type === 'update_project_item' && envelope.command.input.operation === 'create' && envelope.command.input.kind === 'issue') {
        rejectIssueCreation = false;
        throw Error('受控 Issue 创建失败');
      }
      if (documentSaveGate && envelope.command.type === 'update_project_item' && envelope.command.input.operation === 'edit') { const gate = documentSaveGate; gate.entered = true; await gate.promise; }
      if (envelope.command.type === 'send_message') lastSentContext = envelope.command.work_context;
      if (envelope.command.type === 'send_message' && blockSend) { blockSend = false; await new Promise((_, reject) => { cancelSend = () => reject(Error('受控发送已取消')); }); }
      if (envelope.command.type === 'update_project_item' && envelope.command.input.operation === 'delete') deleteRequests.push({ actionId: envelope.id, requestId: envelope.command.input.request_id });
      const reply = await dispatcher.dispatch(envelope);
      if (envelope.command.type === 'update_project_item' && ['create', 'edit'].includes(envelope.command.input.operation)
        && reply.projectItem && reply.projectItem.item.kind !== 'document') issueSaveResults.push(reply.projectItem.item);
      const query = envelope.command.type === 'search_project_items' ? envelope.command.query : null;
      const searchGate = query && (query.text ? (keywordSearchGate?.text === query.text ? keywordSearchGate : null) : projectListGate);
      if (searchGate) {
        searchGate.entered = true;
        response.once('finish', () => { searchGate.responded = true; });
        await searchGate.promise;
      }
      if (envelope.command.type === 'stop' && cancelSend) { const cancel = cancelSend; cancelSend = undefined; cancel(); }
      if (slowReads && ['snapshot', 'catalog', 'search_project_items'].includes(envelope.command.type)) await new Promise(resolve => setTimeout(resolve, 80));
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(reply));
    }
    catch (error) { response.statusCode = 500; response.end(JSON.stringify({ error: String(error.message ?? error) })); }
  })(); });
});
bridge.listen(0, '127.0.0.1'); await once(bridge, 'listening');
const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`;
const preload = insideProject(fixture, join(fixture, 'preload.cjs'));
writeFileSync(preload, `const{contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('mixcat',{command:e=>ipcRenderer.invoke('command',e),inspect:inspectId=>ipcRenderer.invoke('command',{inspectId}),subscribe:()=>()=>{},chooseDirectory:async()=>null,chooseAttachments:async()=>[],setUnsaved:async()=>{},panel:async()=>({panels:[],activePanelId:null}),subscribePanels:()=>()=>{}});`);
writeFileSync(insideProject(fixture, join(fixture, 'main.cjs')), `const{app,BrowserWindow,ipcMain}=require('electron');const{join}=require('node:path');for(const name of ['userData','sessionData','logs','crashDumps','temp'])app.setPath(name,join(${JSON.stringify(fixture)},name));app.commandLine.appendSwitch('disk-cache-dir',join(${JSON.stringify(fixture)},'cache'));ipcMain.handle('command',async(_,body)=>{const response=await fetch(${JSON.stringify(bridgeUrl)},{method:'POST',body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw Error(result.error);return result;});app.on('window-all-closed',()=>app.quit());app.whenReady().then(()=>{const win=new BrowserWindow({width:1550,height:1050,show:false,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,nodeIntegration:false,offscreen:true,backgroundThrottling:false}});win.loadFile(${JSON.stringify(join(root,'dist/client/renderer/index.html'))});});`);
let browser;
const checks = [];
try {
  browser = await openRendererFixture(root, fixture);
  const { click, fill, evaluate, rpc, poll, screenshot } = browser;
  const checkClearIssueSearch = async () => {
    assert.equal(await evaluate("document.querySelector('button[aria-label=\"清除 Issue 搜索\"]')?.getBoundingClientRect().width>=32"), true, 'the toolbar provides a keyboard-accessible clear action next to the query');
    await click('button[aria-label="清除 Issue 搜索"]');
    assert.equal(await evaluate("document.activeElement?.getAttribute('aria-label')==='搜索工作项'&&document.activeElement.value===''&&document.querySelector('select[aria-label=\"筛选 Issue 负责人\"]').value===':unassigned'"), true, 'clearing search restores focus and leaves the owner filter in place');
    await click('button[aria-label="清除负责人筛选"]');
    assert.equal(await evaluate("document.activeElement?.getAttribute('aria-label')==='筛选 Issue 负责人'"), true);
  };
  const title = '.management-detail [aria-label="工作项标题"]', body = '.management-detail [aria-label="工作项正文"][contenteditable], .document-editing .cm-content';
  await poll(() => evaluate("!!document.querySelector('.project-card') && !!getComputedStyle(document.documentElement).getPropertyValue('--theme-surface').trim()"));
  const theme = await evaluate(`(() => {
    const sample = document.createElement('span'); document.body.append(sample);
    const color = name => { sample.style.color = 'var(--theme-' + name + ')'; return getComputedStyle(sample).color; };
    const values = { surface: color('surface'), subtle: color('subtle'), accent: color('accent'), accentBg: color('accent-bg') };
    sample.remove(); return values;
  })()`);
  const fileOperations = async () => { if (!await evaluate("document.querySelector('.document-file-operations')?.open")) await click('.document-file-operations summary'); };
  const choose = async label => {
    await click('.project-view-nav button', label);
    await poll(() => evaluate(`(() => {
      const nav = document.querySelector('.project-view-nav');
      const active = nav?.querySelector('[aria-current=page]');
      if (!active || active.textContent !== ${JSON.stringify(label)}) return false;
      const selected = getComputedStyle(active);
      return nav === window.sharedProjectNavigation && document.querySelectorAll('.project-view-nav').length === 1
        && getComputedStyle(nav).backgroundColor === ${JSON.stringify(theme.surface)}
        && selected.borderBottomWidth === '0px' && selected.color === ${JSON.stringify(theme.accent)}
        && selected.backgroundColor === ${JSON.stringify(theme.accentBg)};
    })()`));
  };
  const singleEditingLayout = async () => {
    await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(title)}) && !!document.querySelector('.management-detail [aria-label=工作项正文][contenteditable]')`));
    const layout = await evaluate("(()=>{const d=document.querySelector('.management-detail'),title=d.querySelector('input[aria-label=工作项标题]'),close=d.querySelector('button[aria-label^=\"关闭 \"]');return {toolbar:!!d.querySelector('.item-detail-toolbar'),heading:!!d.querySelector('.item-detail-heading'),modes:[...d.querySelectorAll('button')].filter(e=>['预览','编辑'].includes(e.textContent.trim())).length,closeText:close?.textContent.trim(),bodyEditing:!!d.querySelector('[aria-label=工作项正文][contenteditable]'),topGap:title.closest('label').getBoundingClientRect().top-d.getBoundingClientRect().top};})()");
    const { topGap, ...controls } = layout;
    assert.deepEqual(controls, { toolbar: false, heading: false, modes: 0, closeText: '', bodyEditing: true });
    assert(topGap < 70, `removed detail headings must not leave blank space: ${topGap}`);
    const parentRow = await evaluate("(()=>{const d=document.querySelector('.management-detail'),fields=d.querySelector('.item-fields'),parent=d.querySelector('.todo-structure'),body=d.querySelector('[aria-label=工作项正文][contenteditable]').closest('label');return {persisted:!!document.querySelector('[data-issue-row] .item-title[aria-expanded=true]'),afterFields:fields.nextElementSibling===parent,beforeBody:parent?.nextElementSibling===body,betweenRows:!!parent&&parent.getBoundingClientRect().top>=fields.getBoundingClientRect().bottom&&parent.getBoundingClientRect().bottom<=body.getBoundingClientRect().top,moveButtons:[...d.querySelectorAll('button')].filter(e=>['上移','下移'].includes(e.textContent.trim())).length};})()");
    const { persisted, ...parentLayout } = parentRow;
    assert.deepEqual(parentLayout, { afterFields: persisted, beforeBody: persisted, betweenRows: persisted, moveButtons: 0 }, 'saved parent Issue belongs below the status row and above the body, without move buttons');
  };
  const issueToolbar = async () => {
    const layout = await evaluate("(()=>{const toolbar=document.querySelector('.management-filters'),t=toolbar.getBoundingClientRect(),items=[...toolbar.querySelectorAll('.issue-search,select,.management-actions button')],rects=items.map(e=>e.getBoundingClientRect());return {heading:!!document.querySelector('.management-heading'),labels:items.slice(-2).map(e=>e.textContent),contained:rects.every(r=>r.left>=t.left&&r.right<=t.right&&r.top>=t.top&&r.bottom<=t.bottom),atNavigation:Math.abs(t.top-document.querySelector('.project-view-nav').getBoundingClientRect().bottom)<1,atTable:Math.abs(t.bottom-document.querySelector('.item-table-scroll').getBoundingClientRect().top)<1,heights:rects.map(r=>r.height)};})()");
    assert.deepEqual(layout, { heading: false, labels: ['刷新', '新建Issue'], contained: true, atNavigation: true, atTable: true, heights: [36, 36, 36, 32, 32] });
    assert.equal(await evaluate("!!document.querySelector('.management-filters input[type=checkbox]')||[...document.querySelectorAll('.management-actions button')].some(e=>e.textContent.includes('归档'))"), false);
  };
  const dragTodo = async (sourceId, targetId, position = 'inside', indicatorId = targetId) => {
    await poll(() => evaluate(`document.querySelector('tr[data-todo-id="${sourceId}"]')?.draggable`));
    const result = await evaluate(`(async()=>{const source=document.querySelector('tr[data-todo-id="${sourceId}"]'),data=new DataTransfer();source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:data}));await new Promise(requestAnimationFrame);const target=${targetId ? `document.querySelector('tr[data-todo-id="${targetId}"]')` : "document.querySelector('.todo-root-drop')"},rect=target.getBoundingClientRect(),clientX=rect.left+rect.width/2,clientY=${JSON.stringify(position)}==='before'?rect.top+2:${JSON.stringify(position)}==='after'?rect.bottom-2:rect.top+rect.height/2;window.issueDragTest={source,target,data,clientX,clientY};target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:data,clientX,clientY}));await new Promise(requestAnimationFrame);return{hint:document.querySelector('.todo-root-drop').textContent,id:data.getData('application/x-mixcat-todo'),position:target.getAttribute('data-drop-position')};})()`);
    assert.equal(result.hint, '拖到此处移至根级'); assert.equal(result.id, sourceId);
    if (targetId && targetId !== sourceId) assert.equal(result.position, position, 'the row shows the actual insertion or nesting target');
    if (targetId && position === 'after') assert.equal(await evaluate("document.querySelector('tr[data-drop-indicator=after]')?.dataset.todoId"), indicatorId, 'the insertion line follows the complete visible target subtree');
    if (targetId && position !== 'inside') await screenshot(`issues-drop-${position}.png`);
    await evaluate("(()=>{const{source,target,data,clientX,clientY}=window.issueDragTest;target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data,clientX,clientY}));source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:data}));delete window.issueDragTest;})()");
  };
  const reorderByKeyboard = async (id, key) => {
    await poll(() => evaluate(`document.querySelector('tr[data-todo-id="${id}"]')?.draggable`));
    await evaluate(`document.querySelector('.management-row-main[data-item-id="${id}"]').focus()`);
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: key === 'ArrowUp' ? 38 : 40, modifiers: 1 });
  };
  let issueSaveIndex;
  const save = async () => {
    if (await evaluate("document.querySelector('.project-view-nav [aria-current=page]')?.textContent==='文档'")) {
      for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 's', code: 'KeyS', modifiers: 2 });
    } else {
      issueSaveIndex = issueSaveResults.length;
      await click('.item-save-actions .button.primary');
    }
  };
  const saved = async () => {
    if (issueSaveIndex !== undefined) {
      const index = issueSaveIndex;
      const accepted = await poll(() => issueSaveResults[index]);
      await poll(() => evaluate(`document.querySelector('[data-issue-row] .item-title[aria-expanded=true]')?.dataset.itemId === ${JSON.stringify(accepted.id)}
        && document.querySelector(${JSON.stringify(title)})?.value === ${JSON.stringify(accepted.title)}
        && !!document.querySelector('.item-save-actions .primary:enabled')`));
      issueSaveIndex = undefined;
      return;
    }
    await poll(() => evaluate(`(() => {
      if (document.querySelector('.project-view-nav [aria-current=page]')?.textContent === '文档') {
        return document.querySelector('.document-workspace .item-detail-heading > span')?.textContent.trim() === '已保存';
      }
      return !!document.querySelector('[data-issue-row] .item-title[aria-expanded=true]')
        && !!document.querySelector('.item-save-actions .primary:enabled');
    })()`));
    if (await evaluate("!!document.querySelector('.document-workspace .document-editing')?.getClientRects().length")) {
      await click('.item-detail-heading button', '阅读');
      await poll(() => evaluate("!!document.querySelector('.document-workspace .document-reading')?.getClientRects().length"));
    }
  };
  const selectValue = async (selector, value) => {
    const index = await evaluate(`[...document.querySelector(${JSON.stringify(selector)}).options].findIndex(option=>option.value===${JSON.stringify(value)})`);
    assert(index >= 0, `missing option ${value} in ${selector}`);
    await click(selector);
    for (const [key, code] of [['Home', 36], ...Array.from({ length: index }, () => ['ArrowDown', 40]), ['Enter', 13]]) for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code });
    await poll(() => evaluate(`document.querySelector(${JSON.stringify(selector)}).value===${JSON.stringify(value)}`));
  };
  const setIssueType = value => selectValue('select[aria-label="Issue 类型"]', value);
  const setStatus = value => selectValue('select[aria-label="工作项状态"]', value);
  const mention = async (selector, query) => {
    await fill(selector, query);
    const wanted = query.slice(query.lastIndexOf('@') + 1);
    await poll(() => evaluate(`document.querySelector('.reference-results:popover-open [role=option]')?.textContent.includes(${JSON.stringify(wanted)})`));
    await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(selector + ' .project-reference-token')})`));
    assert.equal(await evaluate(`${editorText(selector)}.includes(${JSON.stringify(`@${wanted} `)})`), true);
  };
  const canvasFillsView = async () => {
    await poll(() => evaluate("document.querySelector('.project-view-nav [aria-current=page]')?.textContent==='工作流'&&document.querySelectorAll('.react-flow__node').length===3"));
    const separator = await evaluate("(()=>{const header=document.querySelector('.project-header'),canvas=document.querySelector('.flow-wrap'),detail=document.querySelector('.session-detail'),width=parseFloat(getComputedStyle(header).borderBottomWidth),bottom=header.getBoundingClientRect().bottom;return {width,left:width+parseFloat(getComputedStyle(canvas).borderTopWidth),right:width+parseFloat(getComputedStyle(detail).borderTopWidth),aligned:Math.abs(canvas.getBoundingClientRect().top-bottom)<1&&(detail.hidden||Math.abs(detail.getBoundingClientRect().top-bottom)<1)};})()");
    assert(separator.width > 0, 'the shared toolbar must draw the separator');
    assert.equal(separator.left, separator.width, 'canvas must not add another border below the shared toolbar');
    assert.equal(separator.right, separator.width, 'details must share the same single separator');
    assert.equal(separator.aligned, true);
    assert.deepEqual(await evaluate("({divider:getComputedStyle(document.querySelector('.project-view-nav')).borderBottomWidth,activeUnderline:getComputedStyle(document.querySelector('.project-view-nav [aria-current=page]')).borderBottomWidth,background:getComputedStyle(document.querySelector('.project-view-nav')).backgroundColor})"), { divider: '0px', activeUnderline: '0px', background: theme.surface });
    const chrome = await evaluate("(()=>{const content=document.querySelector('.app-content'),r=content.getBoundingClientRect(),sidebar=document.querySelector('.workspace-sidebar'),s=sidebar.getBoundingClientRect();return {labels:[...document.querySelectorAll('.project-view-nav button')].map(e=>e.textContent),projectName:!!document.querySelector('.project-view-nav strong'),radius:getComputedStyle(content).borderTopLeftRadius,cornerClipped:!content.contains(document.elementFromPoint(r.left+1,r.top+1)),rightRadius:getComputedStyle(content).borderTopRightRadius,rightCornerClipped:!content.contains(document.elementFromPoint(r.right-1,r.top+1)),railBorder:getComputedStyle(document.querySelector('.icon-rail')).borderRightWidth,sidebarRadius:getComputedStyle(sidebar).borderTopRightRadius,sidebarCornerClipped:!sidebar.contains(document.elementFromPoint(s.right-1,s.top+1))};})()");
    assert.deepEqual(chrome, { labels: ['工作流', 'Issue', '文档'], projectName: false, radius: '12px', cornerClipped: true, rightRadius: '12px', rightCornerClipped: true, railBorder: '0px', sidebarRadius: '12px', sidebarCornerClipped: true });
    const bounds = await evaluate("(()=>{const view=document.querySelector('.workspace-view:not([hidden])').getBoundingClientRect(),header=document.querySelector('.project-header').getBoundingClientRect(),canvas=document.querySelector('.flow-wrap').getBoundingClientRect();return {viewBottom:view.bottom,canvasBottom:canvas.bottom,available:view.height-header.height,canvasHeight:canvas.height};})()");
    assert(Math.abs(bounds.canvasBottom - bounds.viewBottom) < 2, `workflow canvas must reach the view bottom: ${JSON.stringify(bounds)}`);
    assert(Math.abs(bounds.canvasHeight - bounds.available) < 2, 'canvas must use the remaining height below the header');
  };
  if (process.argv.includes('--issue-toolbar')) {
    await click('.project-card', project.name);
    await click('.project-view-nav button', 'Issue');
    await poll(() => evaluate("document.querySelector('.issue-table .management-empty')?.textContent.includes('还没有 Issue')"));
    const defaultTheme = await evaluate('document.documentElement.dataset.theme');
    await evaluate("document.documentElement.dataset.theme='dark'");
    await screenshot('issues-empty.png');
    const emptyLayout = await evaluate(`(() => {
      const cell = document.querySelector('.issue-table .management-empty');
      const scroll = document.querySelector('.issue-table-scroll');
      return { rowHeight: cell.getBoundingClientRect().height, bottomBorder: getComputedStyle(cell).borderBottomWidth, tableHeight: scroll.getBoundingClientRect().height };
    })()`);
    assert(emptyLayout.rowHeight <= 64 && emptyLayout.bottomBorder === '0px' && emptyLayout.tableHeight <= 112, JSON.stringify(emptyLayout));
    const openNewIssue = async () => {
      await click('.management-actions button', '新建Issue');
      await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(title)})`));
    };
    const closeIssue = async () => {
      await click('[aria-label="关闭 Issue 详情"]');
      await poll(() => evaluate("!document.querySelector('.management-detail')"));
    };
    const checkNoIssueDraft = async () => {
      assert.doesNotMatch(await evaluate("document.querySelector('.issue-table').textContent"), /草稿/);
      const results = await engine.command({ type: 'search_project_items', projectId: project.id, query: { kind: 'issue' } });
      assert.equal(results.projectItems.items.length, 0, 'opening or canceling the form creates no record');
    };
    await openNewIssue();
    await checkNoIssueDraft();
    assert.equal(await evaluate("document.querySelector('.item-save-actions .primary')?.textContent"), '创建 Issue');
    assert.equal(await evaluate("document.querySelector('.item-save-actions .primary')?.disabled"), true);
    await screenshot('issue-create-form.png');
    await fill(title, '随后清空');
    await fill(title, '');
    await evaluate('window.fixtureConfirm=window.confirm; window.confirm=()=>false');
    await click('.item-save-actions button', '取消');
    await poll(() => evaluate("!document.querySelector('.management-detail') && document.activeElement?.textContent==='新建Issue'"));
    await evaluate('window.confirm=window.fixtureConfirm; delete window.fixtureConfirm');
    await openNewIssue();
    await fill(title, '不保存的输入');
    await evaluate('window.fixtureConfirm=window.confirm; window.confirm=()=>false');
    await click('.project-view-nav button', '文档');
    assert.equal(await evaluate("document.querySelector('.project-view-nav [aria-current=page]').textContent"), 'Issue');
    assert.equal(await evaluate(editorText(title)), '不保存的输入');
    await click('.item-save-actions button', '取消');
    assert.equal(await evaluate(editorText(title)), '不保存的输入');
    await evaluate('window.confirm=()=>true');
    await closeIssue();
    await evaluate('window.confirm=window.fixtureConfirm; delete window.fixtureConfirm');
    await checkNoIssueDraft();
    await openNewIssue();
    assert.equal(await evaluate(editorText(title)), '');
    await closeIssue();
    await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(defaultTheme ?? 'light')}`);
    const seed = async (title, parentId = null, ownerId = null) => (await engine.command({ type: 'update_project_item', projectId: project.id, input: { request_id: crypto.randomUUID(), operation: 'create', kind: 'issue', title, parentId, ownerId } })).projectItem.item;
    const parent = await seed('筛选验收父项', null, 'user');
    const child = await seed('筛选验收子项', parent.id, 'user');
    const grandchildTitle = '筛选验收孙项需要在较窄的可用宽度里换行，同时保留 Issue 编号与状态';
    const grandchild = await seed(grandchildTitle, child.id);
    await click('.management-actions button', '刷新');
    await poll(() => evaluate("document.querySelectorAll('.issue-table [data-issue-row]').length===3"));
    await openNewIssue();
    await fill(title, '独立验收项');
    rejectIssueCreation = true;
    await click('.item-save-actions .primary', '创建 Issue');
    await poll(() => evaluate("document.querySelector('.management-detail .inline-error')?.textContent.includes('保存未完成，输入仍在当前窗口')"));
    assert.equal(await evaluate(editorText(title)), '独立验收项');
    assert.equal(await evaluate("document.querySelectorAll('.issue-table [data-issue-row]').length"), 3);
    await save();
    await saved();
    const savedIndependent = await engine.command({ type: 'search_project_items', projectId: project.id, query: { kind: 'issue', text: '独立验收项' } });
    assert.equal(savedIndependent.projectItems.items.length, 1);
    const [independent] = savedIndependent.projectItems.items;
    await fill(body, '切换后消失的正文');
    await evaluate('window.fixtureConfirm=window.confirm; window.confirm=()=>false');
    await click('.management-row-main', '筛选验收父项');
    assert.equal(await evaluate(editorText(title)), independent.title);
    assert.equal(await evaluate(editorText(body)), '切换后消失的正文');
    await evaluate('window.confirm=()=>true');
    await click('.management-row-main', '筛选验收父项');
    await poll(() => evaluate(`${editorText(title)} === '筛选验收父项'`));
    await evaluate('window.confirm=window.fixtureConfirm; delete window.fixtureConfirm');
    await click('.management-row-main', independent.title);
    await poll(() => evaluate(`${editorText(title)} === ${JSON.stringify(independent.title)}`));
    assert.equal(await evaluate(editorText(body)), '');
    await fill(body, '仍在编辑的本地内容');
    await engine.command({ type: 'update_project_item', projectId: project.id, input: {
      request_id: 'external-edit-for-issue-form', operation: 'edit', id: independent.id, expected_revision: independent.revision, body: '外部保存的正文',
    } });
    await click('.management-actions button', '刷新');
    await poll(() => evaluate("document.querySelector('.draft-conflict')?.textContent.includes('内容已有新版本')"));
    assert.equal(await evaluate(editorText(body)), '仍在编辑的本地内容');
    await evaluate('window.fixtureConfirm=window.confirm; window.confirm=()=>true');
    await closeIssue();
    await evaluate('window.confirm=window.fixtureConfirm; delete window.fixtureConfirm');
    await poll(() => evaluate("document.querySelectorAll('.issue-table [data-issue-row]').length===4"));
    await issueToolbar();
    const gate = { text: '独立验收项', ...Promise.withResolvers() };
    keywordSearchGate = gate;
    await fill('input[aria-label="搜索工作项"]', gate.text);
    await poll(() => gate.entered);
    await fill('input[aria-label="搜索工作项"]', grandchildTitle);
    await selectValue('select[aria-label="筛选 Issue 负责人"]', ':unassigned');
    const displayed = () => evaluate("[...document.querySelectorAll('.issue-table [data-issue-row]')].map(row=>row.dataset.issueRow)");
    await poll(async () => JSON.stringify(await displayed()) === JSON.stringify([parent.id, child.id, grandchild.id]));
    gate.resolve(); await poll(() => gate.responded);
    await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    assert.deepEqual(await displayed(), [parent.id, child.id, grandchild.id], 'a delayed search cannot replace results for the latest query');
    assert.deepEqual(await evaluate("[...document.querySelectorAll('.issue-table .todo-context')].map(tag=>tag.textContent)"), ['上级', '上级']);
    await screenshot('issues-toolbar-filtered.png');

    const outdated = { text: gate.text, ...Promise.withResolvers() };
    keywordSearchGate = outdated;
    await fill('input[aria-label="搜索工作项"]', outdated.text);
    await poll(() => outdated.entered);
    await fill('input[aria-label="搜索工作项"]', grandchildTitle);
    await poll(async () => JSON.stringify(await displayed()) === JSON.stringify([parent.id, child.id, grandchild.id]));
    outdated.reject(Error('前一次搜索的迟到错误'));
    await poll(() => outdated.responded);
    await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    assert.deepEqual(await displayed(), [parent.id, child.id, grandchild.id]);
    assert.equal(await evaluate('document.body.textContent.includes("前一次搜索的迟到错误")'), false);

    const failing = { text: gate.text, ...Promise.withResolvers() };
    keywordSearchGate = failing;
    await fill('input[aria-label="搜索工作项"]', failing.text);
    await poll(() => failing.entered);
    assert.deepEqual(await displayed(), [], 'the pending query cannot show rows from the previous search');
    failing.reject(Error('Fixture Issue search error'));
    await poll(() => evaluate("document.querySelector('.issue-search-feedback')?.textContent.includes('搜索失败')"));
    assert.match(await evaluate("document.querySelector('.issue-search-feedback').textContent"), /Fixture Issue search error/);
    assert.equal(await evaluate("!!document.querySelector('.error-banner')"), false);
    assert.deepEqual(await displayed(), [], 'a failed query cannot show rows from the previous search');
    await screenshot('issues-search-retry.png');
    keywordSearchGate = undefined;
    await click('.issue-search-feedback button', '重试搜索');
    await poll(async () => JSON.stringify(await displayed()) === JSON.stringify([independent.id]));
    assert(await evaluate("document.activeElement.matches('.issue-search input') && !document.querySelector('.issue-search-feedback')"));

    const leftView = { text: grandchildTitle, ...Promise.withResolvers() };
    keywordSearchGate = leftView;
    await fill('input[aria-label="搜索工作项"]', leftView.text);
    await poll(() => leftView.entered);
    projectListGate = Promise.withResolvers();
    await click('.project-view-nav button', '工作流');
    await poll(() => projectListGate.entered);
    leftView.reject(Error('离开 Issue 后才返回的错误'));
    await poll(() => leftView.responded);
    await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    const reopened = { text: leftView.text, ...Promise.withResolvers() };
    keywordSearchGate = reopened;
    await click('.project-view-nav button', 'Issue');
    assert.equal(await evaluate("document.querySelector('.issue-search input').value"), leftView.text);
    assert.equal(await evaluate("!!document.querySelector('.issue-search-feedback')"), false);
    await poll(() => reopened.entered);
    reopened.resolve();
    projectListGate.resolve();
    projectListGate = undefined;
    keywordSearchGate = undefined;
    await poll(async () => JSON.stringify(await displayed()) === JSON.stringify([parent.id, child.id, grandchild.id]));

    const beforeSettings = { text: grandchildTitle, ...Promise.withResolvers() };
    keywordSearchGate = beforeSettings;
    await click('.management-actions button', '刷新');
    await poll(() => beforeSettings.entered);
    await click('.icon-rail button[aria-label="设置"]');
    await poll(() => evaluate('!!document.querySelector(".project-settings-shell")'));
    beforeSettings.reject(Error('进入设置后才返回的错误'));
    await poll(() => beforeSettings.responded);
    const afterSettings = { text: grandchildTitle, ...Promise.withResolvers() };
    keywordSearchGate = afterSettings;
    await click('.icon-rail button[aria-label="项目"]');
    assert.equal(await evaluate("document.querySelector('.issue-search input').value"), grandchildTitle);
    assert.equal(await evaluate("!!document.querySelector('.issue-search-feedback')"), false);
    await poll(() => afterSettings.entered);
    assert.deepEqual(await displayed(), [], 'Returning from settings waits for a fresh query before showing rows');
    afterSettings.resolve();
    keywordSearchGate = undefined;
    await poll(async () => JSON.stringify(await displayed()) === JSON.stringify([parent.id, child.id, grandchild.id]));
    await poll(() => evaluate("!!document.querySelector('#sidebar-project-list button[aria-current=page]:enabled')"));
    await evaluate("document.querySelector('#sidebar-project-list button[aria-current=page]').focus()");
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'F10', code: 'F10', windowsVirtualKeyCode: 121, modifiers: 8 });
    await poll(() => evaluate("!!document.querySelector('#project-operations-menu[role=menu]')"));
    await evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    assert.deepEqual(await displayed(), [parent.id, child.id, grandchild.id], 'Opening the sidebar menu keeps the visible search results');
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await poll(() => evaluate("!document.querySelector('#project-operations-menu[role=menu]')"));
    await checkClearIssueSearch();
    assert.deepEqual(await displayed(), [parent.id, child.id, grandchild.id, independent.id]);
    await rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
    await poll(() => evaluate('innerWidth===880&&innerHeight===576&&devicePixelRatio===1.25&&document.documentElement.scrollWidth===innerWidth'));
    await issueToolbar();
    const geometry = await evaluate(`(() => {
      const list = document.querySelector('.issue-table-scroll');
      const parent = list.querySelector('[data-issue-row="${parent.id}"]');
      const row = list.querySelector('[data-issue-row="${grandchild.id}"]');
      const title = row.querySelector('.issue-title strong');
      const bounds = list.getBoundingClientRect(), headers = [...list.querySelectorAll('th')];
      const text = document.createRange(); text.selectNodeContents(title);
      const wrapped = text.getBoundingClientRect(), titleBounds = title.getBoundingClientRect();
      return { contained: bounds.right <= innerWidth && headers[1].getBoundingClientRect().right < bounds.right,
        aligned: [...row.cells].every((cell, index) => Math.abs(cell.getBoundingClientRect().left - headers[index].getBoundingClientRect().left) < 1),
        overflow: list.scrollWidth > list.clientWidth, compact: parent.getBoundingClientRect().height === 36,
        fullTitle: title.textContent, wraps: text.getClientRects().length > 1 && wrapped.bottom <= titleBounds.bottom && wrapped.right <= titleBounds.right,
        unassigned: row.cells[5].textContent.trim() };
    })()`);
    assert.deepEqual(geometry, { contained: true, aligned: true, overflow: true, compact: true, fullTitle: grandchildTitle, wraps: true, unassigned: '未分配' });
    await screenshot('issues-toolbar-narrow.png');
    await evaluate("document.querySelector('.issue-table-scroll').focus()");
    for (let step = 0; step < 8; step++) await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await poll(() => evaluate("(()=>{const list=document.querySelector('.issue-table-scroll'),right=list.querySelector('th:last-child').getBoundingClientRect().right;return list.scrollLeft>0&&right<=list.getBoundingClientRect().right;})()"));
    await rpc('Emulation.clearDeviceMetricsOverride');
    checks.push('Issue creation stays in the form until saved, cancels without creating a row, and preserves failed submissions for retry', 'Issue filters retain ancestry and reject delayed responses, each clear action restores focus, and the narrow tree table scrolls by keyboard');
  } else await checkProjectItems();
  async function checkProjectItems() {
  console.log('Electron: opening fixture project');
  await click('.project-card', project.name); await canvasFillsView(); await evaluate("window.sharedProjectNavigation=document.querySelector('.project-view-nav');true");
  await evaluate("[...document.querySelectorAll('.project-view-nav button')].find(b=>b.textContent==='Issue').focus()");
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  const assertTabFocus = async label => {
    assert.deepEqual(await evaluate(`(() => {
      const tab = document.activeElement, style = getComputedStyle(tab);
      const selected = document.querySelector('.project-view-nav [aria-current=page]');
      const selectedBackground = getComputedStyle(selected).backgroundColor;
      return { label: tab.textContent, focus: tab.matches(':focus-visible'), outline: style.outlineStyle,
        width: style.outlineWidth, offset: style.outlineOffset, color: style.outlineColor,
        selected: selected.textContent, selectedBackground, sameFill: style.backgroundColor === selectedBackground };
    })()`), { label, focus: true, outline: 'solid', width: '2px', offset: '-2px', color: theme.accent,
      selected: '工作流', selectedBackground: theme.accentBg, sameFill: label === '工作流' });
  };
  await assertTabFocus('文档');
  await screenshot('project-tabs-keyboard-focus.png');
  await evaluate("document.querySelector('.project-view-nav button').focus()");
  for (const label of ['工作流', 'Issue', '文档']) {
    await assertTabFocus(label);
    if (label !== '文档') for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
  }
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await poll(() => evaluate("document.querySelector('.project-view-nav [aria-current=page]').textContent==='文档'"));
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  assert.equal(await evaluate("(()=>{const s=getComputedStyle(document.activeElement);return matchMedia('(forced-colors:active)').matches&&s.outlineStyle==='solid'&&parseFloat(s.outlineWidth)>0&&parseFloat(s.outlineOffset)+parseFloat(s.outlineWidth)<=0;})()"), true);
  await rpc('Emulation.setEmulatedMedia', { features: [] });
  await choose('工作流'); await canvasFillsView();
  checks.push('keyboard focus uses an inset accent outline, Enter activates, forced-colour focus stays visible, and pointer selection matches keyboard activation');
  await poll(() => evaluate("!document.querySelector('#sidebar-project-list [aria-current=page]').disabled"));
  slowReads = true;
  await evaluate("(()=>{window.stopTransitions=[];const sample=()=>{const b=[...document.querySelectorAll('.project-controls button')].find(e=>e.textContent==='停止本轮');if(b)window.stopTransitions.push({disabled:b.disabled,project:document.querySelector('#sidebar-project-list [aria-current=page]')?.textContent})};window.stopObserver=new MutationObserver(sample);window.stopObserver.observe(document.querySelector('.app-content'),{subtree:true,childList:true,attributes:true,attributeFilter:['disabled']});sample();})()");
  for (const name of [switchProject.name, project.name, switchProject.name, project.name]) {
    await click('#sidebar-project-list button', name);
    await poll(() => evaluate(`document.querySelector('#sidebar-project-list [aria-current=page]')?.textContent===${JSON.stringify(name)}&&!document.querySelector('#sidebar-project-list [aria-current=page]').disabled`));
    if (name === switchProject.name) {
      assert.equal(await evaluate("document.querySelectorAll('.conversation-node').length"), 0);
      await click('[aria-label="收起节点详情"]');
      await poll(() => evaluate("document.querySelector('#node-details-drawer').hidden&&document.activeElement===document.querySelector('.flow-wrap')"));
    }
  }
  const stopTransitions = await evaluate('window.stopObserver.disconnect();const rows=window.stopTransitions;delete window.stopObserver;delete window.stopTransitions;rows');
  assert(stopTransitions.length && stopTransitions.every(row=>row.disabled), `read-only project switching must not enable Stop: ${JSON.stringify(stopTransitions)}`);
  slowReads = false;
  await evaluate("window.sharedProjectNavigation=document.querySelector('.project-view-nav');true");
  blockSend = true;
  await fill('#task-instruction', '受控待响应输入'); await click('.node-composer .primary', '发送');
  await poll(() => !!cancelSend);
  await openWorkflowCanvasMenu({ evaluate, poll, rpc });
  await click('[role=menuitem]', '项目会话历史');
  await poll(() => evaluate("!!document.querySelector('dialog[open][aria-label=\"项目会话历史\"]')"));
  await click('dialog[open] button[aria-label="关闭弹窗"]');
  assert.equal(await evaluate("[...document.querySelectorAll('.project-controls button')].find(e=>e.textContent==='停止本轮').disabled"), false, 'pending execution stays stoppable before a running snapshot');
  await click('.project-controls button', '停止本轮');
  await poll(() => evaluate("!document.querySelector('#sidebar-project-list [aria-current=page]').disabled"));
  assert.equal(await evaluate(editorText('#task-instruction')), '受控待响应输入');
  await fill('#task-instruction', '');
  if (await evaluate("!!document.querySelector('.error-banner')")) await click('[aria-label="关闭错误提示"]');
  checks.push('read-only project switches keep inactive Stop stable; held execution stays stoppable and cancelled transport preserves the draft');
  const graph = (await engine.command({ type: 'snapshot' })).snapshot.selected;
  for (const view of ['Issue', '文档']) { await choose(view); await choose('工作流'); await canvasFillsView(); }
  assert.equal(await evaluate("[...document.querySelectorAll('.project-controls button')].some(button=>button.textContent==='节点详情')"), false);
  await fill('#task-instruction', '节点详情收起草稿');
  await click('[aria-label="收起节点详情"]'); await canvasFillsView();
  await poll(() => evaluate("document.activeElement?.matches('.flow-wrap [aria-label=展开节点详情]')"));
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
  await canvasFillsView();
  await evaluate("document.querySelector('.react-flow__node-conversation').focus()");
  for (const type of ['keyDown','keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await poll(() => evaluate("!document.querySelector('#node-details-drawer').hidden"));
  assert.equal(await evaluate(editorText('#task-instruction')), '节点详情收起草稿');
  await fill('#task-instruction', '');
  for (const type of ['keyDown','keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await poll(() => evaluate("document.querySelector('#node-details-drawer').hidden && document.activeElement?.matches('.flow-wrap [aria-label=展开节点详情]')"));
  await click('.react-flow__node-conversation h3'); await canvasFillsView();
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1280, height: 760, deviceScaleFactor: 1.5, mobile: false }); await canvasFillsView();
  await rpc('Emulation.clearDeviceMetricsOverride'); await canvasFillsView();
  const afterLayoutChecks = (await engine.command({ type: 'snapshot' })).snapshot.selected;
  assert.deepEqual(afterLayoutChecks.nodes, graph.nodes); assert.deepEqual(afterLayoutChecks.edges, graph.edges); assert.deepEqual(afterLayoutChecks.edgeLayouts, graph.edgeLayouts);
  await screenshot('workflow-full-height.png'); checks.push('project navigation, rounded content and full-height workflow across views, details toggle and viewport resize');
  await choose('Issue');
  await issueToolbar();
  assert.equal(await evaluate("Math.abs(document.querySelector('.project-workspace').getBoundingClientRect().right-window.innerWidth)<2"), true, 'project views must occupy the full available workspace');
  assert.equal(await evaluate("!!document.querySelector('table[aria-label=\"Issue 列表\"]')&&!document.querySelector('.management-detail')"), true);
  const legacyParent = (await engine.command({ type: 'update_project_item', projectId: project.id, input: { request_id: 'seed-legacy-parent', operation: 'create', kind: 'todo', title: '验收父项', body: '建立完整的项目管理验收' } })).projectItem.item;
  await click('.management-actions button', '刷新'); await poll(() => evaluate("document.querySelector('.issue-title')?.textContent.includes('验收父项')"));
  await click('.management-row-main', '验收父项');
  await poll(() => evaluate("!!document.querySelector('select[aria-label=\"Issue 类型\"]')")); await saved();
  assert.equal(await evaluate("document.querySelector('select[aria-label=\"Issue 类型\"]').value"), 'task', 'legacy Todo defaults to ordinary task in the unified Issue detail');
  await fill('[aria-label="Issue 评论"][contenteditable]', '旧待办现在也能在 Issue 中讨论'); await click('.item-comments button', '发表评论');
  await poll(() => evaluate("document.querySelector('.item-comments article')?.textContent.includes('旧待办现在也能在 Issue 中讨论')"));
  await singleEditingLayout();
  await evaluate("document.querySelector('.management-detail').scrollTop=0");
  await screenshot('todo-editing.png');
  await click('.item-detail-actions button', '子 Issue'); await fill(title, '验证子项'); await singleEditingLayout(); await save(); await saved();
  await click('.item-detail-actions button', '子 Issue'); await fill(title, '验证孙项'); await save(); await saved();
  await click('.management-row-main', '验收父项'); await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验收父项'`));
  await click('.item-detail-actions button', '子 Issue'); await fill(title, '验证兄弟项'); await save(); await saved();
  const todoItems = (await engine.command({ type: 'search_project_items', projectId: project.id, query: { kind: 'issue' } })).projectItems.items;
  const parentTodoId = todoItems.find(item => item.title === '验收父项').id, childTodoId = todoItems.find(item => item.title === '验证子项').id, grandTodoId = todoItems.find(item => item.title === '验证孙项').id, siblingTodoId = todoItems.find(item => item.title === '验证兄弟项').id;
  assert.equal(parentTodoId, legacyParent.id);
  assert(todoItems.filter(item => item.id !== parentTodoId).every(item => item.kind === 'issue' && item.issueType === 'task'), 'new child work uses canonical ordinary-task Issues under a legacy parent');
  const todoOrder = () => evaluate("[...document.querySelectorAll('.todo-table tr[data-todo-id]')].map(row=>row.dataset.todoId)");
  await click('[aria-label="关闭 Issue 详情"]'); await poll(() => evaluate("!document.querySelector('.management-detail')"));
  assert.deepEqual(await todoOrder(), [parentTodoId, childTodoId, grandTodoId, siblingTodoId]);
  const indents = await evaluate("[...document.querySelectorAll('.todo-table tr[data-todo-id]')].map(row=>parseFloat(getComputedStyle(row.cells[0]).paddingLeft))");
  assert(indents[0] < indents[1] && indents[1] < indents[2] && indents[1] === indents[3]);
  await issueToolbar();
  await click('[aria-label="折叠 T-1 验收父项"]'); await poll(() => evaluate("document.querySelectorAll('.todo-table tr[data-todo-id]').length===1"));
  assert.equal(await evaluate("!!document.querySelector('.management-detail')"), false, 'folding does not open the parent detail');
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await poll(() => evaluate("document.querySelectorAll('.todo-table tr[data-todo-id]').length===4"));
  await click('[aria-label="折叠 T-1 验收父项"]'); await fill('input[aria-label="搜索工作项"]', '验证孙项');
  await poll(() => evaluate("document.querySelectorAll('.todo-table tr[data-todo-id]').length===3"));
  assert.deepEqual(await todoOrder(), [parentTodoId, childTodoId, grandTodoId]);
  assert.equal(await evaluate("document.querySelectorAll('.todo-context').length===2&&[...document.querySelectorAll('.tree-toggle[aria-expanded]')].every(e=>e.disabled&&e.getAttribute('aria-expanded')==='true')"), true);
  await fill('input[aria-label="搜索工作项"]', ''); await poll(() => evaluate("document.querySelectorAll('.todo-table tr[data-todo-id]').length===1"));
  await click('[aria-label="展开 T-1 验收父项"]');
  await click('.management-row-main', '验证孙项'); await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验证孙项'`));
  await setStatus('done');
  await fill('input[aria-label="处理说明"]', '完成叶子 Issue的树形进度验收'); await save(); await saved();
  await poll(() => evaluate(`document.querySelector('tr[data-todo-id="${parentTodoId}"] .todo-progress').textContent==='1/2'&&document.querySelector('tr[data-todo-id="${childTodoId}"] .todo-progress').textContent==='1/1'`));
  await click('[aria-label="关闭 Issue 详情"]');
  await click('[aria-label="折叠 T-1 验收父项"]');
  assert.equal(await evaluate("document.querySelector('.todo-progress').textContent"), '1/2');
  await click('[aria-label="展开 T-1 验收父项"]');
  checks.push('Todo tree table shows three levels, accessible folding, search ancestry and stable collapse state, with whole-subtree leaf progress');
  await selectValue('select[aria-label="筛选 Issue 状态"]', 'done');
  assert.deepEqual(await todoOrder(), [parentTodoId, childTodoId, grandTodoId], 'A matching grandchild keeps both ancestors visible');
  await screenshot('issues-filtered.png');
  await selectValue('select[aria-label="筛选 Issue 负责人"]', 'user');
  await poll(() => evaluate("document.querySelector('.issue-table').textContent.includes('没有匹配的 Issue')"));
  await click('button[aria-label="清除负责人筛选"]');
  assert.deepEqual(await todoOrder(), [parentTodoId, childTodoId, grandTodoId]);
  await fill('input[aria-label="搜索工作项"]', '验证兄弟项');
  await poll(() => evaluate("document.querySelector('.issue-table').textContent.includes('没有匹配的 Issue')"));
  await click('button[aria-label="清除状态筛选"]');
  await poll(async () => JSON.stringify(await todoOrder()) === JSON.stringify([parentTodoId, siblingTodoId]));
  await selectValue('select[aria-label="筛选 Issue 负责人"]', ':unassigned');
  assert.deepEqual(await todoOrder(), [parentTodoId, siblingTodoId]);
  await checkClearIssueSearch();
  await poll(async () => (await todoOrder()).length === 4);
  checks.push('Issue status and owner filters combine with keyword search and retain ancestry');
  await click('.management-row-main', '验证兄弟项'); await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验证兄弟项'`));
  await setStatus('canceled'); await fill('input[aria-label="处理说明"]', '取消的工作不计为已交付'); await save(); await saved();
  await poll(() => evaluate(`document.querySelector('tr[data-todo-id="${parentTodoId}"] .todo-progress').textContent==='1/1'`));
  assert.equal(await evaluate(`document.querySelector('tr[data-todo-id="${siblingTodoId}"] .item-status').textContent`), '已取消');
  await setStatus('open'); await fill('input[aria-label="处理说明"]', '重开后继续验证树操作'); await save(); await saved();
  await poll(() => evaluate(`document.querySelector('tr[data-todo-id="${parentTodoId}"] .todo-progress').textContent==='1/2'`));
  checks.push('canceling excludes a leaf from delivered progress and reopening restores outstanding work');
  await dragTodo(siblingTodoId, childTodoId, 'before');
  await poll(async () => JSON.stringify(await todoOrder()) === JSON.stringify([parentTodoId, siblingTodoId, childTodoId, grandTodoId]));
  assert.equal((await engine.command({ type: 'get_project_item', projectId: project.id, itemId: siblingTodoId })).projectItem.item.parentId, parentTodoId);
  await dragTodo(siblingTodoId, childTodoId, 'after', grandTodoId);
  await poll(async () => JSON.stringify(await todoOrder()) === JSON.stringify([parentTodoId, childTodoId, grandTodoId, siblingTodoId]));
  await dragTodo(siblingTodoId, childTodoId, 'before');
  await poll(async () => JSON.stringify(await todoOrder()) === JSON.stringify([parentTodoId, siblingTodoId, childTodoId, grandTodoId]));
  checks.push('Issue row before/after indicators support sibling insertion without changing parent');
  await fill(body, '排序前待保存的正文');
  await dragTodo(siblingTodoId, childTodoId);
  await poll(() => evaluate("document.querySelector('.management-detail .inline-error')?.textContent.includes('先保存 Issue 的修改')"));
  assert.equal((await engine.command({ type: 'get_project_item', projectId: project.id, itemId: siblingTodoId })).projectItem.item.parentId, parentTodoId);
  await click('.management-row-main', '验证兄弟项');
  await poll(() => evaluate(`${editorText('.management-detail [aria-label="工作项正文"][contenteditable]')}==='排序前待保存的正文'&&!document.querySelector('.management-detail .inline-error')`));
  await save(); await saved(); await dragTodo(siblingTodoId, childTodoId);
  await poll(() => evaluate(`document.querySelector('tr[data-todo-id="${siblingTodoId}"] .management-row-main').getAttribute('aria-label').includes('第3级')`));
  await dragTodo(siblingTodoId, null);
  await poll(() => evaluate(`document.querySelector('tr[data-todo-id="${siblingTodoId}"] .management-row-main').getAttribute('aria-label').includes('第1级')`));
  await poll(() => evaluate("!document.querySelector('select[aria-label=\"父 Issue\"]').disabled"));
  await evaluate(`(()=>{const select=document.querySelector('select[aria-label="父 Issue"]');select.value=${JSON.stringify(parentTodoId)};select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await poll(async () => (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: siblingTodoId })).projectItem.item.parentId === parentTodoId);
  await poll(() => evaluate(`document.querySelector('tr[data-todo-id="${siblingTodoId}"] .management-row-main').getAttribute('aria-label').includes('第2级')&&!document.querySelector('select[aria-label="父 Issue"]').disabled`));
  await dragTodo(siblingTodoId, grandTodoId, 'after');
  await poll(async () => (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: siblingTodoId })).projectItem.item.parentId === childTodoId);
  await dragTodo(siblingTodoId, childTodoId, 'before');
  await poll(async () => JSON.stringify(await todoOrder()) === JSON.stringify([parentTodoId, siblingTodoId, childTodoId, grandTodoId]));
  const beforeSelfDrop = (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: siblingTodoId })).projectItem.item;
  await dragTodo(siblingTodoId, siblingTodoId);
  assert.equal((await engine.command({ type: 'get_project_item', projectId: project.id, itemId: siblingTodoId })).projectItem.item.revision, beforeSelfDrop.revision, 'self drop does not write a move');
  assert.deepEqual(await todoOrder(), [parentTodoId, siblingTodoId, childTodoId, grandTodoId]);
  await reorderByKeyboard(siblingTodoId, 'ArrowDown');
  await poll(async () => JSON.stringify(await todoOrder()) === JSON.stringify([parentTodoId, childTodoId, grandTodoId, siblingTodoId]));
  assert.equal(await evaluate("document.activeElement?.dataset.itemId"), siblingTodoId);
  await reorderByKeyboard(siblingTodoId, 'ArrowUp');
  await poll(async () => JSON.stringify(await todoOrder()) === JSON.stringify([parentTodoId, siblingTodoId, childTodoId, grandTodoId]));
  assert.equal(await evaluate("document.activeElement?.dataset.itemId"), siblingTodoId);
  checks.push('cross-parent positional drops, self-drop no-op and Alt-arrow sibling moves use the same ordering with stable focus');
  await click('[aria-label="关闭 Issue 详情"]');
  await poll(() => evaluate(`document.activeElement?.dataset.itemId===${JSON.stringify(siblingTodoId)}`));
  await screenshot('todos-tree-table.png');
  await rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
  await poll(()=>evaluate("innerWidth===880&&innerHeight===576&&devicePixelRatio===1.25&&document.documentElement.scrollWidth===innerWidth"));
  await issueToolbar();
  assert.equal(await evaluate("(()=>{const s=document.querySelector('.item-table-scroll'),title=document.querySelector('.todo-table tr[data-todo-id] .management-row-main');return s.scrollWidth>=s.clientWidth&&title.getBoundingClientRect().width>100&&document.documentElement.scrollWidth===innerWidth;})()"), true);
  await click('.management-row-main', '验证孙项'); await poll(() => evaluate("getComputedStyle(document.querySelector('.management-list')).display==='none'"));
  await singleEditingLayout(); await screenshot('todo-editing-narrow.png');
  await click('[aria-label="关闭 Issue 详情"]'); await poll(() => evaluate("!document.querySelector('.management-detail')"));
  await screenshot('todos-tree-narrow.png'); await rpc('Emulation.clearDeviceMetricsOverride');
  checks.push('Todo sibling order, guarded drag/reparent/root drop, parent selector, focus restoration and narrow layout');
  await choose('Issue');
  assert.equal(await evaluate("!!document.querySelector('table[aria-label=\"Issue 列表\"]')&&!document.querySelector('.management-detail')"), true, 'Issue entry starts with a table and no empty detail pane');
  assert.deepEqual(await evaluate("({divider:getComputedStyle(document.querySelector('.project-view-nav')).borderBottomWidth,activeUnderline:getComputedStyle(document.querySelector('.project-view-nav [aria-current=page]')).borderBottomWidth,archiveFilter:!!document.querySelector('.management-filters input[type=checkbox]')})"), { divider: '0px', activeUnderline: '0px', archiveFilter: false });
  await click('.management-actions button', '新建Issue'); await fill(title, '验收引用问题');
  await singleEditingLayout();
  assert.equal(await evaluate("!!document.querySelector('.item-dispatch')"), false, 'an unsaved Issue has no persistent identity to hand off');
  assert.deepEqual(await evaluate("[...document.querySelector('select[aria-label=\"Issue 类型\"]').options].map(option=>option.textContent)"), ['普通任务', '缺陷', '功能改进', '需求']);
  assert.equal(await evaluate("document.querySelector('select[aria-label=\"Issue 类型\"]').value"), 'task');
  await setIssueType('requirement');
  await mention(body, '@T-1'); await save(); await saved();
  await singleEditingLayout(); await screenshot('issue-editing.png');
  assert.equal(await evaluate("!!document.querySelector('.item-dispatch')"), true, 'saved Issues expose explicit node handoff');
  assert.equal(await evaluate("!!document.querySelector('.item-archive')"), false, 'active Issues have no archive action');
  const issueItem = (await engine.command({ type: 'search_project_items', projectId: project.id, query: { kind: 'issue' } })).projectItems.items.find(item => item.title === '验收引用问题');
  const issueId = issueItem.id, issueNumber = itemNumber(issueItem);
  assert.match((await engine.command({ type: 'get_project_item', projectId: project.id, itemId: issueId })).projectItem.item.body, /mixcat:\/\//);
  assert.equal((await engine.command({ type: 'get_project_item', projectId: project.id, itemId: issueId })).projectItem.item.issueType, 'requirement');
  await setIssueType('bug'); await save(); await saved();
  await setIssueType('requirement'); await save(); await saved();
  checks.push('requirement Issue type can be selected for creation and editing');
  await click('[aria-label="关闭 Issue 详情"]');
  await poll(() => evaluate("!document.querySelector('.management-detail')"));
  const issueTableState = await evaluate(`(()=>{const table=document.querySelector('.issue-table'),list=document.querySelector('.management-list').getBoundingClientRect(),body=document.querySelector('.management-body').getBoundingClientRect();return {headers:[...table.querySelectorAll('th')].map(e=>e.textContent),row:[...table.querySelector('tr[data-todo-id="${issueId}"]').cells].map(e=>e.textContent),fullWidth:Math.abs(list.width-body.width)<2};})()`);
  assert.deepEqual(issueTableState.headers, ['标题', '状态', '类型', '进度', '优先级', '负责人', '更新时间']);
  assert.deepEqual(issueTableState.row.slice(1, 6), ['待处理', '需求', '—', '普通', '未分配']); assert.equal(issueTableState.fullWidth, true);
  assert.equal(await evaluate("/\\d+ 个 Issue/.test(document.querySelector('.management-filters').textContent)"), false, 'Issue toolbar omits the count');
  await issueToolbar();
  const issueDensity = await evaluate(`(() => {
    const th = document.querySelector('.issue-table th'), style = getComputedStyle(th);
    return { header: th.offsetHeight, sort: th.querySelector('.issue-sort-button').offsetHeight,
      divider: style.borderBottomWidth, background: style.backgroundColor,
      row: document.querySelector('.issue-table tbody tr').getBoundingClientRect().height,
      title: document.querySelector('.issue-title').getBoundingClientRect().height };
  })()`);
  assert.deepEqual(issueDensity, { header: 33, sort: 32, divider: '1px', background: theme.subtle, row: 36, title: 34 });
  await poll(() => evaluate(`document.activeElement?.dataset.issueId===${JSON.stringify(issueId)}`));
  await screenshot('issues-table.png');
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验收引用问题'`));
  assert.equal(await evaluate("document.activeElement===document.querySelector('.management-detail')"), true, 'opening transfers focus into the detail');
  const originalIssueDisplay = await evaluate(editorText(body));
  const originalIssueBody = (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: issueId })).projectItem.item.body;
  await fill(body, '尚未保存的正文'); await fill('[aria-label="Issue 评论"][contenteditable]', '尚未发布的讨论');
  await evaluate('window.fixtureConfirm=window.confirm; window.confirm=()=>false');
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  assert.equal(await evaluate(editorText(body)), '尚未保存的正文');
  assert.equal(await evaluate(editorText('[aria-label="Issue 评论"]')), '尚未发布的讨论');
  await evaluate('window.confirm=()=>true');
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await evaluate('window.confirm=window.fixtureConfirm; delete window.fixtureConfirm');
  await poll(() => evaluate("!document.querySelector('.management-detail')"));
  assert.equal(await evaluate(`document.querySelector('.issue-title[data-issue-id="${issueId}"]').textContent.includes('草稿')`), false);
  await click(`.issue-table tr[data-todo-id="${issueId}"] td:nth-child(3)`);
  await poll(() => evaluate(`${editorText(body)}===${JSON.stringify(originalIssueDisplay)}`));
  await singleEditingLayout();
  assert.equal(await evaluate(editorText('[aria-label="Issue 评论"]')), '');
  await fill(body, '@T-1');
  await poll(() => evaluate("!!document.querySelector('.reference-results')"));
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  assert.equal(await evaluate("!!document.querySelector('.management-detail')&&!document.querySelector('.reference-results')"), true, 'Escape first dismisses reference suggestions');
  await fill(body, originalIssueBody); await fill('[aria-label="Issue 评论"][contenteditable]', ''); await save(); await saved();
  await click('[aria-label="关闭 Issue 详情"]'); await click('.issue-title', '验收引用问题');
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验收引用问题'`));
  assert.equal(await evaluate("(()=>{const s=document.querySelector('.issue-table-scroll');return s.scrollWidth>s.clientWidth&&document.documentElement.scrollWidth===window.innerWidth;})()"), true, 'split view confines table scrolling to the list');
  await screenshot('issues-detail.png');
  await rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
  await poll(()=>evaluate("innerWidth===880&&innerHeight===576&&devicePixelRatio===1.25&&document.documentElement.scrollWidth===innerWidth"));
  assert.equal(await evaluate("(()=>{const d=document.querySelector('.management-detail').getBoundingClientRect(),b=document.querySelector('.management-body').getBoundingClientRect();return d.width<=b.width&&d.right<=window.innerWidth&&getComputedStyle(document.querySelector('.management-list')).display==='none';})()"), true, 'narrow windows give the detail the available width');
  await singleEditingLayout();
  await screenshot('issues-detail-narrow.png');
  await click('[aria-label="关闭 Issue 详情"]');
  await poll(() => evaluate("!document.querySelector('.management-detail')"));
  const narrowTable = await evaluate("(()=>{const s=document.querySelector('.issue-table-scroll');return {scroll:s.scrollWidth,width:s.clientWidth,right:s.getBoundingClientRect().right,viewport:window.innerWidth,page:document.documentElement.scrollWidth};})()");
  assert(narrowTable.scroll >= narrowTable.width && narrowTable.right <= narrowTable.viewport && narrowTable.page === narrowTable.viewport, `narrow table stays inside the viewport: ${JSON.stringify(narrowTable)}`);
  await issueToolbar();
  await screenshot('issues-table-narrow.png'); await rpc('Emulation.clearDeviceMetricsOverride');
  await fill('input[aria-label="搜索工作项"]', '没有匹配的Issue');
  await poll(() => evaluate("document.querySelector('.issue-table').textContent.includes('没有匹配的 Issue')"));
  await fill('input[aria-label="搜索工作项"]', '验收引用问题');
  await poll(() => evaluate("document.querySelectorAll('.issue-title').length===1"));
  await fill('input[aria-label="搜索工作项"]', '');
  await choose('文档'); await choose('Issue'); await issueToolbar();
  await poll(() => evaluate("document.querySelectorAll('.issue-title').length===5"));
  await fill('input[aria-label="搜索工作项"]', '没有匹配的Issue');
  await poll(() => evaluate("document.querySelector('.issue-table').textContent.includes('没有匹配的 Issue')"));
  await fill('input[aria-label="搜索工作项"]', '验收引用问题');
  await poll(() => evaluate("document.querySelectorAll('.issue-title').length===1"));
  await click('.issue-title', '验收引用问题');
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验收引用问题'`));
  const refreshItem = (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: issueId })).projectItem.item;
  const refreshUpdate = (await engine.command({ type: 'update_project_item', projectId: project.id, input: { request_id: 'toolbar-refresh-check', operation: 'edit', id: issueId, expected_revision: refreshItem.revision, body: refreshItem.body + '\n刷新工具栏验收' } })).projectItem.item;
  await click('.management-actions button', '刷新');
  await poll(() => evaluate(`document.querySelector('tr[data-todo-id="${issueId}"] time').dateTime===${JSON.stringify(refreshUpdate.updatedAt)}`));
  checks.push('Issue actions align with search and remove the empty header; refresh reads an external update');
  checks.push('Issue table metadata, full-width browsing, keyboard and row activation, guarded close and focus, reference Escape, search and narrow layout');
  checks.push('legacy tasks and new Issues share the same editor and explicit handoff; discarded edits are absent when reopened');
  await fill('input[aria-label="搜索工作项"]', '');
  await click('.management-actions button', '新建Issue'); await fill(title, '排序验收追加Issue'); await save(); await saved();
  const newerIssueId = (await engine.command({ type: 'search_project_items', projectId: project.id, query: { kind: 'issue' } })).projectItems.items.find(item => item.title === '排序验收追加Issue').id;
  await poll(() => evaluate(`document.querySelectorAll('.issue-title').length===6`));
  const beforeEditOrder = await todoOrder();
  assert.equal(beforeEditOrder.at(-1), newerIssueId, 'new root Issues append without disturbing manual sibling order');
  await choose('文档'); await choose('Issue'); await issueToolbar();
  await click('.issue-title', '验收引用问题'); await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验收引用问题'`));
  const sortingIssue = (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: issueId })).projectItem.item;
  const addition = '更新排序验收';
  const updatedBody = sortingIssue.body + '\n' + addition;
  await click('.issue-workspace [aria-label="工作项正文"][contenteditable]');
  await browser.pressKey('End', 'End', 35, 2);
  await browser.pressKey('Enter', 'Enter', 13);
  await rpc('Input.insertText', { text: addition });
  await save(); await saved();
  assert.equal((await engine.command({ type: 'get_project_item', projectId: project.id, itemId: issueId })).projectItem.item.body, updatedBody,
    'editing an Issue preserves the existing Markdown reference');
  assert.deepEqual(await todoOrder(), beforeEditOrder, 'editing metadata does not reorder the unified tree');
  await click('[aria-label="关闭 Issue 详情"]');
  const updatedTime = await evaluate(`(()=>{const time=document.querySelector('tr[data-todo-id="${issueId}"] time'),cell=time.closest('td'),style=getComputedStyle(cell);return {text:time.textContent,fits:time.getBoundingClientRect().width<=cell.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)};})()`);
  assert.match(updatedTime.text, /\d{1,2}:\d{2}:\d{2}$/); assert(updatedTime.fits, 'timestamp includes visible seconds without clipping inside its cell');
  await screenshot('issues-updated.png'); checks.push('Issue creation and edits preserve manual tree order; full timestamps fit the update column');
  await click('.issue-title', '验收引用问题');
  await click('.item-dispatch button', '交给节点');
  await poll(() => evaluate(`document.querySelector('.project-view-nav [aria-current=page]').textContent==='工作流'&&${editorText('#task-instruction')}.includes('验收引用问题')`));
  blockSend = true; await click('.node-composer .primary', '发送'); await poll(() => !!cancelSend);
  assert.equal(lastSentContext.primary_issue_id, issueId, 'canonical Issue association reaches the node composer send boundary');
  await click('.project-controls button', '停止本轮'); await poll(() => evaluate("!document.querySelector('#sidebar-project-list [aria-current=page]').disabled"));
  if (await evaluate("!!document.querySelector('.error-banner')")) await click('[aria-label="关闭错误提示"]');
  assert.equal((await engine.command({ type: 'snapshot' })).snapshot.selected.tasks.length, 0);
  checks.push('canonical Issue handoff populates the node composer and primary_issue_id survives a controlled send');
  console.log('Electron: document workspace checks');
  await choose('文档');
  const measureDocumentToolbar = () => evaluate(`[
    document.querySelector('.document-workspace .management-filters .search-field'),
    ...document.querySelectorAll('.document-workspace .management-filters .management-actions button')
  ].map(element => element.getBoundingClientRect().height)`);
  const documentToolbarHeights = await measureDocumentToolbar();
  assert.equal(await evaluate("!!document.querySelector('.management-heading h1')||[...document.querySelectorAll('.management-actions button')].some(e=>e.textContent.includes('纳入已有'))"), false, 'document toolbar omits the page title and register-existing action');
  assert.equal(await evaluate("document.querySelectorAll('.document-workspace [role=separator]').length"), 2, 'both pane separators are accessible');
  assert.equal(await evaluate("!!document.querySelector('.management-heading p')||!!document.querySelector('select[aria-label=文档范围]')"), false, 'document heading and search omit the removed subtitle and scope dropdown');
  assert.equal(await evaluate("!!document.querySelector('[aria-label=文档文件树]')"), true, 'documents expose a real file tree');
  assert.equal(await evaluate("[...document.querySelectorAll('.management-actions button')].some(e=>e.textContent==='回收站')"), false, 'document header omits the recycle-bin entry');
  await click('.management-actions button', '新建文档');
  await poll(() => evaluate("document.querySelector('.document-editing .document-title')?.value==='未命名'"));
  await fill(title, '管理验收文档');
  await mention(body, `# 管理验收\n\n## 验收范围\n\n@${issueNumber}`); await save(); await saved();
  const acceptanceFile = '.document-file[data-document-path="docs/acceptance/acceptance.md"]';
  await fileOperations(); await fill('input[aria-label="文档路径"]', 'docs/acceptance/acceptance.md');
  await click('.document-path-control button', '移动文件');
  await poll(() => evaluate("!!document.querySelector('.document-file.is-selected[data-document-path=\"docs/acceptance/acceptance.md\"]')"));
  assert.match(readFileSync(join(fixture, 'docs/acceptance/acceptance.md'), 'utf8'), /mixcat:\/\//);
  await poll(() => evaluate("!!document.querySelector('.document-workspace .document-reading') && !document.querySelector('.document-workspace .document-editing')"));
  assert.equal(await evaluate("!!document.querySelector('.item-dispatch')"), false, 'documents have no node dispatch');
  await click('[aria-label=文档大纲] button', '验收范围');
  await poll(() => evaluate("document.activeElement?.textContent==='验收范围'"));
  await click('.document-folder[data-document-path="docs/acceptance"]');
  assert.equal(await evaluate("!!document.querySelector('.document-file')"), false);
  await click('.document-folder[data-document-path="docs/acceptance"]');
  await click('.item-detail-heading button', '收起大纲');
  assert.equal(await evaluate("!!document.querySelector('.document-sidebar')"), false);
  await click('.item-detail-heading button', '展开大纲');
  checks.push('document reading default, folder collapse, outline navigation and collapsible references without dispatch');
  await choose('Issue'); await click('.management-row-main', '验收父项'); await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验收父项'`));
  await mention(body, '@D-1'); await save(); await saved();
  await fill('[aria-label="Issue 评论"][contenteditable]', '尚未发送的评论');
  await evaluate('window.fixtureConfirm=window.confirm; window.confirm=()=>false');
  await click('.management-detail .item-links button', 'D-1');
  assert.equal(await evaluate("document.querySelector('.project-view-nav [aria-current=page]').textContent"), 'Issue');
  assert.equal(await evaluate(editorText('[aria-label="Issue 评论"][contenteditable]')), '尚未发送的评论');
  await evaluate('window.confirm=()=>true');
  await click('.management-detail .item-links button', 'D-1'); await poll(() => evaluate("document.querySelector('.project-view-nav [aria-current=page]').textContent==='文档'"));
  await evaluate('window.confirm=window.fixtureConfirm; delete window.fixtureConfirm');
  await poll(() => evaluate("document.querySelector('.document-reading h1')?.textContent==='acceptance'"));
  await screenshot('documents.png'); checks.push('keyboard mentions, real Markdown file and reference navigation');
  const issueToArchive = (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: issueId })).projectItem.item;
  await engine.command({ type: 'update_project_item', projectId: project.id, input: { request_id: 'archive-reference-check', operation: 'archive', id: issueId, expected_revision: issueToArchive.revision } });
  await choose('Issue'); await issueToolbar(); await choose('文档');
  await click('.document-reading .item-reference', '验收引用问题');
  await poll(() => evaluate(`document.querySelector('.project-view-nav [aria-current=page]').textContent==='Issue'&&document.querySelector(${JSON.stringify(title)})?.value==='验收引用问题'`));
  await poll(() => evaluate("document.querySelector('.item-detail-state')?.textContent.includes('已归档')&&!document.querySelector('.management-filters input[type=checkbox]')"));
  await click('.item-archive button', '恢复子树');
  await poll(() => evaluate("!document.querySelector('.item-detail-state')&&!document.querySelector('.item-archive')"));
  await choose('Issue');
  await issueToolbar();
  await choose('Issue');
  await click('[aria-label="关闭 Issue 详情"]'); await click('.issue-title', '验收引用问题');
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验收引用问题'`));
  checks.push('archived Issue references remain readable and restorable without archive controls');
  assert.equal(await evaluate("!!document.querySelector('.item-dispatch')"), true, 'referenced Issues expose the same explicit handoff controls');
  checks.push('referenced Issues retain discussion, tree and explicit handoff capabilities');
  assert.equal(await evaluate("document.querySelector('select[aria-label=\"Issue 类型\"]').value"), 'requirement');
  const savedIssueBody = await evaluate(editorText(body));
  await fill(body, '尚未提交的正文');
  await evaluate('window.fixtureConfirm=window.confirm; window.confirm=()=>false');
  await click('.project-view-nav button', '文档');
  assert.equal(await evaluate("document.querySelector('.project-view-nav [aria-current=page]').textContent"), 'Issue');
  assert.equal(await evaluate(editorText(body)), '尚未提交的正文');
  await evaluate('window.confirm=()=>true');
  await choose('文档');
  await evaluate('window.confirm=window.fixtureConfirm; delete window.fixtureConfirm');
  await choose('Issue');
  await poll(() => evaluate(`${editorText(body)} === ${JSON.stringify(savedIssueBody)}`));
  await mention('[aria-label="Issue 评论"][contenteditable]', '@D-1'); await click('.item-comments button', '发表评论');
  await poll(() => evaluate("document.querySelectorAll('.item-comments article').length===1"));
  checks.push('leaving an Issue confirms unsaved edits, and saved comments still work');
  let discussion = (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: issueId })).projectItem.item;
  const oldComment = discussion.comments[0];
  for (let i = 0; i < 100; i++) discussion = (await engine.command({ type: 'update_project_item', projectId: project.id, input: { request_id: `old-comment-${i}`, operation: 'comment', id: issueId, expected_revision: discussion.revision, body: `后续讨论 ${i}` } })).projectItem.item;
  await choose('文档'); await click('.document-sidebar .item-links button', '评论');
  await poll(() => evaluate(`document.activeElement?.id===${JSON.stringify(`comment-${oldComment.id}`)}`));
  assert.equal(await evaluate(`document.getElementById(${JSON.stringify(`comment-${oldComment.id}`)}).textContent.includes('D-1')`), true);
  checks.push('backlink locates an old comment beyond the latest detail page');
  await choose('文档'); await choose('工作流');
  writeFileSync(join(fixture, 'docs/acceptance/acceptance.md'), '重新打开时读取的外部内容');
  await choose('文档');
  if (!await evaluate(`!!document.querySelector(${JSON.stringify(body)})`)) await click('.item-detail-heading button', '编辑');
  await poll(() => evaluate("document.querySelector('.document-editing .cm-content')?.textContent==='重新打开时读取的外部内容'"));
  checks.push('reopening the selected document observes external file changes');
  await choose('文档'); await poll(() => evaluate("document.querySelector('.document-reading h1')?.textContent==='acceptance'||document.querySelector('[aria-label=工作项标题]')?.value==='acceptance'"));
  if (!await evaluate(`!!document.querySelector(${JSON.stringify(body)})`)) await click('.item-detail-heading button', '编辑');
  let releaseDocumentSave; documentSaveGate = { promise: new Promise(done => releaseDocumentSave = done), entered: false, release: () => releaseDocumentSave() };
  await fill(body, '用户待合并草稿'); await poll(() => documentSaveGate.entered); writeFileSync(join(fixture, 'docs/acceptance/acceptance.md'), '外部新增内容');
  const heldDocumentSave = documentSaveGate; documentSaveGate = undefined; heldDocumentSave.release();
  await save(); await poll(() => evaluate("!!document.querySelector('.draft-conflict')"));
  assert.equal(await evaluate(`${editorText(body)}`), '用户待合并草稿');
  assert.equal(readFileSync(join(fixture, 'docs/acceptance/acceptance.md'), 'utf8'), '外部新增内容');
  await evaluate("window.dispatchEvent(new Event('focus'))"); await poll(() => evaluate("!!document.querySelector('.draft-conflict')"));
  await fill(body, '外部新增内容\n用户合并完成'); await click('.draft-conflict button', '更新保存基线'); await save(); await saved();
  assert.equal(readFileSync(join(fixture, 'docs/acceptance/acceptance.md'), 'utf8'), '外部新增内容\n用户合并完成');
  checks.push('external-edit conflict and explicit draft merge');
  mkdirSync(join(fixture, 'docs/native'), { recursive: true });
  writeFileSync(join(fixture, 'docs/native/discovered.md'), '# 原生资料\n\n## 第二节\n\n外部生成正文');
  writeFileSync(join(fixture, 'docs/oversized.md'), 'x'.repeat(300 * 1024));
  await evaluate("window.dispatchEvent(new Event('focus'))");
  const discovered = '.document-file[data-document-path="docs/native/discovered.md"]';
  await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(discovered)})`));
  await poll(() => evaluate("document.querySelector('.document-warnings')?.textContent.includes('oversized.md')"));
  await fill('input[aria-label="搜索工作项"]', '外部生成正文');
  await poll(() => evaluate(`document.querySelectorAll('.document-file').length===1&&!!document.querySelector(${JSON.stringify(discovered)})`));
  await fill('input[aria-label="搜索工作项"]', '');
  await click(discovered);
  await poll(() => evaluate("document.querySelector('.document-reading h1')?.textContent==='discovered'"));
  const activeDocumentBody = '.document-workspace .document-editing .cm-content';
  const discoveredPath = join(fixture, 'docs/native/discovered.md');
  const savedAcrossNavigation = '跨页面自动保存的正文';
  const showsSavedDocument = () => evaluate(`(() => {
    const title = document.querySelector('.document-workspace .document-title');
    const visibleBody = document.querySelector('.document-workspace .document-live-editor');
    return !!document.querySelector(${JSON.stringify(discovered + '.is-selected')})
      && (title?.value ?? title?.textContent) === 'discovered' && !!visibleBody?.getClientRects().length
      && visibleBody?.innerText.trim() === ${JSON.stringify(savedAcrossNavigation)};
  })()`);
  await click('.item-detail-heading button', '编辑'); await fill(activeDocumentBody, savedAcrossNavigation);
  await choose('工作流'); await choose('文档');
  await poll(() => readFileSync(discoveredPath, 'utf8') === savedAcrossNavigation);
  await poll(showsSavedDocument);
  await click(acceptanceFile);
  await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(acceptanceFile + '.is-selected')})`));
  await click(discovered);
  await poll(showsSavedDocument);
  assert.equal(readFileSync(discoveredPath, 'utf8'), savedAcrossNavigation);
  await screenshot('document-save-navigation.png');
  if (!await evaluate(`!!document.querySelector(${JSON.stringify(activeDocumentBody)})`)) await click('.item-detail-heading button', '编辑');
  await mention(activeDocumentBody, '# 原生资料\n\n@T-1'); await save(); await saved();
  await choose('Issue'); await click('.management-row-main', '验收父项');
  await mention(body, '@D-2'); await save(); await saved();
  await choose('文档');
  const discoveredItem = (await engine.command({ type: 'search_project_items', projectId: project.id, query: { kind: 'document' } }))
    .projectItems.items.find(item=>item.path === 'docs/native/discovered.md');
  assert(discoveredItem, 'the discovered file has a registered document identity');
  renameSync(join(fixture, 'docs/native/discovered.md'), join(fixture, 'docs/native/moved.md'));
  await evaluate("window.dispatchEvent(new Event('focus'))");
  await poll(() => evaluate("document.querySelector('.document-warnings')?.textContent.includes('moved.md')"));
  await click('.item-detail-heading button', '编辑');
  await fileOperations(); await fill('input[aria-label="文档路径"]', 'docs/native/moved.md');
  await click('.document-path-control button', '重新关联');
  await poll(async () => {
    const { projectItem } = await engine.command({ type: 'get_project_item', projectId: project.id, itemId: discoveredItem.id });
    return projectItem.item.path === 'docs/native/moved.md' && !projectItem.error;
  });
  await poll(() => evaluate("document.querySelector('input[aria-label=文档路径]')?.value==='docs/native/moved.md'&&!document.querySelector('.document-warnings')?.textContent.includes('moved.md')"));
  await click('.item-archive button', '删除文档');
  await poll(() => evaluate("document.querySelector('[aria-label=确认删除文档]')?.textContent.includes('docs/native/moved.md')"));
  const liveDocument = join(fixture, 'docs/native/moved.md'), externalRevision = readFileSync(liveDocument, 'utf8') + '\n\n外部编辑';
  writeFileSync(liveDocument, externalRevision);
  await click('[aria-label=确认删除文档] button', '确认删除');
  await poll(() => evaluate("document.querySelector('[aria-label=确认删除文档] [role=alert]')?.textContent.includes('文档已被外部修改，删除发生冲突')"));
  assert.equal(readFileSync(liveDocument, 'utf8'), externalRevision);

  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (source === liveDocument && String(target).endsWith('-original.md')) throw Error('EPERM: 没有删除文件的权限');
    rename(source, target);
  };
  syncBuiltinESMExports();
  try {
    await click('[aria-label=确认删除文档] button', '确认删除');
    await poll(() => evaluate("document.querySelector('[aria-label=确认删除文档] [role=alert]')?.textContent.includes('没有删除文件的权限')"));
    assert.equal(readFileSync(liveDocument, 'utf8'), externalRevision);
  } finally { fs.renameSync = rename; syncBuiltinESMExports(); }

  const unlink = fs.unlinkSync, transactionDirectory = join(fixture, '.mixcat/state');
  fs.unlinkSync = file => {
    if (String(file).startsWith(join(transactionDirectory, 'document-transaction-')) && String(file).endsWith('-original.md')) throw Error('injected delete cleanup lock');
    unlink(file);
  };
  syncBuiltinESMExports();
  try {
    await click('[aria-label=确认删除文档] button', '确认删除');
    await poll(() => evaluate("document.querySelector('[aria-label=确认删除文档] [role=alert]')?.textContent.includes('删除记录已提交，原文件仍待清理')"));
    assert(readdirSync(transactionDirectory).some(name => name.endsWith('-original.md')));
  } finally { fs.unlinkSync = unlink; syncBuiltinESMExports(); }
  await click('[aria-label=确认删除文档] button', '确认删除');
  await poll(() => evaluate("!!document.querySelector('.management-detail .management-placeholder')&&!document.querySelector('[aria-label=确认删除文档]')"));
  assert.equal(deleteRequests.at(-1).requestId, deleteRequests.at(-2).requestId);
  assert.notEqual(deleteRequests.at(-1).actionId, deleteRequests.at(-2).actionId);
  assert.equal(readdirSync(transactionDirectory).some(name => name.endsWith('-original.md')), false);
  assert.equal(existsSync(join(fixture, 'docs/native/moved.md')), false);
  assert.equal(existsSync(join(fixture, '.mixcat/document-trash')), false);
  await poll(() => evaluate("!document.querySelector('.document-workspace .management-heading h1, .document-workspace .document-file[data-document-path=\"docs/native/moved.md\"]')"));
  await choose('Issue');
  await click('.management-detail .item-links button', `D-${discoveredItem.number}`);
  await poll(() => evaluate("document.querySelector('.item-detail-heading')?.textContent.includes('已永久删除')"));
  assert.equal(await evaluate("!!document.querySelector('.document-reading,.document-editing,.document-lifecycle')"), false);
  assert.equal(await evaluate("document.querySelector('.management-detail').textContent.includes('docs/native/moved.md')"), true);
  await click('.management-actions button', '返回文档');

  const originalParent = (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: parentTodoId })).projectItem.item;
  const replacementDocument = (await engine.command({ type: 'update_project_item', projectId: project.id, input: {
    request_id: 'independent-move-document', operation: 'create', kind: 'document', title: '独立资料',
    path: 'docs/native/move-source.md', body: itemLink(project.id, originalParent),
  } })).projectItem.item;
  await engine.command({ type: 'update_project_item', projectId: project.id, input: {
    request_id: 'link-independent-document', operation: 'edit', id: originalParent.id, expected_revision: originalParent.revision,
    body: originalParent.body + '\n\n' + itemLink(project.id, replacementDocument),
  } });
  await evaluate("window.dispatchEvent(new Event('focus'))");
  await click('.document-file[data-document-path="docs/native/move-source.md"]');
  await poll(() => evaluate("document.querySelector('.document-reading h1')?.textContent==='独立资料'"));
  await click('.item-detail-heading button', '编辑');
  await fileOperations(); await fill('input[aria-label="文档路径"]', 'docs/native/final.md');
  assert.equal(await evaluate("document.querySelector('.item-detail-heading').textContent.includes('未保存')&&document.querySelector('.document-file.is-selected').textContent.includes('未保存')"), true, 'a path-only draft is visible in both document indicators');
  await fill(title, '原生资料已整理'); await save();
  await poll(() => evaluate("!document.querySelector('.document-path-control button')?.disabled"));
  assert.equal(await evaluate("document.querySelector('input[aria-label=文档路径]').value"), 'docs/native/final.md', 'saving content preserves a pending move path');
  assert.equal(await evaluate("document.querySelector('.item-detail-heading').textContent.includes('未保存')&&document.querySelector('.document-file.is-selected').textContent.includes('未保存')"), true, 'saving content keeps the pending path visibly unsaved');
  await click('.item-detail-heading button', '阅读');
  await poll(() => evaluate("document.querySelector('.management-detail').textContent.includes('请完成移动文件操作')"));
  assert.equal(await evaluate("!!document.querySelector('.document-editing')&&document.querySelector('.item-detail-heading').textContent.includes('未保存')"), true, 'reading cannot report a pending file move as saved');
  await click('input[aria-label="文档路径"]');
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  await click('.item-detail-heading button', '阅读');
  await poll(() => evaluate("!!document.querySelector('.document-editing')&&document.querySelector('.item-detail-heading').textContent.includes('未保存')"));
  await fill('input[aria-label="文档路径"]', 'docs/native/final.md');
  await click('.document-path-control button', '移动文件'); await saved();
  assert.equal(existsSync(join(fixture, 'docs/native/move-source.md')), false);
  assert.match(readFileSync(join(fixture, 'docs/native/final.md'), 'utf8'), /mixcat:\/\//);
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1280, height: 760, deviceScaleFactor: 1, mobile: false });
  assert.equal(await evaluate("document.querySelector('.document-reading').getBoundingClientRect().width>200"), true);
  await screenshot('document-library.png'); await rpc('Emulation.clearDeviceMetricsOverride');
  unlinkSync(join(fixture, 'docs/oversized.md'));
  await click(acceptanceFile);
  checks.push('native discovery, search and warnings, document writes across navigation, explicit relink, permanent deletion and historical references');
  await choose('Issue'); await click('.management-row-main', '验收父项'); await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验收父项'`));
  assert.equal(await evaluate("!!document.querySelector('.item-archive')"), false, 'active Todos have no archive action');
  const legacyTodo = (await engine.command({ type: 'get_project_item', projectId: project.id, itemId: parentTodoId })).projectItem.item;
  await engine.command({ type: 'update_project_item', projectId: project.id, input: { request_id: 'legacy-todo-archive', operation: 'archive', id: parentTodoId, expected_revision: legacyTodo.revision } });
  await click('.management-actions button', '刷新');
  await poll(() => evaluate("document.querySelector('.item-detail-state')?.textContent.includes('已归档')"));
  await poll(() => evaluate("document.querySelectorAll('.todo-table tr[data-todo-id]').length===2"));
  await click('[aria-label="关闭 Issue 详情"]'); await issueToolbar();
  await poll(() => evaluate("document.activeElement?.getAttribute('aria-label')==='搜索工作项'"));
  await fill('input[aria-label="搜索工作项"]', '验收父项');
  await poll(() => evaluate(`[...document.querySelectorAll('.issue-table [data-issue-row]')].map(row => row.dataset.issueRow).join() === ${JSON.stringify(issueId)}`));
  await fill('input[aria-label="搜索工作项"]', '');
  await choose('文档'); await click('.document-file[data-document-path="docs/native/final.md"]');
  await poll(() => evaluate("!!document.querySelector('.document-reading .item-reference')"));
  await click('.document-reading .item-reference', 'T-1');
  await poll(() => evaluate("document.querySelector('.item-detail-state')?.textContent.includes('已归档')"));
  await click('.item-archive button', '恢复子树'); await poll(() => evaluate("!document.querySelector('.item-detail-state')"));
  await poll(() => evaluate("document.querySelectorAll('.todo-table tr[data-todo-id]').length===6&&!document.querySelector('.management-filters input[type=checkbox]')"));
  assert.equal((await engine.command({ type: 'search_project_items', projectId: project.id, query: { kind: 'issue' } })).projectItems.total, 6);
  assert.equal((await engine.command({ type: 'search_project_items', projectId: project.id, query: { kind: 'todo' } })).projectItems.total, 1, 'legacy identity remains available without a separate product entry');
  await evaluate("document.querySelector('.management-detail').scrollTop=0");
  await screenshot('todos.png');
  await click('.item-dispatch button', '交给节点'); await poll(() => evaluate("document.querySelector('.project-view-nav [aria-current=page]').textContent==='工作流'"));
  await poll(() => evaluate("!!document.querySelector('#task-instruction .project-reference-token')"));
  assert.equal((await engine.command({ type: 'snapshot' })).snapshot.selected.tasks.length, 0);
  checks.push('subtree archive/restore and explicit node-composer handoff');
  // Seed saved history to distinguish two messages from the same execution without launching a model.
  const state = engine.states.get(project.id), at = new Date().toISOString(), source = state.nodes[0], target = state.nodes[1];
  const doc = (await engine.command({ type: 'search_project_items', projectId: project.id, query: { kind: 'document' } })).projectItems.items.find(item => item.path === 'docs/acceptance/acceptance.md');
  const taskId = 'saved-source';
  state.tasks.push({ id: taskId, nodeId: source.id, nodeSnapshot: source, status: 'completed', instruction: '初始输入', attempt: 1, input: '初始输入', result: null, error: null, createdAt: at, finishedAt: at, threadId: null, turnId: null, runId: 'saved-run', terminal: null });
  state.conversation.push({ id: 'saved-input', seq: 1, nodeId: source.id, taskId, threadId: null, turnId: null, itemId: null, direction: 'input', source: { kind: 'user' }, text: '初始输入', content: '初始输入', createdAt: at });
  for (const [index, messageId] of ['first-saved-message', 'second-saved-message'].entries()) {
    const content = `${index + 1}: ${itemLink(project.id, doc)}`;
    state.messages.push({ accepted: true, message_id: messageId, target_task_id: `saved-target-${index}`, accepted_at: at, sourceTaskId: taskId, fromNodeId: source.id, fromName: source.name, toNodeId: target.id, toName: target.name, request: { request_id: messageId, to_node_id: target.id, content, reason: 'controlled history fixture' }, threadId: 'saved-thread', turnId: 'saved-turn', callId: messageId, attachments: [], edgeSnapshot: null });
    state.conversation.push({ id: `saved-event-${index}`, seq: index + 2, nodeId: source.id, taskId, threadId: null, turnId: null, itemId: null, messageId, direction: 'event', source: { kind: 'node', nodeId: source.id }, text: '发送消息', content: { type: 'messageSent' }, createdAt: at });
  }
  await choose('文档');
  await click(acceptanceFile);
  await click('.document-sidebar .item-links button[data-message-id="second-saved-message"]');
  await poll(() => evaluate("!!document.querySelector('.chat-entry.is-located[data-message-id=second-saved-message]')"));
  assert.equal(await evaluate("document.querySelector('.chat-entry.is-located').dataset.entryId"), 'saved-event-1');
  await click('.chat-entry.is-located .item-reference');
  await poll(() => evaluate("document.querySelector('.project-view-nav [aria-current=page]').textContent==='文档'"));
  checks.push('message backlink locates the exact sent message and its reference opens the document');
  await choose('工作流');
  await openWorkflowCanvasMenu({ evaluate, poll, rpc });
  await click('[role=menuitem]', '项目会话历史');
  await click('dialog[open] .chat-entry[data-message-id="second-saved-message"] .item-reference');
  await poll(() => evaluate("document.querySelector('.project-view-nav [aria-current=page]').textContent==='文档' && !document.querySelector('dialog[open]')"));
  await choose('工作流');
  assert.equal(await evaluate("!!document.querySelector('dialog[open]')"), false);
  await choose('文档');
  checks.push('a history reference opens the document and dismisses history without reopening it on return');
  const documentMinimum = () => evaluate("Number(document.querySelector('[aria-label=调整文件树宽度]').getAttribute('aria-valuemin'))");
  const normalDocumentMinimum = await documentMinimum();
  const archivedDocument = (await engine.command({ type: 'search_project_items', projectId: project.id, query: { kind: 'document' } })).projectItems.items.find(item => item.path === 'docs/native/final.md');
  await engine.command({ type: 'update_project_item', projectId: project.id, input: { request_id: 'legacy-document-archive', operation: 'archive', id: archivedDocument.id, expected_revision: archivedDocument.revision } });
  await evaluate("window.dispatchEvent(new Event('focus'))");
  await poll(async () => await documentMinimum() === normalDocumentMinimum);
  assert.equal(await evaluate("[...document.querySelectorAll('.management-actions button')].some(e=>e.textContent.includes('归档'))"), false);
  await choose('Issue'); await click('.management-row-main', '验收父项');
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(title)})?.value==='验收父项'`));
  await click('.management-detail .item-links button', itemNumber(replacementDocument));
  await poll(() => evaluate("document.querySelector('.management-heading h1')?.textContent==='已归档文档'"));
  await poll(async () => await documentMinimum() > normalDocumentMinimum);
  const returnHeights = await measureDocumentToolbar();
  assert(returnHeights.length > 0 && returnHeights.every(height => Math.abs(height - documentToolbarHeights[0]) < 0.1));
  const archivedSearch = { text: '用于核对归档范围', ...Promise.withResolvers() };
  keywordSearchGate = archivedSearch;
  await fill('.document-tree-search input', archivedSearch.text);
  await poll(() => archivedSearch.entered);
  archivedSearch.reject(Error('归档文档搜索失败'));
  await poll(() => evaluate("document.querySelector('.document-search-feedback')?.textContent.includes('归档文档搜索失败')"));
  const activeSearch = { text: archivedSearch.text, ...Promise.withResolvers() };
  keywordSearchGate = activeSearch;
  await click('.item-archive button', '取消归档');
  await poll(() => activeSearch.entered);
  assert.equal(await evaluate("!!document.querySelector('.document-search-feedback')"), false);
  assert.equal(await evaluate("document.querySelector('.document-tree-search input').value"), activeSearch.text);
  activeSearch.resolve();
  keywordSearchGate = undefined;
  await poll(() => evaluate("!document.querySelector('.management-heading h1')&&![...document.querySelectorAll('.management-actions button')].some(e=>e.textContent==='已归档')"));
  await click('[aria-label="清除文档搜索"]');
  await poll(async () => await documentMinimum() === normalDocumentMinimum);
  checks.push('document controls retain their height, archive entry points are absent, and document return widths and archive removal remain usable');
  await browser.close(); browser = null; await engine.close();
  const restored = new WorkflowEngine({ workbenchRoot: fixture, executable: 'unused', nativeFactory() { assert.fail(); } });
  await restored.init();
  assert.equal((await restored.command({ type: 'search_project_items', projectId: project.id })).projectItems.total, 8);
  assert.equal((await restored.command({ type: 'get_project_item', projectId: project.id, itemId: grandTodoId })).projectItem.item.parentId, childTodoId);
  assert.equal((await restored.command({ type: 'get_project_item', projectId: project.id, itemId: siblingTodoId })).projectItem.item.parentId, parentTodoId);
  assert.equal((await restored.command({ type: 'get_project_item', projectId: project.id, itemId: issueId, limit: 200 })).projectItem.item.comments.length, 101);
  assert.equal((await restored.command({ type: 'get_project_item', projectId: project.id, itemId: issueId })).projectItem.item.issueType, 'requirement');
  await restored.close(); checks.push('persisted items and comments after backend restart');
  }
  writeFileSync(insideProject(fixture, join(fixture, 'result.json')), JSON.stringify({ passed: true, checks }, null, 2));
  console.log(JSON.stringify({ passed: true, fixture, checks }, null, 2));
} catch (error) {
  try { await browser?.screenshot('failure.png'); } catch {}
  throw error;
} finally { documentSaveGate?.release(); keywordSearchGate?.resolve(); projectListGate?.resolve(); await browser?.close(); bridge.closeAllConnections(); await new Promise(resolve => bridge.close(resolve)); await engine.close(); }
