import test from 'node:test';
import assert from 'node:assert/strict';
import { openFeedFixture, openCollection, createCollection, saveResult } from './feed-electron-fixture.mjs';

test('background result reads keep the visible body and scrollbar stable at the top and mid-document', async t => {
  const f=await openFeedFixture(t), admission=await createCollection(f,'稳定阅读');
  const result=saveResult(f,admission,'长结果','## 长结果\n\n'+'保持阅读位置的完整正文。\n\n'.repeat(150));
  await openCollection(f,'稳定阅读');await f.click('.feed-results-trigger');
  await f.poll(()=>f.evaluate('!!document.querySelector(".feed-result-drawer-content h2")'));
  const read=f.engine.command.bind(f.engine);let gate=null,entered=0,release=()=>{};
  t.after(()=>release());
  f.engine.command=async command=>{const response=await read(command);if(gate&&command.type==='get_feed_entry'&&command.entryId===result.entryId){entered++;await gate;}return response;};
  const metrics='(()=>{const c=document.querySelector(".feed-result-drawer-content"),a=c.querySelector(".feed-result");return {top:a.getBoundingClientRect().top,scrollTop:c.scrollTop,scrollHeight:c.scrollHeight}})()';
  const frames=()=>f.evaluate(`new Promise(done=>{const samples=[];function sample(){samples.push(${metrics});if(samples.length===8)done(samples);else requestAnimationFrame(sample);}requestAnimationFrame(sample);})`);
  for(const top of [0,320]){
    await f.evaluate(`document.querySelector('.feed-result-drawer-content').scrollTop=${top}`);
    const before=await f.evaluate(metrics);entered=0;gate=new Promise(done=>release=done);
    f.engine.feed.changed();await f.poll(()=>entered>0);
    const during=await frames();release();gate=null;
    const after=await frames();
    console.log(JSON.stringify({top,before,during,after}));
    for(const sample of [...during,...after]){
      assert(Math.abs(sample.top-before.top)<=1,'unchanged result body moved during background read');
      assert.equal(sample.scrollTop,before.scrollTop,'background read moved the scrollbar');
      assert.equal(sample.scrollHeight,before.scrollHeight,'background read changed the scroll height');
    }
  }
  const listError = '后台结果列表暂不可用', bodyError = '后台结果正文暂不可用';
  for (const [errors, label] of [
    [{ list_feed_results: listError }, '重试读取列表'],
    [{ get_feed_entry: bodyError }, '重试读取结果'],
    [{ list_feed_results: listError, get_feed_entry: bodyError }, '重试读取列表和正文'],
  ]) {
    const before = await f.evaluate(metrics);
    let failing = true;
    const retried = new Set();
    f.engine.command = async command => {
      const message = errors[command.type];
      const affected = !!message && (command.type === 'get_feed_entry' ? command.entryId === result.entryId : command.collectionId === admission.collectionId);
      if (affected && failing) throw Error(message);
      const reply = await read(command);
      if (affected) retried.add(command.type);
      return reply;
    };
    f.engine.feed.changed();
    const header = '.feed-result-drawer > header';
    await f.poll(() => f.evaluate(`document.querySelector('${header} [role=alert]')?.textContent === ${JSON.stringify(Object.values(errors).join(' · '))}`));
    assert.deepEqual(await f.evaluate(metrics), before, 'refresh failure preserves the visible body and scroll geometry');
    assert.deepEqual(await f.evaluate(`Array.from(document.querySelectorAll('.feed-result-drawer .reading-failure button'), button => button.getAttribute('aria-label'))`), [label]);
    failing = false;
    await f.click(`${header} button[aria-label="${label}"]`);
    await f.poll(() => retried.size === Object.keys(errors).length && f.evaluate(`!document.querySelector('${header} [role=alert]')`));
    assert.deepEqual(await f.evaluate(metrics), before);
  }
});

test('right results drawer reads current-feed Markdown, retains selection and active input, and fences late responses', async t => {
  const f = await openFeedFixture(t), a = await createCollection(f, '抽屉 A'), b = await createCollection(f, '抽屉 B');
  const save = (admission, index, body) => f.engine.feed.service.saveResult(`drawer-result-${index}`, { body, coverage: 'full' }, { kind:'agent', collectionId:admission.collectionId, runId:admission.runId, threadId:'fixture-thread', turnId:'fixture-turn', callId:`drawer-call-${index}` });
  await openCollection(f, '抽屉 A');
  await f.fill('[aria-label="继续沟通目标"]', '阅读时保留的草稿');
  assert(await f.evaluate('!!document.querySelector(".feed-results-trigger")'),'information feed lacks its results drawer entry');
  await f.click('.feed-results-trigger');
  await f.poll(()=>f.evaluate('!!document.querySelector(".feed-result-drawer")'));
  await f.poll(()=>f.evaluate('document.querySelector(".feed-result-drawer")?.textContent.includes("暂无已保存的执行结果")'));
  assert(await f.evaluate('document.activeElement===document.querySelector(".feed-result-drawer h2")'));
  for(const type of ['keyDown','keyUp'])await f.rpc('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await f.poll(()=>f.evaluate('!document.querySelector(".feed-result-drawer") && document.activeElement.matches(".feed-results-trigger")'));
  const entries=[];
  for(let i=0;i<60;i++)entries.push(save(a,i,`## 成果 ${i}\n\n**完整 Markdown**\n\n${i===59?'完整长正文。\n\n'.repeat(100):''}只属于成果 ${i}\n\n[危险](javascript:alert(1))\n\n<script>window.drawerInjected=true</script>`));
  save(b,'b','## B 的成果\n\n只属于 B 的完整正文');
  f.engine.feed.collections.historySave({id:'drawer-long-chat',seq:0,collectionId:a.collectionId,runId:a.runId,threadId:null,turnId:null,itemId:null,source:'assistant',text:'聊天区仍可独立阅读。\n\n'.repeat(100),createdAt:new Date().toISOString(),completed:true,revision:1});
  f.engine.feed.changed();
  await f.evaluate('document.querySelector(".feed-results-trigger").focus()');
  for(const type of ['keyDown','keyUp'])await f.rpc('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,...(type==='keyDown'?{text:'\r'}:{})});
  await f.poll(()=>f.evaluate('document.querySelectorAll(".feed-result-drawer [data-result-id]").length===50'));
  assert.equal(await f.evaluate('document.querySelector(".feed-result-list [data-result-id]").getBoundingClientRect().height'), 32);
  const edge = 'document.querySelector(".feed-result-list")';
  await f.evaluate(`${edge}.scrollTop=12`);
  await f.poll(()=>f.evaluate(`getComputedStyle(${edge}, "::before").opacity==="0.5"`));
  assert.equal(await f.evaluate(`getComputedStyle(${edge}, "::before").pointerEvents`), 'none');
  await f.screenshot('feed-result-edge.png');
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await f.poll(()=>f.evaluate(`getComputedStyle(${edge}, "::before").height==="1px" && getComputedStyle(${edge}, "::before").opacity==="1"`));
  await f.evaluate(`${edge}.scrollTop=0`);
  await f.poll(()=>f.evaluate(`getComputedStyle(${edge}, "::before").opacity==="0"`));
  await f.rpc('Emulation.setEmulatedMedia', { features: [] });
  await f.poll(()=>f.evaluate('document.querySelector(".feed-result-drawer-content h2")?.textContent==="成果 59"'));
  assert.equal(await f.evaluate('!!window.drawerInjected||!!document.querySelector(".feed-result-drawer a[href^=javascript]")'),false);
  assert(await f.evaluate('document.querySelector(".feed-result-drawer strong").textContent==="完整 Markdown"'));
  for(const[width,height,scale=1]of[[1460,850],[1100,720],[850,720],[880,576,1.25]]){
    await f.rpc('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:scale,mobile:false});
    await f.poll(()=>f.evaluate(`document.querySelector(".feed-result-drawer").matches(":modal") === ${width<=1100}`));
    if (scale > 1) {
      const padding = await f.evaluate(`getComputedStyle(document.querySelector('.feed-detail-page')).padding`);
      assert.equal(padding, '24px', 'the short 125% conversation uses the shell gutter');
    }
    const layout=await f.evaluate(`(()=>{const d=document.querySelector('.feed-result-drawer'),r=d.getBoundingClientRect(),c=document.querySelector('[aria-label="关闭执行结果"]'),b=c.getBoundingClientRect(),m=document.querySelector('.feed-result-drawer-content'),h=document.querySelector('.feed-conversation-history');return{horizontal:document.documentElement.scrollWidth>innerWidth,drawerVisible:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight,closeVisible:b.top>=0&&b.bottom<=innerHeight&&c.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2)),markdownScrollable:m.scrollHeight>m.clientHeight,chatDisplay:getComputedStyle(document.querySelector('.feed-conversation')).display,chatTop:h.scrollTop,contentPoint:{x:r.left+r.width/2,y:m.getBoundingClientRect().top+30}}})()`);
    assert(!layout.horizontal);assert(layout.drawerVisible);assert(layout.closeVisible);assert(layout.markdownScrollable);
    assert.notEqual(layout.chatDisplay,'none','the narrow drawer overlays the conversation');
    if(width<=1100)await f.poll(()=>f.evaluate('(()=>{const r=document.querySelector(".feed-result-drawer").getBoundingClientRect();return r.width===384&&Math.abs(innerWidth-r.right-12)<1})()'));
    await f.rpc('Input.dispatchMouseEvent',{type:'mouseWheel',...layout.contentPoint,deltaX:0,deltaY:160});
    await f.poll(()=>f.evaluate('document.querySelector(".feed-result-drawer-content").scrollTop>0'));
    assert.equal(await f.evaluate('document.querySelector(".feed-conversation-history").scrollTop'),layout.chatTop);
    await f.screenshot(`drawer-${width}-${height}.png`);
    await f.evaluate('document.querySelector(".feed-result-drawer-content").scrollTop=0');
  }
  await f.rpc('Emulation.clearDeviceMetricsOverride');
  await f.poll(()=>f.evaluate('!document.querySelector(".feed-result-drawer").matches(":modal")'));
  await f.click('.feed-notion-trigger');
  await f.poll(()=>f.evaluate('!!document.querySelector("dialog.modal:modal")'));
  await f.rpc('Emulation.setDeviceMetricsOverride',{width:1100,height:720,deviceScaleFactor:1,mobile:false});
  await f.poll(()=>f.evaluate('innerWidth===1100 && !!document.querySelector("dialog.modal:modal")'));
  assert.equal(await f.evaluate('document.querySelector(".feed-result-drawer").matches(":modal")'),false,'resizing does not promote results above the foreground dialog');
  for(const type of ['keyDown','keyUp'])await f.rpc('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await f.poll(()=>f.evaluate('!document.querySelector("dialog.modal:modal") && document.querySelector(".feed-result-drawer").matches(":modal")'));
  await f.rpc('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  assert.equal(await f.evaluate('getComputedStyle(document.querySelector(".feed-result-drawer"),"::backdrop").animationName'),'none');
  await f.rpc('Emulation.setEmulatedMedia',{features:[]});
  await f.rpc('Emulation.clearDeviceMetricsOverride');
  await f.poll(()=>f.evaluate('!document.querySelector(".feed-result-drawer").matches(":modal")'));
  await f.click(`[data-result-id="${entries[10].entryId}"]`);
  await f.poll(()=>f.evaluate('document.querySelector(".feed-result-drawer-content h2")?.textContent==="成果 10"'));
  save(a,'new','## 新成果\n\n刷新时保持正在阅读的历史成果');f.engine.feed.changed();
  await f.poll(()=>f.evaluate(`!document.querySelector('.feed-result-drawer [data-result-id="${entries[10].entryId}"]')`));
  assert.equal(await f.evaluate('document.querySelector(".feed-result-drawer-content h2").textContent'),'成果 10');
  const execute=f.engine.command.bind(f.engine);
  let backgroundRead=false;
  f.engine.command=async command=>{
    const reply=await execute(command);
    if(command.type==='get_feed_entry'&&command.entryId===entries[9].entryId)backgroundRead=true;
    return reply;
  };
  await f.click('.feed-result-drawer button','加载更多结果');
  await f.poll(async()=>backgroundRead&&await f.evaluate('document.querySelectorAll(".feed-result-drawer [data-result-id]").length===61'));
  let failRead=true;
  f.engine.command=async command=>{if(command.type==='get_feed_entry'&&command.entryId===entries[9].entryId&&failRead){failRead=false;throw Error('成果暂时不可读取');}return execute(command);};
  await f.click(`[data-result-id="${entries[9].entryId}"]`);
  await f.poll(()=>f.evaluate('document.querySelector(".feed-result-drawer-content [role=alert]")?.textContent.includes("成果暂时不可读取")'));
  await f.click('.feed-result-drawer button','重试读取结果');
  await f.poll(()=>f.evaluate('document.querySelector(".feed-result-drawer-content h2")?.textContent==="成果 9"'));
  const held=f.hold(command=>command.type==='get_feed_entry'&&command.entryId===entries[8].entryId);
  await f.click(`[data-result-id="${entries[8].entryId}"]`);await held.arrived;
  await f.poll(()=>f.evaluate('document.querySelector(".feed-result-drawer-content [role=status]")?.textContent==="正在读取结果…"'));
  await openCollection(f,'抽屉 B');await f.click('.feed-results-trigger');held.release();
  await f.poll(()=>f.evaluate('document.querySelector(".feed-result-drawer-content h2")?.textContent==="B 的成果"'));
  assert.equal(await f.evaluate('document.querySelector(".feed-result-drawer-content").textContent.includes("成果 8")'),false);
  await f.click('[aria-label="关闭执行结果"]');await openCollection(f,'抽屉 A');
  assert.equal(await f.evaluate('document.querySelector("[aria-label=继续沟通目标]").value'),'阅读时保留的草稿');
  assert.equal(await f.evaluate('getComputedStyle(document.querySelector(".feed-conversation")).display'),'flex');
  console.log(JSON.stringify({fixture:f.fixture,results:61,markdown:'passed',pagination:'passed',selection:'passed',keyboard:'passed',navigation:'passed',draft:'passed'}));
});
