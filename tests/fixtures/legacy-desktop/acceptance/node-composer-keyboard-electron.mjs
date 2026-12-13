import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { openRendererFixture } from './human-review-electron-fixture.mjs';
import { projectDirectory, insideProject } from '../src/core/paths.ts';

const root = resolve('.'), fixture = mkdtempSync(join(projectDirectory(root, '.runtime', 'implementation', 'node-composer-keyboard'), 'electron-'));
const path = name => insideProject(root, join(fixture, name));
const png = 'iVBORw0KGgoAAAANSUhEUgAAAKAAAABkCAIAAACO1KzYAAAA/UlEQVR42u3dMQ2AMBBA0bpACVYwgAE8saOFCQUMTATGbhjo2qYtL/kGem/pcrlw3lEdF4wAsAALsAALsAALMGABFmABFmABFmDAAqw/AQ/jpJIBBgwYMGDAgAELsACrYuD3OqoNMGDAgAED9skSYAEGDBgwYMCAAQuw+gCet725kg951qVYgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAFbALcADhgwYMACLMACDBgwYMCAAQMWYDULLBfABViABViAAQuwAAuwAAuwAAswYAEWYAFWnj7SWWGkj5frCgAAAABJRU5ErkJggg==';
await build({ stdin: { contents: `
import React,{useState}from'react';import{createRoot}from'react-dom/client';import{Workbench}from'./src/renderer/Workbench.tsx';import{ReferenceEditor}from'./src/renderer/ReferenceEditor.tsx';import{EditorView}from'@codemirror/view';import '@xyflow/react/dist/style.css';import './src/renderer/styles.css';import './src/renderer/theme.css';import './src/renderer/WorkbenchChrome.css';import './src/renderer/SessionPane.css';import './src/renderer/WorkspaceNavigation.css';
import './src/renderer/ProjectSetup.css';
import './src/renderer/ImageAttachmentPreview.css';
const node=(id,x)=>({id,name:'节点 '+id.toUpperCase(),instructions:'键盘消息',tools:[],resultSchema:{},position:{x,y:100},revision:1,threadId:null,status:'idle'});
const initial={project:{id:'p',name:'消息快捷键',root:${JSON.stringify(fixture)},goal:'Composer keyboard',mode:'codex',status:'idle',updatedAt:''},nodes:[node('a',30),node('b',300)],tasks:[],handoffs:[],activities:[],reviewPolicy:{revision:0,checkpoints:[]},humanReviews:[],requests:[],messages:[],conversation:[]};
const commands=[];let sendMode='success',searchMode='ready',pendingSend,pendingSearch;
const item={id:'i',kind:'issue',number:1,title:'引用示例',status:'open',priority:'normal',ownerId:null,parentId:null,position:0,issueType:'task',path:null,archived:false,revision:1,createdAt:'',updatedAt:'',excerpt:''};
const image={type:'localImage',path:${JSON.stringify(path('attachment.png'))}};
const file=(artifact_id,name)=>({type:'text',text:'附件：'+name,mixcatAttachment:{artifact_id,name,path:${JSON.stringify(path('artifacts'))}+'/'+name}});
const fileA='内容校对参考资料与背景研究访谈纪要及原始引用清单（修订版）.md';
const fileB='最终证据与来源索引和跨部门交接资料说明（供审阅）.txt';
let attachmentChoices=0, fileMode, finishAttachment, finishGuide;
window.mixcat={panel:async()=>({panels:[],activePanelId:null}),subscribePanels:()=>()=>{},
chooseAttachments:async()=>{
  if(fileMode==='fail')throw Error("Error invoking remote method 'mixcat:attachments': Error: 本地文件暂不可读取。");
  if(fileMode==='long-error')throw Error('无法读取文件：D:/mixcat/'+ 'source-material-library/'.repeat(42) + 'interviews.txt');
  if(fileMode==='cancel')return new Promise(resolve=>{finishAttachment=()=>resolve([]);});
  if(fileMode==='files')return [file('document-a',fileA),file('document-b',fileB)];
  if(fileMode==='add')return [file('document-c','补充材料.txt')];
  if(fileMode==='media')return Array.from({length:7},(_,index)=>({...image,mixcatAttachment:{artifact_id:'media-'+index,name:'审阅图片 '+index+'.png',path:image.path}}));
  if(fileMode==='media-replacement')return [{...image,mixcatAttachment:{artifact_id:'media-replacement',name:'审阅图片替换.png',path:image.path}}];
  if(fileMode==='focus-late')return new Promise(resolve=>{finishAttachment=()=>resolve([file('late-focus','回到会话后显示.txt')]);});
  if(fileMode==='replacement-late')return new Promise(resolve=>{finishAttachment=()=>resolve([file('discarded-reselection','已移除的替换目标.txt')]);});
  return (++attachmentChoices===1?['removed','kept']:['replacement']).map(artifact_id=>({...image,mixcatAttachment:{artifact_id,name:'同名附件.png',path:image.path}}));
},
previewAttachment:async(_project,node,id,thumbnail)=>{
  if(id==='removed'&&thumbnail)throw Error('无法读取缩略图。');
  if(id==='media-2'&&!thumbnail)throw Error('此图片已经移除，无法读取。');
  if(node!=='a'&&!id.startsWith('media-')||id==='kept'&&!thumbnail&&attachmentChoices===1&&window.fixture.missingMedia)throw Error('附件没有可读取的预览。');
  if(id==='removed'&&!thumbnail)await new Promise(done=>setTimeout(done,140));
  return {mime:'image/png',url:'data:image/png;base64,${png}#'+id};
}};
let missingMedia=false;
function Fixture(){const[snapshot,setSnapshot]=useState(initial),[busy,setBusy]=useState(false),[other,setOther]=useState(''),[workRequest,setWorkRequest]=useState();
window.fixture={messages:()=>commands.filter(c=>c.type==='send_message'),busy:setBusy,get missingMedia(){return missingMedia},set missingMedia(value){missingMedia=value},sendMode:value=>{sendMode=value},searchMode:value=>{searchMode=value},releaseSend:()=>{sendMode='success';pendingSend?.()},releaseSearch:()=>{searchMode='ready';pendingSearch?.()},appendHistory:(start,count)=>setSnapshot(s=>({...s,conversation:[...s.conversation,...Array.from({length:count},(_,index)=>({id:'history-'+(start+index),seq:s.conversation.length+index+1,nodeId:'a',taskId:null,threadId:null,turnId:null,itemId:null,direction:'output',source:{kind:'node',name:'节点 A'},text:'历史回复 '+(start+index)+'。'.repeat(30),content:{},createdAt:new Date().toISOString(),status:'completed'}))]}))};
async function execute(command){
  commands.push(command);
  if(command.type==='steer_node_message'){
    setSnapshot(s=>({...s,tasks:s.tasks.map(task=>task.id===command.taskId?{...task,steering:'sending'}:task)}));
    await new Promise(resolve=>{finishGuide=resolve});
    setSnapshot(s=>({...s,tasks:s.tasks.map(task=>task.id===command.taskId?{...task,status:'completed',steering:'accepted',canSteer:undefined}:task)}));
  }
  if(command.type==='search_project_items'){
    if(searchMode==='pending')await new Promise(done=>{pendingSearch=done});
    const items=searchMode==='empty'?[]:searchMode==='many'?Array.from({length:16},(_,index)=>({...item,id:'ref-'+index,title:'引用 '+index})):[item];
    return{snapshot:{projects:[],selected:snapshot,runtime:null},projectItems:{items,nextCursor:null,revision:1,total:items.length}};
  }
  if(command.type==='send_message'){
    setBusy(true);
    if(sendMode==='hold')await new Promise(done=>{pendingSend=done});
    await new Promise(done=>setTimeout(done,40));
    setBusy(false);if(sendMode==='fail')return null;
    const number=commands.filter(c=>c.type==='send_message').length;
    setSnapshot(s=>{
      const waiting=s.tasks.some(task=>task.nodeId===command.nodeId&&task.status==='running');
      const taskId=waiting?'queued-'+number:null;
      const tasks=waiting?[...s.tasks,{id:taskId,nodeId:command.nodeId,status:'queued',userMessage:true,canSteer:true,input:command.input}]:s.tasks;
      const entry={id:waiting?'input:'+taskId:'message-'+number,seq:s.conversation.length+1,nodeId:command.nodeId,taskId,threadId:null,turnId:null,itemId:null,
        direction:'input',source:{kind:'user'},text:command.input.filter(i=>i.type==='text').map(i=>i.text).join(''),content:command.input,createdAt:new Date().toISOString(),status:waiting?'queued':'completed'};
      return {...s,tasks,conversation:[...s.conversation,entry]};
    });
  }
  return{snapshot:{projects:[],selected:snapshot,runtime:null},catalog:{models:[],skills:[],plugins:[],errors:[]}};
}
window.fixture.locateLatest=()=>{setSnapshot(s=>({...s,conversation:s.conversation.map(entry=>entry.id==='history-25'?{...entry,direction:'input',taskId:'fixture-task'}:entry)}));setWorkRequest({id:'fixture-location',nodeId:'a',taskId:'fixture-task'});};
window.fixture.pauseNode=()=>setSnapshot(s=>({...s,nodes:s.nodes.map(node=>node.id==='a'?{...node,status:'paused'}:node)}));
window.fixture.startReply=()=>setSnapshot(s=>({...s,nodes:s.nodes.map(node=>node.id==='a'?{...node,status:'running'}:node),tasks:[
  {id:'active-reply',nodeId:'a',status:'running',threadId:'native-thread',turnId:'native-turn'},
]}));
window.fixture.guides=()=>commands.filter(command=>command.type==='steer_node_message');
window.fixture.releaseGuide=()=>finishGuide?.();
window.fixture.editor=(id='task-instruction')=>EditorView.findFromDOM(document.getElementById(id));
window.fixture.fileMode=value=>{fileMode=value};
window.fixture.releaseAttachment=()=>finishAttachment?.();
window.fixture.fileName=()=>fileA;
window.fixture.longTitle=(name,resource)=>{
  setSnapshot(s=>({...s,nodes:s.nodes.map(node=>node.id==='b'?{...node,name}:node),conversation:[...s.conversation,
    {id:'typography-path',seq:s.conversation.length+1,nodeId:'b',taskId:null,threadId:null,turnId:null,itemId:null,
     direction:'output',source:{kind:'node',name},text:'文件路径： '+String.fromCharCode(96)+resource+String.fromCharCode(96),
     content:{},createdAt:new Date().toISOString(),status:'completed'}]}));
};
return <><Workbench snapshot={snapshot} runtime={{mode:'codex',connected:true,authenticated:true,accountLabel:'fixture',error:null}} execute={execute} busy={busy} error={null} workRequest={workRequest} onError={message=>{throw Error(message)}}/><div style={{position:'absolute',left:20,bottom:20,width:240}}><ReferenceEditor projectId="p" id="other-editor" label="正文示例" value={other} onChange={setOther} execute={execute} rows={2}/></div></>;}
createRoot(document.getElementById('root')).render(<Fixture/>);`, resolveDir: root, loader: 'tsx' }, outfile: path('renderer.js'), bundle: true, format: 'iife', platform: 'browser', logLevel: 'silent' });
writeFileSync(path('index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><div id="root" style="height:100vh;display:flex"></div><script src="renderer.js"></script>');
writeFileSync(path('attachment.png'), Buffer.from(png, 'base64'));
writeFileSync(path('main.cjs'), `const{app,BrowserWindow}=require('electron');for(const name of ['userData','sessionData','logs','crashDumps','temp'])app.setPath(name,require('node:path').join(${JSON.stringify(fixture)},name));app.commandLine.appendSwitch('disk-cache-dir',${JSON.stringify(path('cache'))});app.whenReady().then(()=>{const win=new BrowserWindow({width:1650,height:1000,show:false,webPreferences:{backgroundThrottling:false}});win.webContents.once('did-finish-load',()=>win.showInactive());win.loadFile(${JSON.stringify(path('index.html'))});});app.on('window-all-closed',()=>app.quit());`);
const driver = await openRendererFixture(root, fixture), { click, fill, evaluate, poll, rpc, screenshot } = driver;
async function enter(modifiers = 0) { await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers, text: modifiers ? '' : '\r' }); await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers }); }
async function keyPress(key, windowsVirtualKeyCode) {
  for (const type of ['keyDown','keyUp']) await rpc('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
}
try {
  await poll(() => evaluate("!!document.querySelector('#task-instruction')"));
  assert(await evaluate(`!!document.querySelector('.session-send [data-pixel-icon="arrow-up"]')
    && !!document.querySelector('.session-attach [data-pixel-icon="plus"]')`), 'PX-018 and PX-020 render pixel actions in the real composer');
  await evaluate('window.fixture.appendHistory(0, 24)');
  await poll(() => evaluate("!!document.querySelector('[data-entry-id=history-23]')"));
  await poll(() => evaluate("(()=>{const e=document.querySelector('.session-scroll');return e.scrollHeight-e.clientHeight-e.scrollTop<2})()"));
  await evaluate("document.querySelector('.session-scroll').scrollTop=12");
  await poll(() => evaluate("getComputedStyle(document.querySelector('.session-scroll'), '::before').opacity === '0.5'"));
  await evaluate("document.querySelector('.session-scroll').scrollTop=0");
  await poll(() => evaluate("getComputedStyle(document.querySelector('.session-scroll'), '::before').opacity === '0'"));
  await evaluate("document.querySelector('.session-scroll').scrollTop=120");
  const latestButton = 'button[aria-label="回到最新"]';
  await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(latestButton)})`));
  assert(await evaluate(`document.querySelector('${latestButton}').getBoundingClientRect().top
    >= document.querySelector('.session-scroll').getBoundingClientRect().bottom`), 'Jump to latest leaves the message actions unobstructed');
  await evaluate('window.fixture.appendHistory(24, 2)');
  await poll(() => evaluate("!!document.querySelector('[data-entry-id=history-25]')"));
  assert.equal(await evaluate("document.querySelector('.session-scroll').scrollTop"), 120, 'New output leaves the history viewport in place');
  await click('#tab-config');
  await click('#tab-conversation');
  assert.equal(await evaluate("document.querySelector('.session-scroll').scrollTop"), 120, 'Viewing configuration preserves the conversation reading position');
  await click(latestButton);
  await poll(() => evaluate("(()=>{const e=document.querySelector('.session-scroll');return e.scrollHeight-e.clientHeight-e.scrollTop<2})()"));
  await evaluate("document.querySelector('.session-scroll').scrollTop=120;window.fixture.locateLatest()");
  await poll(() => evaluate("document.activeElement?.dataset.entryId==='history-25'"));
  await evaluate('window.fixture.appendHistory(26, 2)');
  await poll(() => evaluate("!!document.querySelector('[data-entry-id=history-27]')"));
  assert.equal(await evaluate("(()=>{const e=document.querySelector('.session-scroll');return e.scrollHeight-e.clientHeight-e.scrollTop>24})()"), true,
    'explicitly locating the last task suspends following even when the entry lands at the bottom');
  await click(latestButton);
  await evaluate("document.querySelector('#tab-conversation').focus()");
  for (const [key, code, selected] of [['ArrowRight', 39, 'config'], ['End', 35, 'panels'], ['Home', 36, 'conversation']]) {
    await keyPress(key, code);
    assert.equal(await evaluate("(document.activeElement.getAttribute('aria-selected')==='true')&&document.activeElement.id"), 'tab-' + selected);
    assert.equal(await evaluate("document.getElementById(document.activeElement.getAttribute('aria-controls')).hidden"), false);
  }
  assert.equal(await evaluate("document.querySelectorAll('.detail-tabs button[tabindex=\"0\"]').length"), 1);
  await evaluate("document.querySelector('#task-instruction').focus()");
  const closePoint = await evaluate(`(() => { const rect = document.querySelector('[aria-label="收起节点详情"]').getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; })()`);
  await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...closePoint });
  await poll(() => evaluate('!!document.querySelector("[role=tooltip]:popover-open")'));
  await keyPress('Escape', 27);
  await poll(() => evaluate('!document.querySelector("[role=tooltip]:popover-open") && document.activeElement?.id === "task-instruction" && !document.querySelector("#node-details-drawer").hidden'));
  await evaluate("window.fixture.searchMode('many')");
  await fill('#task-instruction', '@');
  await poll(() => evaluate("document.querySelectorAll('.reference-results [role=option]').length===16"));
  assert(await evaluate('document.querySelector(".reference-results").matches(":popover-open")'), 'reference suggestions use the viewport overlay');
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await keyPress('ArrowUp', 38);
  await poll(() => evaluate(`(() => { const list = document.querySelector('.reference-results'), r = list.getBoundingClientRect(); return list.scrollTop > 0 && r.left >= 16 && r.right <= innerWidth - 16 && r.top >= 16 && r.bottom <= innerHeight - 16; })()`));
  await screenshot('reference-popover-narrow.png');
  await rpc('Emulation.clearDeviceMetricsOverride');
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const hoverInMention = await evaluate(`(() => { const r = document.querySelector('[aria-label="收起节点详情"]').getBoundingClientRect(); return { x:r.x+r.width/2,y:r.y+r.height/2 }; })()`);
  await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...hoverInMention });
  await evaluate('new Promise(resolve => setTimeout(resolve, 450))');
  assert(await evaluate('!document.querySelector("[role=tooltip]:popover-open") && !!document.querySelector(".reference-results:popover-open")'));
  await evaluate("window.fixture.searchMode('ready')");
  await keyPress('Escape', 27);
  await poll(() => evaluate("!document.querySelector('.reference-results')"));
  assert.equal(await evaluate("document.querySelector('#node-details-drawer').hidden"), false, 'Escape closes the reference list first');
  await keyPress('Escape', 27);
  await poll(() => evaluate("document.querySelector('#node-details-drawer').hidden && document.activeElement?.matches('.flow-wrap [aria-label=展开节点详情]')"));
  await poll(() => evaluate('!!document.querySelector("[role=tooltip]:popover-open")'));
  await screenshot('node-details-tooltip.png');
  await keyPress('Escape', 27);
  await poll(() => evaluate('!document.querySelector("[role=tooltip]:popover-open") && document.activeElement?.getAttribute("aria-label") === "展开节点详情"'));
  await click('button[aria-label="展开节点详情"]');
  await poll(() => evaluate("!document.querySelector('#node-details-drawer').hidden"));
  assert.equal(await evaluate("window.fixture.editor().state.doc.toString()"), '@');
  const firstMessage = String.raw`第一条消息 [工作项](mixcat\://p/issue/i)`;
  await fill('#task-instruction', firstMessage);
  await enter();
  await poll(() => evaluate("window.fixture.messages().length===1&&window.fixture.editor().state.doc.toString()===''"));
  assert.equal(await evaluate("window.fixture.messages()[0].input[0].text"), firstMessage);
  assert.deepEqual(await evaluate("window.fixture.messages()[0].work_context.references"), [{ projectId: 'p', kind: 'issue', id: 'i' }]);
  await poll(() => evaluate("document.querySelector('[data-entry-id=message-1]')?.textContent.includes('第一条消息')"));
  await fill('#task-instruction', '第一行');
  await enter(2);
  await poll(() => evaluate("window.fixture.editor().state.doc.toString()==='第一行\\n'"));
  assert.equal(await evaluate("window.fixture.messages().length"), 1, 'Ctrl+Enter must not send');
  assert.equal(await evaluate("window.fixture.editor().state.selection.main.from"), 4);
  await fill('#task-instruction', '左侧待替换右侧');
  await evaluate("window.fixture.editor().dispatch({selection:{anchor:2,head:5}})");
  await enter(2);
  await poll(() => evaluate("window.fixture.editor().state.doc.toString()==='左侧\\n右侧'&&window.fixture.editor().state.selection.main.from===3"));
  assert.equal(await evaluate("window.fixture.editor().state.selection.main.from"), 3);
  assert.equal(await evaluate("window.fixture.messages().length"), 1);
  await fill('#task-instruction', '中文候选');
  await evaluate("document.querySelector('#task-instruction').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true,isComposing:true}))");
  assert.equal(await evaluate("window.fixture.messages().length"), 1, 'Composition Enter must not send');
  assert.equal(await evaluate('window.fixture.editor().state.doc.toString()'), '中文候选');
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 });
  assert.equal(await evaluate("window.fixture.messages().length"), 1, 'IME process-key Enter must not send');
  assert.equal(await evaluate('window.fixture.editor().state.doc.toString()'), '中文候选');
  await fill('#task-instruction', 'x'.repeat(131072)); await enter(2);
  assert.equal(await evaluate("window.fixture.editor().state.doc.toString().length"), 131072, 'Ctrl+Enter respects the text limit');
  await fill('#task-instruction', '@');
  await poll(() => evaluate("document.querySelector('.reference-results [role=option]')?.textContent.includes('引用示例')"));
  await enter();
  await poll(() => evaluate("window.fixture.editor().state.doc.toString().includes('mixcat://p/issue/i')"));
  assert.equal(await evaluate("window.fixture.messages().length"), 1, 'Enter selects a reference without sending');
  await fill('#task-instruction', '@');
  await poll(() => evaluate("!!document.querySelector('.reference-results [role=option]')"));
  await enter(2);
  await poll(() => evaluate("window.fixture.editor().state.doc.toString()==='@\\n'&&!document.querySelector('.reference-results')"));
  await evaluate("window.fixture.searchMode('pending')"); await fill('#task-instruction', '@等待');
  await poll(() => evaluate("document.querySelector('.reference-results [role=status]')?.textContent.includes('正在查找')"));
  await enter();
  assert.equal(await evaluate("window.fixture.editor().state.doc.toString()"), '@等待', 'Enter waits for reference choices');
  assert.equal(await evaluate("window.fixture.messages().length"), 1);
  await evaluate('window.fixture.releaseSearch()');
  await poll(() => evaluate("!!document.querySelector('.reference-results [role=option]')"));
  await evaluate("window.fixture.searchMode('empty')"); await fill('#task-instruction', '@无匹配');
  await poll(() => evaluate("document.querySelector('.reference-results')?.textContent.includes('没有匹配')"));
  await enter();
  assert.equal(await evaluate("window.fixture.editor().state.doc.toString()"), '@无匹配');
  assert.equal(await evaluate("window.fixture.messages().length"), 1);
  await evaluate('window.fixture.busy(true)'); await fill('#task-instruction', '忙碌草稿'); await enter();
  assert.equal(await evaluate("window.fixture.messages().length"), 1);
  assert.equal(await evaluate("window.fixture.editor().state.doc.toString()"), '忙碌草稿');
  await evaluate('window.fixture.busy(false)'); await fill('#task-instruction', ''); await enter();
  assert.equal(await evaluate("window.fixture.messages().length"), 1, 'Empty input does not send');
  await click('.node-composer button', '添加附件');
  await poll(() => evaluate("document.querySelector('[data-attachment-id=kept] img')?.naturalWidth === 160"));
  await poll(() => evaluate(`document.querySelector('[data-attachment-id=removed] [aria-label^="预览"]').getAttribute('aria-label').includes('缩略图不可用')`));
  assert.equal(await evaluate("document.querySelector('.attachment-list').getBoundingClientRect().height"), 72);
  assert.equal(await evaluate("document.querySelector('.session-attachment-visual').getBoundingClientRect().width"), 56);
  const preview = '[data-attachment-id=kept] button[aria-label^="预览"]';
  await screenshot('attachment-strip.png');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(preview)}).getBoundingClientRect().height`), 56, 'the media tile is the preview control');
  await click(preview);
  await poll(() => evaluate("document.querySelector('dialog[open] .session-attachment-preview img')?.naturalWidth === 160"));
  assert.equal(await evaluate("document.querySelector('dialog[open] .image-preview-count')?.textContent"), '2 / 2');
  assert.equal(await evaluate("document.querySelector('dialog[open] button[aria-label=下一张]')?.disabled"), true);
  const previewHeight = await evaluate("document.querySelector('dialog[open] .image-preview-stage').getBoundingClientRect().height");
  await keyPress('ArrowLeft', 37);
  await poll(() => evaluate("document.querySelector('dialog[open] .image-preview-count')?.textContent === '1 / 2'"));
  assert.equal(await evaluate("document.querySelector('dialog[open] button[aria-label=上一张]').disabled"), true);
  await keyPress('ArrowRight', 39);
  await poll(() => evaluate("document.querySelector('dialog[open] img')?.src.endsWith('#kept')"));
  await new Promise(done => setTimeout(done, 160));
  assert(await evaluate("document.querySelector('dialog[open] img')?.src.endsWith('#kept')"), 'The previous image response cannot replace the current preview');
  assert.equal(await evaluate("document.querySelector('dialog[open] .image-preview-stage').getBoundingClientRect().height"), previewHeight);
  await screenshot('attachment-preview.png');
  await keyPress('Escape', 27);
  await poll(() => evaluate(`!document.querySelector('dialog[open]') && document.activeElement.matches(${JSON.stringify(preview)})`));
  await evaluate(`(() => {
    const tile = document.querySelector('[data-attachment-id=removed]');
    tile.addEventListener('animationstart', () => { if (tile.inert) window.departedVisually = getComputedStyle(tile).animationDuration === '0.14s'; });
    tile.querySelector('button[aria-label^="移除"]').focus();
  })()`);
  await enter();
  await poll(() => evaluate('window.departedVisually === true'));
  assert.equal(await evaluate(`document.activeElement.closest('[data-attachment-id]')?.dataset.attachmentId`), 'kept', 'keyboard removal keeps focus in the adjacent attachment');
  await click('.react-flow__node[data-id=b] h3');
  await click('.react-flow__node[data-id=a] h3');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.attachment-list [data-attachment-id]')].map(e=>e.dataset.attachmentId)"), ['kept']);
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('[data-attachment-id=kept]')).animationName`), 'none');
  await evaluate('window.fixture.missingMedia=true');
  await click(preview);
  await poll(() => evaluate("document.querySelector('dialog[open] [role=alert]')?.textContent.includes('没有可读取')"));
  assert.equal(await evaluate("!!document.querySelector('dialog[open] .image-preview-count, dialog[open] button[aria-label=上一张]')"), false);
  await click('dialog[open] button', '重新选择');
  await poll(() => evaluate("!document.querySelector('dialog[open]') && !!document.querySelector('[data-attachment-id=replacement]')"));
  assert.equal(await evaluate(`document.activeElement.closest('[data-attachment-id]')?.dataset.attachmentId`), 'replacement', 'the replacement preview receives focus');
  await click('#task-instruction'); await enter();
  await poll(() => evaluate("window.fixture.messages().length===2&&!document.querySelector('.attachment-list')"));
  assert.equal(await evaluate("window.fixture.messages()[1].input[0].type"), 'localImage');
  assert.deepEqual(await evaluate("window.fixture.messages()[1].input.map(attachment=>attachment.mixcatAttachment.artifact_id)"), ['replacement']);
  await evaluate("window.fixture.sendMode('fail')"); await fill('#task-instruction', '保留失败草稿'); await enter();
  await poll(() => evaluate("window.fixture.messages().length===3&&!document.querySelector('.node-composer button[type=submit]').disabled"));
  assert.equal(await evaluate("window.fixture.editor().state.doc.toString()"), '保留失败草稿');
  await click('.react-flow__node[data-id=b] h3'); await fill('#task-instruction', 'B 草稿');
  await click('.react-flow__node[data-id=a] h3');
  assert.equal(await evaluate("window.fixture.editor().state.doc.toString()"), '保留失败草稿');
  await evaluate("window.fixture.sendMode('hold')"); await click('#task-instruction'); await enter();
  await poll(() => evaluate("window.fixture.messages().length===4"));
  await evaluate("document.querySelector('.node-composer').requestSubmit()");
  assert.equal(await evaluate("window.fixture.messages().length"), 4, 'A second submit cannot enqueue the same in-flight draft');
  await click('.react-flow__node[data-id=b] h3'); await fill('#task-instruction', 'B 的新草稿');
  await evaluate('window.fixture.releaseSend()');
  await poll(() => evaluate("!document.querySelector('.node-composer button[type=submit]').disabled"));
  assert.equal(await evaluate("window.fixture.editor().state.doc.toString()"), 'B 的新草稿');
  await click('.react-flow__node[data-id=a] h3');
  await poll(() => evaluate("window.fixture.editor().state.doc.toString()===''"));
  await fill('#other-editor', '正文第一行'); await enter();
  await poll(() => evaluate("window.fixture.editor('other-editor').state.doc.toString()==='正文第一行\\n'"));
  assert.equal(await evaluate("window.fixture.messages().length"), 4, 'Other reference editors remain multiline');
  await fill('#task-instruction', '第一行'); await enter(2); await rpc('Input.insertText', { text: '第二行' });
  await screenshot('keyboard-newline.png');
  await evaluate("document.querySelector('.workbench-body').style.setProperty('--details-width','320px')");
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await evaluate("window.fixture.pauseNode(); document.querySelector('.session-scroll').scrollTop=120");
  await evaluate("window.fixture.searchMode('ready')");
  await fill('#task-instruction', Array.from({ length: 29 }, (_, index) => `多行输入 ${index + 1}`).concat('@').join('\n'));
  await poll(() => evaluate(`!!document.querySelector('.reference-results [role=option]')`));
  await enter();
  await poll(() => evaluate(`window.fixture.editor().state.doc.toString().includes('mixcat://p/issue/i')`));
  assert.deepEqual(await evaluate("(()=>{const e=window.fixture.editor().scrollDOM,b=e.closest('form').querySelector('[type=submit]');return {panelWidth:e.closest('#node-details-drawer').getBoundingClientRect().width,maxLines:e.clientHeight/22,scrollable:e.scrollHeight>e.clientHeight,sendHeight:b.getBoundingClientRect().height}})()"), { panelWidth: 320, maxLines: 6, scrollable: true, sendHeight: 36 });
  await screenshot('keyboard-editor-capped.png');
  assert.equal(await evaluate(`(() => {
    const form=document.querySelector('.node-composer'), input=form.querySelector('.reference-editor-input'), add=form.querySelector('.session-attach'), send=form.querySelector('.session-send');
    const status=[...form.querySelectorAll('p,span')].find(node=>node.textContent==='消息将排队，启用节点后处理');
    const a=add.getBoundingClientRect(), s=send.getBoundingClientRect();
    return status.getBoundingClientRect().bottom<=input.getBoundingClientRect().top && Math.abs(a.top + a.height / 2 - s.top - s.height / 2)<1 && s.bottom<=innerHeight;
  })()`), true, 'paused delivery is explained above the editor and both actions remain visible');
  await click('#tab-config'); await click('#tab-conversation');
  assert.equal(await evaluate("window.fixture.editor().state.doc.toString().split('\\n').length"), 30);
  assert(await evaluate(`window.fixture.editor().state.doc.toString().includes('mixcat://p/issue/i')`));
  assert.equal(await evaluate("document.querySelector('.session-scroll').scrollTop"), 120, 'an expanding editor preserves the history scroll position');
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  for (const theme of ['dark', 'violet']) {
    await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.session-send')).transitionDuration`), '0s');
    assert.equal(await evaluate(`document.querySelector('.session-send').getBoundingClientRect().bottom <= innerHeight`), true);
    await screenshot(`keyboard-editor-${theme}.png`);
  }
  await click(latestButton);
  await click('#task-instruction'); await enter(); await enter();
  await poll(() => evaluate(`window.fixture.messages().length===5 && window.fixture.editor().state.doc.toString()===''`));
  await poll(() => evaluate(`(()=>{const s=document.querySelector('.session-scroll');return s.scrollHeight-s.clientHeight-s.scrollTop<2})()`));
  await evaluate("document.documentElement.dataset.theme='dark';window.fixture.startReply()");
  const queue = '[aria-label="排队消息"]';
  await fill('#task-instruction', '等回复完成再补充第二段');
  await enter();
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(queue)})?.innerText.includes('等回复完成再补充第二段')`));
  await fill('#task-instruction', '先用三句话总结当前进展');
  await click('.node-composer button[type=submit]', '发送');
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(queue)})?.innerText.includes('先用三句话总结当前进展')`));
  assert(await evaluate(`!!document.querySelector('[data-queued-message="queued-7"] small [data-pixel-icon="clock"]')
    && !!document.querySelector('[data-queued-message="queued-7"] button [data-pixel-icon="arrow-right"]')`));
  assert.equal(await evaluate(`document.querySelector('.session-scroll').innerText.includes('先用三句话总结当前进展')`), false);
  assert(await evaluate(`document.querySelector(${JSON.stringify(queue)}).getBoundingClientRect().bottom<=document.querySelector('.node-composer .reference-editor-input').getBoundingClientRect().top`));
  await screenshot('queued-messages.png');
  await click('.react-flow__node[data-id=b] h3');
  assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(queue)})`), false);
  await click('.react-flow__node[data-id=a] h3');
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await evaluate(`(() => {
    const trigger = document.querySelector('[data-queued-message="queued-7"] button');
    window.guideArrow = trigger.querySelector('[data-pixel-icon="arrow-right"]');
    const animate = window.guideArrow.animate.bind(window.guideArrow);
    window.guideArrow.animate = (...args) => {
      window.guidePress = animate(...args);
      window.guidePressFrame = new Promise(resolve => requestAnimationFrame(() => resolve(
        window.guideArrow.isConnected && getComputedStyle(window.guideArrow).visibility === 'visible'
          && getComputedStyle(window.guideArrow).transform !== 'none'
      )));
      return window.guidePress;
    };
    trigger.focus();
  })()`);
  await enter();
  await poll(() => evaluate(`!!document.querySelector('[data-queued-message="queued-7"] .session-steer:disabled [data-pixel-icon="clock"]')`));
  const guideFeedback = await evaluate(`(() => {
    const waiting = document.querySelector('[data-queued-message="queued-7"] .session-steer [data-pixel-icon="clock"]');
    return {focused: document.hasFocus(), hidden: document.hidden,
      activity: document.querySelector('.current-activity .pixel-node-status')?.dataset.motion ?? null,
      duration: window.guidePress?.effect.getTiming().duration ?? null, distinct: waiting !== window.guideArrow, motion: waiting.getAnimations().length};
  })()`);
  assert.deepEqual(guideFeedback, {focused: true, hidden: false, activity: 'live', duration: 120, distinct: true, motion: 0},
    'PX-019 the pressed guide arrow gives way to a static waiting icon');
  assert.equal(await evaluate('window.guidePressFrame'), true,
    'PX-019 an immediate waiting snapshot leaves a frame for the pressed arrow to paint');
  const focusDuringGuide = await evaluate("({tag:document.activeElement?.tagName, id:document.activeElement?.id, disabled:document.activeElement?.disabled ?? false})");
  await evaluate('window.fixture.releaseGuide()');
  await poll(() => evaluate(`!document.querySelector('[data-queued-message="queued-7"]')`));
  try { await poll(() => evaluate("document.activeElement?.id==='task-instruction'")); }
  catch (error) {
    const focusAfter = await evaluate("({tag:document.activeElement?.tagName, id:document.activeElement?.id, disabled:document.activeElement?.disabled ?? false})");
    throw new Error(`Guide focus did not return after acknowledgement: ${JSON.stringify({focusDuringGuide, focusAfter})}`, { cause: error });
  }
  assert.deepEqual(await evaluate('window.fixture.guides()'), [{ type: 'steer_node_message', projectId: 'p', nodeId: 'a', taskId: 'queued-7', activeTaskId: 'active-reply', expectedTurnId: 'native-turn' }]);
  assert(await evaluate(`document.querySelector(${JSON.stringify(queue)}).innerText.includes('等回复完成再补充第二段')`));

  await click('.react-flow__node[data-id=b] h3');
  await fill('#task-instruction', '');
  const longName = '跨部门内容交付和原始资料核对及引用链接复审节点';
  const resource = 'D:/mixcat/evidence/content-audit/2026-november/research-and-communications/source-reference-audit-and-publication-review.md';
  await evaluate(`window.fixture.longTitle(${JSON.stringify(longName)}, ${JSON.stringify(resource)})`);
  await poll(() => evaluate(`document.querySelector('.session-node-title h2').textContent === ${JSON.stringify(longName)}`));
  assert(await evaluate(`(() => {
    const title = document.querySelector('.session-node-title h2'), style = getComputedStyle(title);
    const badge = title.nextElementSibling, close = badge.nextElementSibling;
    return style.fontSize === '16px' && style.lineHeight === '24px' && title.getBoundingClientRect().height >= 48
      && title.getBoundingClientRect().right <= badge.getBoundingClientRect().left
      && close.getBoundingClientRect().right <= title.closest('#node-details-drawer').getBoundingClientRect().right;
  })()`), 'a full 16/24 title wraps beside the status and the close button');
  const pathReadback = await evaluate(`(() => {
    const code = document.querySelector('[data-entry-id=typography-path] code');
    const selection = window.getSelection(), range = document.createRange();
    selection.removeAllRanges(); range.selectNodeContents(code); selection.addRange(range);
    const text = selection.toString(); selection.removeAllRanges();
    return { text, font: getComputedStyle(code).fontFamily };
  })()`);
  assert.equal(pathReadback.text, resource);
  assert.match(pathReadback.font, /Consolas|monospace/);

  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await evaluate(`window.dispatchEvent(new Event('focus'));
    document.addEventListener('animationstart', event => {
      if (event.animationName === 'session-file-enter') window.fileArrivalDuration = getComputedStyle(event.target).animationDuration;
    })`);
  await evaluate("window.fixture.fileMode('files')");
  const fileIds = () => evaluate("[...document.querySelectorAll('.attachment-list [data-attachment-id]')].map(tile => tile.dataset.attachmentId)");
  const messagesBefore = await evaluate('window.fixture.messages().length');
  await click('.session-attach');
  await poll(async () => (await fileIds()).length === 2);
  await poll(() => evaluate("window.fileArrivalDuration === '0.12s'"));
  const compactFile = '[data-attachment-id=document-a]';
  assert(await evaluate(`(() => {
    const files = [...document.querySelectorAll('.attachment-list [data-attachment-id]')];
    const first = files[0], chip = first.getBoundingClientRect();
    const label = first.querySelector('.session-attachment-label'), remove = first.querySelector('button').getBoundingClientRect();
    return getComputedStyle(first).borderRadius === '6px' && chip.height >= 24 && chip.height <= 32
      && first.querySelector('svg').getBoundingClientRect().width === 16 && remove.width >= 24 && remove.height >= 24
      && label.title === window.fixture.fileName() && label.scrollWidth > label.clientWidth
      && files[1].getBoundingClientRect().top > chip.top;
  })()`), 'ordinary file chips wrap and retain an accessible full name in a 320px drawer');

  await evaluate("window.fixture.fileMode('fail')");
  await click('.session-attach');
  await poll(() => evaluate("document.querySelector('.node-composer [role=alert]')?.textContent.includes('本地文件暂不可读取。')"));
  assert.equal(await evaluate("document.querySelector('.node-composer [role=alert]').textContent.includes('remote method')"), false);
  assert.deepEqual(await fileIds(), ['document-a', 'document-b']);
  await screenshot('file-attachment-error.png');
  await click('.react-flow__node[data-id=a] h3');
  assert.equal(await evaluate("!!document.querySelector('.node-composer [role=alert]')"), false);
  await click('.react-flow__node[data-id=b] h3');
  assert(await evaluate("!!document.querySelector('.node-composer [role=alert]')"));
  await evaluate("window.fixture.fileMode('long-error')");
  await click('.session-attach');
  await poll(() => evaluate("document.querySelector('.node-composer [role=alert]')?.textContent.includes('interviews.txt')"));
  assert(await evaluate(`(() => {
    const error = document.querySelector('.node-composer [role=alert]');
    const panel = error.closest('#node-details-drawer');
    return error.clientHeight <= 72 && error.scrollHeight > error.clientHeight
      && ['.session-attach', '.session-send'].every(selector => {
        const button = panel.querySelector(selector).getBoundingClientRect();
        return button.bottom <= Math.min(innerHeight, panel.getBoundingClientRect().bottom);
      });
  })()`), 'long import errors preserve both composer actions');
  await evaluate(`(() => {
    window.fixture.fileMode('cancel');
    const trigger = document.querySelector('.session-attach');
    const icon = trigger.querySelector('[data-pixel-icon="plus"]');
    const animate = icon.animate.bind(icon);
    icon.animate = (...args) => window.attachmentPress = animate(...args);
    trigger.focus();
  })()`);
  await enter();
  await poll(() => evaluate("document.querySelector('.session-attach').disabled && document.activeElement === document.body"));
  assert(await evaluate(`window.attachmentPress?.id === 'pixel-action-nudge' && window.attachmentPress.effect.getTiming().duration === 100`));
  await evaluate('window.fixture.releaseAttachment()');
  await poll(() => evaluate("!document.querySelector('.node-composer [role=alert]') && !document.querySelector('.session-attach').disabled"));
  await poll(() => evaluate("document.activeElement?.matches('.session-attach')"));
  assert.deepEqual(await fileIds(), ['document-a', 'document-b']);
  assert.equal(await evaluate('window.fixture.messages().length'), messagesBefore);

  await evaluate(`(() => {
    const chip = document.querySelector(${JSON.stringify(compactFile)});
    chip.addEventListener('animationstart', () => {
      if (chip.inert) window.fileRemovalDuration = getComputedStyle(chip).animationDuration;
    });
    chip.querySelector('button').focus();
  })()`);
  await enter();
  await poll(() => evaluate("window.fileRemovalDuration === '0.12s'"));
  assert.equal(await evaluate("document.activeElement.closest('[data-attachment-id]').dataset.attachmentId"), 'document-b');
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await evaluate("window.fixture.fileMode('add')");
  await click('.session-attach');
  await poll(() => evaluate("!!document.querySelector('[data-attachment-id=document-c]')"));
  assert.equal(await evaluate("getComputedStyle(document.querySelector('[data-attachment-id=document-c]')).animationName"), 'none');
  assert.deepEqual(await fileIds(), ['document-b', 'document-c']);
  assert.equal(await evaluate('window.fixture.messages().length'), messagesBefore);
  await evaluate("window.fixture.fileMode('media')");
  await click('.session-attach');
  await poll(() => evaluate("!!document.querySelector('[data-attachment-id=media-6]')"));
  assert(await evaluate(`(() => {
    const first = document.querySelector('[data-attachment-id=media-0]');
    const last = document.querySelector('[data-attachment-id=media-6]');
    const media = first.closest('.attachment-list');
    const files = document.querySelector('[data-attachment-id=document-b]').closest('.attachment-list');
    return media !== files && media.getBoundingClientRect().height === 72 && media.scrollWidth > media.clientWidth
      && first.getBoundingClientRect().top === last.getBoundingClientRect().top
      && document.querySelector('.session-send').getBoundingClientRect().bottom <= innerHeight;
  })()`), 'mixed attachments keep a 72px horizontal media rail and a separate file region');
  const galleryOrigin = '[data-attachment-id=media-0] button[aria-label^="预览"]';
  await click(galleryOrigin);
  await poll(() => evaluate("document.querySelector('dialog[open] img')?.src.endsWith('#media-0')"));
  await keyPress('ArrowRight', 39);
  await keyPress('ArrowRight', 39);
  await poll(() => evaluate("document.querySelector('dialog[open] [role=alert]')?.textContent.includes('已经移除')"));
  assert.equal(await evaluate("document.querySelector('dialog[open] .image-preview-count').textContent"), '3 / 7');
  await screenshot('attachment-gallery-unavailable.png');
  await evaluate(`[...document.querySelectorAll('dialog[open] button')].find(button=>button.textContent==='重新选择').focus()`);
  await keyPress('ArrowRight', 39);
  await poll(() => evaluate("document.querySelector('dialog[open] img')?.src.endsWith('#media-3')"));
  assert(await evaluate("document.activeElement.matches('.image-preview-stage')"));
  await keyPress('ArrowLeft', 37);
  await poll(() => evaluate("document.querySelector('dialog[open] [role=alert]')?.textContent.includes('已经移除')"));
  await evaluate("window.fixture.fileMode('media-replacement')");
  await click('dialog[open] button', '重新选择');
  await poll(() => evaluate("!!document.querySelector('[data-attachment-id=media-replacement]')"));
  assert(!(await fileIds()).includes('media-2') && (await fileIds()).includes('media-0'));
  assert.equal(await evaluate("document.activeElement.closest('[data-attachment-id]')?.dataset.attachmentId"), 'media-replacement');
  await evaluate("document.querySelector('[data-attachment-id=media-6] .attachment-remove-button').focus()");
  await enter();
  await poll(() => evaluate("!document.querySelector('[data-attachment-id=media-6]')"));
  assert.equal(await evaluate("document.activeElement.closest('[data-attachment-id]').dataset.attachmentId"), 'document-b');
  await click('.session-send');
  await poll(() => evaluate(`window.fixture.messages().length === ${messagesBefore + 1}`));
  assert.deepEqual(await evaluate('window.fixture.messages().at(-1).input.map(value => value.mixcatAttachment.artifact_id)'),
    ['document-b', 'document-c', 'media-0', 'media-1', 'media-replacement', 'media-3', 'media-4', 'media-5']);
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await evaluate(`Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true });
    window.dispatchEvent(new Event('focus')); window.fixture.fileMode('focus-late')`);
  await click('.session-attach');
  await poll(() => evaluate(`document.querySelector('.session-attach').disabled`));
  await evaluate(`Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
    window.dispatchEvent(new Event('blur')); window.fixture.releaseAttachment()`);
  await poll(() => evaluate(`!!document.querySelector('[data-attachment-id=late-focus]')`));
  assert(await evaluate(`(() => {
    const tile = document.querySelector('[data-attachment-id=late-focus]'), bounds = tile.getBoundingClientRect();
    const cue = tile.querySelector('.session-attachment-cue').getBoundingClientRect();
    return cue.left >= bounds.left && cue.right <= bounds.right && cue.top >= bounds.top && cue.bottom <= bounds.bottom;
  })()`), 'the two-cell cue is contained by the newly attached tile');
  assert.equal(await evaluate(`document.querySelector('[data-attachment-id=late-focus]').getAnimations({subtree:true})
    .some(animation => animation.id === 'pixel-attachment-arrive')`), false);
  await evaluate(`Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true });
    window.dispatchEvent(new Event('focus'))`);
  await poll(() => evaluate(`document.querySelector('[data-attachment-id=late-focus]').getAnimations({subtree:true})
    .some(animation => animation.id === 'pixel-attachment-arrive' && animation.effect.getTiming().duration === 140)`));
  await evaluate("window.fixture.fileMode('media')");
  await click('.session-attach');
  const staleTarget = '[data-attachment-id=media-2]';
  await click(`${staleTarget} .attachment-preview-button`);
  await poll(() => evaluate("document.querySelector('dialog[open] [role=alert]')?.textContent.includes('已经移除')"));
  await evaluate("window.fixture.fileMode('replacement-late')");
  await click('dialog[open] button', '重新选择');
  await poll(() => evaluate("document.querySelector('.session-attach').disabled"));
  await click(`${staleTarget} .attachment-remove-button`);
  await click('.react-flow__node[data-id=a] h3');
  await click('.react-flow__node[data-id=b] h3');
  await evaluate('window.fixture.releaseAttachment()');
  await poll(() => evaluate("!document.querySelector('.session-attach').disabled"));
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  assert(!(await fileIds()).includes('discarded-reselection'), 'a late reselection cannot replace an explicitly removed tile in the same composer');
  console.log(JSON.stringify({ fixture, readingPosition: 'passed', editorLayout: 'passed', enterSend: 'passed', ctrlNewline: 'passed', composition: 'passed', references: 'passed', limitsAndDisabled: 'passed', attachmentsAndDrafts: 'passed', otherEditors: 'passed' }));
} finally { await driver.close(); }
