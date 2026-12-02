import assert from 'node:assert/strict';
import { existsSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { editorText, openRendererFixture } from './human-review-electron-fixture.mjs';
import { projectDirectory, insideProject } from '../src/core/paths.ts';
import { NATIVE_REQUEST_UNAVAILABLE } from '../src/shared/native-requests.ts';

// The bridge controls responses; App, SnapshotReceiver, Workbench and native PanelHost are production code.
const root = resolve('.'), base = projectDirectory(root, '.runtime', 'implementation', 'human-review-20261022', 'fixtures');
const renderer = insideProject(root, join(root, 'dist', 'client', 'renderer', 'index.html'));
assert(existsSync(renderer), 'Build the desktop renderer before running the human review Electron test');
const fixture = mkdtempSync(join(base, 'review-renderer-'));
const path = name => insideProject(root, join(fixture, name));
for (const name of ['tmp', 'appdata', 'localappdata', 'home', 'cache', 'userData', 'sessionData', 'logs', 'crashDumps', 'temp', '.mixcat/attachments']) projectDirectory(fixture, name);
const documentPath = '.mixcat/attachments/fixed.md', imagePath = '.mixcat/attachments/fixed.png';
writeFileSync(path(documentPath), '# 固定需求\n原始材料 <script>window.injected=true</script>');
writeFileSync(path('需求.md'), '# 已修改的源文件，不能代替固定材料');
const node = (id, name, x) => ({ id, name, instructions: '保留职责', tools: ['get_project_context'], model: 'chosen', skills: [], plugins: [], resultSchema: {}, position: { x, y: 0 }, revision: 1, threadId: null, status: 'idle' });
const project = { id: 'p', name: '核对 Fixture', root: fixture, goal: 'Controlled renderer verification', mode: 'codex', status: 'blocked', updatedAt: '' };
const review = { id: 'review-1', projectId: 'p', checkpointId: 'direction', checkpointRevision: 1, version: 1, requestId: 'request-1', nodeId: 'product', taskId: 'source-task', threadId: 'source-thread', turnId: 'source-turn', callId: 'source-call', title: '需求方案', content: '<img src=x onerror="window.injected=true">\n自由正文', attachments: [{ artifact_id: 'fixed-md', name: '需求.md', relativePath: documentPath, sha256: 'md-hash', size: 99 }, { artifact_id: 'fixed-png', name: '方案.png', relativePath: imagePath, sha256: 'png-hash', size: 68 }], sourceFiles: [{ path: '需求.md', sha256: 'source-hash', size: 99 }], upstreamDependencies: [], bundleHash: 'bundle-1', status: 'pending', createdAt: '2026-10-24T00:00:00Z', decision: null, supersededBy: null };
const selected = { project, nodes: [node('product', '产品', 0), node('design', '设计', 350)], tasks: [{ id: 'wait', nodeId: 'product', instruction: '原始等待输入', status: 'waiting_review', reviewDependencies: [{ checkpointId: 'direction', checkpointRevision: 1, reviewId: 'review-1', version: 1 }] }], handoffs: [], activities: [], conversation: [], reviewPolicy: { revision: 1, checkpoints: [{ id: 'direction', name: '产品方向', ownerNodeId: 'product', requiredForNodeIds: ['design'], dependsOn: [], revision: 1 }] }, humanReviews: [review] };
writeFileSync(path('preload.cjs'), `const{contextBridge,ipcRenderer}=require('electron');let panelSettled=0;contextBridge.exposeInMainWorld('mixcat',{command:c=>ipcRenderer.invoke('command',c),inspect:id=>ipcRenderer.invoke('inspect',id),subscribe:fn=>{const l=(_,u)=>fn(u);ipcRenderer.on('update',l);return()=>ipcRenderer.removeListener('update',l)},panel:async c=>{try{return await ipcRenderer.invoke('panel',c);}finally{if(c.type==='open')panelSettled++;}},subscribePanels:fn=>{const l=(_,s)=>fn(s);ipcRenderer.on('panels',l);return()=>ipcRenderer.removeListener('panels',l)},chooseAttachments:async()=>[]});contextBridge.exposeInMainWorld('fixture',(m,p)=>m==='panelSettled'?Promise.resolve(panelSettled):ipcRenderer.invoke('fixture',m,p));`);
await build({ stdin: { contents: `
import{app,BrowserWindow,ipcMain,protocol,nativeImage}from'electron';import{join}from'node:path';import{writeFileSync}from'node:fs';import{PanelHost}from'./src/desktop/panels.ts';
import{CommandDispatcher}from'./src/core/commands.ts';
protocol.registerSchemesAsPrivileged([{scheme:'mixcat-preview',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}]);
const fixture=${JSON.stringify(fixture)};for(const name of ['userData','sessionData','logs','crashDumps','temp'])app.setPath(name,join(fixture,name));app.commandLine.appendSwitch('disk-cache-dir',join(fixture,'cache'));
let win,panels,revision=1,selected=${JSON.stringify(selected)},envelopes=[],receiptReads=[],rejectDecision=null,fail=true,hold=false,release,panelHold=false,panelRelease;
const projects=[selected.project,{...selected.project,id:'q',name:'另一个项目'}];
const snapshot=()=>({generation:1,revision,projects,runtime:null,selected:structuredClone(selected)});
const publish=()=>{revision++;const state=snapshot();panels.observe(state);win.webContents.send('update',{kind:'full',snapshot:state});};
const reviewDispatcher=new CommandDispatcher({async command(c,actionId){
 if(rejectDecision){const rejected=rejectDecision;rejectDecision=null;throw Object.assign(Error('fixture terminal validation failure'),rejected==='cancelled'?{code:'COMMAND_CANCELLED'}:{});}
 const target=selected.humanReviews.find(r=>r.id===c.reviewId);const reply=snapshot();
 if(hold)await new Promise(resolve=>{release=resolve;});
 if(target){target.status=c.type==='withdraw_review'?'withdrawn':c.decision;if(c.type==='decide_review')target.decision={commandId:actionId,reviewId:c.reviewId,version:c.version,bundleHash:c.bundleHash,decision:c.decision,comment:c.comment,createdAt:'fixture-time',continuationTaskId:'fixture-continuation'};}
 if(reply.selected.project.id!==selected.project.id){reply.revision=++revision;reply.selected.humanReviews=target?[structuredClone(target)]:[];return{snapshot:reply};}
 publish();
 return{snapshot:snapshot()};}});
ipcMain.handle('inspect',(_,id)=>{receiptReads.push(id);return reviewDispatcher.inspect(id);});
ipcMain.handle('command',async(_,envelope)=>{envelopes.push(envelope);const c=envelope.command;
if(c.type==='snapshot'&&c.projectId&&c.projectId!==selected.project.id){selected={...selected,project:projects.find(p=>p.id===c.projectId),humanReviews:[],tasks:[]};revision++;}
if(c.type==='decide_review'||c.type==='withdraw_review'){if(fail){fail=false;throw Error('fixture lost response before dispatch');}return reviewDispatcher.dispatch(envelope);}
if(c.type==='respond_native'){if(c.requestKey==='unknown-time')throw Error(${JSON.stringify(NATIVE_REQUEST_UNAVAILABLE)});selected.requests=selected.requests.filter(request=>request.key!==c.requestKey);publish();}
if(c.type==='cancel_review_task'){selected.tasks=selected.tasks.map(t=>t.id===c.taskId?{...t,status:'cancelled'}:t);publish();}
const state=snapshot();panels.observe(state);return{snapshot:state};});
ipcMain.handle('panel',async(_,c)=>{if(c.type==='open'&&panelHold)await new Promise(resolve=>{panelRelease=resolve;});return panels.command(c);});
ipcMain.handle('fixture',async(_,method,payload)=>{
 if(method==='notices'){Object.assign(selected,payload);publish();return;}
 if(method==='inspect')return{envelopes,receiptReads,selected,held:!!release,panelHeld:!!panelRelease,panels:[...panels.entries.values()].map(e=>({panel:e.panel,visible:e.view.getVisible()}))};
 if(method==='rejectDecision'){rejectDecision=payload;return;}
 if(method==='hold'){hold=true;return;}
 if(method==='release'){hold=false;const resolve=release;release=undefined;resolve();return;}
 if(method==='panelHold'){panelHold=true;return;}
 if(method==='panelRelease'){panelHold=false;const resolve=panelRelease;panelRelease=undefined;resolve();return;}
 if(method==='version'){const old=selected.humanReviews.at(-1);old.status='superseded';old.supersededBy='review-'+payload;selected.humanReviews.push({...structuredClone(old),id:'review-'+payload,version:payload,requestId:'request-'+payload,bundleHash:'bundle-'+payload,status:'pending',decision:null,supersededBy:null});publish();return;}
 if(method==='delta'){revision++;win.webContents.send('update',{kind:'delta',generation:1,revision,baseRevision:revision-1,projectId:selected.project.id,projects,runtime:null,selected:{...selected,humanReviews:selected.humanReviews.map(r=>({...r,title:r.title+' delta'}))},entries:[]});return;}
 if(method==='guest'){const entry=[...panels.entries.values()].find(e=>e.panel.path?.endsWith(payload.endsWith));return entry?entry.view.webContents.executeJavaScript(payload.expression):null;}
 if(method==='guestCapture'){const entry=[...panels.entries.values()].find(e=>e.panel.path?.endsWith(payload));return(await entry.view.webContents.capturePage()).toPNG().toString('base64');}
 if(method==='pixels'){
   const data=(await win.webContents.capturePage()).toBitmap();
   let neutral=0;
   for(let i=0;i<data.length;i+=4){
     const [b,g,r]=[data[i],data[i+1],data[i+2]];
     if(Math.max(r,g,b)-Math.min(r,g,b)<=2) neutral++;
   }
   return{neutralRatio:neutral/(data.length/4)};
 }
});
app.whenReady().then(()=>{const bitmap=Buffer.alloc(320*180*4,255);for(let y=24;y<156;y++)for(let x=24;x<296;x++){const shade=y<48?90:y<60||y>148||x<32||x>288?210:240;const i=(y*320+x)*4;bitmap[i]=bitmap[i+1]=bitmap[i+2]=shade;}writeFileSync(join(fixture,${JSON.stringify(imagePath)}),nativeImage.createFromBitmap(bitmap,{width:320,height:180}).toPNG());win=new BrowserWindow({width:1550,height:1050,show:false,webPreferences:{preload:join(fixture,'preload.cjs'),contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});panels=new PanelHost(win,state=>win.webContents.send('panels',state));win.webContents.once('did-finish-load',()=>win.showInactive());win.loadFile(${JSON.stringify(renderer)});});app.on('window-all-closed',()=>app.quit());`, resolveDir: root, loader: 'ts' }, outfile: path('main.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' });

const driver = await openRendererFixture(root, fixture);
const { evaluate, rpc, poll, click, fill, screenshot } = driver;
const inspect = () => evaluate("window.fixture('inspect')");
const fixtureCall = (method, payload) => evaluate(`window.fixture(${JSON.stringify(method)},${JSON.stringify(payload)})`);
async function captureGuest(suffix) {
  return poll(async () => {
    try { return await fixtureCall('guestCapture', suffix); }
    catch (error) { if (String(error).includes('UnknownVizError')) return null; throw error; }
  });
}
async function releasePanel() {
  const before = await fixtureCall('panelSettled');
  await fixtureCall('panelRelease');
  await poll(async () => await fixtureCall('panelSettled') > before);
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
}
const card = '[data-review-id="review-1"]';
async function key(key, code, value) { await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: value, ...(key === 'Enter' ? { text: '\r' } : {}) }); await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: value }); }
async function activateReviewAction(selector, label) {
  await poll(() => evaluate(`(() => {
    const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(element => element.textContent.trim().startsWith(${JSON.stringify(label)}) && !element.disabled && element.getClientRects().length);
    button?.focus();
    return button && document.activeElement === button;
  })()`));
  await key('Enter', 'Enter', 13);
}
try {
  await poll(() => evaluate("!!document.querySelector('.project-card')"));
  await evaluate('window.confirm=()=>true'); // This fixture explicitly accepts navigation away from its unsent composer draft.
  await click('.project-card', '核对 Fixture');
  await poll(() => evaluate("document.querySelectorAll('.project-header .project-statusbar').length === 0 && !!document.querySelector('.react-flow__node[data-id=product] .node-review-marker')"));
  assert.equal(await evaluate("!!document.querySelector('.react-flow__node[data-id=design] .node-review-marker')"), false);
  await screenshot('node-review-marker.png');
  await click('.react-flow__node[data-id=product] .node-review-marker');
  assert.match(await evaluate("document.querySelector('dialog').textContent"), /需求方案/);
  assert.equal(await evaluate("document.querySelector('dialog h2 .review-inbox-count').textContent"), '1');
  await screenshot('pending-review-formal-renderer.png');
  await click(`dialog ${card} button`, '打开附件：需求.md');
  await poll(async () => (await inspect()).panels.some(e => e.visible && e.panel.path.endsWith('fixed.md')));
  await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  assert.equal((await inspect()).selected.humanReviews[0].status, 'pending');
  await click('.react-flow__node[data-id=product] .node-review-marker');
  assert.equal(await evaluate("document.querySelector('dialog h2 .review-inbox-count').textContent"), '1');
  await click('dialog button[aria-label="关闭弹窗"]');
  await click('#tab-conversation');
  await poll(() => evaluate(`!!document.querySelector('${card}')`));
  assert.equal(await evaluate('window.injected'), undefined);
  assert.equal(await evaluate(`document.querySelector('${card} .review-body').textContent`), review.content);
  await fill('#task-instruction', '  原始自由输入\n保留  ');
  await click(`${card} .review-actions button`, '提出修改');
  assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), '原始用户意见');
  await click(`${card} .review-confirm button`, '保留未决');
  await poll(() => evaluate('document.activeElement.textContent==="通过"'));
  assert.equal(await evaluate('document.activeElement.textContent'), '通过');
  assert.equal((await inspect()).envelopes.filter(e => e.command.type === 'decide_review').length, 0);
  await click(`${card} .review-actions button`, '提出修改');
  const comment = '  原始用户意见\n保持空格  ';
  await evaluate(`document.querySelector('${card} .review-confirm textarea').focus()`);
  await rpc('Input.insertText', { text: comment });
  assert.equal(await evaluate(`document.querySelector('${card} .review-confirm textarea').value`), comment);
  await key('Tab', 'Tab', 9); await key('Tab', 'Tab', 9);
  assert.match(await evaluate('document.activeElement.textContent'), /确认提出修改/);
  await key('Enter', 'Enter', 13);
  await poll(() => evaluate(`document.querySelector('${card}').textContent.includes('结果尚未确认')`));
  await poll(() => evaluate(`document.activeElement?.matches('${card} .review-retry-action')`));
  await click('.react-flow__node[data-id=product] .node-review-marker');
  assert.equal(await evaluate("document.querySelector('dialog h2 .review-inbox-count').textContent"), '1');
  assert.match(await evaluate(`document.querySelector('dialog ${card}').textContent`), /结果尚未确认/);
  await click('dialog button[aria-label="关闭弹窗"]');
  await screenshot('unknown-decision.png');
  await click('nav[aria-label="工作空间"] > button', '项目');
  await click('.project-card', '核对 Fixture');
  await poll(() => evaluate(`document.querySelector('${card}')?.textContent.includes('结果尚未确认')`));
  await fill('#task-instruction', '  原始自由输入\n保留  ');
  await fixtureCall('hold');
  const repeatPoint = await evaluate(`(()=>{const button=[...document.querySelectorAll('${card} button')].find(e=>e.textContent.includes('重试原操作'));button.scrollIntoView({block:'nearest'});const r=button.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  await click(`${card} button`, '重试原操作');
  await poll(async () => (await inspect()).held);
  // Repeat the native mouse click at the same target while the request is held.
  await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...repeatPoint, button: 'left', clickCount: 2 });
  await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...repeatPoint, button: 'left', clickCount: 2 });
  const pending = (await inspect()).envelopes.filter(e => e.command.type === 'decide_review');
  assert.equal(pending.length, 2); assert.equal(pending[0].id, pending[1].id); assert.deepEqual(pending[0].command, pending[1].command);
  assert.equal(pending[0].command.comment, comment);
  assert.equal(pending[0].command.bundleHash, 'bundle-1');
  await click('.react-flow__node[data-id="design"]');
  await fixtureCall('release');
  await poll(async () => (await inspect()).selected.humanReviews[0].status === 'changes_requested');
  assert.match(await evaluate("document.querySelector('.detail-heading h2').textContent"), /设计/);
  await poll(() => evaluate('document.activeElement.getAttribute("aria-label")?.includes("设计")'));
  assert.match(await evaluate('document.activeElement.getAttribute("aria-label")'), /设计/);
  await click('.react-flow__node[data-id="product"]');
  await poll(() => evaluate(`document.querySelector('${card}').textContent.includes('用户决定')`));
  assert.equal(await evaluate(`document.querySelector('${card} .review-decision pre').textContent`), comment);
  assert.equal(await evaluate(editorText('#task-instruction')), '  原始自由输入\n保留  ');
  await click(`${card} button`, '打开附件：需求.md');
  await poll(async () => (await inspect()).panels.some(e => e.visible && e.panel.path.endsWith('fixed.md')));
  await poll(() => fixtureCall('guest', { endsWith: 'fixed.md', expression: "document.body.textContent.includes('# 固定需求')" }));
  assert.equal(await fixtureCall('guest', { endsWith: 'fixed.md', expression: 'typeof window.injected' }), 'undefined');
  await screenshot('fixed-markdown-native-panel.png');
  writeFileSync(path('fixed-markdown-guest.png'), Buffer.from(await captureGuest('fixed.md'), 'base64'));
  await click('#tab-conversation'); await click(`${card} button`, '打开附件：方案.png');
  await poll(async () => (await inspect()).panels.some(e => e.visible && e.panel.path.endsWith('fixed.png')));
  await poll(() => fixtureCall('guest', { endsWith: 'fixed.png', expression: "document.querySelector('img')?.naturalWidth===320" }));
  await screenshot('fixed-image-native-panel.png');
  writeFileSync(path('fixed-image-guest.png'), Buffer.from(await captureGuest('fixed.png'), 'base64'));
  await click('#tab-conversation');
  await fixtureCall('version', 2);
  await poll(() => evaluate("document.querySelector('[data-review-id=review-2]')?.textContent.includes('版本 2')"));
  await click('[data-review-id=review-2] button', '通过');
  await fixtureCall('version', 3);
  await poll(() => evaluate("!!document.querySelector('[data-review-id=review-3]')"));
  assert.equal(await evaluate("!!document.querySelector('[data-review-id=review-3] .review-confirm')"), false);
  assert.equal(await evaluate("document.querySelector('[data-review-id=review-2]')?.textContent.includes('已被替代')"), true);
  assert.equal(await evaluate("!!document.querySelector('[data-review-id=review-2] .review-confirm')"), false);
  await fixtureCall('delta');
  await poll(() => evaluate("document.querySelector('[data-review-id=review-3] h3')?.textContent.includes('delta')"));
  const pixels = await fixtureCall('pixels');
  assert(pixels.neutralRatio > .95, JSON.stringify(pixels));
  await screenshot('current-and-history.png');
  await click('.review-wait button', '取消等待任务'); await click('.review-wait button', '保留等待任务');
  assert.equal((await inspect()).envelopes.some(e => e.command.type === 'cancel_review_task'), false);
  await click('.review-wait button', '取消等待任务'); await click('.review-wait button', '确认取消等待任务');
  await poll(() => evaluate('!document.querySelector(".review-wait")'));
  await click('[data-review-id=review-3] button', '通过');
  await poll(() => evaluate("document.activeElement?.matches('[data-review-id=review-3] .review-confirm textarea')"));
  await key('Tab', 'Tab', 9); await key('Tab', 'Tab', 9);
  assert.match(await evaluate('document.activeElement.textContent'), /确认通过/);
  await key('Enter', 'Enter', 13);
  await poll(() => evaluate("document.querySelector('[data-review-id=review-3] .review-decision')?.textContent.includes('已通过')"));
  const approved = (await inspect()).envelopes.find(e => e.command.type === 'decide_review' && e.command.reviewId === 'review-3');
  assert.equal(approved.command.decision, 'approved'); assert.equal(approved.command.bundleHash, 'bundle-3');
  await fixtureCall('version', 4);
  await click('[data-review-id=review-4] button', '撤回未决事项');
  await poll(() => evaluate("document.activeElement.textContent.includes('确认撤回版本 4')"));
  await key('Enter', 'Enter', 13);
  await poll(() => evaluate("document.querySelector('[data-review-id=review-4]')?.textContent.includes('已撤回')"));
  await fixtureCall('version', 5);
  await poll(() => evaluate(`(() => {
    const action = [...document.querySelectorAll('[data-review-id=review-5] button')].find(button => button.textContent === '提出修改');
    action?.focus();
    return action && document.activeElement === action;
  })()`));
  await key('Enter', 'Enter', 13);
  const rejectedComment = '  被拒绝的原始意见\n保留空格  ';
  await poll(() => evaluate("document.activeElement?.matches('[data-review-id=review-5] .review-confirm textarea')"));
  await rpc('Input.insertText', { text: rejectedComment });
  await fixtureCall('rejectDecision', 'failed');
  await click('[data-review-id=review-5] .review-confirm button', '确认提出修改');
  await poll(() => evaluate("document.querySelector('[data-review-id=review-5] .review-failure')?.textContent.includes('fixture terminal validation failure')"));
  assert.equal(await evaluate("document.querySelector('[data-review-id=review-5] textarea').value"), rejectedComment);
  const failed = (await inspect()).envelopes.find(e => e.command.reviewId === 'review-5');
  assert.equal(await evaluate(`window.mixcat.inspect(${JSON.stringify(failed.id)}).then(r=>r.status)`), 'failed');
  await click('nav[aria-label="工作空间"] > button', '项目'); await click('.project-card', '核对 Fixture');
  await poll(() => evaluate("!!document.querySelector('[data-review-id=review-5] textarea')"));
  assert.equal(await evaluate("document.querySelector('[data-review-id=review-5] textarea').value"), rejectedComment);
  const tooLong = `  ${'长'.repeat(19997)}\n `;
  assert.equal(tooLong.length, 20001);
  await fill('[data-review-id=review-5] textarea', tooLong);
  assert.equal(await evaluate("document.querySelector('[data-review-id=review-5] textarea').value"), tooLong);
  await poll(() => evaluate("document.querySelector('[data-review-id=review-5] .review-confirm [role=alert]')?.textContent.includes('20000')"));
  assert.equal(await evaluate("document.querySelector('[data-review-id=review-5] .review-confirm .primary').disabled"), true);
  await evaluate("document.querySelector('[data-review-id=review-5] form').requestSubmit()");
  assert.equal((await inspect()).envelopes.filter(e => e.command.reviewId === 'review-5').length, 1);
  const corrected = '  修正后的意见\n仍保留空格  ';
  await fill('[data-review-id=review-5] textarea', corrected); await click('[data-review-id=review-5] .review-confirm button', '确认提出修改');
  await poll(() => evaluate("document.querySelector('[data-review-id=review-5] .review-decision')?.textContent.includes('已提出修改')"));
  const correction = (await inspect()).envelopes.filter(e => e.command.reviewId === 'review-5');
  assert.equal(correction.length, 2); assert.notEqual(correction[0].id, correction[1].id);
  assert.equal(correction[0].command.comment, rejectedComment); assert.equal(correction[1].command.comment, corrected);
  await fixtureCall('version', 6);
  await click('[data-review-id=review-6] button', '通过'); await fill('[data-review-id=review-6] textarea', rejectedComment);
  await fixtureCall('rejectDecision', 'cancelled'); await click('[data-review-id=review-6] .review-confirm button', '确认通过');
  await poll(() => evaluate("!!document.querySelector('[data-review-id=review-6] .review-failure')"));
  const cancelled = (await inspect()).envelopes.find(e => e.command.reviewId === 'review-6');
  assert.equal(await evaluate(`window.mixcat.inspect(${JSON.stringify(cancelled.id)}).then(r=>r.status)`), 'cancelled');
  assert.equal(await evaluate("document.querySelector('[data-review-id=review-6] textarea').value"), rejectedComment);
  await activateReviewAction('[data-review-id=review-6] .review-confirm button', '保留未决');
  await poll(() => evaluate("document.activeElement.matches('[data-review-id=review-6] .review-actions .primary')"));
  await activateReviewAction('[data-review-id=review-6] button', '撤回未决事项');
  await activateReviewAction('[data-review-id=review-6] .review-confirm button', '确认撤回');
  await poll(() => evaluate("document.querySelector('[data-review-id=review-6]')?.textContent.includes('已撤回')"));
  const withdrawal = (await inspect()).envelopes.filter(e => e.command.reviewId === 'review-6');
  assert.equal(withdrawal.length, 2); assert.notEqual(withdrawal[0].id, withdrawal[1].id); assert.equal(withdrawal[1].command.type, 'withdraw_review');
  assert((await inspect()).receiptReads.includes(pending[0].id), 'unknown command receipt was inspected before same-ID retry');
  await screenshot('terminal-failure-recovered.png');
  await fixtureCall('version', 7);
  await fixtureCall('panelHold');
  await click('[data-review-id=review-7] button', '打开附件：需求.md');
  await poll(async () => (await inspect()).panelHeld);
  await click('.react-flow__node[data-id="design"]');
  await releasePanel();
  assert.match(await evaluate("document.querySelector('.detail-heading h2').textContent"), /设计/);
  assert.equal(await evaluate("document.querySelector('#tab-conversation').getAttribute('aria-selected')"), 'true');
  await click('.react-flow__node[data-id="product"]');
  await fixtureCall('panelHold');
  await click('[data-review-id=review-7] button', '打开附件：需求.md');
  await poll(async () => (await inspect()).panelHeld);
  await click('#tab-config');
  await releasePanel();
  assert.equal(await evaluate("document.querySelector('#tab-config').getAttribute('aria-selected')"), 'true');
  await click('#tab-conversation');
  await fixtureCall('panelHold');
  await click('[data-review-id=review-7] button', '打开附件：需求.md');
  await poll(async () => (await inspect()).panelHeld);
  await click('[aria-label="收起节点详情"]');
  assert.equal(await evaluate("document.querySelector('#node-details-drawer').hidden"), true);
  await releasePanel();
  assert.equal(await evaluate("document.querySelector('#node-details-drawer').hidden"), true, 'late material must not reopen a view the user closed');
  assert.equal((await inspect()).panels.some(entry => entry.visible), false, 'late material must not expose a native view after close');
  await screenshot('closed-view-survives-late-material.png');
  await click('.react-flow__node.selected h3');
  await click('#tab-conversation');
  await fixtureCall('panelHold');
  await click('[data-review-id=review-7] button', '打开附件：需求.md');
  await poll(async () => (await inspect()).panelHeld);
  await click('#sidebar-project-list button', '另一个项目');
  await poll(() => evaluate("document.querySelector('#sidebar-project-list [aria-current=page]')?.textContent==='另一个项目' && !document.querySelector('.node-review-marker')"));
  await releasePanel();
  assert.equal(await evaluate("!!document.querySelector('[data-review-id=review-7]')"), false);
  assert.equal((await inspect()).panels.some(entry => entry.visible && entry.panel.projectId === 'p'), false);
  assert.equal(await evaluate("document.querySelector('#tab-conversation').getAttribute('aria-selected')"), 'true');

  await click('#sidebar-project-list button', '核对 Fixture');
  const material = (id, title, hour, fields = {}) => ({ ...review, id, title, checkpointId: id, createdAt: `2026-10-24T${hour}:00:00Z`, ...fields });
  const nativeQuestion = (key, title, receivedAt) => ({ key, id: key, projectId: 'p', nodeId: 'product', method: 'item/tool/requestUserInput', receivedAt,
    params: { questions: [{ id: 'format', question: title, options: [{ label: '继续' }, { label: '补充' }] }] } });
  const humanReviews = [
    material('older-material', '核对初版发布说明', '16'),
    material('older-question', '确认交付方式', '07', { kind: 'question' }),
    material('newer-material', '核对最终发布说明', '19'),
    material('resolved-before', '已处理的材料', '20', { status: 'approved' }),
    material('other-node', '另一个同名节点的材料', '15', { nodeId: 'design' }),
  ];
  const requests = [nativeQuestion('unknown-time', '补充没有时间记录的事项？'), nativeQuestion('known-time', '选择本轮发布范围？', '2026-10-24T09:00:00Z')];
  await fixtureCall('notices', { nodes: [node('product', '发布检查', 0), node('design', '发布检查', 350)], humanReviews, requests });
  const productMarker = '.react-flow__node[data-id=product] .node-review-marker';
  await click(productMarker);
  await poll(() => evaluate("document.querySelector('dialog[open]')?.getAttribute('aria-label').includes('待人工核对 5')"));
  await evaluate("Promise.all(document.querySelector('dialog[open]').getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{})))");
  await screenshot('important-notices-node.png');
  const noticeRows = 'dialog[open] .important-notices li';
  const titles = () => evaluate(`[...document.querySelectorAll('${noticeRows}')].map(row => row.querySelector('strong').textContent)`);
  assert.deepEqual(await titles(), ['选择本轮发布范围？', '确认交付方式', '补充没有时间记录的事项？', '核对最终发布说明', '核对初版发布说明']);
  assert.match(await evaluate(`document.querySelector('${noticeRows}:nth-child(3)').textContent`), /时间未知/);
  assert.equal(await evaluate(`document.querySelector('${noticeRows} time').dateTime`), requests[1].receivedAt);
  assert(await evaluate(`(() => { const list = document.querySelector('.important-notices ul'); return list.clientHeight === 240 && list.scrollHeight > list.clientHeight; })()`));
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.important-notices-scroll'),'::after').transitionDuration"), '0.14s');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('${noticeRows} button')).transitionDuration`), '0.12s');
  await poll(() => evaluate("document.querySelector('.important-notices-scroll').hasAttribute('data-shaded')"));
  await evaluate("document.querySelector('.important-notices ul').scrollTop = 240");
  await poll(() => evaluate("!document.querySelector('.important-notices-scroll').hasAttribute('data-shaded')"));

  const locate = index => `${noticeRows}:nth-child(${index}) button`;
  await click(locate(1), '打开原位置');
  await poll(() => evaluate("document.activeElement.matches('[data-native-request-key=known-time] legend')"));
  await evaluate(`document.querySelector('${locate(4)}').focus()`);
  const newest = nativeQuestion('new-time', '先回答新增问题？', '2026-10-24T10:00:00Z');
  const arrivals = Array.from({ length: 6 }, (_, index) => nativeQuestion(`arrival-${index}`, `批量新增问题 ${index + 1}`, `2026-10-24T${11 + index}:00:00Z`));
  const outerScroll = await evaluate("document.querySelector('.review-inbox-body').scrollTop");
  await fixtureCall('notices', { requests: [...requests, newest, ...arrivals] });
  await poll(async () => (await titles())[0] === '批量新增问题 6');
  assert.match(await evaluate("document.activeElement.closest('li')?.textContent"), /核对最终发布说明/);
  assert(await evaluate(`(() => {
    const row = document.activeElement.closest('li'), list = row.closest('ul'), bounds = row.getBoundingClientRect();
    const top = list.getBoundingClientRect().top + list.clientTop;
    return bounds.top >= top - 1 && bounds.bottom <= top + list.clientHeight + 1;
  })()`), 'A burst of newer requests leaves the focused row visible inside the scrolling list');
  assert.equal(await evaluate("document.querySelector('.review-inbox-body').scrollTop"), outerScroll);
  await screenshot('important-notices-after-arrival.png');
  await key('Enter', 'Enter', 13);
  await poll(() => evaluate("document.activeElement.matches('dialog [data-review-id=newer-material] h3')"));
  await fixtureCall('notices', { requests: [...requests, newest] });
  await poll(async () => (await titles())[0] === '先回答新增问题？');
  await click('dialog .review-inbox-filters button', '待核对');
  assert.deepEqual(await titles(), ['核对最终发布说明', '核对初版发布说明']);
  await click('dialog .review-inbox-filters button', '待回答');
  assert.deepEqual(await titles(), ['先回答新增问题？', '选择本轮发布范围？', '确认交付方式', '补充没有时间记录的事项？']);
  await click(locate(4), '打开原位置');
  await click('dialog [data-native-request-key=unknown-time] .question-option', '继续');
  await poll(() => evaluate("document.querySelector('dialog [data-native-request-key=unknown-time] [role=alert]')?.textContent.includes('原生请求已经结束')"));
  await click('dialog .review-inbox-filters button', '全部');
  await evaluate("document.querySelector('.important-notices ul').scrollTop = 24");
  await evaluate(`document.querySelector('${locate(4)}').focus()`);
  const listPosition = () => evaluate("document.querySelector('.important-notices ul').scrollTop");
  const failedPosition = await listPosition();
  assert(failedPosition > 0);
  await key('Enter', 'Enter', 13);
  await poll(() => evaluate(`document.querySelector('${noticeRows}:nth-child(4) [role=status]')?.textContent.includes('原生请求已经结束')`));
  assert.equal(await listPosition(), failedPosition);
  assert.equal(await evaluate(`document.activeElement.matches('${locate(4)}')`), true);
  await screenshot('important-notices-unavailable.png');

  await click(locate(2), '打开原位置');
  await click('dialog [data-native-request-key=known-time] .question-option', '继续');
  await poll(async () => !(await titles()).includes('选择本轮发布范围？'));
  assert(await evaluate("document.activeElement.matches('dialog .review-inbox-filters [aria-pressed=true]')"));
  await rpc('Emulation.setDeviceMetricsOverride', { width: 390, height: 680, deviceScaleFactor: 1, mobile: false });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await poll(() => evaluate("innerWidth === 390 && document.querySelector('.important-notices ul').clientWidth <= 330"));
  assert(await evaluate(`(() => { const list = document.querySelector('.important-notices ul'); return list.scrollWidth <= list.clientWidth && [...list.querySelectorAll('button')].every(button => button.getBoundingClientRect().height >= 32); })()`));
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.important-notices-scroll'),'::after').transitionDuration"), '0s');
  await evaluate("document.querySelector('.review-inbox-body').scrollTop = document.querySelector('.important-notices ul').scrollTop = 0");
  await screenshot('important-notices-narrow.png');
  await rpc('Emulation.clearDeviceMetricsOverride');
  await rpc('Emulation.setEmulatedMedia', { features: [] });
  await key('Escape', 'Escape', 27);
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && document.activeElement.matches('${productMarker}')`));
  await click('.react-flow__node[data-id=design] .node-review-marker');
  assert.deepEqual(await titles(), ['另一个同名节点的材料']);
  await evaluate("document.querySelector('dialog .important-notices ul').focus()");
  await fixtureCall('notices', { humanReviews: humanReviews.filter(item => item.nodeId === 'product') });
  await poll(() => evaluate("!document.querySelector('.react-flow__node[data-id=design] .node-review-marker') && !!document.querySelector('dialog .review-inbox-empty')"));
  assert(await evaluate("document.activeElement.matches('dialog .review-inbox-filters [aria-pressed=true]')"));
  await click('dialog button[aria-label="关闭弹窗"]');
  await poll(() => evaluate("!document.querySelector('dialog[open]') && document.activeElement.matches('.react-flow__node[data-id=design]')"));
  console.log('Node reminders verified in the production renderer');

  const filters = 'dialog[open] .review-inbox-filters';
  const viewport = 'dialog[open] .review-inbox-body';
  const questionCard = `${viewport} [data-native-request-key=filter-answer]`;
  const questionInput = `${questionCard} textarea`;
  const answer = '请在发布说明中补充回滚步骤。';
  const editableQuestion = nativeQuestion('filter-answer', '发布说明应补充什么？', '2026-10-24T06:00:00Z');
  editableQuestion.params.questions[0].options = [];
  const questionsAroundAnswer = [...arrivals.slice(0, 3), editableQuestion, ...arrivals.slice(3)];
  await fixtureCall('notices', { requests: questionsAroundAnswer, humanReviews: [] });
  await click(productMarker);
  await click(`${filters} button`, '待回答');
  await fill(questionInput, answer);
  const alignReadingPosition = (selector, offset) => evaluate(`(() => {
    const list = document.querySelector('${viewport}'), card = document.querySelector('${selector}');
    list.scrollTop += card.getBoundingClientRect().top - list.getBoundingClientRect().top - ${offset};
  })()`);
  const offsetInResults = selector => evaluate(`document.querySelector('${selector}').getBoundingClientRect().top - document.querySelector('${viewport}').getBoundingClientRect().top`);
  const resultsScroll = () => evaluate(`document.querySelector('${viewport}').scrollTop`);
  await alignReadingPosition(questionCard, -12);
  const originalOffset = await offsetInResults(questionCard);
  assert(Math.abs(originalOffset + 12) <= 1, 'The original question is partially scrolled into view');
  const filterSize = () => evaluate(`(() => {
    const group = document.querySelector('${filters}');
    const slider = getComputedStyle(group, '::before');
    return { height: group.getBoundingClientRect().height, duration: slider.transitionDuration, property: slider.transitionProperty };
  })()`);
  assert.deepEqual(await filterSize(), { height: 32, duration: '0.16s', property: 'transform' });
  const selectedFilter = () => evaluate(`[...document.querySelectorAll('${filters} [aria-pressed=true]')].map(button => [button.getAttribute('aria-label') ?? button.textContent, button === document.activeElement])`);
  const waitForFilterSlider = () => evaluate(`Promise.all(document.querySelector('${filters}').getAnimations({subtree:true}).map(animation=>animation.finished.catch(()=>{})))`);
  await click(`${filters} button`, '待回答');
  await waitForFilterSlider();
  await screenshot('review-filter-before.png');
  await key('ArrowRight', 'ArrowRight', 39);
  assert.deepEqual(await selectedFilter(), [['待核对 0', true]]);
  assert.equal(await resultsScroll(), 0);
  assert.match(await evaluate(`document.querySelector('${viewport} [role=status]').textContent`), /当前没有待核对的材料/);

  const inserted = arrivals.map((_, i) => nativeQuestion(`filter-insert-${i}`, `新增发布问题 ${i + 1}`, `2026-10-24T${17 + i}:00:00Z`));
  await fixtureCall('notices', { requests: [...inserted, ...questionsAroundAnswer] });
  await poll(() => evaluate(`document.querySelector('${filters} [aria-label="待回答 13"]') !== null`));
  assert.equal(await resultsScroll(), 0, 'Filtered-out arrivals leave the empty result at its start');
  await waitForFilterSlider();
  await screenshot('review-filter-empty.png');
  await key('ArrowLeft', 'ArrowLeft', 37);
  assert.deepEqual(await selectedFilter(), [['待回答 13', true]]);
  assert(Math.abs(await offsetInResults(questionCard) - originalOffset) <= 1, 'Switching back retains the same question and its offset after prepending requests');
  assert.equal(await evaluate(`document.querySelector('${questionInput}').value`), answer);
  await key('Tab', 'Tab', 9);
  assert.equal(await evaluate(`document.activeElement.matches('${questionInput}')`), true, 'Tab enters the visible question');
  assert(Math.abs(await offsetInResults(questionCard) - originalOffset) <= 1, 'Tab into the answer leaves the reading position intact');
  await waitForFilterSlider();
  await screenshot('review-filter-restored.png');

  const materials = Array.from({ length: 7 }, (_, i) => material(i === 3 ? 'filter-answer' : `filter-material-${i}`, `核对发布材料 ${i + 1}`, `0${i}`,
    { content: '发布材料说明', attachments: [], sourceFiles: [] }));
  const otherMaterial = material('filter-other-material', '核对另一个节点的发布材料', '08', { nodeId: 'design' });
  await fixtureCall('notices', { humanReviews: [...materials, otherMaterial] });
  await poll(() => evaluate(`document.querySelector('${filters} [aria-label="待核对 7"]') !== null`));
  await click(`${filters} button`, '待回答');
  await key('ArrowLeft', 'ArrowLeft', 37);
  assert.deepEqual(await selectedFilter(), [['全部', true]]);
  assert(Math.abs(await offsetInResults(questionCard) - originalOffset) <= 1, 'The visible question retains its location when entering All');
  await key('ArrowLeft', 'ArrowLeft', 37);
  assert.deepEqual(await selectedFilter(), [['待核对 7', true]]);
  assert.equal(await resultsScroll(), 0, 'A material whose ID matches a native request key is a different item');

  const materialCard = `${viewport} [data-review-id=filter-answer]`;
  const materialControl = `${materialCard} .review-actions .primary`;
  await evaluate(`document.querySelector('${materialControl}').focus()`);
  await alignReadingPosition(materialCard, 28);
  const materialOffset = await offsetInResults(materialCard);
  assert(Math.abs(materialOffset - 28) <= 1);
  await click(`${filters} button`, '待核对');
  await key('ArrowRight', 'ArrowRight', 39);
  assert.deepEqual(await selectedFilter(), [['全部', true]]);
  assert(Math.abs(await offsetInResults(materialCard) - materialOffset) <= 1, 'All keeps the current shared material ahead of its earlier question position');
  await key('ArrowLeft', 'ArrowLeft', 37);
  assert(Math.abs(await offsetInResults(materialCard) - materialOffset) <= 1, 'Switching from All keeps the same shared material');
  await key('ArrowLeft', 'ArrowLeft', 37);
  assert(Math.abs(await offsetInResults(questionCard) - originalOffset) <= 1, 'A filter with no shared current item restores its own reading position');

  const lastQuestion = `${viewport} [data-native-request-key=arrival-5]`;
  const lastQuestionControl = `${lastQuestion} .question-option`;
  const nearbyMaterial = `${viewport} [data-review-id=filter-material-0]`;
  await evaluate(`document.querySelector('${lastQuestionControl}').focus()`);
  const lastQuestionOffset = await offsetInResults(lastQuestion);
  await click(`${filters} button`, '待回答');
  await key('ArrowLeft', 'ArrowLeft', 37);
  assert(Math.abs(await offsetInResults(lastQuestion) - lastQuestionOffset) <= 1, 'All opens at the question being read');
  await alignReadingPosition(lastQuestion, 24);
  await evaluate(`document.querySelector('${lastQuestionControl}').focus({ preventScroll: true })`);
  const visibleHeight = await evaluate(`document.querySelector('${viewport}').clientHeight`);
  const nearbyOffset = await offsetInResults(nearbyMaterial);
  assert(nearbyOffset > 0 && nearbyOffset < visibleHeight, 'A different material is visible below the current question');
  assert(await offsetInResults(materialCard) >= visibleHeight, 'The previously read material is farther down the list');
  await waitForFilterSlider();
  await screenshot('review-filter-incidental-material.png');
  await click(`${filters} button`, '全部');
  await key('ArrowLeft', 'ArrowLeft', 37);
  const restoredMaterialOffset = await offsetInResults(materialCard);
  assert(Math.abs(restoredMaterialOffset - materialOffset) <= 1,
    `When the current question is excluded, Reviews returns to its saved material (${materialOffset}px), got ${restoredMaterialOffset}px`);
  await waitForFilterSlider();
  await screenshot('review-filter-saved-material.png');
  await key('ArrowLeft', 'ArrowLeft', 37);

  const completedMaterials = materials.map((item, index) => index < 2 ? item : { ...item, status: 'approved' });
  await fixtureCall('notices', { humanReviews: [...completedMaterials, otherMaterial] });
  await poll(() => evaluate(`document.querySelector('${filters} [aria-label="待核对 2"]') !== null`));
  await key('ArrowRight', 'ArrowRight', 39);
  assert.deepEqual(await selectedFilter(), [['待核对 2', true]]);
  assert.equal(await evaluate(`document.querySelector('${materialCard}')`), null, 'The saved material has already been handled');
  assert.equal(await resultsScroll(), 0, 'When all saved rows are handled, the current results start at the top');
  await key('Tab', 'Tab', 9);
  assert(await evaluate(`document.activeElement.matches('${viewport} .important-notices ul')`), 'The current notice results remain reachable from the filters');

  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal((await filterSize()).duration, '0s');
  await rpc('Emulation.setEmulatedMedia', { features: [] });
  await key('Escape', 'Escape', 27);
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && document.activeElement.matches('${productMarker}')`));
  await click('.react-flow__node[data-id=design] .node-review-marker');
  assert.deepEqual(await titles(), [otherMaterial.title]);
  assert.deepEqual(await selectedFilter(), [['全部', false]]);
  assert.equal(await resultsScroll(), 0, 'A different node starts at its own result list');
  await key('Escape', 'Escape', 27);
  await poll(() => evaluate("!document.querySelector('dialog[open]') && document.activeElement.matches('.react-flow__node[data-id=design] .node-review-marker')"));
  console.log('Review filter reading position verified in the production renderer');

  console.log(JSON.stringify({ result: 'PASS', fixture, pixels, checks: ['production App envelope reuses exact action after lost response and reopen', 'real mouse hit tests and keyboard confirmation', 'focus return and raw comment/input preserved', 'duplicate click suppressed', 'node switch ignores delayed focus and material response', 'new version clears old confirmation', 'full/delta SnapshotReceiver', 'native PanelHost fixed Markdown and image despite changed source', 'white gray pixels', 'approve and withdraw exact versions', 'task cancellation confirmation', 'late prior project material response fenced', 'verified failed receipt restores exact raw opinion across reopen', '20001 character opinion remains intact and blocked without a command', 'explicit correction uses a new ID after failure', 'verified cancelled receipt allows explicit withdrawal', 'closed details and hidden native view survive delayed material open', '089 independent reminder scrolling and focus return', '067 shared row and typed answer survive filtering, reordering and live requests', '067 saved filter position wins over incidental overlap', '067 removal fallback, node scope and reduced motion'], nativeModels: false, humanApproval: false }));
} catch (error) { try { await screenshot('failure.png'); } catch {} throw error; }
finally { await driver.close(); }
