import assert from 'node:assert/strict';
import { editorText, setFixtureField } from './human-review-electron-fixture.mjs';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import electron from 'electron';
import { installAccountFixture } from './electron-account-fixture.mjs';

const root = resolve('.');
function safe(path) {
  const absolute = resolve(path), part = relative(root, absolute);
  assert.ok(part && !part.startsWith('..') && !isAbsolute(part) && !/^c:/i.test(absolute));
  for (let p = absolute;; p = dirname(p)) { assert.ok(!existsSync(p) || !lstatSync(p).isSymbolicLink(), `Linked path: ${p}`); if (dirname(p) === p) break; }
  return absolute;
}
const evidence = safe(join(root, '.runtime/implementation')); mkdirSync(evidence, { recursive: true });
const fixture = mkdtempSync(safe(join(evidence, 'electron-')));
installAccountFixture(fixture, safe);
cpSync(join(root, 'dist/client'), safe(join(fixture, 'dist/client')), { recursive: true });
const project = safe(join(fixture, 'project')); mkdirSync(project);
for (const name of ['tmp', 'appdata', 'localappdata', 'home', 'cache']) mkdirSync(safe(join(fixture, name)));
const env = { ...process.env, MIXCAT_CODEX: process.execPath, MIXCAT_ROOT: fixture, TEMP: join(fixture, 'tmp'), TMP: join(fixture, 'tmp'), APPDATA: join(fixture, 'appdata'), LOCALAPPDATA: join(fixture, 'localappdata'), HOME: join(fixture, 'home'), XDG_CACHE_HOME: join(fixture, 'cache') };
delete env.ELECTRON_RUN_AS_NODE;
let child, socket, nextId = 0;
const pending = new Map();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function poll(fn) { for (let i = 0; i < 120; i++) { const value = await fn(); if (value) return value; await delay(100); } throw Error('Timed out waiting for desktop state'); }
async function launch() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = server.address().port; await new Promise(resolve => server.close(resolve));
  child = spawn(electron, [join(fixture, 'dist/client/desktop/main.cjs'), `--workbench-root=${fixture}`, `--remote-debugging-port=${port}`], { cwd: fixture, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', data => { log += data; }); child.stderr.on('data', data => { log += data; });
  child.once('exit', () => writeFileSync(safe(join(fixture, `electron-${port}.log`)), log));
  const page = await poll(async () => { try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(p => p.type === 'page'); } catch { return null; } });
  socket = new WebSocket(page.webSocketDebuggerUrl); await once(socket, 'open');
  socket.addEventListener('message', event => { const result = JSON.parse(String(event.data)), entry = pending.get(result.id); if (entry) { pending.delete(result.id); result.error ? entry.reject(Error(JSON.stringify(result.error))) : entry.resolve(result.result); } });
  await poll(() => evaluate("document.querySelector('.page-heading h1')?.textContent"));
}
async function rpc(method, params = {}) {
  const id = ++nextId;
  return await new Promise((resolve, reject) => { const timer = setTimeout(() => { pending.delete(id); reject(Error(`CDP timeout: ${method}`)); }, 10000); pending.set(id, { resolve: result => { clearTimeout(timer); resolve(result); }, reject: error => { clearTimeout(timer); reject(error); } }); socket.send(JSON.stringify({ id, method, params })); });
}
async function evaluate(expression) { const result = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails)); return result.result.value; }
async function reload() {
  await rpc('Page.enable');
  let loaded = false;
  const onMessage = event => { if (JSON.parse(String(event.data)).method === 'Page.loadEventFired') loaded = true; };
  socket.addEventListener('message', onMessage);
  try {
    await rpc('Page.reload');
    await poll(() => loaded);
  } finally {
    socket.removeEventListener('message', onMessage);
  }
}
async function click(selector, text) {
  const point = await poll(() => evaluate(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => ${text ? `e.textContent.includes(${JSON.stringify(text)})` : 'true'}); if (!e) return null; e.scrollIntoView({block:'nearest',inline:'nearest'}); const r=e.getBoundingClientRect(); const x=r.x+r.width/2,y=r.y+r.height/2; if (!(e.closest('.react-flow__edge') ?? e).contains(document.elementFromPoint(x,y))) return null; return {x,y}; })()`));
  await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 }); await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}
const fill = (selector, value) => setFixtureField(evaluate, rpc, selector, value);
async function chooseModel() {
  await poll(() => evaluate("[...document.querySelectorAll('dialog select option')].some(e=>e.value==='fixture-model')"));
  await evaluate("(() => {const e=document.querySelector('dialog select');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,'fixture-model');e.dispatchEvent(new Event('change',{bubbles:true}));})()");
}
async function screenshot(name) { await delay(300); const image = await rpc('Page.captureScreenshot', { format: 'png' }); writeFileSync(safe(join(evidence, name)), Buffer.from(image.data, 'base64')); }
async function close() {
  try { if (socket?.readyState === 1) await rpc('Browser.close'); } catch {}
  socket?.close();
  if (child && child.exitCode === null) { await Promise.race([once(child, 'exit'), delay(5000)]); if (child.exitCode === null) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); }
  for (const entry of pending.values()) entry.reject(Error('Desktop closed')); pending.clear();
}
// The app-server fixture exercises the real worker/stdio path without login or model calls.
writeFileSync(safe(join(project, 'app-server')), `
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const write = value => process.stdout.write(JSON.stringify(value)+'\\n');
let next=0, activityThread; const session=randomUUID();
createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line); if(m.id===undefined)return;
  appendFileSync('native-calls.jsonl',JSON.stringify(m)+'\\n');
  let result={};
  if(m.method==='initialize') result={userAgent:'session-fixture',codexHome:process.env.CODEX_HOME};
  if(m.method==='account/read') result={account:{email:'isolated fixture'}};
  if(m.method==='model/list') result={data:[{model:'fixture-model',displayName:'Fixture Model'}],nextCursor:null};
  if(m.method==='skills/list') result={data:[{skills:[],errors:[]}]};
  if(m.method==='plugin/installed') result={marketplaces:[],marketplaceLoadErrors:[]};
  if(m.method==='windowsSandbox/readiness') result={status:'configured'};
  if(m.method==='thread/start') result={thread:{id:session+'-thread-'+(++next)}};
  if(m.method==='thread/resume') result={thread:{id:m.params.threadId}};
  if(m.method==='thread/items/list') result={data:[],nextCursor:null};
  if(m.method==='turn/interrupt'){
    write({id:m.id,result});write({method:'turn/completed',params:{threadId:m.params.threadId,turn:{id:m.params.turnId,status:'interrupted',items:[]}}});return;
  }
  if(m.method==='turn/start'){
    const turnId='turn-'+(++next);result={turn:{id:turnId}};write({id:m.id,result});
    let phaseEvents;
    const holdActivity=m.params.threadId===activityThread || m.params.input.some(item=>item.text?.includes('hold busy node for activity display'));
    if(holdActivity){
      activityThread=m.params.threadId;
      let previous;
      try { previous=JSON.parse(readFileSync('activity-event.json','utf8')).id; } catch {}
      phaseEvents=setInterval(()=>{
        let next;
        try { next=JSON.parse(readFileSync('activity-event.json','utf8')); } catch { return; }
        if(next.id===previous)return;
        previous=next.id;
        write({method:next.method,params:{threadId:m.params.threadId,turnId,...next.params}});
      },40);
    }
    setTimeout(()=>{
      clearInterval(phaseEvents);
      write({method:'turn/completed',params:{threadId:m.params.threadId,turn:{id:turnId,status:'completed',items:[{id:turnId+'-reply',type:'agentMessage',text:'Fixture free reply'}]}}});
    },holdActivity || m.params.input.some(item=>item.text?.includes('hold busy'))?30000:150);
    return;
  }
  write({id:m.id,result});
});
`);
async function context(selector) {
  const point = await poll(() => evaluate(`(() => { const e=document.querySelector(${JSON.stringify(selector)});const r=e.getBoundingClientRect();const x=r.x+40,y=r.y+40;if(!e.contains(document.elementFromPoint(x,y)))return null;return {x,y}; })()`));
  await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'right', clickCount: 1 });
  await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'right', clickCount: 1 });
  await poll(() => evaluate("document.querySelector('[role=menu]')?.contains(document.activeElement)"));
}
async function keyboardMenu(selector) {
  await poll(() => evaluate("!document.querySelector('dialog[open], [role=menu]')"));
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  await poll(() => evaluate(`(() => {const e=document.querySelector(${JSON.stringify(selector)});e.focus();return document.activeElement===e;})()`));
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F10', code: 'F10', modifiers: 8, windowsVirtualKeyCode: 121 });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'F10', code: 'F10', modifiers: 8, windowsVirtualKeyCode: 121 });
  await poll(() => evaluate("document.activeElement?.matches('[role=menu] [role=menuitem]')"));
}
const state = () => evaluate("window.mixcat.command({id:crypto.randomUUID(),command:{type:'snapshot'}}).then(reply=>reply.snapshot.selected)");
async function dragNode(id, dx, dy) {
  const point = await evaluate(`(() => {const e=document.querySelector('.react-flow__node[data-id="'+${JSON.stringify(id)}+'"]');const r=e.getBoundingClientRect();const x=r.x+30,y=r.y+40;if(!e.contains(document.elementFromPoint(x,y)))throw Error('Drag target covered');return{x,y};})()`);
  await rpc('Input.dispatchMouseEvent', {type:'mouseMoved',...point});
  await rpc('Input.dispatchMouseEvent', {type:'mousePressed',...point,button:'left',buttons:1,clickCount:1});
  for(let i=1;i<=8;i++) await rpc('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x+dx*i/8,y:point.y+dy*i/8,button:'left',buttons:1});
  await rpc('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x+dx,y:point.y+dy,button:'left',clickCount:1});
}
try {
  await launch();
  await evaluate(`window.mixcat.command({id:crypto.randomUUID(),command:{type:'create_project',name:'工作流隔离验收',root:${JSON.stringify(project)}}})`);
  await reload();
  await click('.project-card', '工作流隔离验收');
  await poll(() => evaluate("document.querySelectorAll('.conversation-node').length===3"));
  const toolbar = await evaluate(`(() => {
    const group = document.querySelector('[aria-label="项目运行控制"]');
    const header = document.querySelector('.project-header');
    const buttons = [...document.querySelectorAll('.project-header button')];
    const segments = [...group.querySelectorAll(':scope > button')];
    const resetButton = segments.at(-1);
    const stop = segments.at(-2).getBoundingClientRect();
    const reset = resetButton.getBoundingClientRect();
    const groupBounds = group.getBoundingClientRect();
    const resetStyle = getComputedStyle(resetButton);
    return { noStatusSummary: !header.querySelector('.project-statusbar'),
      labelRemoved: !header.textContent.includes('项目运行'),
      actions: segments.map(button => button.textContent),
      height: groupBounds.height, radius: getComputedStyle(group).borderTopLeftRadius,
      removedActions: !buttons.some(button => ['添加节点', '项目会话历史'].includes(button.textContent.trim())),
      resetInsideBorder: Math.abs(reset.top - stop.top) < 1 && Math.abs(reset.left - stop.right) < 1
        && Math.abs(groupBounds.right - reset.right - 1) < 1,
      resetSeparator: resetStyle.borderInlineStartWidth, resetCorner: resetStyle.borderEndEndRadius };
  })()`);
  assert.deepEqual(toolbar, { noStatusSummary: true, labelRemoved: true, actions: ['全部暂停', '全部开启', '停止本轮', '重置工作流'],
    height: 32, radius: '8px', removedActions: true, resetInsideBorder: true, resetSeparator: '1px', resetCorner: '7px' });
  await screenshot('issue-309-workflow-toolbar.png');
  const drawerControls = () => evaluate("[...document.querySelectorAll('#node-details-drawer .node-controls button')].map(button => button.textContent)");
  assert.deepEqual(await drawerControls(), ['暂停节点', '启用节点']);
  await screenshot('issue-311-node-drawer.png');
  await context('.react-flow__node[data-id="plan"]');
  await click('[role=menuitem]', '删除节点');
  await poll(() => evaluate("document.querySelector('dialog[open][aria-label=删除节点]')?.textContent.includes('规划')"));
  await click('dialog[open] button', '取消');
  await poll(() => evaluate("!document.querySelector('dialog[open]') && !!document.querySelector('.react-flow__node[data-id=plan]')"));
  assert.equal((await state()).nodes.length, 3);
  assert.equal(await evaluate("document.querySelector('#node-details-drawer').offsetWidth"), 420);
  const desktopWidth = await evaluate('innerWidth');
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1040, height: 720, deviceScaleFactor: 1.25, mobile: false });
  const narrowLayout = await evaluate(`(() => {
    const canvas = document.querySelector('.flow-wrap').getBoundingClientRect();
    const details = document.querySelector('#node-details-drawer').getBoundingClientRect();
    return { sideBySide: canvas.right <= details.left + 1, width: details.width,
      resizable: document.querySelector('.drawer-resizer').getClientRects().length > 0 };
  })()`);
  assert(narrowLayout.sideBySide && narrowLayout.resizable && narrowLayout.width >= 320, JSON.stringify(narrowLayout));
  await rpc('Emulation.clearDeviceMetricsOverride');
  await poll(() => evaluate(`innerWidth === ${desktopWidth} && !document.querySelector('.app-shell-compact')`));
  await click('[aria-label="收起节点详情"]');
  await poll(() => evaluate("document.activeElement?.matches('.flow-wrap [aria-label=展开节点详情]')"));
  const reopen = await evaluate(`(() => {
    const button = document.querySelector('.flow-wrap [aria-label="展开节点详情"]');
    return button && { focused: document.activeElement === button, width: button.offsetWidth, height: button.offsetHeight };
  })()`);
  assert.deepEqual(reopen, { focused: true, width: 32, height: 32 });
  await context('.flow-wrap');
  await click('[role=menuitem]', '项目会话历史');
  await click('dialog[open][aria-label="项目会话历史"] button[aria-label="关闭弹窗"]');
  await poll(() => evaluate("document.querySelector('#node-details-drawer').hidden && document.activeElement?.matches('.flow-wrap')"));
  await click('.flow-wrap [aria-label="展开节点详情"]');
  await poll(() => evaluate("document.activeElement?.matches('#node-details-drawer [role=tab][aria-selected=true]')"));
  await context('.flow-wrap'); await click('[role=menuitem]', '新增节点');
  await poll(() => evaluate("!!document.querySelector('dialog[open]')"));
  await fill('dialog input', 'Canvas node'); await fill('dialog textarea[aria-label="职责与指令"]', 'Canvas responsibility');
  await chooseModel();
  await click('dialog .modal-actions button:not(:disabled)', '创建节点');
  await poll(() => evaluate("document.querySelectorAll('.conversation-node').length===4"));
  const canvas = (await state()).nodes.find(n => n.name === 'Canvas node');
  assert.equal(canvas.model, 'fixture-model'); assert.equal(canvas.instructions, 'Canvas responsibility');
  await context('.react-flow__node[data-id="plan"]'); await click('[role=menuitem]', '新增关联节点');
  await poll(() => evaluate("!!document.querySelector('dialog[open]')"));
  await fill('dialog input', 'Related node'); await fill('dialog textarea[aria-label="关联条件"]', '成果需要独立审查时');
  await chooseModel();
  await click('dialog .modal-actions button:not(:disabled)', '创建关联节点');
  await poll(() => evaluate("document.querySelectorAll('.conversation-node').length===5"));
  const associated = (await state()).edges[0];
  const child = (await state()).nodes.find(n=>n.id===associated.targetNodeId);
  assert(child.position.y>160,'associated child starts below occupied default row');
  await click('.react-flow__node[data-id="implement"] h3');
  await click(`.react-flow__node[data-id="${child.id}"] h3`);
  await click('.condition-label', '条件 · 成果需要独立审查时');
  await poll(() => evaluate("!!document.querySelector('dialog[open]')"));
  await fill('dialog textarea[aria-label="条件"]', '自然语言条件已编辑'); await click('dialog button', '保存条件');
  await poll(async () => (await state()).edges[0].condition === '自然语言条件已编辑');
  await keyboardMenu('.flow-wrap'); assert.equal(await evaluate("document.activeElement.textContent"), '新增节点');
  assert.equal(await evaluate("document.querySelector('.canvas-context-menu kbd')"), null);
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await poll(() => evaluate("document.activeElement?.matches('.flow-wrap')"));
  await keyboardMenu('.react-flow__node[data-id="plan"]'); assert.equal(await evaluate("document.activeElement.textContent"), '新增关联节点');
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await poll(() => evaluate("document.activeElement?.matches('.react-flow__node[data-id=plan]')"));
  const focusedNode = await evaluate(`(() => {
    const node = document.activeElement.querySelector('.conversation-node'), style = getComputedStyle(node);
    return { selected: node.classList.contains('is-selected'), outline: style.outlineStyle, width: style.outlineWidth };
  })()`);
  assert.deepEqual(focusedNode, { selected: false, outline: 'solid', width: '2px' }, 'keyboard focus is visible on the unselected node');
  await keyboardMenu('.react-flow__node[data-id="plan"]');
  await click('[role=menuitem]', '新增关联节点'); await poll(() => evaluate("!!document.querySelector('dialog[open]')"));
  await fill('dialog input', 'Keyboard related'); await chooseModel(); await click('dialog .modal-actions button:not(:disabled)', '创建关联节点');
  await poll(() => evaluate("document.querySelectorAll('.conversation-node').length===6"));
  const canvasPoint = await evaluate("(() => {const r=document.querySelector('.flow-wrap').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
  const nodeWidth = await evaluate("document.querySelector('.conversation-node').getBoundingClientRect().width");
  await rpc('Input.dispatchMouseEvent', { type: 'mouseWheel', ...canvasPoint, deltaX: 0, deltaY: 360 });
  await poll(() => evaluate("document.querySelector('.conversation-node').getBoundingClientRect().width<" + nodeWidth));
  const keyboard = (await state()).nodes.find(n => n.name === 'Keyboard related');
  const plan = (await state()).nodes.find(n => n.id === 'plan');
  assert.equal(keyboard.position.x, plan.position.x + 300); assert(keyboard.position.y>child.position.y);
  await click('.react-flow__node[data-id="plan"] h3'); await fill('#task-instruction', 'hold busy node for layout check'); await click('.node-composer button', '发送');
  await poll(async () => (await state()).nodes.find(n => n.id === 'plan').status === 'running');
  const activityLights = '.current-activity[data-status=running] .pixel-node-status-lights';
  await poll(() => evaluate(`!!document.querySelector('${activityLights}')`));
  assert(await evaluate("document.querySelector('.react-flow__node[data-id=plan] .pixel-node-status').getAnimations({subtree:true}).every(animation => animation.effect.getTiming().iterations !== Infinity)"));
  if (await evaluate('!document.hidden')) {
    await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
    await evaluate("window.dispatchEvent(new Event('focus'))");
    await poll(() => evaluate(`getComputedStyle(document.querySelector('${activityLights}')).animationName === 'pixel-node-live'`));
  }
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await poll(() => evaluate(`getComputedStyle(document.querySelector('${activityLights}')).animationName === 'none'`));
  await rpc('Emulation.setEmulatedMedia', { features: [] });
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: false });
  await evaluate("Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }); window.dispatchEvent(new Event('blur'))");
  await poll(() => evaluate(`getComputedStyle(document.querySelector('${activityLights}')).animationName === 'none'`));
  await evaluate("delete document.hasFocus; window.dispatchEvent(new Event('focus'))");
  await keyboardMenu('.flow-wrap');
  await click('[role=menuitem]', '项目会话历史');
  await poll(() => evaluate("!!document.querySelector('dialog[open][aria-label=\"项目会话历史\"]') && !document.querySelector('.current-activity[data-pulse]')"));
  await click('dialog[open][aria-label="项目会话历史"] button[aria-label="关闭弹窗"]');
  await poll(() => evaluate("!document.querySelector('dialog[open]') && document.activeElement?.matches('.flow-wrap')"));
  assert.deepEqual(await drawerControls(), ['暂停节点', '启用节点']);
  await context('.react-flow__node[data-id="plan"]');
  assert.equal(await evaluate("Array.from(document.querySelectorAll('.canvas-context-menu button')).some(button => button.textContent === '删除节点' && button.disabled && button.title.includes('未完成任务'))"), true);
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await poll(() => evaluate("!document.querySelector('.canvas-context-menu')"));
  assert.equal(await evaluate("document.querySelector('.workflow-reset-reason')===null"), true);
  const runningTasks = (await state()).tasks;
  await click('.project-controls button', '重置工作流');
  await poll(() => evaluate("!!document.querySelector('dialog[open] .workflow-reset-description')"));
  assert.equal(await evaluate("document.querySelector('dialog[open] .danger-button').disabled"), false);
  await click('dialog[open] button', '取消');
  await poll(() => evaluate("!document.querySelector('dialog[open]') && document.activeElement?.matches('.workflow-reset-action')"));
  assert.deepEqual((await state()).tasks, runningTasks);
  await click('[role=tab]', '配置');
  assert.equal(await evaluate("document.querySelector('.node-config').textContent.includes('后自动保存配置')"), true);
  const before = (await state()).nodes.find(n => n.id === 'plan');
  await dragNode('plan', -20, 30);
  await poll(async () => (await state()).nodes.find(n => n.id === 'plan').position.x !== before.position.x);
  const moved = (await state()).nodes.find(n => n.id === 'plan');
  assert.equal(moved.revision,before.revision); assert.equal(moved.threadId,before.threadId); assert.equal(moved.status,'running');
  const geometry = await evaluate("(() => {const c=document.querySelector('.flow-wrap').getBoundingClientRect(),d=document.querySelector('.detail-panel').getBoundingClientRect(),n=document.querySelector('.conversation-node').getBoundingClientRect();return{canvas:{x:c.x,y:c.y,width:c.width,height:c.height},details:{x:d.x,y:d.y,width:d.width,height:d.height},node:{width:n.width,height:n.height},bodyFont:getComputedStyle(document.querySelector('.conversation-node p')).fontFamily};})()");
  assert(geometry.canvas.width>250 && geometry.details.width>=300 && geometry.canvas.x+geometry.canvas.width<=geometry.details.x+1);
  await screenshot('task-3-workflow.png');
  await reload(); await click('.project-card');
  await poll(() => evaluate("document.querySelectorAll('.conversation-node').length===6"));
  assert.deepEqual((await state()).nodes.find(n=>n.id==='plan').position,moved.position);
  await click('.condition-label', '条件 · 自然语言条件已编辑'); await poll(() => evaluate("!!document.querySelector('dialog[open]')"));
  await click('dialog button','移除关联'); await poll(async () => !(await state()).edges.some(e=>e.id===associated.id));
  await click('.project-controls button', '停止本轮');
  await poll(async () => (await state()).tasks.every(task=>['completed','failed','cancelled'].includes(task.status)));
  await close(); await launch(); await click('.project-card'); await poll(() => evaluate("document.querySelectorAll('.conversation-node').length===6"));
  const restored = await state();
  assert.deepEqual(restored.nodes.find(n=>n.id==='plan').position,moved.position); assert(!restored.edges.some(e=>e.id===associated.id)); assert(restored.edges.some(e=>e.targetNodeId===keyboard.id));
  await screenshot('task-3-restarted.png');
  await click('.react-flow__node[data-id="plan"] h3');
  await fill('#task-instruction', 'draft to clear after reset');
  await click('.project-controls button', '重置工作流');
  await poll(() => evaluate("!!document.querySelector('dialog[open][aria-label=\"重置工作流\"]')"));
  await poll(() => evaluate("document.activeElement?.textContent === '取消'"));
  assert.equal(await evaluate("document.querySelector('dialog[open] .workflow-reset-description')?.textContent.includes('工作流隔离验收')"), true);
  const resetColors = await evaluate(`(() => {
    const root = document.documentElement, previous = root.dataset.theme;
    const confirm = document.querySelector('dialog[open] .button.danger-button');
    const swatch = document.createElement('span');
    confirm.style.transition = 'none';
    root.dataset.theme = 'dark';
    swatch.style.color = 'var(--theme-danger)';
    document.body.append(swatch);
    const colors = { actual: getComputedStyle(confirm).backgroundColor, expected: getComputedStyle(swatch).color };
    swatch.remove();
    if (previous === undefined) delete root.dataset.theme;
    else root.dataset.theme = previous;
    confirm.style.removeProperty('transition');
    return colors;
  })()`);
  assert.equal(resetColors.actual, resetColors.expected, 'dark reset confirmation uses the theme danger color');
  await screenshot('issue-105-reset-confirm.png');
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await evaluate("getComputedStyle(document.querySelector('dialog[open]')).animationName"), 'none');
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await poll(() => evaluate("!document.querySelector('dialog[open]') && document.activeElement?.textContent === '重置工作流'"));
  await rpc('Emulation.setEmulatedMedia', { features: [] });
  assert.deepEqual((await state()).tasks,restored.tasks);
  assert.deepEqual((await state()).conversation,restored.conversation);
  assert.equal(await evaluate(editorText('#task-instruction')),'draft to clear after reset');
  await click('.project-controls button', '重置工作流');
  await click('dialog button', '确认重置');
  await poll(async () => !(await state()).tasks.length);
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && ${editorText('#task-instruction')}==='' && document.querySelectorAll('.chat-entry').length===0`));
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const cleared=await state(), definitions=nodes=>nodes.map(({threadId,status,...node})=>node);
  assert.deepEqual(definitions(cleared.nodes),definitions(restored.nodes));
  assert.deepEqual(cleared.edges,restored.edges); assert.deepEqual(cleared.groups,restored.groups); assert.deepEqual(cleared.edgeLayouts,restored.edgeLayouts);
  assert(cleared.nodes.every(node=>node.threadId===null && node.status==='idle'));
  for(const key of ['conversation','tasks','messages','handoffs','humanReviews']) assert.deepEqual(cleared[key],[],key+' clears');
  await keyboardMenu('.flow-wrap');
  for (const label of ['创建分组', '项目会话历史']) {
    for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
    await poll(() => evaluate(`document.activeElement?.textContent === ${JSON.stringify(label)}`));
  }
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await poll(() => evaluate("!!document.querySelector('dialog[open][aria-label=\"项目会话历史\"]')"));
  assert.equal(await evaluate("document.querySelectorAll('dialog .chat-entry').length"),0);
  await click('dialog [aria-label="关闭弹窗"]');
  await screenshot('issue-105-reset-empty.png');
  await close(); await launch(); await click('.project-card');
  await poll(() => evaluate("document.querySelectorAll('.conversation-node').length===6"));
  const afterResetRestart=await state();
  assert.deepEqual(afterResetRestart.tasks,[]); assert.deepEqual(afterResetRestart.conversation,[]);
  assert(afterResetRestart.nodes.every(node=>node.threadId===null && node.status==='idle'));
  const callCount=readFileSync(join(project,'native-calls.jsonl'),'utf8').trim().split('\n').length;
  await click('.react-flow__node[data-id="plan"] h3'); await fill('#task-instruction', 'fresh workflow session'); await click('.node-composer button:not(:disabled)', '发送');
  await poll(async () => (await state()).tasks[0]?.status==='completed');
  const fresh=await state(), freshThread=fresh.nodes.find(node=>node.id==='plan').threadId;
  assert(freshThread && freshThread!==restored.nodes.find(node=>node.id==='plan').threadId);
  const newCalls=readFileSync(join(project,'native-calls.jsonl'),'utf8').trim().split('\n').slice(callCount).map(line=>JSON.parse(line));
  assert.equal(newCalls.filter(call=>call.method==='thread/start').length,1);
  assert.equal(newCalls.filter(call=>call.method==='thread/resume').length,0);
  assert.equal(fresh.conversation.some(entry=>entry.text.includes('hold busy node')),false);
  await fill('#task-instruction', 'hold busy node for activity display');
  await click('.node-composer button', '发送');
  await poll(() => evaluate("document.querySelector('.current-activity[data-status=running]')?.textContent.includes('运行中')"));
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{name: 'prefers-reduced-motion', value: 'no-preference'}] });
  await evaluate("window.dispatchEvent(new Event('focus'))");
  await poll(() => evaluate("!!document.querySelector('.current-activity[data-pulse]')"));
  await evaluate(`(() => {
    const line = document.querySelector('.current-activity');
    window.observedActivity = [];
    window.activityFades = 0;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args);
      if (this.matches('.activity-copy')) {
        window.activityFades++;
        if (window.holdActivityFade) animation.pause();
      }
      return animation;
    };
    new MutationObserver(() => {
      const copy = line.querySelector('.activity-copy');
      if (copy) window.observedActivity.push({
        text: copy.textContent,
        height: line.getBoundingClientRect().height,
        fades: copy.getAnimations().map(animation => animation.effect.getTiming().duration),
      });
    }).observe(line, {subtree:true, childList:true, characterData:true});
  })()`);
  const activityEvent = safe(join(project, 'activity-event.json'));
  const emitActivity = (id, method, params) => writeFileSync(activityEvent, JSON.stringify({ id, method, params }));
  const runStage = (id, title) => emitActivity(id, 'item/started', { item: { id, type: 'commandExecution', command: title, status: 'inProgress' } });
  const observedActivity = text => poll(() => evaluate(`window.observedActivity.find(change => change.text.includes(${JSON.stringify(text)}))`));
  runStage('fixture-check-sources', '核对资料清单');
  assert.deepEqual(await observedActivity('核对资料清单'), { text: '核对资料清单', height: 24, fades: [140] });
  await screenshot('node-activity-phase.png');
  emitActivity('fixture-output', 'item/commandExecution/outputDelta', { itemId: 'fixture-check-sources', delta: '已读取两份资料' });
  const commandRow = '.chat-entry[data-native-type="commandExecution"]';
  await poll(() => evaluate(`document.querySelector('${commandRow} .native-output')?.textContent.includes('已读取两份资料')`));
  assert.equal(await evaluate("document.querySelector('.activity-copy').textContent"), '核对资料清单');
  assert.equal(await evaluate('window.activityFades'), 1, 'command output does not repeat the phase transition');
  await evaluate("Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }); window.dispatchEvent(new Event('blur'))");
  await poll(() => evaluate("!document.querySelector('.current-activity[data-pulse]')"));
  runStage('fixture-background', '后台整理引用');
  assert.deepEqual((await observedActivity('后台整理引用')).fades, []);
  await evaluate("delete document.hasFocus; window.dispatchEvent(new Event('focus'))");
  await poll(() => evaluate("!!document.querySelector('.current-activity[data-pulse]')"));
  assert.deepEqual(await evaluate("document.querySelector('.activity-copy').getAnimations().map(a=>a.effect.getTiming().duration)"), []);
  runStage('fixture-foreground', '检查出处');
  assert.deepEqual((await observedActivity('检查出处')).fades, [140]);
  await evaluate('window.observedActivity.length = 0');
  emitActivity('fixture-foreground-complete', 'item/completed', { item: {
    id: 'fixture-foreground', type: 'commandExecution', command: '检查出处', status: 'completed', exitCode: 0,
  } });
  assert.deepEqual((await observedActivity('后台整理引用')).fades, [], 'an earlier phase remains static when a newer phase ends');
  const readActivity = () => evaluate(`(() => {
    const line = document.querySelector('.current-activity');
    const copy = line.querySelector('.activity-copy');
    return { text: copy.textContent, title: copy.title, height: line.getBoundingClientRect().height,
      editorTop: document.querySelector('.node-composer').getBoundingClientRect().top };
  })()`);
  const { editorTop } = await readActivity();
  emitActivity('fixture-plan-start', 'turn/plan/updated', { plan: [
    { step: '查阅原始材料', status: 'inProgress' }, { step: '整理引用', status: 'pending' },
  ] });
  await poll(() => evaluate("!!document.querySelector('.native-plan')"));
  assert.deepEqual(await readActivity(), { text: '执行步骤 · 查阅原始材料', title: '执行步骤 · 查阅原始材料', height: 24, editorTop });
  assert.deepEqual((await observedActivity('执行步骤 · 查阅原始材料')).fades, [140]);
  await screenshot('node-activity-native-plan.png');
  const nextPlan = [{ step: '查阅原始材料', status: 'completed' }, { step: '整理引用', status: 'inProgress' }];
  emitActivity('fixture-plan-revision', 'turn/plan/updated', { plan: nextPlan });
  assert.deepEqual((await observedActivity('执行步骤 · 整理引用')).fades, [140]);
  const afterChangedPlan = await evaluate('window.activityFades');
  emitActivity('fixture-plan-repeat', 'turn/plan/updated', { plan: nextPlan, explanation: '材料核对通过' });
  await poll(() => evaluate("document.querySelector('.native-plan-explanation')?.textContent === '材料核对通过'"));
  assert.equal(await evaluate('window.activityFades'), afterChangedPlan, 'same phase does not start a new fade');
  await click('.native-plan-record > summary');
  assert.match(await evaluate("document.querySelector('.native-plan-record[open] pre').innerText"), /"explanation": "材料核对通过"/);
  await click('.native-plan-record > summary');

  const searchItem = { id: 'fixture-live-search', type: 'webSearch', query: '截断摘要 …',
    action: { type: 'search', query: '项目发布指南' } };
  emitActivity('fixture-search-start', 'item/started', { item: searchItem });
  assert.deepEqual(await observedActivity('搜索 · 项目发布指南'), { text: '搜索 · 项目发布指南', height: 24, fades: [140] });
  await click('.native-search-trail > summary');
  await screenshot('node-activity-native-search.png');
  await click('.native-search-row details > summary');
  assert.match(await evaluate("document.querySelector('.native-search-row details[open] pre').innerText"), /"query": "项目发布指南"/);
  await click('.native-search-row details > summary');

  emitActivity('fixture-plan-during-search', 'turn/plan/updated', { plan: [
    { step: '整理引用', status: 'completed' }, { step: '复核引文', status: 'inProgress' },
  ] });
  await poll(() => evaluate("document.querySelector('.native-plan .progress-step[data-state=inProgress]')?.textContent.includes('复核引文')"));
  assert.equal((await readActivity()).text, '搜索 · 项目发布指南');
  emitActivity('fixture-search-complete', 'item/completed', { item: { ...searchItem, status: 'completed' } });
  assert.deepEqual((await observedActivity('执行步骤 · 复核引文')).fades, [140], 'the earlier plan advanced during search');

  const backgroundSearch = { ...searchItem, id: 'fixture-background-search', action: { type: 'search', query: '补充出处' } };
  emitActivity('fixture-background-search-start', 'item/started', { item: backgroundSearch });
  await observedActivity('搜索 · 补充出处');
  await evaluate("Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }); window.dispatchEvent(new Event('blur'))");
  await poll(() => evaluate("!document.querySelector('.current-activity[data-pulse]')"));
  emitActivity('fixture-plan-in-background', 'turn/plan/updated', { plan: [{ step: '标记已核对来源', status: 'inProgress' }] });
  await poll(() => evaluate("document.querySelector('.native-plan .progress-step[data-state=inProgress]')?.textContent.includes('标记已核对来源')"));
  await evaluate("delete document.hasFocus; window.dispatchEvent(new Event('focus'))");
  await poll(() => evaluate("!!document.querySelector('.current-activity[data-pulse]')"));
  emitActivity('fixture-background-search-complete', 'item/completed', { item: { ...backgroundSearch, status: 'completed' } });
  assert.deepEqual((await observedActivity('执行步骤 · 标记已核对来源')).fades, [], 'a plan updated while unfocused stays static');

  emitActivity('fixture-query-unavailable', 'item/started', { item: { id: 'fixture-query-unavailable', type: 'webSearch',
    query: '只有截断摘要 …', action: { type: 'search', query: null, queries: [] } } });
  await poll(() => evaluate("document.querySelector('[data-entry-id$=\"fixture-query-unavailable\"] .web-search-record')?.textContent.includes('只有截断摘要')"));
  assert.deepEqual(await readActivity(), { text: '搜索', title: '搜索', height: 24, editorTop });

  emitActivity('fixture-unrecognized-start', 'item/started', { item: { id: 'fixture-unrecognized', type: 'fixtureCustom', data: { n: 1 } } });
  assert.deepEqual(await observedActivity('执行操作'), { text: '执行操作', height: 24, fades: [140] });
  const afterUnknownEvent = await evaluate('window.activityFades');
  emitActivity('fixture-unrecognized-repeat', 'item/started', { item: { id: 'fixture-similar', type: 'fixtureCustom', data: { n: 2 } } });
  await poll(() => evaluate("document.querySelector('[data-entry-id$=\"fixture-similar\"] .native-output')?.textContent.includes('fixture-similar')"));
  assert.equal(await evaluate('window.activityFades'), afterUnknownEvent, 'a new record with the same visible stage stays static');
  assert.deepEqual(await readActivity(), { text: '执行操作', title: '执行操作', height: 24, editorTop });

  await evaluate('window.holdActivityFade = true');
  runStage('fixture-prepare-summary', '准备汇总');
  assert.deepEqual((await observedActivity('准备汇总')).fades, [140]);
  await rpc('Emulation.setEmulatedMedia', { features: [{name: 'prefers-reduced-motion', value: 'reduce'}] });
  await poll(() => evaluate("document.querySelector('.activity-copy').getAnimations().length === 0"));
  await evaluate('window.holdActivityFade = false');
  runStage('fixture-no-motion', '汇总核对结果');
  assert.deepEqual((await observedActivity('汇总核对结果')).fades, []);
  await rpc('Emulation.setEmulatedMedia', { features: [] });
  await keyboardMenu('.flow-wrap');
  await click('[role=menuitem]', '项目会话历史');
  await poll(() => evaluate("document.querySelector('dialog[open][aria-label=\"项目会话历史\"]') && !document.querySelector('.current-activity[data-pulse]')"));
  assert.equal(await evaluate("document.querySelector('.activity-copy').getAnimations().length"), 0);
  await click('dialog[open][aria-label="项目会话历史"] button[aria-label="关闭弹窗"]');
  await poll(() => evaluate("!!document.querySelector('.current-activity[data-pulse]')"));
  await click(`.react-flow__node[data-id="${child.id}"] h3`);
  await poll(() => evaluate("!document.querySelector('.current-activity')"));
  await click('.react-flow__node[data-id="plan"] h3');
  await poll(() => evaluate("document.querySelector('.activity-copy')?.textContent === '汇总核对结果'"));
  assert.equal(await evaluate("document.querySelector('.activity-copy').getAnimations().length"), 0);

  await click('.node-controls button', '暂停节点');
  await poll(() => evaluate("document.querySelector('.current-activity[data-status=paused]')?.textContent.trim() === '已暂停'"));
  assert.equal(await evaluate("document.querySelector('.current-activity .pixel-node-status').getAnimations({subtree:true}).length"), 0);
  assert.equal(await evaluate("document.querySelector('.current-activity').getAnimations().length"), 0);
  await screenshot('node-activity-paused.png');
  await click('.node-controls button', '启用节点');
  await poll(() => evaluate("document.querySelector('.current-activity[data-status=running][data-pulse]')?.textContent.trim() === '运行中'"));
  runStage('fixture-resumed-stage', '续接后确认引用');
  await poll(() => evaluate("document.querySelector('.activity-copy')?.textContent === '续接后确认引用'"));
  await click('.project-controls button', '停止本轮');
  await poll(async () => (await state()).tasks.some(task => task.instruction === 'hold busy node for activity display' && task.status === 'cancelled'));
  await poll(() => evaluate("!document.querySelector('.current-activity')"));
  writeFileSync(safe(join(evidence,'task-3-electron-result.json')),JSON.stringify({passed:true,fixture,project,geometry,nodes:restored.nodes.length,checks:['canvas right click create with real model/instructions','node right click creates associated edge','condition edit/delete mouse hit targets','canvas/node Shift+F10 menu and focus','keyboard associated placement matches mouse','running node mouse drag preserves revision/thread','busy config save disabled','renderer reload preserves layout','full restart preserves layout and edge deletion','running workflow opens and cancels reset without changing tasks','reset cancellation preserves history and draft','confirmed reset clears history/thread bindings/draft and retains graph','project history stays empty','reset survives full restart','next message starts fresh native thread'],nativeModels:false},null,2));
  console.log('PASS isolated workflow Electron interaction/reload/restart');
} catch(error) {
  console.log(JSON.stringify(await evaluate("[...document.querySelectorAll('.react-flow__edge-text')].map(e=>{const r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return{text:e.textContent,rect:{x:r.x,y:r.y,width:r.width,height:r.height},pointer:getComputedStyle(e).pointerEvents,hit:hit?.outerHTML.slice(0,350),parent:e.parentElement?.outerHTML.slice(0,200)}})")));
  await screenshot('task-3-failure.png'); throw error;
} finally { await close(); }
