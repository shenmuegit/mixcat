import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { NATIVE_REQUEST_UNAVAILABLE } from '../src/shared/native-requests.ts';
import { editorText, openRendererFixture } from './human-review-electron-fixture.mjs';
import { insideProject, projectDirectory } from '../src/core/paths.ts';

const root = resolve('.'), fixture = mkdtempSync(join(projectDirectory(root, '.runtime', 'implementation', 'node-questions'), 'electron-'));
const path = name => insideProject(root, join(fixture, name));
await build({ stdin: { contents: `
import React,{useState}from'react';import{createRoot}from'react-dom/client';import{Workbench}from'./src/renderer/Workbench.tsx';import '@xyflow/react/dist/style.css';import './src/renderer/styles.css';import './src/renderer/theme.css';import './src/renderer/SessionPane.css';import './src/renderer/WorkbenchChrome.css';import './src/renderer/Feedback.css';
const node=(id,name,x)=>({id,name,instructions:'节点主动提问',tools:['get_project_context','request_review','get_review'],resultSchema:{},position:{x:x+60,y:100},revision:1,threadId:null,status:'idle'});
const question={kind:'question',id:'saved-question',projectId:'p',checkpointId:'question-saved',checkpointRevision:1,version:1,requestId:'saved',nodeId:'design',taskId:'task',threadId:'thread',turnId:'turn',callId:'call',title:'确认交付范围',content:'请确认：A. Windows 桌面程序（推荐），还是 B. 界面设计稿，或 C. 浏览器网页？也可以补充需求。',attachments:[],sourceFiles:[],upstreamDependencies:[],bundleHash:'hash',status:'pending',createdAt:new Date().toISOString(),decision:null,supersededBy:null};
const initial={project:{id:'p',name:'Project',root:${JSON.stringify(fixture)},goal:'Question fixture',mode:'codex',status:'idle',updatedAt:''},nodes:[node('design','设计',0),node('product','产品经理',350)],tasks:[],handoffs:[],activities:[],conversation:[],reviewPolicy:{revision:0,checkpoints:[]},humanReviews:[question],requests:[{key:'native-question',id:1,projectId:'p',nodeId:'product',method:'item/tool/requestUserInput',params:{questions:[{id:'format',question:'需要 .exe 还是浏览器网页？',options:[{label:'.exe',description:'Windows 客户端'},{label:'网页',description:'浏览器页面'}]}]}},{key:'approval',id:2,projectId:'p',nodeId:'design',method:'item/commandExecution/requestApproval',params:{command:'fixture'}}]};
initial.nodes.push(node('waiting','实施',700));
initial.tasks.push({id:'downstream',nodeId:'waiting',status:'waiting_review',instruction:'等上游核对',reviewDependencies:[{checkpointId:question.checkpointId,checkpointRevision:1,reviewId:question.id,version:1}]});
initial.conversation = ['design', 'product'].map((nodeId, seq) => ({
  id: 'message-' + nodeId, seq, nodeId, taskId: null, threadId: null, turnId: null, itemId: null,
  direction: 'input', source: { kind: 'system' }, text: '请继续处理交付。', content: null, createdAt: question.createdAt,
}));
const commands=[],dirty=[],unknownAnswers=new Set();let nativeAttempts=0,releaseNative,unavailable,holdAnswer=true,releaseAnswer;
window.mixcat={inspect:async id=>({id,status:unknownAnswers.has(id)?'running':'failed',error:'Fixture answer save failed'}),panel:async()=>({panels:[],activePanelId:null}),subscribePanels:()=>()=>{},chooseAttachments:async()=>[]};
function Fixture(){const[snapshot,setSnapshot]=useState(initial),[error,setError]=useState(null);window.fixture={inspect:()=>({snapshot,commands,dirty}),free:(opinion=false)=>setSnapshot(s=>({...s,humanReviews:[...s.humanReviews,{...question,kind:opinion?'review':'question',id:opinion?'opinion-review':'free-question',checkpointId:opinion?'opinion-review':'free-question',title:opinion?'核对交付意见':question.title,content:'请补充需要的功能。'}]})),multi:(mixed=false)=>setSnapshot(s=>({...s,requests:[...s.requests,{key:'multi-native',id:4,projectId:'p',nodeId:'design',method:'item/tool/requestUserInput',params:{questions:[{id:'format',question:'交付形式？',options:[{label:'桌面'},{label:'网页'}]},{id:'theme',question:'配色？',options:mixed?null:[{label:'浅色'},{label:'深色'}]}]}}]})),history:()=>setSnapshot(s=>({...s,humanReviews:[...s.humanReviews,...Array.from({length:8},(_,i)=>({...question,id:'history-'+i,checkpointId:'history-'+i,status:'approved',content:'已回答的历史问题。'.repeat(30),decision:{comment:'保留历史回答',createdAt:''}}))]})),ask:()=>setSnapshot(s=>({...s,requests:[...s.requests,{key:'new-native',id:3,projectId:'p',nodeId:'design',method:'item/tool/requestUserInput',params:{questions:[{id:'latest',question:'新提问：是否继续？',options:[{label:'继续',description:'继续处理本任务'},{label:'补充要求',description:'先说明具体要求'}]}]}}]}))};
window.fixture.releaseNative=()=>releaseNative?.();
window.fixture.holdAnswer=()=>{holdAnswer=true;};
window.fixture.answerWaiting=()=>!!releaseAnswer;
window.fixture.releaseAnswer=outcome=>releaseAnswer?.(outcome);
window.fixture.expire=key=>setSnapshot(s=>({...s,requests:s.requests.filter(request=>request.key!==key)}));
window.fixture.unavailable=key=>{unavailable=key;};
window.fixture.inbox=(extra=0)=>setSnapshot(s=>({...s,
 humanReviews:[...s.humanReviews.filter(r=>!r.id.startsWith('inbox-')),
  ...['question','review','resolved'].map(kind=>({...question,id:'inbox-'+kind,checkpointId:'inbox-'+kind,nodeId:'product',kind:kind==='question'?'question':'review',title:kind==='resolved'?'已处理的旧记录':kind==='review'?'核对发布材料':'确认项目用语',content:'请核对并回答。',status:kind==='resolved'?'approved':'pending'}))],
 requests:[...s.requests.filter(r=>!r.key.startsWith('inbox-')),
  {key:'inbox-approval',id:19,projectId:'p',nodeId:'product',method:'item/commandExecution/requestApproval',params:{command:'fixture'}},
  ...Array.from({length:2+extra},(_,i)=>({key:'inbox-'+i,id:i+20,projectId:'p',nodeId:'product',method:'item/tool/requestUserInput',params:{questions:[{id:'format',question:i===0?'优先验收哪种交付？':'下一次同步用什么方式？',options:i===0?[{label:'桌面程序'},{label:'浏览器网页'}]:[{label:'文字说明'},{label:'现场演示'}]}]}}))]}));
async function execute(command,id,options){commands.push({command,id});setError(null);
 if(command.type==='respond_native'){
   if(command.requestKey===unavailable)throw Error(${JSON.stringify(NATIVE_REQUEST_UNAVAILABLE)});
   if(++nativeAttempts===1){await new Promise(done=>{releaseNative=done});if(options?.handleFailure==='caller')throw Error('Fixture native response failed');setError('Fixture native response failed');return null;}
   setSnapshot(s=>({...s,requests:s.requests.filter(r=>r.key!==command.requestKey)}));
 }
if(command.type==='decide_review'){
  if(holdAnswer){
    holdAnswer=false;
    const outcome=await new Promise(done=>{releaseAnswer=done});
    releaseAnswer=undefined;
    if(outcome==='failed'){unknownAnswers.delete(id);setError('Fixture answer save failed');return null;}
    if(outcome==='unknown'){unknownAnswers.add(id);return null;}
  }
  setSnapshot(s=>({...s,humanReviews:s.humanReviews.map(r=>r.id===command.reviewId?{...r,status:'approved',decision:{commandId:id,reviewId:r.id,version:r.version,bundleHash:r.bundleHash,decision:'approved',comment:command.comment,createdAt:new Date().toISOString(),continuationTaskId:'continue'}}:r)}));
}
return{snapshot:{projects:[],selected:snapshot,runtime:null}};}
return <Workbench snapshot={snapshot} runtime={null} execute={execute} busy={false} error={error} onError={setError} onDirty={value=>dirty.push(value)}/>;}
createRoot(document.getElementById('root')).render(<Fixture/>);`, resolveDir: root, loader: 'tsx' }, outfile: path('renderer.js'), bundle: true, format: 'iife', platform: 'browser', logLevel: 'silent' });
writeFileSync(path('index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><div id="root" style="height:100vh;display:flex"></div><script src="renderer.js"></script>');
writeFileSync(path('main.cjs'), `const{app,BrowserWindow}=require('electron');for(const name of ['userData','sessionData','logs','crashDumps','temp'])app.setPath(name,require('node:path').join(${JSON.stringify(fixture)},name));app.commandLine.appendSwitch('disk-cache-dir',${JSON.stringify(path('cache'))});app.whenReady().then(()=>{const win=new BrowserWindow({width:1500,height:1100,show:false,webPreferences:{backgroundThrottling:false}});win.webContents.once('did-finish-load',()=>win.showInactive());win.loadFile(${JSON.stringify(path('index.html'))});});app.on('window-all-closed',()=>app.quit());`);
const driver = await openRendererFixture(root, fixture), { click, fill, evaluate, poll, screenshot, rpc } = driver;
async function pressAnswerKey(key, windowsVirtualKeyCode) {
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode, ...(key === 'Enter' ? { text: '\r' } : {}) });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode });
}
const marker = id => `.react-flow__node[data-id="${id}"] .node-review-marker`;
const openReview = id => click(marker(id));
const markedNodes = () => evaluate("[...document.querySelectorAll('.node-review-marker')].map(button=>button.closest('.react-flow__node').dataset.id).sort()");
const productBounds = () => evaluate("document.querySelector('.react-flow__node[data-id=product] .conversation-node').getBoundingClientRect().toJSON()");
const messageToCardGap = () => evaluate(`(() => {
  const message = document.querySelector('.session-message-stack .node-chat-history > .chat-entry:last-child');
  const card = document.querySelector('.session-message-stack .human-reviews .review-card');
  return message && card ? card.getBoundingClientRect().top - message.getBoundingClientRect().bottom : null;
})()`);
try {
  await poll(() => evaluate("!!document.querySelector('#task-instruction')"));
  await poll(async () => (await markedNodes()).length === 2);
  assert.deepEqual(await markedNodes(), ['design', 'product']);
  assert(await evaluate("!!document.querySelector('.conversation-node .status .pixel-node-status') && !!document.querySelector('.session-node-status .pixel-node-status')"));
  assert.equal(await evaluate("!!document.querySelector('.project-header .project-statusbar')"), false);
  assert.match(await evaluate("document.querySelector('.project-header').textContent"), /1 个请求待回应/);
  assert.equal(await evaluate("document.querySelectorAll('.session-detail button.question-option').length"), 3);
  assert(!await evaluate("!!document.querySelector('.session-detail .question-answer')"));
  await fill('#task-instruction', '保留消息草稿');
  await evaluate("document.documentElement.dataset.theme='dark'");
  await poll(() => evaluate("getComputedStyle(document.querySelector('.node-review-marker')).backgroundColor === 'rgb(60, 49, 36)'"));
  await screenshot('pending-review-nodes.png');
  assert.equal(await messageToCardGap(), 16, 'A pending question has a 16px gap from the preceding message');
  const designPosition = () => evaluate("document.querySelector('.react-flow__node[data-id=design]').style.transform");
  await evaluate(`document.querySelector(${JSON.stringify(marker('design'))}).focus()`);
  const designBefore = await designPosition();
  for (const type of ['keyDown', 'keyUp']) await rpc('Input.dispatchKeyEvent', { type, key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  assert.equal(await designPosition(), designBefore);
  await click('[aria-label="收起节点详情"]');
  await evaluate(`document.querySelector(${JSON.stringify(marker('product'))}).focus()`);
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await poll(() => evaluate("!!document.querySelector('dialog[open]')"));
  assert.match(await evaluate("document.querySelector('dialog').getAttribute('aria-label')"), /产品经理 · 待人工核对 1/);
  assert.deepEqual(await evaluate(`(() => {
    const source = document.querySelector('dialog .review-inbox-question .node-source');
    if (!source) return null;
    const mark = source.querySelector('.node-avatar');
    return { name: source.textContent.slice(mark.textContent.length), width: mark.getBoundingClientRect().width, hidden: mark.getAttribute('aria-hidden') };
  })()`), { name: '产品经理', width: 24, hidden: 'true' });
  assert.doesNotMatch(await evaluate("document.querySelector('dialog').textContent"), /确认交付范围/);
  await click('dialog .review-inbox-filters button', '待回答');
  assert.equal(await evaluate("document.querySelector('dialog .review-inbox-filters [aria-pressed=true]').textContent"), '待回答1');
  assert.equal(await evaluate("[...document.querySelectorAll('dialog .question-option')].filter(button=>button.getClientRects().length).length"), 2);
  await click('dialog .review-inbox-filters button', '待核对');
  assert.equal(await evaluate("[...document.querySelectorAll('dialog .question-option')].filter(button=>button.getClientRects().length).length"), 0);
  assert.match(await evaluate("document.querySelector('dialog .review-inbox-empty').textContent"), /没有待核对/);
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
  assert.equal(await evaluate("document.activeElement?.getAttribute('aria-label')"), '待回答 1');
  assert.equal(await evaluate("document.activeElement?.getAttribute('aria-pressed')"), 'true');
  await click('dialog .review-inbox-filters button', '全部');
  assert.equal((await evaluate('window.fixture.inspect()')).commands.length, 0, 'Opening a question must not answer it');
  assert(!await evaluate("!!document.querySelector('dialog input,dialog textarea,dialog .question-answer')"));
  for (const width of [1460, 1100]) {
    await rpc('Emulation.setDeviceMetricsOverride', { width, height: 1100, deviceScaleFactor: 1, mobile: false });
    for (const theme of ['light', 'dark', 'violet']) {
      await evaluate('document.documentElement.dataset.theme='+JSON.stringify(theme));
      await evaluate('new Promise(requestAnimationFrame).then(()=>true)');
      assert.equal(await evaluate("getComputedStyle(document.documentElement).getPropertyValue('--theme-surface').trim()"), { light: '#fafafa', dark: '#141415', violet: '#211b46' }[theme]);
      assert(await evaluate("[...document.querySelectorAll('dialog .question-option')].every(e=>e.scrollWidth<=e.clientWidth+1&&e.getBoundingClientRect().height>=44)"));
      await screenshot('direct-'+theme+'-'+width+'.png');
    }
  }
  await rpc('Emulation.clearDeviceMetricsOverride');
  const beforeNative = await productBounds();
  await click('dialog .native-request .question-option', '.exe');
  await poll(() => evaluate("document.querySelector('dialog .native-request [role=status]')?.textContent.includes('正在提交回答')"));
  assert(await evaluate("document.querySelector('dialog .native-question').disabled"));
  assert.match(await evaluate("document.querySelector('dialog').getAttribute('aria-label')"), /待人工核对 1$/);
  await screenshot('native-answer-submitting.png');
  await evaluate('window.fixture.releaseNative()');
  await poll(() => evaluate("document.querySelector('dialog .native-request [role=alert]')?.textContent.includes('Fixture native response failed')"));
  assert.deepEqual(await markedNodes(), ['design', 'product']);
  assert.equal((await evaluate('window.fixture.inspect()')).commands.filter(c=>c.command.type==='respond_native').length, 1);
  await poll(() => evaluate("document.activeElement?.matches('dialog .question-option') && document.activeElement.textContent.includes('.exe')"));
  await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await poll(() => evaluate("!document.querySelector('dialog .native-request')"));
  const native = (await evaluate('window.fixture.inspect()')).commands.filter(c=>c.command.type==='respond_native');
  assert.equal(native.length, 2);
  assert(native.every(c=>JSON.stringify(c.command.result)===JSON.stringify({answers:{format:{answers:['.exe']}}})));
  await poll(async () => (await markedNodes()).length === 1);
  assert.deepEqual(await markedNodes(), ['design']);
  assert.deepEqual(await productBounds(), beforeNative);
  await click('dialog button[aria-label="关闭弹窗"]');
  await click('.project-controls .workflow-request-button', '1 个请求待回应');
  await poll(() => evaluate("document.querySelector('.detail-heading h2')?.textContent==='设计' && document.querySelector('.session-detail .native-request')?.textContent.includes('Codex 请求批准')"));
  await openReview('design');
  await poll(() => evaluate("!!document.querySelector('dialog .review-card .question-option')"));
  assert(await evaluate(`(() => {
    const row = document.querySelector('dialog .review-card .node-source');
    return row?.textContent.includes('设计') && row.querySelector('.node-avatar').getBoundingClientRect().width === 24;
  })()`));
  await evaluate("[...document.querySelectorAll('dialog .review-card button.question-option')].find(e=>e.textContent.includes('B. 界面设计稿')).focus()");
  assert(await evaluate("document.activeElement?.textContent.includes('B. 界面设计稿')"));
  await pressAnswerKey('Enter', 13);
  await poll(() => evaluate('window.fixture.answerWaiting()'));
  assert(await evaluate(`(() => {
    const option = document.activeElement;
    const status = option.querySelector('.review-action-status');
    const bounds = status?.getBoundingClientRect();
    return option.matches('dialog .question-option[aria-disabled="true"][aria-pressed="true"]') && option.textContent.includes('B. 界面设计稿')
      && status?.textContent.includes('正在确认结果') && bounds
      && status.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
  })()`), 'the submitted choice remains focused and locked while awaiting its result');
  await pressAnswerKey('Enter', 13);
  assert.equal((await evaluate('window.fixture.inspect()')).commands.filter(c=>c.command.type==='decide_review').length, 1);
  await screenshot('098-answer-sending.png');
  await evaluate("window.fixture.releaseAnswer('failed')");
  await poll(() => evaluate("document.querySelector('dialog .review-failure')?.textContent.includes('Fixture answer save failed')"));
  assert.equal((await evaluate('window.fixture.inspect()')).commands.filter(c=>c.command.type==='decide_review').length, 1);
  assert(!await evaluate("!!document.querySelector('dialog textarea')"));
  await poll(() => evaluate("document.activeElement?.matches('dialog .review-card .question-option:not([aria-disabled=true])') && document.activeElement.textContent.includes('B. 界面设计稿')"));
  await screenshot('098-answer-retry.png');
  await evaluate('window.fixture.holdAnswer()');
  await pressAnswerKey('Enter', 13);
  await poll(() => evaluate('window.fixture.answerWaiting()'));
  await evaluate("window.fixture.releaseAnswer('unknown')");
  await poll(() => evaluate("!!document.querySelector('dialog .review-retry-action')"));
  await pressAnswerKey('Enter', 13);
  assert.equal((await evaluate('window.fixture.inspect()')).commands.filter(c=>c.command.type==='decide_review').length, 2);
  await pressAnswerKey('Tab', 9);
  assert(await evaluate("document.activeElement.matches('dialog .review-retry-action')"));
  await evaluate('window.fixture.holdAnswer()');
  await pressAnswerKey('Enter', 13);
  await poll(() => evaluate('window.fixture.answerWaiting()'));
  assert(await evaluate("document.activeElement.matches('dialog .review-retry-action[aria-disabled=true]')"), 'retry keeps the same control while checking the receipt');
  await pressAnswerKey('Enter', 13);
  assert.equal((await evaluate('window.fixture.inspect()')).commands.filter(c=>c.command.type==='decide_review').length, 3);
  await evaluate("window.fixture.releaseAnswer('success')");
  await poll(() => evaluate("document.querySelector('dialog .review-inbox-empty')?.textContent.includes('没有待处理')"));
  assert(await evaluate("!document.querySelector('dialog [data-review-id=saved-question]')"));
  const state=await evaluate('window.fixture.inspect()');
  assert.equal(state.snapshot.humanReviews[0].decision.comment,'B. 界面设计稿');
  const decisions = state.commands.filter(c=>c.command.type==='decide_review');
  assert.equal(decisions.length, 3);
  assert.notEqual(decisions[0].id, decisions[1].id);
  assert.equal(decisions[1].id, decisions[2].id, 'an uncertain answer uses the original receipt on explicit retry');
  assert(decisions.every(c=>c.id&&c.command.version===1&&c.command.bundleHash==='hash'&&c.command.comment==='B. 界面设计稿'));
  assert.equal(state.snapshot.requests[0].key,'approval');
  await poll(async () => (await markedNodes()).length === 0);
  await click('dialog button[aria-label="关闭弹窗"]');
  assert.match(await evaluate("document.querySelector('.session-message-stack .review-card').textContent"), /已回答/);
  await screenshot('answered-question.png');
  assert.equal(await messageToCardGap(), 16, 'An answered question keeps the 16px gap');
  assert.equal(await evaluate(editorText('#task-instruction')),'保留消息草稿');
  await evaluate('window.fixture.free()');
  await openReview('design');
  await fill('dialog .question-answer textarea','  加法和减法\n保留原始回答  ');
  await click('dialog button[aria-label="关闭弹窗"]');
  assert.equal(await evaluate("document.querySelector('.question-answer textarea').value"),'  加法和减法\n保留原始回答  ');
  await openReview('design');
  await evaluate('window.fixture.holdAnswer()');
  await click('dialog .question-answer .primary','提交回答');
  await poll(() => evaluate('window.fixture.answerWaiting()'));
  assert(await evaluate("document.activeElement.matches('dialog .question-answer .primary[aria-disabled=true]') && document.querySelector('dialog .question-answer textarea').readOnly"));
  await evaluate("window.fixture.releaseAnswer('failed')");
  await poll(() => evaluate("document.querySelector('dialog .review-failure')?.textContent.includes('Fixture answer save failed')"));
  assert(await evaluate("document.activeElement.matches('dialog .question-answer .primary:not([aria-disabled=true])')"), 'failed free text keeps focus on its original submit button');
  await evaluate('window.fixture.holdAnswer()');
  await pressAnswerKey('Enter', 13);
  await poll(() => evaluate('window.fixture.answerWaiting()'));
  await click('dialog .review-inbox-filters button','全部');
  await evaluate("window.fixture.releaseAnswer('failed')");
  await poll(() => evaluate("document.querySelector('dialog .review-failure')?.textContent.includes('Fixture answer save failed')"));
  assert(await evaluate("document.activeElement.matches('dialog .review-inbox-filters [aria-pressed=true]')"), 'a failed reply preserves the focus the user moved to');
  assert.equal(await evaluate("document.querySelector('dialog .question-answer textarea').value"),'  加法和减法\n保留原始回答  ');
  await evaluate('window.fixture.holdAnswer()');
  await click('dialog .question-answer .primary','提交回答');
  await poll(() => evaluate('window.fixture.answerWaiting()'));
  await evaluate("window.fixture.releaseAnswer('unknown')");
  await poll(() => evaluate("!!document.querySelector('dialog .review-retry-action')"));
  await pressAnswerKey('Tab', 9);
  assert(await evaluate("document.activeElement.matches('dialog .review-retry-action')"));
  await evaluate('window.fixture.holdAnswer()');
  await pressAnswerKey('Enter', 13);
  await poll(() => evaluate('window.fixture.answerWaiting()'));
  await evaluate("window.fixture.releaseAnswer('failed')");
  await poll(() => evaluate("document.querySelector('dialog .review-failure')?.textContent.includes('Fixture answer save failed')"));
  assert(await evaluate("document.activeElement.matches('dialog .question-answer .primary:not([aria-disabled=true])')"),
    'a confirmed failed retry restores focus to the original free-answer submit button');
  await pressAnswerKey('Enter', 13);
  await poll(()=>evaluate("window.fixture.inspect().snapshot.humanReviews.find(q=>q.id==='free-question').status==='approved'"));
  assert.equal((await evaluate('window.fixture.inspect()')).snapshot.humanReviews.find(q=>q.id==='free-question').decision.comment,'  加法和减法\n保留原始回答  ');
  await click('dialog button[aria-label="关闭弹窗"]');
  await evaluate('window.fixture.history()');
  await click('.react-flow__node[data-id=design]');
  await evaluate('window.fixture.ask()');
  await poll(()=>evaluate("(()=>{const c=[...document.querySelectorAll('.session-detail .native-request')].find(e=>e.textContent.includes('新提问'));if(!c)return false;const a=c.getBoundingClientRect(),v=document.querySelector('.session-scroll').getBoundingClientRect();return a.top>=v.top-1&&a.bottom<=v.bottom+1;})()"));
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.session-detail .native-request[data-question]')).animationName"),
    'review-question-arrive');
  assert(!await evaluate("!!document.querySelector('.session-detail .native-question input')"));
  await screenshot('latest-direct-after-history.png');
  await click('.session-detail .native-request .question-option','继续');
  await poll(()=>evaluate("!document.querySelector('.session-detail .native-question')"));
  await evaluate('window.fixture.multi()');
  await poll(()=>evaluate("document.querySelectorAll('.session-detail .native-question').length===2"));
  const before=(await evaluate('window.fixture.inspect()')).commands.length;
  await click('.session-detail .native-request .question-option','桌面');
  assert.equal((await evaluate('window.fixture.inspect()')).commands.length,before,'Multi-question request waits only for its remaining answer');
  await click('.session-detail .native-request .question-option','深色');
  await poll(()=>evaluate("!document.querySelector('.session-detail .native-question')"));
  const after=await evaluate('window.fixture.inspect()');
  assert.equal(after.commands.length,before+1);
  assert.deepEqual(after.commands.at(-1).command.result,{answers:{format:{answers:['桌面']},theme:{answers:['深色']}}});
  assert.equal(await evaluate(editorText('#task-instruction')),'保留消息草稿');
  for (const choiceFirst of [true,false]) {
    await evaluate('window.fixture.multi(true)');
    await poll(()=>evaluate("document.querySelectorAll('.session-detail .native-question').length===2"));
    const count=(await evaluate('window.fixture.inspect()')).commands.length;
    if(choiceFirst) await click('.session-detail .native-request .question-option','桌面');
    const response = '.session-detail .native-question textarea';
    const prefix = '  自定配色  ';
    const suffix = '保持原生问题的换行和空格  '.repeat(36) + '最后一行  ';
    await fill(response, prefix);
    const height = await evaluate(`document.querySelector('${response}').getBoundingClientRect().height`);
    assert(height >= 88 && height < 240);
    await rpc('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await rpc('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await rpc('Input.insertText', { text: suffix });
    const responseText = prefix + '\n' + suffix;
    await poll(() => evaluate(`document.querySelector('${response}').value === ${JSON.stringify(responseText)}`));
    assert(await evaluate(`(() => {
      const input = document.querySelector('${response}');
      return Math.abs(input.getBoundingClientRect().height - 240) < 1 && input.scrollHeight > input.clientHeight;
    })()`));
    if(choiceFirst) await screenshot('native-free-answer.png');
    assert.equal((await evaluate('window.fixture.inspect()')).commands.length,count);
    if(choiceFirst) await click('.session-detail .native-request .primary','提交回答');
    else await click('.session-detail .native-request .question-option','桌面');
    await poll(()=>evaluate("!document.querySelector('.session-detail .native-question')"));
    const mixed=(await evaluate('window.fixture.inspect()')).commands;
    assert.equal(mixed.length,count+1);
    assert.deepEqual(mixed.at(-1).command.result,{answers:{format:{answers:['桌面']},theme:{answers:[responseText]}}});
  }
  await evaluate('window.fixture.free(true)');
  await openReview('design');
  const opinion = 'dialog [data-review-id=opinion-review]';
  await click(`${opinion} button`, '提出修改');
  const note = '请保留这条核对意见。\n第二行保留原样。';
  await fill(`${opinion} textarea`, note);
  await click('dialog button[aria-label="关闭弹窗"]');
  await openReview('design');
  await click(`${opinion} button`, '提出修改');
  assert.equal(await evaluate(`document.querySelector('${opinion} textarea').value`), note);
  await screenshot('review-opinion.png');
  await click('dialog button[aria-label="关闭弹窗"]');
  await click('.react-flow__node[data-id=product]');
  await poll(() => evaluate("!!document.querySelector('.session-message-stack [data-entry-id=message-product]')"));
  assert(await evaluate(`(() => {
    const message = document.querySelector('[data-entry-id=message-product]');
    const stack = message.closest('.session-message-stack');
    return stack.getBoundingClientRect().bottom - message.getBoundingClientRect().bottom === parseFloat(getComputedStyle(stack).paddingBlockEnd);
  })()`), 'A node with only a message has only its usual bottom padding');
  await evaluate('window.fixture.inbox()');
  await openReview('product');
  await poll(() => evaluate("document.querySelector('dialog')?.getAttribute('aria-label').endsWith('待人工核对 4')"));
  assert.deepEqual(await evaluate("[...document.querySelectorAll('dialog .review-inbox-filters button')].map(e=>e.textContent)"), ['全部','待回答3','待核对1']);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('dialog .review-inbox-question, dialog .review-card')].filter(e=>e.getClientRects().length).map(e=>e.querySelector('legend,h3').textContent)"),
    ['优先验收哪种交付？','下一次同步用什么方式？','确认项目用语','核对发布材料']);
  assert.doesNotMatch(await evaluate("document.querySelector('dialog').textContent"), /已处理的旧记录|Codex 请求批准/);
  const countFromHeading = "document.querySelector('dialog h2 .review-inbox-count')";
  assert.equal(await evaluate(countFromHeading+".textContent"), '4');
  const widthFour = await evaluate(countFromHeading+".getBoundingClientRect().width");
  await evaluate('window.fixture.inbox(100)');
  await poll(() => evaluate(countFromHeading+"?.textContent === '99+'"));
  assert.match(await evaluate("document.querySelector('dialog').getAttribute('aria-label')"), /待人工核对 104$/);
  assert.equal(await evaluate(countFromHeading+".getBoundingClientRect().width"), widthFour);
  await evaluate('window.fixture.inbox()');
  await evaluate("document.documentElement.dataset.theme='dark'");
  await poll(() => evaluate(countFromHeading+"?.textContent === '4'"));
  await screenshot('review-inbox-pending.png');
  await evaluate("window.fixture.unavailable('inbox-0')");
  await click('dialog .review-inbox-question:first-child .question-option','桌面程序');
  const lockedCard = 'dialog .review-inbox-question:first-child';
  await poll(() => evaluate(`document.querySelector('${lockedCard} [role=alert]')?.textContent.includes('原生请求已经结束')`));
  assert(await evaluate(`Array.from(document.querySelectorAll('${lockedCard} button')).every(button=>button.matches(':disabled'))`));
  assert.equal(await evaluate(countFromHeading+".textContent"), '4');
  await evaluate("window.fixture.expire('inbox-0')");
  await poll(() => evaluate(countFromHeading+"?.textContent === '3'"));
  assert.doesNotMatch(await evaluate("document.querySelector('dialog').textContent"), /优先验收哪种交付/);
  await click('dialog .review-inbox-filters button', '待核对');
  assert.equal(await evaluate("[...document.querySelectorAll('dialog .review-card')].filter(e=>e.getClientRects().length).length"),1);
  await click('dialog button[aria-label="关闭弹窗"]');
  await poll(() => evaluate("!!document.querySelector('.session-detail [data-review-id=inbox-resolved]')"));
  assert(await evaluate("document.querySelector('.session-detail .native-request:not([data-question])')?.textContent.includes('Codex 请求批准')"));
  const inlineQuestion = '.session-message-stack > .native-request[data-question]';
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('${inlineQuestion}')).animationDuration`), '0.14s');
  await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
  await evaluate("document.querySelector('.drawer-resizer').focus()");
  for (let i = 0; i < 5; i++) {
    for (const type of ['keyDown','keyUp']) await rpc('Input.dispatchKeyEvent', { type, key:'ArrowRight', code:'ArrowRight', windowsVirtualKeyCode:39 });
  }
  await poll(() => evaluate("document.querySelector('#node-details-drawer')?.getBoundingClientRect().width === 320"));
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('${inlineQuestion}')).animationName`), 'none');
  await evaluate(`document.querySelector('${inlineQuestion}').scrollIntoView({block:'nearest'})`);
  assert(await evaluate(`(() => {
    const card = document.querySelector('${inlineQuestion}');
    return card.clientWidth >= 270 && card.scrollWidth <= card.clientWidth + 1 &&
      [...card.querySelectorAll('.question-option')].every(option => option.getBoundingClientRect().height >= 32);
  })()`));
  assert(await evaluate("document.querySelector('.session-detail .native-request:not([data-question]) .approval-actions').matches(':not([hidden])') && getComputedStyle(document.querySelector('.session-detail .native-request:not([data-question]) .approval-actions')).flexWrap === 'wrap'"));
  await screenshot('review-question-narrow.png');
  console.log(JSON.stringify({fixture,directClick:'passed',keyboard:'passed',nativeSingleAndMultiple:'passed',freeAnswer:'passed',reviewOpinion:'passed',retryAndDrafts:'passed',themesAndLatest:'passed',messageToCardSpacing:'passed'}));
} finally { await driver.close(); }
