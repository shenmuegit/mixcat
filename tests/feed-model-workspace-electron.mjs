import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { copyFileSync } from 'node:fs';
import { projectDirectory } from '../src/core/paths.ts';
import { accountFixture } from './account-fixture.ts';
import { openFeedFixture } from './feed-electron-fixture.mjs';
const models={data:[{model:'fixture-model',displayName:'First model',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:['low','medium','high','xhigh','max','ultra'].map(reasoningEffort=>({reasoningEffort,description:reasoningEffort}))},{model:'second-model',displayName:'Second model',defaultReasoningEffort:'max',supportedReasoningEfforts:[{reasoningEffort:'max',description:'Deep'}]}],nextCursor:null};

async function press(f,...keys) {
  for(const [key,windowsVirtualKeyCode]of keys)for(const type of ['keyDown','keyUp'])await f.rpc('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode,...(type==='keyDown'&&key==='Enter'?{text:'\r'}:{})});
}

async function modelFixture(t,{failModelOnce=false,failPlugins=false}={}) {
  const catalog=structuredClone(models);
  const directory=projectDirectory(resolve('.'),'.runtime','tests','chosen-feed-ui'),account=accountFixture(),clients=[];let sequence=0;
  const f=await openFeedFixture(t,{chooseDirectory:directory,accountFactory(options){const client=account.factory(options);return{...client,async rpc(method,params){if(method!=='model/list')return client.rpc(method,params);if(failModelOnce){failModelOnce=false;throw Error('fixture model catalog unavailable');}return catalog;}};},nativeFactory(options){const client={options,calls:[]};clients.push(client);return{async connect(){},async close(){},async rpc(method,params){client.calls.push({method,params});if(method==='account/read')return{account:{email:'fixture'}};if(method==='model/list')return catalog;if(['skills/list','hooks/list','mcpServerStatus/list'].includes(method))return{data:[],nextCursor:null};if(method==='plugin/list'&&failPlugins)throw Error('Codex emitted an invalid protocol message');if(['plugin/list','plugin/installed'].includes(method))return{marketplaces:[],marketplaceLoadErrors:[]};if(method==='windowsSandbox/readiness')return{status:'notConfigured'};if(['thread/start','thread/resume'].includes(method))return{thread:{id:params.threadId??`thread-${++sequence}`},model:params.model??'fixture-model',sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request'};if(method==='turn/start'){const id=`turn-${++sequence}`;options.onEvent({method:'turn/started',params:{threadId:params.threadId,turn:{id}}});return{turn:{id}};}return{};}};}});
  return {...f,clients,directory,catalog};
}

test('complete model catalog can be scrolled and selected with keyboard and mouse',async t=>{
  const f=await modelFixture(t);
  f.catalog.data.push(...Array.from({length:18},(_,i)=>({...models.data[1],model:`extra-model-${i+1}`,displayName:`Additional model ${i+1}`})));
  await f.click('.feed-workspace button','新建采集');await f.click('[aria-label="选择模型与思考强度"]');await f.click('[aria-label="选择模型"]');
  assert.equal(await f.evaluate('document.querySelectorAll(".feed-model-list button").length'),20);
  const focusedRowIsHitTestable = name => f.evaluate(`(() => {
    const row = document.activeElement, rect = row.getBoundingClientRect();
    return row.textContent === ${JSON.stringify(name)} && rect.top >= 0 && rect.bottom <= innerHeight
      && row.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  })()`);
  for(const [width,height,scale] of [[1460,850,1],[850,720,1],[850,400,1],[880,576,1.25]]){
    await f.rpc('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:scale,mobile:false});
    await f.poll(() => f.evaluate(`innerWidth===${width}&&innerHeight===${height}&&devicePixelRatio===${scale}`));
    await f.evaluate('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))');
    if (!await f.evaluate('document.querySelector(".feed-model-controls").matches(":popover-open")')) {
      await f.click('[aria-label="选择模型与思考强度"]');
      await f.click('[aria-label="选择模型"]');
    }
    await press(f,['Home',36]);
    assert.equal(await f.evaluate('document.activeElement.getAttribute("aria-checked")'),'true');
    assert(await focusedRowIsHitTestable('First model'));
    const point=await f.evaluate('(()=>{const r=document.querySelector(".feed-model-list").getBoundingClientRect(),p=document.querySelector(".feed-model-controls").getBoundingClientRect();return{x:r.left+r.width/2,y:Math.min(r.bottom,p.bottom)-10};})()');
    await f.rpc('Input.dispatchMouseEvent',{type:'mouseWheel',...point,deltaX:0,deltaY:1200});
    await f.poll(()=>f.evaluate('document.querySelector(".feed-model-list").scrollTop>0'));
    await press(f,['End',35]);
    assert(await focusedRowIsHitTestable('Additional model 18'));
    await f.screenshot(`all-models-${width}-${height}.png`);
  }
  await press(f,['Home',36],['ArrowDown',40]);
  assert.equal(await f.evaluate('document.activeElement.textContent'),'Second model');
  await press(f,['End',35]);
  await f.click('[role="menuitemradio"]','Additional model 18');
  await f.poll(()=>f.evaluate('document.querySelector(".feed-model-trigger").textContent.includes("Additional model 18")'));
  await f.click('.feed-new>button','返回信息流');await f.click('.feed-workspace button','新建采集');
  await f.poll(()=>f.evaluate('document.querySelector(".feed-model-trigger").textContent.includes("Additional model 18")'));
  await f.click('[aria-label="选择模型与思考强度"]');await f.click('[aria-label="选择模型"]');
  assert.equal(await f.evaluate('document.activeElement.getAttribute("aria-checked")'),'true');
  assert(await focusedRowIsHitTestable('Additional model 18'));
  await f.click('[role="menuitemradio"]','First model');
  await f.poll(()=>f.evaluate('document.querySelector(".feed-model-trigger").textContent.includes("First model")'));
});

test('resizing the model menu keeps the focused option fully visible', async t => {
  const f = await modelFixture(t);
  f.catalog.data.push(...Array.from({ length: 18 }, (_, i) => ({
    ...models.data[1], model: `extra-model-${i + 1}`, displayName: `可选模型 ${i + 1}`,
  })));
  const collectionName = '采集模型验收';
  await f.engine.command({ type: 'create_feed_collection', name: collectionName, instruction: '',
    input: { text: '整理发布记录。' }, requestId: crypto.randomUUID() });
  await f.click('.sidebar-feed-item', collectionName);
  const input = '[aria-label="继续沟通目标"]';
  const message = '归纳新功能，按发布时间排列。';
  await f.fill(input, message);
  const resize = async (width, height, deviceScaleFactor) => {
    await f.rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
    await f.poll(() => f.evaluate(`innerWidth === ${width} && innerHeight === ${height} && devicePixelRatio === ${deviceScaleFactor}`));
    await f.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  };
  const focusedModelIsVisible = () => f.evaluate(`(() => {
    const menu = document.querySelector('.feed-model-controls:popover-open .feed-model-list');
    const option = menu?.querySelector('[role=menuitemradio]:focus');
    if (option?.textContent !== '可选模型 18') return false;
    const row = option.getBoundingClientRect(), list = menu.getBoundingClientRect();
    return row.top >= list.top - 1 && row.bottom <= list.bottom + 1 &&
      option.contains(document.elementFromPoint(row.x + row.width / 2, row.y + row.height / 2));
  })()`);
  await resize(1460, 850, 1);
  await f.click('.feed-model-trigger');
  await f.click('.feed-model-choice');
  await press(f, ['End', 35]);
  assert(await focusedModelIsVisible());
  for (const size of [[880, 576, 1.25], [850, 400, 1]]) {
    await resize(...size);
    await f.screenshot(`focused-model-${size[0]}-${size[1]}.png`);
    assert(await focusedModelIsVisible(), `The focused row must remain visible after resizing to ${size[0]}×${size[1]}`);
  }
  const point = await f.evaluate(`(() => {
    const menu = document.querySelector('.feed-model-list');
    const rect = menu.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, scrollTop: menu.scrollTop };
  })()`);
  await f.rpc('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY: -400 });
  await f.poll(() => f.evaluate(`document.querySelector('.feed-model-list').scrollTop < ${point.scrollTop}`));
  await press(f, ['ArrowUp', 38], ['ArrowDown', 40]);
  assert(await focusedModelIsVisible());
  await press(f, ['Escape', 27]);
  assert(await f.evaluate(`!document.querySelector('.feed-model-controls').matches(':popover-open') && document.activeElement.matches('.feed-model-trigger')`));
  assert.equal(await f.evaluate(`document.querySelector('${input}').value`), message);
  await f.fill(input, `${message}补上摘要。`);
  assert.equal(await f.evaluate(`document.querySelector('${input}').value`), `${message}补上摘要。`);
  await resize(1460, 850, 1);
  await f.click('.feed-model-trigger');
  await f.click('.feed-model-choice');
  await press(f, ['End', 35]);
  await resize(850, 400, 1);
  assert(await focusedModelIsVisible());
  await f.click('[role="menuitemradio"]', '可选模型 18');
  await f.poll(() => f.evaluate('document.querySelector(".feed-model-trigger").textContent.includes("可选模型 18")'));
  console.log(JSON.stringify({ fixture: f.fixture, preservedFocusOnResize: true, resumedEditing: true }));
});

test('the current model, keyboard focus and pointer hover have separate styles', async t => {
  const f = await modelFixture(t);
  f.catalog.data[0].displayName = '通用模型';
  f.catalog.data[1].displayName = '长文分析模型';
  for (const [index, displayName] of ['快速推理模型', '多模态模型', '轻量模型', '代码模型'].entries()) {
    f.catalog.data.push({ ...models.data[1], model: `test-model-${index}`, displayName });
  }
  await f.engine.command({ type: 'create_feed_collection', name: '采集模型验收', instruction: '',
    input: { text: '整理本周产品发布记录。' }, requestId: crypto.randomUUID() });
  await f.click('.sidebar-feed-item', '采集模型验收');
  const input = '[aria-label="继续沟通目标"]';
  await f.fill(input, '归纳新功能，按发布时间排列。');
  await f.rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await f.poll(() => f.evaluate('innerWidth===880&&innerHeight===576&&devicePixelRatio===1.25'));
  await f.evaluate('document.querySelector(".feed-model-trigger").focus()');
  await press(f, ['Enter', 13]);
  await f.poll(() => f.evaluate('!!document.querySelector(".feed-model-controls:popover-open[data-above]")'));
  assert.equal(await f.evaluate(`(async () => {
    const panel = document.querySelector('.feed-model-controls'), trigger = document.querySelector('.feed-model-trigger');
    const duration = getComputedStyle(panel).animationDuration;
    await Promise.all(panel.getAnimations().map(animation => animation.finished));
    const bounds = panel.getBoundingClientRect();
    return duration === '0.14s' && bounds.width === 304 && bounds.left >= 16 && bounds.right <= innerWidth - 16
      && Math.abs(trigger.getBoundingClientRect().top - bounds.bottom - 8) <= 1;
  })()`), true);
  await f.evaluate('document.querySelector(".feed-model-choice").focus()');
  await press(f, ['Enter', 13], ['ArrowDown', 40]);

  const look = () => f.evaluate(`(() => {
    const current = document.querySelector('.feed-model-list [aria-checked="true"]');
    const alternative = document.querySelector('.feed-model-list [aria-checked="false"]');
    const currentStyle = getComputedStyle(current), nextStyle = getComputedStyle(alternative);
    const swatch = document.body.appendChild(document.createElement('span'));
    const color = token => { swatch.style.color = 'var(' + token + ')'; return getComputedStyle(swatch).color; };
    const accent = color('--theme-accent'), accentBg = color('--theme-accent-bg'), subtle = color('--theme-subtle');
    swatch.remove();
    return { current: current.textContent, currentFill: currentStyle.backgroundColor, currentColor: currentStyle.color,
      checkColor: getComputedStyle(current.querySelector('svg')).color, height: current.offsetHeight,
      nextFill: nextStyle.backgroundColor, accent, accentBg, subtle, transition: nextStyle.transitionDuration,
      focus: alternative === document.activeElement && alternative.matches(':focus-visible'),
      ring: [nextStyle.outlineStyle, nextStyle.outlineWidth, nextStyle.outlineOffset, nextStyle.outlineColor] };
  })()`);
  for (const theme of ['dark', 'light', 'violet']) {
    await f.evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    await f.evaluate(`(async () => {
      await new Promise(requestAnimationFrame);
      const list = document.querySelector('.feed-model-list');
      await Promise.allSettled(list.getAnimations({ subtree: true }).map(animation => animation.finished));
    })()`);
    const style = await look();
    assert.equal(style.current, '通用模型');
    assert.equal(style.currentFill, style.accentBg, `${theme} uses the theme selection surface`);
    assert.equal(style.currentColor, style.accent);
    assert.equal(style.checkColor, style.accent);
    assert(style.height >= 32);
    assert.equal(style.focus, true);
    assert.deepEqual(style.ring, ['solid', '2px', '-2px', style.accent]);
    assert.notEqual(style.nextFill, style.currentFill);
    assert.equal(style.transition, '0.12s, 0.12s');
    await f.screenshot(`017-model-menu-${theme}.png`);
  }
  const target = await f.evaluate(`(() => {
    const box = document.activeElement.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`);
  await f.rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...target });
  await f.poll(async () => { const style = await look(); return style.nextFill === style.subtle && style.currentFill === style.accentBg; });
  await press(f, ['Enter', 13]);
  await f.poll(() => f.evaluate('document.querySelector(".feed-model-choice").textContent === "长文分析模型"'));
  assert.equal(await f.evaluate('document.querySelector("[aria-label=推理强度]").getAttribute("aria-valuetext")'), 'Max');
  await press(f, ['Escape', 27]);
  assert.equal(await f.evaluate(`document.activeElement === document.querySelector('.feed-model-trigger')
    && !document.querySelector('.feed-model-controls:popover-open')
    && document.querySelector(${JSON.stringify(input)}).value === '归纳新功能，按发布时间排列。'`), true);

  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await press(f, ['Enter', 13]);
  await f.click('[aria-label="选择模型"]');
  const reduced = await look();
  assert.equal(reduced.current, '长文分析模型');
  assert.equal(reduced.currentFill, reduced.accentBg);
  assert.equal(reduced.transition, '0s');
  assert.equal(await f.evaluate('getComputedStyle(document.querySelector(".feed-model-controls")).animationName'), 'none');
});

test('Codex design exposes native effort stops, reset and a model menu',async t=>{
  const f=await modelFixture(t);
  await f.click('.feed-workspace button','新建采集');await f.fill('[aria-label="采集需求"]','按截图选择推理强度');
  await f.click('[aria-label="选择模型与思考强度"]');
  await f.poll(()=>f.evaluate('document.querySelectorAll("[aria-label=模型] option").length===3||!!document.querySelector("[aria-label=推理强度]")'));
  assert(await f.evaluate('!!document.querySelector("input[type=range][aria-label=推理强度]")'),'Codex-style picker must expose a discrete effort slider instead of a dropdown');
  assert.deepEqual(await f.evaluate('(()=>{const e=document.querySelector("[aria-label=推理强度]");return[e.min,e.max,e.step,e.value,e.getAttribute("aria-valuetext")]})()'),['0','5','1','1','Medium']);
  const scale = () => f.evaluate(`(() => {
    const range = document.querySelector('[aria-label="推理强度"]');
    const names = [...document.querySelectorAll('.feed-effort-labels > span')];
    const centers = names.map(label => { const box = label.getBoundingClientRect(); return box.left + box.width / 2; });
    return {
      labels: names.map(label => label.textContent),
      current: names.find(label => label.dataset.current !== undefined)?.textContent,
      intervals: centers.slice(1).map((center, index) => Math.round(center - centers[index])),
      track: document.querySelector('.feed-effort-track')?.getBoundingClientRect().height,
      target: range.getBoundingClientRect().height,
    };
  })()`);
  const initial = await scale();
  assert.deepEqual(initial.labels, ['Low', 'Medium', 'High', 'Extra high', 'Max', 'Ultra']);
  assert.equal(initial.current, 'Medium');
  assert(initial.intervals.every(interval => Math.abs(interval - initial.intervals[0]) <= 1));
  assert.equal(initial.track, 6);
  assert(initial.target >= 32);
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await f.evaluate('document.querySelector(".feed-model-reset").focus()');
  await press(f, ['Tab', 9]);
  assert.equal(await f.evaluate('document.activeElement.getAttribute("aria-label")'), '推理强度');
  await f.evaluate(`document.querySelector('.feed-effort-fill').addEventListener('transitionrun', event => {
    if (event.propertyName === 'transform') event.target.dataset.keyboardTransition = '';
  }, { once: true })`);
  await press(f,['End',35],['ArrowLeft',37]);
  assert.equal(await f.evaluate('document.querySelector("[aria-label=推理强度]").getAttribute("aria-valuetext")'),'Max');
  assert.equal((await scale()).current, 'Max');
  await f.poll(() => f.evaluate('document.querySelector(".feed-effort-fill").hasAttribute("data-keyboard-transition")'));
  assert.equal(await f.evaluate('getComputedStyle(document.querySelector(".feed-effort-fill")).transitionDuration'), '0.1s');
  await f.rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await f.evaluate('getComputedStyle(document.querySelector(".feed-effort-fill")).transitionDuration'), '0s');
  await f.rpc('Emulation.setEmulatedMedia', { features: [] });
  await f.click('[aria-label="重置为模型默认推理强度"]');
  assert.equal(await f.evaluate('document.querySelector("[aria-label=推理强度]").value'),'1');
  assert.equal(await f.evaluate('document.querySelector(".feed-effort-title").textContent'), '模型默认');
  assert.equal((await scale()).current, 'Medium');
  await f.click('[aria-label="推理强度"]');
  await press(f,['Home',36]);
  await f.click('[aria-label="选择模型"]');
  await f.poll(()=>f.evaluate('document.activeElement?.getAttribute("role")==="menuitemradio"'));
  await press(f,['End',35],['Enter',13]);
  await f.poll(()=>f.evaluate('!!document.querySelector("[aria-label=推理强度]")&&document.querySelector(".feed-model-choice").textContent==="Second model"'));
  assert.deepEqual(await f.evaluate('(()=>{const e=document.querySelector("[aria-label=推理强度]");return[e.max,e.getAttribute("aria-valuetext"),e.disabled]})()'),['0','Max',true]);
  assert.deepEqual((await scale()).labels, ['Max']);
  assert.equal(await f.evaluate('document.querySelector(".feed-effort-title").textContent'), '模型默认');
  assert(await f.evaluate('document.querySelector(".feed-model-controls").textContent.includes("新模型不支持")'));
  await f.click('[aria-label="选择模型"]');await f.click('[role="menuitemradio"]','First model');
  await f.click('[aria-label="推理强度"]');
  await press(f,['End',35],['ArrowLeft',37]);
  for (const [width, height] of [[1460,850], [850,720]]) {
    await f.rpc('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await f.poll(() => f.evaluate('(()=>{const e=document.querySelector(".feed-model-controls"),r=e.getBoundingClientRect();return r.width>=288&&r.width<=320&&r.left>=16&&r.right<=innerWidth-16&&r.top>=0&&r.bottom<=innerHeight&&e.contains(document.elementFromPoint(r.left+20,r.top+20))})()'));
  }
  await f.rpc('Emulation.clearDeviceMetricsOverride');
  await f.poll(()=>f.evaluate('document.querySelector(".app-shell").getAnimations().length===0 && document.querySelector(".feed-model-controls").matches(":popover-open")'));
  await f.screenshot('codex-model-popover.png');
  copyFileSync(join(f.fixture,'codex-model-popover.png'),join(projectDirectory(resolve('.'),'.runtime','evidence'),'codex-model-popover.png'));
  await f.click('[aria-label="推理强度"]');
  await press(f,['End',35],['ArrowLeft',37],['Escape',27]);
  assert(await f.evaluate('!document.querySelector(".feed-model-controls").matches(":popover-open")&&document.activeElement?.classList.contains("feed-model-trigger")'));
  await f.click('.feed-new form button','发送');await f.poll(()=>f.clients[0]?.calls.some(call=>call.method==='turn/start'),400);
  const turn=f.clients[0].calls.find(call=>call.method==='turn/start').params;assert.equal(turn.model,'fixture-model');assert.equal(turn.effort,'max');
});

test('catalog retry and unavailable effort are recoverable without losing current input',async t=>{
  const f=await modelFixture(t,{failModelOnce:true});
  await f.click('.feed-workspace button','新建采集');await f.fill('[aria-label="采集需求"]','目录失败后保留这份目标');await f.click('[aria-label="选择模型与思考强度"]');
  await f.poll(()=>f.evaluate('document.querySelector(".feed-model-controls").textContent.includes("fixture model catalog unavailable")'));
  await f.click('.feed-model-controls button','重新读取模型');await f.poll(()=>f.evaluate('!!document.querySelector("[aria-label=推理强度]")'));
  await f.click('[aria-label="推理强度"]');
  await press(f,['End',35],['ArrowLeft',37]);
  await f.poll(()=>f.evaluate('document.querySelector("[aria-label=推理强度]").getAttribute("aria-valuetext")==="Max"'));await f.click('.feed-new h2');
  assert(await f.evaluate('!document.querySelector(".feed-model-controls").matches(":popover-open")'));
  f.catalog.data[0].supportedReasoningEfforts=f.catalog.data[0].supportedReasoningEfforts.filter(option=>option.reasoningEffort!=='max');
  await f.click('.feed-new>button','返回信息流');await f.click('.feed-workspace button','新建采集');await f.click('[aria-label="选择模型与思考强度"]');
  await f.poll(()=>f.evaluate('document.querySelector(".feed-model-controls").textContent.includes("暂不可用")'));
  assert.equal(await f.evaluate('document.querySelector("[aria-label=采集需求]").value'),'目录失败后保留这份目标');
  for(let i=0;i<5&&!await f.evaluate('document.activeElement?.getAttribute("aria-label")==="推理强度"');i++)await press(f,['Tab',9]);
  assert(await f.evaluate('document.activeElement?.getAttribute("aria-label")==="推理强度"'));await press(f,['Home',36]);
  assert.equal(await f.evaluate('document.querySelector("[aria-label=推理强度]").getAttribute("aria-valuetext")'),'Low');
  await f.click('[aria-label="重置为模型默认推理强度"]');assert.equal(await f.evaluate('document.querySelector("[aria-label=推理强度]").getAttribute("aria-valuetext")'),'Medium');
  await f.click('[aria-label="选择模型与思考强度"]');const gate=f.hold(command=>command.type==='create_feed_collection');await f.click('.feed-new form button','发送');await gate.arrived;
  assert(await f.evaluate('document.querySelector(".feed-model-trigger").disabled'));gate.release();await f.poll(()=>f.evaluate('!!document.querySelector(".feed-collection")'));
});

test('a selected model temporarily absent from the catalog can be reloaded without changing current input',async t=>{
  const f=await modelFixture(t);
  await f.click('.feed-workspace button','新建采集');await f.fill('[aria-label="采集需求"]','保存模型目录恢复目标');await f.click('[aria-label="选择模型与思考强度"]');
  await f.poll(()=>f.evaluate('!!document.querySelector("[aria-label=推理强度]")'));await f.click('[aria-label="推理强度"]');await press(f,['End',35],['ArrowLeft',37]);
  await f.poll(()=>f.evaluate('document.querySelector("[aria-label=推理强度]").getAttribute("aria-valuetext")==="Max"'));const saved=f.catalog.data.shift();
  await f.click('.feed-new>button','返回信息流');await f.click('.feed-workspace button','新建采集');await f.click('[aria-label="选择模型与思考强度"]');
  await f.poll(()=>f.evaluate('document.querySelector(".feed-model-controls").textContent.includes("无法验证已保存的模型")'));
  assert(await f.evaluate('[...document.querySelectorAll(".feed-model-controls button")].some(button=>button.textContent.includes("重新读取模型"))'),'An unavailable saved model must have a retry action even when other models were loaded');
  f.catalog.data.unshift(saved);await f.click('.feed-model-controls button','重新读取模型');await f.poll(()=>f.evaluate('document.querySelector(".feed-model-choice").textContent==="First model"'));
  assert.equal(await f.evaluate('document.querySelector("[aria-label=推理强度]").getAttribute("aria-valuetext")'),'Max');
  assert.equal(await f.evaluate('document.querySelector("[aria-label=采集需求]").value'),'保存模型目录恢复目标');
});

test('new name directory and composer model selection persist and configure the real command boundary',async t=>{
  const f=await modelFixture(t),{clients,directory}=f;
  const select=async name=>{await f.click('[aria-label="选择模型"]');await f.click('[role="menuitemradio"]',name);};
  await f.click('.feed-workspace button','新建采集');await f.fill('[aria-label="采集名称"]','用户指定名称');await f.click('.feed-new button','选择目录');
  await f.poll(()=>f.evaluate(`document.querySelector('[aria-label="工作目录"]').value===${JSON.stringify(directory)}`));
  await f.fill('[aria-label="采集需求"]','关注公开动态');await f.click('[aria-label="选择模型与思考强度"]');
  await f.poll(()=>f.evaluate('!!document.querySelector("[aria-label=推理强度]")'));
  await f.click('[aria-label="推理强度"]');await press(f,['End',35],['ArrowLeft',37]);await select('Second model');
  assert.equal(await f.evaluate('document.querySelector(".feed-model-choice").textContent'),'Second model');
  assert.equal(await f.evaluate('document.querySelector("[aria-label=推理强度]").getAttribute("aria-valuetext")'),'Max');
  await f.click('[aria-label="选择模型与思考强度"]');
  await f.click('.feed-new>button','返回信息流');await f.click('.feed-workspace button','新建采集');
  assert.equal(await f.evaluate('document.querySelector("[aria-label=采集名称]").value'),'用户指定名称');assert.equal(await f.evaluate('document.querySelector("[aria-label=工作目录]").value'),directory);
  assert(await f.evaluate('document.querySelector(".feed-model-trigger").textContent.includes("Max")'));
  await f.click('.feed-new form button','发送');await f.poll(()=>f.evaluate('document.querySelector(".feed-collection h2")?.textContent==="用户指定名称"'));
  await f.poll(()=>clients[0]?.calls.some(call=>call.method==='turn/start'));
  const turn=clients[0].calls.find(call=>call.method==='turn/start').params;
  assert.equal(turn.model,'second-model');assert.equal(turn.effort,'max');assert.equal(clients[0].options.cwd,directory);
  const collection=(await f.engine.command({type:'feed_snapshot'})).feed.snapshot.collections[0];
  assert.equal((await f.engine.command({type:'get_feed_collection',collectionId:collection.id})).feed.collection.collection.directory,directory);
  await f.click('[aria-label="选择模型与思考强度"]');await f.poll(()=>f.evaluate('!!document.querySelector("[aria-label=推理强度]")'));await select('First model');await f.click('[aria-label="选择模型与思考强度"]');
  await f.fill('[aria-label="继续沟通目标"]','下一条使用第一模型');await f.click('.feed-send');
  const queued=await f.poll(async()=>(await f.engine.command({type:'list_feed_runs',collectionId:collection.id})).feed.runs.items.find(run=>run.inputSnapshot.text==='下一条使用第一模型'),400);
  assert.equal(queued.inputSnapshot.capabilities.model,'fixture-model');assert.equal(queued.inputSnapshot.capabilities.reasoningEffort,'max');
  assert.equal(turn.model,'second-model');
  for(const [width,height]of[[1460,850],[850,720]]){await f.rpc('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});await f.click('[aria-label="选择模型与思考强度"]');assert(await f.evaluate('(()=>{const e=document.querySelector(".feed-model-controls"),r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&e.contains(document.elementFromPoint(r.left+20,r.top+20))})()'));await f.click('[aria-label="选择模型与思考强度"]');}
  await f.rpc('Emulation.clearDeviceMetricsOverride');await f.screenshot('model-directory-detail.png');copyFileSync(join(f.fixture,'model-directory-detail.png'),join(projectDirectory(resolve('.'),'.runtime','evidence'),'model-directory-detail.png'));
});

test('collection model picker works during an active turn when unrelated plugin discovery is broken',async t=>{
  const f=await modelFixture(t,{failPlugins:true});
  const admission=(await f.engine.command({type:'create_feed_collection',name:'模型读取隔离',instruction:'',input:{text:'保持当前回合'},requestId:crypto.randomUUID()})).feed.admission;
  await f.poll(()=>f.clients[0]?.calls.some(call=>call.method==='turn/start'));
  await f.click('.sidebar-feed-item','模型读取隔离');
  await f.poll(()=>f.evaluate('document.querySelector(".feed-collection h2")?.textContent==="模型读取隔离"'));
  await f.click('[aria-label="选择模型与思考强度"]');
  await f.poll(()=>f.evaluate('!!document.querySelector("[aria-label=推理强度]")'));
  assert.equal(await f.evaluate('document.querySelector(".feed-model-controls").textContent.includes("invalid protocol")'),false);
  assert.equal(f.clients[0].calls.some(call=>call.method==='plugin/list'),false);
  await f.screenshot('collection-models-with-broken-plugin-discovery.png');
  const active=(await f.engine.command({type:'get_feed_collection',collectionId:admission.collectionId})).feed.collection.activeRun;
  assert.equal(active.status,'running');assert.equal(active.id,admission.runId);
});

test('choosing effort alone binds the displayed native default model before sending',async t=>{
  const f=await modelFixture(t);
  await f.click('.feed-workspace button','新建采集');await f.fill('[aria-label="采集需求"]','只选择思考强度');await f.click('[aria-label="选择模型与思考强度"]');
  await f.poll(()=>f.evaluate('!!document.querySelector("[aria-label=推理强度]")'));
  await f.click('[aria-label="推理强度"]');
  await press(f,['Home',36],['ArrowRight',39]);
  await f.click('[aria-label="选择模型与思考强度"]');await f.click('.feed-new form button','发送');
  await f.poll(()=>f.clients[0]?.calls.some(call=>call.method==='turn/start'),400);
  const turn=f.clients[0].calls.find(call=>call.method==='turn/start').params;assert.equal(turn.model,'fixture-model');assert.equal(turn.effort,'medium');
});
