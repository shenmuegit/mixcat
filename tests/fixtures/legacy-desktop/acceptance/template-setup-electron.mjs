import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WorkflowEngine } from '../src/core/engine.ts';
import { projectDirectory, insideProject } from '../src/core/paths.ts';
import { accountFixture } from './account-fixture.ts';
import { openRendererFixture } from './human-review-electron-fixture.mjs';

const root=resolve('.'), fixture=mkdtempSync(join(projectDirectory(root,'.runtime','implementation','template-capabilities-193'),'electron-'));
const path=name=>insideProject(fixture,join(fixture,name));
const cases=[
  ['content-creation',3,[],'content-creation'],
  ['research-analysis',4,['ecc','superpowers','planning-with-files'],'research-analysis'],
  ['bug-fix',3,['ecc','superpowers','planning-with-files','ponytail','gitnexus'],'bug-fix'],
  ['web-product',8,['ecc','superpowers','planning-with-files','ponytail','gitnexus'],'web-product'],
  ['content-creation',3,['ecc'],'mixed'],
  ['content-creation',3,['ecc'],'host-only'],
];
const navigationDirectory=projectDirectory(fixture,'navigate-away');
const directories=[...cases.map(([, , , directory])=>projectDirectory(fixture,directory)),navigationDirectory,projectDirectory(fixture,'legacy')];
process.env.MIXCAT_HOST_CODEX_HOME=projectDirectory(fixture,'host');
const skillNames={ecc:['research-ops','deep-research','article-writing','content-engine','coding-standards','verification-loop','product-lens','product-capability','frontend-patterns','backend-patterns','e2e-testing','architecture-decision-records'],superpowers:['systematic-debugging'],'planning-with-files':['planning-with-files'],ponytail:['ponytail'],gitnexus:['gitnexus-exploring','gitnexus-debugging','gitnexus-impact-analysis']};
const skillFailure='技能下载暂不可用。\n'+'模板准备没有收到技能下载完成回执，请稍后重试。\n'.repeat(10);
const catalogFailure = ['Fixture catalog read failed', ...Array.from({length: 40}, (_, index) =>
  `第 ${index + 1} 项能力目录读取尚未确认，请检查当前项目的能力来源。`)].join('\n');
const installations=new Map(),calls=[];let failPony=true, failImpeccable=true, failNextRead=false, releaseResearch, releaseNavigation;
const researchGate=new Promise(done=>releaseResearch=done);
const navigationGate=new Promise(done=>releaseNavigation=done);
const options={workbenchRoot:fixture,executable:'fixture',accountFactory:accountFixture().factory,async installTemplateSkill(cwd,overwrite){
  calls.push({cwd,method:'skill/install',overwrite});
  if(cwd.endsWith('web-product')&&failImpeccable)throw Error(skillFailure);
  const folder=projectDirectory(cwd,'.agents','skills','impeccable');writeFileSync(join(folder,'SKILL.md'),'---\nname: impeccable\n---\nFixture skill');installations.get(cwd).set('impeccable','2.0.0');
},nativeFactory({cwd}){
  const available=cwd.endsWith('content-creation')?['ecc','superpowers','planning-with-files']:cwd.endsWith('mixed')?['superpowers','planning-with-files']:[];
  const installed=installations.get(cwd)??new Map(available.map(id=>[id,'1.0.0']));installations.set(cwd,installed);
  return{async connect(){},async close(){},async rpc(method,params){calls.push({cwd,method,params});
    if(method==='model/list')return{data:[{model:'fixture-model',displayName:'Fixture model',isDefault:true}],nextCursor:null};
    if(method==='plugin/installed')return{marketplaces:[{plugins:[...installed].filter(([id])=>id!=='impeccable').map(([id,version])=>({id:`${id}@${id}`,name:id,installed:true,enabled:true,version}))}],marketplaceLoadErrors:[]};
    if(method==='skills/list'){
      if(cwd===navigationDirectory)await navigationGate;
      return{data:[{skills:[...installed.keys()].flatMap(id=>id==='impeccable'?[{name:id,path:join(cwd,'.agents','skills',id,'SKILL.md'),enabled:true}]:skillNames[id].map(name=>({name:`${id}:${name}`,path:join(cwd,'.mixcat','native-skills',id,name,'SKILL.md'),enabled:true}))),errors:[]}]};
    }
    if(method==='hooks/list')return{data:[{hooks:[],errors:[]}]};if(method==='mcpServerStatus/list')return{data:[],nextCursor:null};
    if(method==='marketplace/add'){const id=params.source.includes('superpowers')?'superpowers':params.source.includes('ECC')?'ecc':params.source.split('/').at(-1).toLowerCase();return{marketplaceName:id,installedRoot:projectDirectory(cwd,'.mixcat','codex','markets',id),alreadyAdded:false};}
    if(method==='plugin/list')return{marketplaces:Object.keys(skillNames).map(id=>({name:id,path:join(cwd,'.mixcat','codex','markets',id,'.claude-plugin','marketplace.json'),plugins:[{name:id,id:`${id}@${id}`}]}))};
    if(method==='plugin/install'){if(cwd.endsWith('research-analysis')&&params.pluginName==='ecc')await researchGate;if(cwd.endsWith('bug-fix')&&params.pluginName==='ponytail'&&failPony)throw Error('Fixture network failure');installed.set(params.pluginName,'2.0.0');return{appsNeedingAuth:[],authPolicy:'ON_INSTALL'};}
    if(method==='account/read')return{account:{email:'fixture'}};if(method==='windowsSandbox/readiness')return{status:'configured'};
    assert(!['thread/start','thread/resume','turn/start'].includes(method),'Setup cannot launch model work');return{};
  }};
}};
const engine=new WorkflowEngine(options);await engine.init();await engine.command({type:'create_project',root:directories.at(-1),name:'Legacy project'});
const bridge=createServer((request,response)=>{let body='';request.on('data',data=>body+=data);request.on('end',()=>void(async()=>{try{const envelope=JSON.parse(body);if(failNextRead&&envelope.command.type==='template_setup'&&envelope.command.phase==='inspect'){failNextRead=false;throw Error(catalogFailure);}response.setHeader('Content-Type','application/json');response.end(JSON.stringify(await engine.command(envelope.command,envelope.id)))}catch(error){response.statusCode=500;response.end(JSON.stringify({error:String(error)}))}})())});
bridge.listen(0,'127.0.0.1');await once(bridge,'listening');const url=`http://127.0.0.1:${bridge.address().port}`;
writeFileSync(path('preload.cjs'),`const{contextBridge,ipcRenderer}=require('electron');const listeners=[];contextBridge.exposeInMainWorld('mixcat',{command:e=>ipcRenderer.invoke('command',e),subscribe:f=>{listeners.push(f);return()=>listeners.splice(listeners.indexOf(f),1)},chooseDirectory:()=>ipcRenderer.invoke('choose-directory'),chooseAttachments:async()=>[],setUnsaved:async()=>{},panel:async()=>({panels:[],activePanelId:null}),subscribePanels:()=>()=>{}});contextBridge.exposeInMainWorld('fixture',{push:update=>listeners.forEach(f=>f(update))});`);
writeFileSync(path('main.cjs'),`const{app,BrowserWindow,ipcMain}=require('electron');const{join}=require('node:path');for(const name of ['userData','sessionData','logs','crashDumps','temp'])app.setPath(name,join(${JSON.stringify(fixture)},name));app.commandLine.appendSwitch('disk-cache-dir',join(${JSON.stringify(fixture)},'cache'));let choice=0;ipcMain.handle('choose-directory',()=>${JSON.stringify(directories)}[choice++]);ipcMain.handle('command',async(_,body)=>{const response=await fetch(${JSON.stringify(url)},{method:'POST',body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw Error(result.error);return result});app.whenReady().then(()=>{const win=new BrowserWindow({width:1600,height:1100,show:false,webPreferences:{preload:${JSON.stringify(path('preload.cjs'))},backgroundThrottling:false}});win.webContents.once('did-finish-load',()=>win.showInactive());win.loadFile(${JSON.stringify(join(root,'dist/client/renderer/index.html'))})});app.on('window-all-closed',()=>app.quit());`);
let driver;const unsubscribe=engine.subscribe(update=>{if(driver)void driver.evaluate(`window.fixture.push(${JSON.stringify(update)})`).catch(()=>{})});
try{
  driver=await openRendererFixture(root,fixture);const{evaluate,poll,click,fill,pressKey:key,screenshot,rpc}=driver;console.log(JSON.stringify({fixture}));
  const openProjectMenu=async()=>{
    await evaluate("document.querySelector('#sidebar-project-list button.active').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:20,clientY:window.innerHeight-6}))");
    await poll(()=>evaluate("document.querySelector('[role=menu][aria-label=项目操作]')?.getBoundingClientRect().bottom <= innerHeight - 1"));
  };
  const prepareFromMenu=async()=>{
    await openProjectMenu();
    await click('[role="menuitem"]','准备模板能力');
    await poll(()=>evaluate('!!document.querySelector(\'select[aria-label="ECC 已有能力处理"]\')'));
  };
  const measurePreparation = () => evaluate(`(async () => {
    const dialog = document.querySelector('.template-setup-dialog[open]');
    await Promise.all(dialog.getAnimations().map(animation => animation.finished.catch(() => {})));
    const heading = dialog.querySelector('.modal-heading').getBoundingClientRect();
    const body = dialog.querySelector('.template-setup');
    const bodyBounds = body.getBoundingClientRect();
    const footer = dialog.querySelector('.modal-actions').getBoundingClientRect();
    const bounds = dialog.getBoundingClientRect();
    const buttons = [...dialog.querySelectorAll('.dialog-close, .modal-actions button')].map(button => {
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return { label: button.getAttribute('aria-label') ?? button.textContent, top: rect.top, bottom: rect.bottom,
        visible: rect.top >= bounds.top && rect.bottom <= bounds.bottom && !!hit && button.contains(hit) };
    });
    return { headingTop: heading.top, footerTop: footer.top, dialogBottom: bounds.bottom, dialogScroll: dialog.scrollTop, buttons,
      contentScroll: body.scrollTop, bodyPoint: { x: bodyBounds.left + 32, y: bodyBounds.top + 32 },
      animation: getComputedStyle(dialog).animationDuration };
  })()`);
  const assertPreparationActions = (layout, labels) => {
    assert.deepEqual(layout.buttons.map(button=>button.label), ['关闭弹窗', ...labels]);
    assert(layout.buttons.every(button=>button.visible), JSON.stringify(layout));
  };
  const assertPreparationScroll = async (labels, evidence) => {
    await evaluate("document.querySelector('.template-setup').scrollTop=0");
    const before = await measurePreparation();
    await screenshot(evidence);
    assertPreparationActions(before, labels);
    await rpc('Input.dispatchMouseEvent', { type: 'mouseWheel', ...before.bodyPoint, deltaY: 420, deltaX: 0 });
    const after = await poll(async () => {
      const layout = await measurePreparation();
      return layout.contentScroll > before.contentScroll && layout;
    });
    assertPreparationActions(after, labels);
    assert.deepEqual([after.headingTop, after.footerTop, after.dialogScroll],
      [before.headingTop, before.footerTop, 0], 'only the preparation body scrolls');
    return before;
  };
  await click('nav[aria-label="工作空间"] button[aria-label="项目"]');await poll(()=>evaluate("document.querySelectorAll('.project-card').length===1"));
  assert.equal(calls.filter(call=>call.method==='plugin/install').length,0,'Startup and ordinary projects do not install capabilities');
  for(const[template,count,expected,directory]of cases){
    const cwd=join(fixture,directory), hostOnly=directory==='host-only';
    const allExisting=directory==='content-creation'||hostOnly;
    if(hostOnly) for(const name of ['ecc','superpowers','planning-with-files']){
      const manifest=projectDirectory(process.env.MIXCAT_HOST_CODEX_HOME,'plugins','cache','official',name,'1.0.0','.codex-plugin');
      writeFileSync(join(manifest,'plugin.json'),JSON.stringify({name,version:'1.0.0'}));
    }
    await click('button','新建项目');await fill('dialog input',`Setup ${directory}`);await click('dialog button','浏览');
    await click('label:has(input[name=template][value=' + JSON.stringify(template) + '])');await click('dialog .primary');
    if(allExisting){
      const desiredStatus=hostOnly?'complete':'ready';
      await poll(async()=>{
        const selected=engine.snapshot().selected;
        return selected?.project.root===cwd && (selected.templateSetup?.status===desiredStatus || await evaluate('!!document.querySelector(\'select[aria-label="ECC 已有能力处理"]\')'));
      });
      assert.equal(engine.snapshot().selected?.templateSetup?.status,desiredStatus,'a project with all capabilities found opens without a preparation choice');
      await poll(()=>evaluate(`!document.querySelector('dialog')&&document.querySelectorAll('.conversation-node').length===${count}`));
      assert.equal(calls.filter(call=>call.cwd===cwd&&(/^(marketplace\/add|plugin\/install|skill\/install)$/.test(call.method))).length,0,'Automatic reuse never installs or adds a marketplace');
      const editor=engine.snapshot().selected.nodes.find(node=>node.name==='策划编辑');
      assert(editor,'the new content project has its editor node');
      assert.equal((editor.plugins??[]).some(plugin=>plugin.id==='ecc@ecc'),!hostOnly,'the editor uses an ECC plugin only when the project can discover it');
      assert.equal((editor.skills??[]).some(skill=>skill.name==='ecc:content-engine'&&skill.path===join(cwd,'.mixcat','native-skills','ecc','content-engine','SKILL.md')),!hostOnly,'the editor uses the skill discovered in its project');
      assert.equal(await evaluate('!!document.querySelector(".template-setup-banner")'),false,'skipped host-only capabilities do not show an unfinished banner');
      await screenshot(`setup-existing-${directory}.png`);
      if(!hostOnly){
        await openProjectMenu();
        assert(await evaluate('[...document.querySelectorAll("[role=menuitem]")].some(item=>item.textContent==="准备模板能力")'),'a ready project can also prepare skipped installations later');
        await evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
        await click('nav[aria-label="工作空间"] button[aria-label="项目"]');continue;
      }
      await prepareFromMenu();
      await click('dialog button','准备所选能力');
      await poll(()=>evaluate('document.querySelector(".template-setup-results")?.textContent.includes("模板准备已完成")'));
      assert.equal(await evaluate('[...document.querySelectorAll("dialog button")].some(button=>button.textContent.includes("重试未完成项"))'),false,'skipping each choice does not offer retry');
      assert(engine.snapshot().selected?.templateSetup?.items.every(item=>item.state==='skipped'));
      assert.equal(await evaluate('document.querySelector("[role=progressbar]").getAttribute("aria-valuetext")'),'已处理 3/3');
      await click('dialog button','收起步骤');
      assert.equal(await evaluate('document.querySelector(".progress-steps-body").hidden'),true);
      assert.equal(await evaluate('document.querySelector("[role=progressbar]").getAttribute("aria-valuenow")'),'3');
      await click('dialog button','展开步骤');
      assert.equal(await evaluate('document.querySelector(".progress-steps-body").hidden'),false);
      await screenshot('skipped-preparation-complete.png');
      await click('dialog button','进入项目');
      await prepareFromMenu();
    }
    await poll(()=>evaluate('!!document.querySelector(\'dialog[aria-label="准备模板能力"]\')'));
    if(hostOnly){
      await poll(()=>evaluate('!!document.querySelector(\'select[aria-label="ECC 已有能力处理"]\')'));assert.equal(calls.filter(call=>call.cwd===cwd&&call.method==='plugin/install').length,0);
      assert.equal(await evaluate('document.querySelector(\'select[aria-label="ECC 已有能力处理"]\').value'),'skip');await screenshot('existing-default-skip.png');
      await evaluate('(()=>{const e=document.querySelector(\'select[aria-label="ECC 已有能力处理"]\');e.value="overwrite";e.dispatchEvent(new Event("change",{bubbles:true}))})()');await click('dialog button','准备所选能力');
    }
    if(directory==='mixed'){
      await poll(()=>evaluate('!!document.querySelector(\'select[aria-label="Superpowers 已有能力处理"]\')'));
      assert.equal(await evaluate('document.querySelector(\'select[aria-label="Superpowers 已有能力处理"]\').value'),'skip');
      assert.equal(calls.filter(call=>call.cwd===cwd&&call.method==='plugin/install').length,0);
      await click('dialog button','准备所选能力');
    }
    const runsInBackground = template==='research-analysis';
    if (runsInBackground) {
      await poll(()=>evaluate('!!document.querySelector(\'.template-setup-item[data-state="installing"]\')'));
      await screenshot('native-install-progress.png');
      await click('.template-setup-dialog .modal-actions button', '后台继续');
      await poll(()=>evaluate("!document.querySelector('.template-setup-dialog[open]')"));
      assert(engine.snapshot().selected?.templateSetup?.items.some(item=>item.state==='installing'));
      releaseResearch();
      await poll(()=>engine.snapshot().selected?.templateSetup?.status==='ready',500);
    } else await poll(()=>evaluate('!!document.querySelector(".template-setup-results")'),500);
    if(template==='bug-fix'){
      assert(await evaluate('document.querySelector(\'dialog[aria-label="准备模板能力"]\').textContent.includes("Fixture network failure")'));
      assert.equal(await evaluate('document.querySelector("[role=progressbar]").getAttribute("aria-valuetext")'),'已处理 4/5');
      assert.equal(await evaluate('document.querySelector(".template-satisfied").open'),false);
      await click('.template-satisfied > summary');
      await poll(()=>evaluate('document.querySelector(".template-satisfied").open && document.querySelector(".template-setup-item[data-state=failed]").getClientRects().length > 0'));
      const rows = await evaluate(`[...document.querySelectorAll('.template-step-summary')].filter(row => row.getClientRects().length)
        .map(row => row.getBoundingClientRect().height)`);
      assert.deepEqual(rows, [40, 40, 40, 40, 40], 'prepared, failed and other capability summaries share a stable line height');
      await screenshot('template-step-rows.png');
      await click('.template-satisfied > summary');
      assert.equal(await evaluate('document.querySelector(".template-satisfied").open'),false);
      await screenshot('partial-install-retry.png');
      await click('dialog button','进入项目');
      await click('.template-setup-banner button','继续准备模板能力');
      await poll(()=>evaluate('document.querySelector(".progress-step-retry")?.getAttribute("aria-label").startsWith("重试")'));
      assert.equal(await evaluate('document.querySelector("[role=progressbar]").getAttribute("aria-valuetext")'),'已处理 4/5');
      assert(await evaluate('document.querySelector(".template-setup-item[data-state=failed]").textContent.includes("Fixture network failure")'));
      assert.equal(calls.filter(call=>call.cwd===cwd&&call.method==='plugin/install'&&call.params.pluginName==='ponytail').length,1);
      failNextRead=true;
      await click('.progress-step-retry');
      await poll(()=>evaluate('document.querySelector("dialog [role=alert]")?.textContent.includes("Fixture catalog read failed")'));
      assert(await evaluate(`(() => {
        const body = document.querySelector('.template-setup'), alert = body.querySelector('[role=alert]');
        return !!alert && alert.textContent.includes('第 40 项能力目录')
          && alert.scrollHeight <= alert.clientHeight + 1 && body.scrollHeight > body.clientHeight;
      })()`), 'a long check failure scrolls with preparation content');
      await assertPreparationScroll(['重新检查', '暂不准备'], '015-template-check-failed.png');
      assert.equal(await evaluate('document.querySelector("[role=progressbar]").getAttribute("aria-valuetext")'),'已处理 4/5');
      failPony=false;
      await click('dialog button','重新检查');
      await poll(()=>evaluate('document.querySelector(".template-setup-results")?.textContent.includes("能力已就绪")'),500);
      assert.equal(await evaluate('document.querySelector("[role=progressbar]").getAttribute("aria-valuetext")'),'已处理 5/5');
    }
    if(template==='web-product'){
      await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
      const originalWidth=await evaluate('innerWidth');
      await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
      await poll(()=>evaluate('innerWidth===1100'));
      const group='.template-satisfied', summary=`${group} > summary`;
      const errorDetails='.template-setup-item[data-state=failed] details.inline-warning';
      await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
      await poll(()=>evaluate(`document.querySelector('${summary}')?.textContent.includes('已满足（5）')`));
      const trigger=await evaluate(`(() => {const s=document.querySelector('${summary}');return {height:s.offsetHeight,
        arrow:getComputedStyle(s.querySelector('svg')).transitionDuration,
        content:getComputedStyle(s.parentElement,'::details-content').transitionDuration};})()`);
      assert(trigger.height>=36&&trigger.arrow==='0.15s'&&trigger.content.split(', ').every(duration=>duration==='0.15s'),JSON.stringify(trigger));
      await evaluate(`document.querySelector('${errorDetails} summary').focus()`);
      await key('Enter','Enter',13);
      assert(await evaluate(`(() => {
        const details=document.querySelector('${errorDetails}');
        return details.open && details.querySelector('pre').textContent.startsWith('技能下载暂不可用');
      })()`));
      await rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
      await poll(()=>evaluate('innerWidth===880&&innerHeight===576&&devicePixelRatio===1.25'));
      const beforeScroll = await assertPreparationScroll(['进入项目'], '015-template-preparation-narrow.png');
      console.log('015 narrow template preparation', JSON.stringify(beforeScroll));
      assert.equal(beforeScroll.animation, '0.16s');
      await evaluate(`document.querySelector('${summary}').focus()`);
      await key('Tab','Tab',9);
      assert(await evaluate("document.activeElement.matches('.template-setup-dialog .modal-actions button')"));
      await rpc('Emulation.setDeviceMetricsOverride', { width: 1100, height: 720, deviceScaleFactor: 1.25, mobile: false });
      await poll(()=>evaluate('innerWidth===1100'));
      await evaluate(`document.querySelector('${errorDetails} summary').focus()`);
      await key('Enter','Enter',13);
      await poll(()=>evaluate(`!document.querySelector('${errorDetails}').open`));
      await key('Tab','Tab',9);
      assert(await evaluate("document.activeElement.matches('.progress-step-retry')"));
      await key('Tab','Tab',9);
      assert(await evaluate(`document.activeElement.matches('${summary}')`));
      await key('Enter','Enter',13);
      await poll(()=>evaluate(`document.querySelector('${group}').open`));
      await evaluate(`Promise.all(document.querySelector('${group}').getAnimations({subtree:true}).map(effect=>effect.finished.catch(()=>{})))`);
      await key('Tab','Tab',9);
      assert(await evaluate(`document.activeElement.matches('${group} li details > summary')`));
      const originalItem=await evaluate("document.activeElement.closest('li').querySelector('.progress-step-heading strong').textContent");
      await key('Enter','Enter',13);
      await poll(()=>evaluate('document.activeElement.parentElement.open'));
      await key('Tab','Tab',9,8);
      assert(await evaluate(`document.activeElement.matches('${summary}')`));
      await key(' ','Space',32);
      await poll(()=>evaluate(`!document.querySelector('${group}').open`));
      await evaluate(`Promise.all(document.querySelector('${group}').getAnimations({subtree:true}).map(effect=>effect.finished.catch(()=>{})))`);
      assert(await evaluate(`(() => {
        const viewport=document.querySelector('.template-setup').getBoundingClientRect(), retry=document.querySelector('.progress-step-retry').getBoundingClientRect();
        const error=document.querySelector('${errorDetails} summary').getBoundingClientRect();
        const button=document.querySelector('${summary}').getBoundingClientRect();
        return document.activeElement.matches('${summary}')&&retry.top>=viewport.top&&retry.bottom<=viewport.bottom
          && error.top>=viewport.top&&error.bottom<=viewport.bottom
          && button.top>=viewport.top&&button.bottom<=viewport.bottom;
      })()`));
      await screenshot('020-template-collapsed-with-retry.png');
      await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      assert.equal(await evaluate(`getComputedStyle(document.querySelector('${group}'),'::details-content').transitionDuration`),'0s');
      assert.equal(await evaluate("getComputedStyle(document.querySelector('.template-setup-dialog')).animationName"), 'none');
      await key('Enter','Enter',13);
      await key('Tab','Tab',9);
      assert(await evaluate(`document.activeElement.matches('${group} li details > summary') && document.activeElement.parentElement.open`));
      assert.equal(await evaluate("document.activeElement.closest('li').querySelector('.progress-step-heading strong').textContent"),originalItem);
      await screenshot('020-template-reopened.png');
      failImpeccable=false;
      await key('Tab','Tab',9,8);
      assert(await evaluate(`document.activeElement.matches('${summary}')`));
      await key(' ','Space',32);
      await key('Tab','Tab',9,8);
      assert(await evaluate("document.activeElement.matches('.progress-step-retry')"));
      await key('Enter','Enter',13);
      await poll(()=>evaluate('document.querySelector(".template-setup-results")?.textContent.includes("能力已就绪")'),500);
      assert.equal(calls.filter(call=>call.cwd===cwd&&call.method==='plugin/install').length,expected.length);
      await rpc('Emulation.clearDeviceMetricsOverride');
      await poll(()=>evaluate(`innerWidth===${originalWidth} && !document.querySelector('.app-shell-compact')`));
      await rpc('Emulation.setEmulatedMedia', { features: [] });
      await rpc('Emulation.setFocusEmulationEnabled', { enabled: false });
    }
    const installs=calls.filter(call=>call.cwd===cwd&&call.method==='plugin/install').map(call=>call.params.pluginName);
    assert.deepEqual([...new Set(installs)],expected);if(template==='bug-fix')assert.equal(installs.filter(id=>id==='ecc').length,1);
    if(template==='web-product')assert.equal(calls.filter(call=>call.cwd===cwd&&call.method==='skill/install').length,2);
    await screenshot(`setup-${directory}.png`);
    if (template==='web-product') {
      await key('Escape','Escape',27);
      await poll(()=>evaluate("!document.querySelector('.template-setup-dialog[open]')"));
    } else if (!runsInBackground) await click('dialog button','进入项目');
    await poll(()=>evaluate(`document.querySelectorAll('.conversation-node').length===${count}`));
    assert.equal(await evaluate('!!document.querySelector(".error-banner")'),false);await click('nav[aria-label="工作空间"] button[aria-label="项目"]');
  }
  await click('button','新建项目');await fill('dialog input','Abandoned check');await click('dialog button','浏览');
  await click('label:has(input[name=template][value=content-creation])');
  await click('dialog .primary');
  await poll(()=>calls.some(call=>call.cwd===navigationDirectory&&call.method==='skills/list'));
  await click('#sidebar-project-list button','Setup host-only');
  await poll(()=>evaluate("document.querySelector('#sidebar-project-list button.active')?.textContent.includes('Setup host-only')"));
  assert.equal(await evaluate('!!document.querySelector(".template-setup-banner")'),false,'A completed project has no unfinished notice during another project check');
  releaseNavigation();
  assert.equal(await evaluate('!!document.querySelector(\'dialog[aria-label="准备模板能力"]\')'),false,'The abandoned check does not open a preparation modal over another project');
  await click('#sidebar-project-list button','Abandoned check');
  await poll(()=>evaluate("document.querySelector('#sidebar-project-list button.active')?.textContent.includes('Abandoned check')&&!!document.querySelector('.template-setup-banner')"));
  await click('nav[aria-label="工作空间"] button[aria-label="项目"]');
  const before=calls.filter(call=>call.method==='plugin/install').length;await click('button','新建项目');await fill('dialog input','Restore existing');await click('dialog button','浏览');await click('dialog .primary');await poll(()=>evaluate('document.querySelectorAll(".conversation-node").length===3'));
  assert.equal(await evaluate('!!document.querySelector(\'dialog[aria-label="准备模板能力"]\')'),false);assert.equal(calls.filter(call=>call.method==='plugin/install').length,before);
  console.log(JSON.stringify({passed:true,fixture,directExistingReuse:true,skippedItemsComplete:true,optionalPreparationMenu:true,selectedTemplateOnly:true,existingOverwriteOrSkip:true,defaultSkip:true,partialRetry:true,backgroundContinuation:true,noStartupOrRestoreInstall:true,noModelWork:true}));
}catch(error){await driver?.screenshot('failure.png');throw error}
finally{releaseResearch();releaseNavigation();unsubscribe();await driver?.close();await new Promise(done=>bridge.close(done));await engine.close();}
