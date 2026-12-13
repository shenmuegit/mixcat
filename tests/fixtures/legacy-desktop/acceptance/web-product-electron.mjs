import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import electron from 'electron';
import { openWorkflowCanvasMenu } from './workflow-menu-electron-fixture.mjs';
// Real renderer and Electron mouse input; the controlled bridge does not claim native capability activation.
const root = resolve('.');
function safe(path) {
  const absolute = resolve(path), part = relative(root, absolute);
  assert(part && !part.startsWith('..') && !isAbsolute(part) && !/^c:/i.test(absolute));
  for (let p = absolute;; p = dirname(p)) { assert(!existsSync(p) || !lstatSync(p).isSymbolicLink(), `Linked path: ${p}`); if (dirname(p) === p) break; }
  return absolute;
}
const evidence = safe(join(root, '.runtime/implementation/web-product-team-20261022/ui'));
mkdirSync(evidence, { recursive: true });
const fixture = mkdtempSync(safe(join(evidence, 'electron-')));
const skillDirectory = `D:/capability-fixture/${'nested-catalog-directory/'.repeat(5)}skills`;
for (const name of ['tmp', 'appdata', 'localappdata', 'home', 'cache', 'userData', 'sessionData', 'logs', 'crashDumps', 'temp']) mkdirSync(safe(join(fixture, name)));
const preload = safe(join(fixture, 'preload.cjs'));
writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('mixcat',{command:e=>ipcRenderer.invoke('command',e),subscribe:()=>()=>{},panel:async()=>({panels:[],activePanelId:null}),subscribePanels:()=>()=>{},chooseDirectory:async()=>null,chooseAttachments:async()=>[]});
contextBridge.exposeInMainWorld('fixture',{inspect:()=>ipcRenderer.invoke('inspect'),rejectConfiguration:value=>ipcRenderer.invoke('rejectConfiguration',value),fixCapabilities:()=>ipcRenderer.invoke('fixCapabilities'),omitLintB:()=>ipcRenderer.invoke('omitLintB'),delayProduct:()=>ipcRenderer.invoke('delayProduct'),holdConfiguration:()=>ipcRenderer.invoke('holdConfiguration'),releaseConfiguration:()=>ipcRenderer.invoke('releaseConfiguration'),show:()=>ipcRenderer.invoke('show'),close:()=>ipcRenderer.send('close')});`);
const main = safe(join(fixture, 'main.cjs'));
writeFileSync(main, `const {app,BrowserWindow,ipcMain}=require('electron');const {join}=require('node:path');
for(const name of ['userData','sessionData','logs','crashDumps','temp'])app.setPath(name,join(${JSON.stringify(fixture)},name));
app.commandLine.appendSwitch('disk-cache-dir',join(${JSON.stringify(fixture)},'cache'));
let snapshot={generation:1,revision:1,projects:[],selected:null,runtime:null,account:null},commands=[],delayProduct=false,holdConfiguration=false,configurationPending,win,rejectConfiguration=false,fixedCapabilities=false,omitLintB=false;
const catalog=nodeId=>({models:[{id:'actual-model',name:'Actual catalog model',isDefault:true}],skills:[{name:'Skill '+(nodeId??'project'),path:${JSON.stringify(skillDirectory)}+'/skill-'+(nodeId??'project')}],plugins:[{id:'fixture@local',name:'Fixture plugin'},{id:'lint@a',name:'Lint'},...(omitLintB?[]:[{id:'lint@b',name:'Lint'}])],errors:fixedCapabilities?[]:['推荐能力 GitNexus 尚未发现'],mcpServers:[{name:'browser-'+(nodeId??'project'),status:'connected',toolCount:3},{name:'gitnexus',status:'failed',toolCount:0}],hooks:[
{key:'stop',eventName:'Stop',enabled:true,trustStatus:'untrusted',sourcePath:${JSON.stringify(join(fixture, '.mixcat/hooks.json'))},command:'node ./review-hook.cjs',matcher:'*',currentHash:'hook-hash-v1'},
{key:'disabled',eventName:'SessionStart',enabled:false,trustStatus:'untrusted',sourcePath:${JSON.stringify(join(fixture, '.mixcat/hooks.json'))},command:'node ./disabled-hook.cjs',currentHash:'disabled-hash'},
{key:'managed',eventName:'PreToolUse',enabled:true,trustStatus:'managed',sourcePath:${JSON.stringify(join(fixture, '.mixcat/managed.json'))},command:'managed-command',currentHash:'managed-hash'},
{key:'global',eventName:'PostToolUse',enabled:true,trustStatus:'untrusted',sourcePath:'G:/global/hooks.json',command:'global-command',currentHash:'global-hash'}]});
ipcMain.handle('inspect',()=>({snapshot,commands,configurationPending:!!configurationPending}));
ipcMain.handle('omitLintB',()=>{omitLintB=true;});
ipcMain.handle('delayProduct',()=>{delayProduct=true;});
ipcMain.handle('holdConfiguration',()=>{holdConfiguration=true;});
ipcMain.handle('rejectConfiguration',(_,value)=>{rejectConfiguration=value;});
ipcMain.handle('fixCapabilities',()=>{fixedCapabilities=true;});
ipcMain.handle('releaseConfiguration',()=>{const finish=configurationPending;configurationPending=undefined;holdConfiguration=false;finish();});
ipcMain.handle('command',(_,envelope)=>{const c=envelope.command;commands.push(c);
 if(c.type==='configure_template'&&rejectConfiguration)throw Error('Fixture configuration rejected');
 if(c.type==='create_project'){const project={id:'project-'+commands.length,name:c.name,root:c.root,goal:c.goal,template:c.template,status:'idle',mode:'codex',updatedAt:''};snapshot.projects.push(project);const roles=c.template?['product','requirements','design','frontend','backend','test','architect','design-test']:['plan','implement','review'];const positions=[{x:70,y:80},{x:440,y:80},{x:70,y:380},{x:1270,y:80},{x:900,y:380},{x:1270,y:380},{x:900,y:80},{x:440,y:380}];snapshot.selected={project,nodes:roles.map((id,i)=>({id,name:id,instructions:'Fixture role',model:null,planId:c.template?'mvp-001':undefined,skills:[],plugins:[],tools:[],resultSchema:{},position:c.template?positions[i]:{x:60+i%3*330,y:60+Math.floor(i/3)*260},revision:1,status:'idle',threadId:'thread-'+id})),edges:[],groups:c.template?[{id:'product-definition',name:'产品定义',nodeIds:['product','requirements','design','design-test'],coordinatorNodeId:'product',revision:1}]:[],tasks:[],handoffs:[],activities:[],conversation:[]};}

 if(c.type==='configure_template'&&holdConfiguration)return new Promise(done=>{configurationPending=()=>{snapshot={...snapshot,revision:snapshot.revision+1};done({snapshot,catalog:catalog('stale-project')});};});
 if(c.type==='catalog'&&c.nodeId==='product'&&delayProduct){delayProduct=false;return new Promise(done=>setTimeout(()=>done({snapshot,catalog:catalog('stale-product')}),500));}
 if(c.type==='save_node'){const p=snapshot.selected,index=p.nodes.findIndex(n=>n.id===c.node.id),node={...c.node,revision:(p.nodes[index]?.revision??0)+1,threadId:p.nodes[index]?.threadId??null,status:'idle'};if(index<0)p.nodes.push(node);else p.nodes[index]=node;}
 snapshot={...snapshot,revision:snapshot.revision+1};return {snapshot,...(c.type==='create_project'?{projectCreated:true}:{}),...(['catalog','configure_template'].includes(c.type)?{catalog:catalog(c.nodeId)}:{})};
});
ipcMain.on('close',()=>app.exit(0));
ipcMain.handle('show',()=>win.showInactive());
app.whenReady().then(()=>{win=new BrowserWindow({width:1550,height:1050,show:false,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});win.loadFile(${JSON.stringify(join(root, 'dist/client/renderer/index.html'))});});`);
const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = server.address().port; await new Promise(done => server.close(done));
const env = { ...process.env, TEMP: join(fixture, 'tmp'), TMP: join(fixture, 'tmp'), APPDATA: join(fixture, 'appdata'), LOCALAPPDATA: join(fixture, 'localappdata'), HOME: join(fixture, 'home'), XDG_CACHE_HOME: join(fixture, 'cache') };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [main, `--remote-debugging-port=${port}`], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '', socket, next = 0; const pending = new Map();
child.stdout.on('data', data => log += data); child.stderr.on('data', data => log += data);
const delay = ms => new Promise(done => setTimeout(done, ms));
async function poll(fn) { for (let i = 0; i < 100; i++) { const value = await fn(); if (value) return value; await delay(100); } throw Error('Timed out waiting for renderer'); }
async function rpc(method, params = {}) { const id = ++next; return new Promise((resolve, reject) => { const timer = setTimeout(() => { pending.delete(id); reject(Error(`CDP timeout: ${method}`)); }, 10000); pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } }); socket.send(JSON.stringify({ id, method, params })); }); }
async function evaluate(expression) { const result = await rpc('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails)); return result.result.value; }
async function click(selector, text) {
  const point = await poll(() => evaluate(`(async()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>${text ? `e.textContent.includes(${JSON.stringify(text)})` : 'true'});if(!e||e.disabled)return null;e.scrollIntoView({block:'nearest'});await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return e.contains(document.elementFromPoint(x,y))?{x,y}:null;})()`));
  await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 }); await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}
async function fill(selector, text) { await click(selector); await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }); await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }); await rpc('Input.insertText', { text }); }
async function press(key, windowsVirtualKeyCode) {
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode });
}
async function choose(selector, value) { await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`); }
async function inspect() { return evaluate('window.fixture.inspect()'); }
async function screenshot(name) { await evaluate('window.fixture.show()'); await delay(300); const image = await rpc('Page.captureScreenshot', { format: 'png' }); writeFileSync(safe(join(fixture, name)), Buffer.from(image.data, 'base64')); }
try {
  const page = await poll(async () => { try { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(p => p.type === 'page'); } catch { return null; } });
  socket = new WebSocket(page.webSocketDebuggerUrl); await once(socket, 'open');
  socket.addEventListener('message', event => { const result = JSON.parse(String(event.data)), entry = pending.get(result.id); if (entry) { pending.delete(result.id); result.error ? entry.reject(Error(JSON.stringify(result.error))) : entry.resolve(result.result); } });
  await poll(() => evaluate("!!document.querySelector('.projects-page')"));
  await click('button', '新建项目');
  assert.equal(await evaluate('document.querySelector("input[name=template]:checked")?.value'), 'research-analysis');
  await fill('dialog input', 'Eight node UI'); await fill('dialog .input-with-button input', fixture);
  const templateCards = await evaluate(`Array.from(document.querySelectorAll('input[name=template]'), radio => {
    const card = radio.labels[0].getBoundingClientRect();
    const control = radio.getBoundingClientRect();
    return { x: card.x, y: card.y, height: card.height, rightAligned: card.right - control.right <= 24 };
  })`);
  await screenshot('template-selection.png');
  assert.equal(templateCards.length, 4);
  assert(templateCards.every(card => card.height >= 72 && card.rightAligned), 'each template card has a visible radio at its right edge');
  assert.equal(templateCards[0].y, templateCards[1].y);
  assert(templateCards[0].x < templateCards[1].x);
  await rpc('Emulation.setDeviceMetricsOverride', { width: 460, height: 720, deviceScaleFactor: 1, mobile: false });
  assert(await evaluate(`Array.from(document.querySelectorAll('input[name=template]'), radio => radio.labels[0].getBoundingClientRect().x).every((x, _, all) => x === all[0])`), 'template cards stack when the modal cannot fit two usable columns');
  await screenshot('template-selection-narrow.png');
  await rpc('Emulation.clearDeviceMetricsOverride');
  await evaluate('document.querySelector("input[name=template]:checked").focus()');
  await press('ArrowLeft', 37);
  assert.equal(await evaluate('document.querySelector("input[name=template]:checked")?.value'), 'web-product');
  assert.equal((await inspect()).commands.filter(c => c.type === 'create_project').length, 0);
  await click('dialog .modal-actions .primary');
  await poll(() => evaluate("document.querySelectorAll('.conversation-node').length===8"));
  assert.equal((await inspect()).commands.find(c=>c.type==='create_project').template,'web-product');
  await click('#tab-config');
  await click('.react-flow__node[data-id="product"] h3');
  await poll(() => evaluate("document.querySelector('.node-config')?.textContent.includes('Skill product')"));
  assert.equal(await evaluate('document.querySelector(\'select[aria-label="模型"]\').value'), '');
  const configText = await evaluate("document.querySelector('.node-config').textContent");
  assert.doesNotMatch(configText, /原生默认|计划 ID|节点使用的技能与插件|MCP 与 hooks 状态|待信任|browser-product/);
  assert.match(configText, /推荐能力 GitNexus 尚未发现/);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.node-config select[aria-label=模型] option')].filter(o=>!o.disabled).map(o=>o.value)"), ['actual-model']);
  const beforeSave = (await inspect()).commands.filter(c => c.type === 'save_node').length;
  assert.equal(await evaluate("document.querySelector('.node-config .primary')"), null);
  await delay(100);
  assert.equal((await inspect()).commands.filter(c => c.type === 'save_node').length, beforeSave);
  await choose('.node-config select[aria-label="模型"]', 'actual-model');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.node-config .capability-group .capability-list')].map(list=>[list.hidden,list.inert,list.getBoundingClientRect().height])"), [[true,true,0],[true,true,0]]);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.node-config .capability-select-control > svg')].map(icon=>[icon.getAttribute('width'),icon.getAttribute('stroke-width')])"), [['16','2'],['16','2']]);
  const firstView = await evaluate(`(() => {
    const pane=document.querySelector('#node-config-panel'); pane.scrollTop=0;
    const viewport=pane.getBoundingClientRect();
    const controls=[...pane.querySelectorAll('.capability-select-control select,.capability-search-box > input')];
    return { viewport: [viewport.top,viewport.bottom], controls: controls.map(control=>{
      const rect=control.getBoundingClientRect();return [control.getAttribute('aria-label'),rect.top,rect.bottom];
    }) };
  })()`);
  assert(firstView.controls.length===4 && firstView.controls.every(([,top,bottom])=>top>=firstView.viewport[0] && bottom<=firstView.viewport[1]),
    `model, effort and both collapsed searches fit in the initial desktop view: ${JSON.stringify(firstView)}`);
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1, mobile: false });
  await poll(() => evaluate('innerHeight === 720'));
  assert(await evaluate(`(() => {
    const pane=document.querySelector('#node-config-panel');
    const controls=[...pane.querySelectorAll('.capability-select-control select,.capability-search-box > input')];
    return controls.every(control=>{
      control.scrollIntoView({block:'nearest'});
      const rect=control.getBoundingClientRect(), viewport=pane.getBoundingClientRect();
      return rect.top>=viewport.top-1 && rect.bottom<=viewport.bottom+1 && rect.right<=innerWidth;
    });
  })()`), 'configuration can reach all controls at the desktop minimum size');
  await rpc('Emulation.clearDeviceMetricsOverride');
  await evaluate("document.querySelector('#node-config-panel').scrollTop=0");
  const skills = '.capability-list:has([aria-label="技能搜索结果"])';
  const skillSearch = '.node-config input[aria-label="搜索技能"]';
  assert.deepEqual(await evaluate(`(() => {
    const input = document.querySelector('${skillSearch}');
    const list = document.getElementById(input.getAttribute('aria-controls'));
    return { role: input.getAttribute('role'), expanded: input.getAttribute('aria-expanded'),
      listRole: list?.getAttribute('role'), multiple: list?.getAttribute('aria-multiselectable') };
  })()`), { role: 'combobox', expanded: 'false', listRole: 'listbox', multiple: 'true' });
  await evaluate(`(() => {
    const list=document.querySelector(${JSON.stringify(skills)});
    window.skillFades=[];
    list.addEventListener('transitionrun', event=>{
      if(event.target===list && event.propertyName==='opacity') window.skillFades.push({hidden:list.hidden,inert:list.inert});
    });
  })()`);
  await click('button[aria-label="展开技能结果"]');
  await poll(() => evaluate(`!document.querySelector(${JSON.stringify(skills)}).hidden`));
  assert.deepEqual(await evaluate(`(() => { const style=getComputedStyle(document.querySelector(${JSON.stringify(skills)}));return [style.maxHeight,style.borderRadius,style.transitionDuration,style.transitionProperty]; })()`),
    ['240px','12px','0.14s, 0.14s','opacity, display']);
  await poll(() => evaluate('window.skillFades.some(state=>!state.hidden&&!state.inert)'));
  await evaluate(`Promise.all(document.querySelector(${JSON.stringify(skills)}).getAnimations().map(animation=>animation.finished.catch(()=>{}))).then(()=>true)`);
  await click('button[aria-label="收起技能结果"]');
  await poll(() => evaluate('window.skillFades.some(state=>state.hidden&&state.inert)'));
  await click('button[aria-label="展开技能结果"]');
  const checkbox = await evaluate(`(() => {
    const row = [...document.querySelectorAll('.node-config .tool-choice')].find(row => row.textContent.includes('Skill product'));
    const mark = row.querySelector('.capability-mark');
    const { width, height } = mark.getBoundingClientRect();
    const source = row.querySelector('.capability-source');
    const name = row.querySelector('strong').getBoundingClientRect();
    const origin = source.getBoundingClientRect();
    return { width, height, shape: getComputedStyle(mark).borderRadius, transition: getComputedStyle(mark).transitionDuration,
      sourceOnRight: origin.left > name.right && Math.abs(origin.top - name.top) < 6,
      sourceWraps: source.clientHeight > parseFloat(getComputedStyle(source).lineHeight) && source.scrollWidth <= source.clientWidth };
  })()`);
  assert.equal(checkbox.width, 16);
  assert.equal(checkbox.height, 16);
  assert.equal(checkbox.shape, '4px');
  assert(checkbox.transition.split(', ').every(duration => duration === '0.12s'));
  assert(checkbox.sourceOnRight, 'a long source stays in the right column');
  assert(checkbox.sourceWraps, 'long sources wrap without hiding the final distinguishing characters');
  await click('.node-config .tool-choice', 'Skill product');
  await press('Escape', 27);
  await click('button[aria-label="展开插件结果"]');
  await click('.node-config .tool-choice', 'Fixture plugin');
  await click('.node-config input[aria-label="get_project_context"]');
  await poll(() => evaluate("!document.querySelector('.draft-indicator')"));
  await poll(async () => { const n = (await inspect()).commands.findLast(c => c.type === 'save_node')?.node; return n?.model === 'actual-model' && n.skills?.length === 1 && n.plugins?.length === 1 && n.tools?.length === 1 && n.tools[0] === 'get_project_context'; });
  const saved = (await inspect()).commands.findLast(c => c.type === 'save_node').node;
  assert.equal(saved.model, 'actual-model'); assert.equal(saved.planId, 'mvp-001');
  assert.deepEqual(saved.skills, [{ name: 'Skill product', path: `${skillDirectory}/skill-product` }]);
  assert.deepEqual(saved.plugins, [{ id: 'fixture@local', name: 'Fixture plugin' }]);
  assert.deepEqual(saved.tools, ['get_project_context']);
  await fill('.node-config .node-name-field input', 'Renamed product');
  await poll(() => evaluate("!document.querySelector('.draft-indicator')"));
  await poll(async () => (await inspect()).commands.findLast(c => c.type === 'save_node')?.node.name === 'Renamed product');
  const renamed = (await inspect()).commands.findLast(c => c.type === 'save_node').node;
  for (const key of ['planId', 'model', 'skills', 'plugins', 'tools']) assert.deepEqual(renamed[key], saved[key]);
  await fill('.node-config input[aria-label="搜索技能"]', 'unmatched');
  assert.equal(await evaluate("document.querySelectorAll('.node-config fieldset:first-of-type .tool-choice').length"), 0);
  await fill('.node-config input[aria-label="搜索技能"]', '');
  await press('Escape', 27);
  const pluginSearch = '.node-config input[aria-label="搜索插件"]';
  await fill(pluginSearch, 'unmatched');
  assert.equal(await evaluate("document.querySelector('input[aria-label=搜索插件]').closest('fieldset').querySelectorAll('.tool-choice').length"), 0);
  assert.match(await evaluate("document.querySelector('[aria-label=已选插件]').textContent"), /Fixture plugin/);
  assert(await evaluate(`!!document.querySelector('button[aria-label="清除插件搜索"]')`), 'a non-empty search provides a labeled clear control');
  await click('button[aria-label="清除插件搜索"]');
  assert(await evaluate(`document.activeElement.matches('input[aria-label="搜索插件"]') && !document.activeElement.value`));
  assert.match(await evaluate("document.querySelector('[aria-label=已选插件]').textContent"), /Fixture plugin/);
  await click('button[aria-label="移除插件 Fixture plugin"]');
  const productPlugins = async () => (await inspect()).snapshot.selected.nodes.find(node => node.id === 'product').plugins;
  await poll(async () => (await productPlugins()).length === 0);
  await fill(pluginSearch, 'Fixture plugin');
  await click('.node-config .tool-choice', 'Fixture plugin');
  await poll(async () => (await productPlugins()).length === 1);
  assert.deepEqual(await productPlugins(), saved.plugins);
  await poll(() => evaluate("!document.querySelector('.draft-indicator')"));
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1180, height: 900, deviceScaleFactor: 1.25, mobile: false });
  await evaluate("document.querySelector('.drawer-resizer').focus()");
  for (let step = 0; step < 5; step++) await press('ArrowRight', 39);
  await poll(() => evaluate("document.querySelector('#node-details-drawer').getBoundingClientRect().width === 320"));
  await fill(pluginSearch, 'lint@b');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('[aria-label=插件搜索结果] .capability-source')].map(source => source.textContent)"), ['lint@b']);
  const writesBeforeComposition = (await inspect()).commands.filter(command => command.type === 'save_node').length;
  await fill(pluginSearch, 'Lint'); await press('ArrowDown', 40);
  await rpc('Input.imeSetComposition', { text: 'geshi', selectionStart: 5, selectionEnd: 5 });
  await poll(() => evaluate(`document.querySelector('${pluginSearch}').value.includes('geshi')`));
  await press('Enter', 13);
  await rpc('Input.insertText', { text: '格式' });
  await poll(() => evaluate(`document.querySelector('${pluginSearch}').value.includes('格式')`));
  assert.equal((await inspect()).commands.filter(command => command.type === 'save_node').length, writesBeforeComposition);
  await fill(pluginSearch, 'Lint');
  const activePlugin = () => evaluate(`(() => {
    const input = document.querySelector('${pluginSearch}');
    const option = document.getElementById(input.getAttribute('aria-activedescendant'));
    return { input: document.activeElement === input, origin: option?.querySelector('.capability-source')?.textContent,
      role: option?.getAttribute('role'), selected: option?.getAttribute('aria-selected'),
      outline: option ? getComputedStyle(option).outlineWidth : null };
  })()`);
  for (const id of ['lint@a', 'lint@b']) {
    await press('ArrowDown', 40);
    assert.deepEqual(await activePlugin(), { input: true, origin: id, role: 'option', selected: 'false', outline: '2px' });
    await press('Enter', 13);
    await poll(async () => (await productPlugins()).some(plugin => plugin.id === id));
    await poll(() => evaluate("!document.querySelector('.draft-indicator')"));
  }
  assert.deepEqual(await evaluate(`(() => {
    const input = document.querySelector('${pluginSearch}');
    const row = document.getElementById(input.getAttribute('aria-activedescendant'));
    const name = row.querySelector('strong').getBoundingClientRect();
    const origin = row.querySelector('.capability-source').getBoundingClientRect();
    const field = input.closest('.capability-search-box').getBoundingClientRect();
    const list = row.closest('.capability-list').getBoundingClientRect();
    const pane = row.closest('#node-config-panel').getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    return { height: field.height, widthMatches: Math.abs(field.width - list.width) < 1,
      nameBeforeOrigin: name.right < origin.left && Math.abs(name.top - origin.top) < 6,
      visible: rect.top >= pane.top - 1 && rect.bottom <= pane.bottom + 1 };
  })()`), { height: 36, widthMatches: true, nameBeforeOrigin: true, visible: true });
  await screenshot('node-capability-combobox-narrow.png');
  await rpc('Emulation.clearDeviceMetricsOverride');
  // The disclosure still gives the checklist a direct keyboard entry for Space.
  await evaluate("document.querySelector('button[aria-label=收起插件结果]').focus()");
  await press('ArrowDown', 40); await press('ArrowDown', 40);
  assert.equal(await evaluate("document.activeElement.querySelector('.capability-source')?.textContent"), 'lint@b');
  await press(' ', 32);
  await poll(async () => (await productPlugins()).every(plugin => plugin.id !== 'lint@b'));
  await press(' ', 32);
  await poll(async () => (await productPlugins()).some(plugin => plugin.id === 'lint@b'));
  await poll(() => evaluate("!document.querySelector('.draft-indicator')"));
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await evaluate('getComputedStyle(document.activeElement).transitionDuration'), '0s');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('[aria-label=插件搜索结果]').closest('.capability-list')).transitionDuration"), '0s');
  await rpc('Emulation.setEmulatedMedia', { features: [] });
  await press('Escape', 27);
  const pluginPopupClosed = () => evaluate(`(() => {
    const input = document.querySelector('${pluginSearch}');
    const popup = document.querySelector('[aria-label="插件搜索结果"]').closest('.capability-list');
    return document.activeElement === input && input.getAttribute('aria-expanded') === 'false'
      && !input.hasAttribute('aria-activedescendant') && popup.hidden && popup.inert;
  })()`);
  assert(await pluginPopupClosed());
  await press('ArrowDown', 40); await press('Tab', 9);
  assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"), '清除插件搜索');
  assert(await evaluate(`!document.querySelector('${pluginSearch}').hasAttribute('aria-activedescendant')`));
  await press('Escape', 27);
  assert(await pluginPopupClosed());
  await evaluate('window.fixture.omitLintB()');
  await evaluate('window.fixture.delayProduct()');
  await click('.node-config .capability-reload', '重试');
  await poll(() => evaluate('document.querySelector(".capability-reload").disabled && !!document.querySelector(".capability-spinner")'));
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".capability-spinner")).animationDuration'),'0.9s');
  await poll(() => evaluate('!document.querySelector(".capability-spinner") && !!document.querySelector(".capability-refresh-error")'));
  const retainedPluginLabel = `document.querySelector('[aria-label="移除插件 Lint（lint@b）"]').closest('.removable-tag').textContent`;
  assert.doesNotMatch(await evaluate(retainedPluginLabel), /目录暂不可用/);
  assert.deepEqual((await productPlugins()).map(plugin => plugin.id), ['fixture@local', 'lint@a', 'lint@b']);
  await screenshot('node-capability-refresh-error.png');
  await evaluate('window.fixture.fixCapabilities()');
  await click('.node-config .capability-reload', '重试');
  await poll(() => evaluate('!document.querySelector(".capability-refresh-error")'));
  await poll(() => evaluate(`${retainedPluginLabel}.includes('目录暂不可用')`));
  assert.deepEqual((await productPlugins()).map(plugin => plugin.id), ['fixture@local', 'lint@a', 'lint@b']);
  await click(pluginSearch);
  await evaluate(`document.querySelector('[aria-label="已选插件"]').closest('fieldset').scrollIntoView({block:'end'})`);
  await screenshot('node-capability-catalog.png');
  await click('button[aria-label="移除插件 Lint（lint@b）"]');
  assert(await evaluate(`document.activeElement.matches('input[aria-label="搜索插件"]')`));
  await poll(async () => (await productPlugins()).length === 2);
  assert.deepEqual((await productPlugins()).map(plugin => plugin.id), ['fixture@local', 'lint@a']);
  await poll(() => evaluate("!document.querySelector('.draft-indicator')"));
  await click('button[aria-label="移除插件 Lint"]');
  await poll(async () => (await productPlugins()).length === 1);
  await fill(pluginSearch, '');
  await evaluate("document.querySelector('.node-config').scrollIntoView({block:'start'})");
  await screenshot('simplified-node-config.png');
  await evaluate('window.fixture.delayProduct()'); await click('.node-config .text-button', '刷新可用能力');
  await click('.react-flow__node[data-id="requirements"] h3');
  await poll(() => evaluate("document.querySelector('.node-config')?.textContent.includes('Skill requirements')"));
  await delay(650);
  assert(!(await evaluate("document.querySelector('.node-config').textContent")).includes('Skill stale-product'));
  const state = await inspect();
  assert(state.commands.some(c => c.type === 'catalog' && c.nodeId === 'requirements'));
  assert.equal((await inspect()).commands.filter(c => c.type === 'trust_hooks').length, 0, 'discovery never grants trust');
  assert.equal(await evaluate("document.querySelector('.node-config details')"), null);
  await openWorkflowCanvasMenu({ evaluate, poll, rpc });
  await click('[role=menuitem]', '新增节点');
  await poll(() => evaluate("!!document.querySelector('dialog[open]')"));
  await fill('dialog input', 'Explicit model node');
  assert.doesNotMatch(await evaluate("document.querySelector('dialog').textContent"), /原生默认|计划 ID|MCP 与 hooks 状态/);
  const beforeCreation = (await inspect()).commands.filter(c => c.type === 'save_node').length;
  await click('dialog .modal-actions .primary'); await delay(100);
  assert.equal((await inspect()).commands.filter(c => c.type === 'save_node').length, beforeCreation);
  await choose('dialog select[aria-label="模型"]', 'actual-model');
  const creationSearch = 'dialog[open] input[aria-label="搜索插件"]';
  await fill(creationSearch, 'Lint');
  await rpc('Input.imeSetComposition', { text: 'geshi', selectionStart: 5, selectionEnd: 5 });
  await poll(() => evaluate(`document.querySelector('${creationSearch}').value.includes('geshi')`));
  await press('Escape', 27);
  assert(await evaluate("!!document.querySelector('dialog.node-create-dialog[open]') && !document.querySelector('dialog.node-create-discard-dialog[open]')"));
  await rpc('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
  await fill(creationSearch, 'Lint');
  await press('ArrowDown', 40); await press('Enter', 13);
  assert.match(await evaluate("document.querySelector('dialog[open] [aria-label=已选插件]').textContent"), /Lint/);
  assert.equal((await inspect()).commands.filter(c => c.type === 'save_node').length, beforeCreation);
  await press('Tab', 9);
  assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"), '清除插件搜索');
  await press('Escape', 27);
  assert.equal(await evaluate(`document.querySelector('${creationSearch}').getAttribute('aria-expanded')`), 'false');
  await screenshot('simplified-node-creation.png');
  await click('dialog .modal-actions .primary');
  await poll(async () => (await inspect()).commands.findLast(c => c.type === 'save_node')?.node.name === 'Explicit model node');
  assert.equal((await inspect()).commands.findLast(c => c.type === 'save_node').node.model, 'actual-model');
  assert.equal((await inspect()).commands.findLast(c => c.type === 'save_node').node.planId, undefined);
  assert.deepEqual((await inspect()).commands.findLast(c => c.type === 'save_node').node.plugins, [{ id: 'lint@a', name: 'Lint' }]);
  console.log(JSON.stringify({ result: 'PASS', fixture, checks: ['Web template creation', 'visible node discovery errors', 'concrete model required for edit and creation', 'removed plan and MCP/hooks block', 'stored plan and selected capabilities survive save and rename', 'skill filtering', 'clear and restore search focus', 'keyboard selection and saved unavailable IDs', 'refresh and node-specific catalog isolation', 'discovery does not grant trust'] }));
} catch (error) { if (socket?.readyState === 1) try { await screenshot('failure.png'); } catch {} throw error; }
finally {
  try { if (socket?.readyState === 1) await evaluate('window.fixture.close()'); } catch {}
  socket?.close();
  if (child.exitCode === null) { await Promise.race([once(child, 'exit'), delay(5000)]); if (child.exitCode === null) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); }
  writeFileSync(safe(join(fixture, 'electron.log')), log);
}
