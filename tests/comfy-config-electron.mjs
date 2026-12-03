import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WorkflowEngine } from '../src/core/engine.ts';
import { projectDirectory } from '../src/core/paths.ts';
import { editorText, openRendererFixture } from './human-review-electron-fixture.mjs';

const root = resolve('.'), fixture = mkdtempSync(join(projectDirectory(root, '.runtime', 'comfy-config-proof'), 'render-'));
process.env.MIXCAT_HOST_CODEX_HOME = projectDirectory(fixture, 'host');
const engine = new WorkflowEngine({ workbenchRoot: fixture, executable: 'unused', nativeFactory() { assert.fail('Configuration does not start native tasks'); } });
await engine.init();
const ordinary = (await engine.command({ type: 'create_project', root: projectDirectory(fixture, 'ordinary'), name: 'Ordinary config' })).snapshot.selected.project;
const comfy = (await engine.command({ type: 'create_project', root: projectDirectory(fixture, 'comfy'), name: 'Comfy config', template: 'comfyui' })).snapshot.selected.project;
const node = (await engine.command({ type: 'snapshot', projectId: comfy.id })).snapshot.selected.nodes[0];
await engine.command({ type: 'save_node', projectId: comfy.id, node: { ...node, model: 'fixture-model' } });
let profile = { id: 'studio', name: '图像工作室', protocol: 'minimax-cn', baseUrl: 'https://api.example.test/v1', models: { image: 'studio-image' }, videoApi: 'v2', revision: 1, credentialRevision: 1, configured: true };
const providerOps = [];
let rejectSave = true;
let releaseProviderSave;
const providerSaveGate = new Promise(resolve => { releaseProviderSave = resolve; });
async function providerReply(request) {
  const { projectId, op } = request;
  providerOps.push({ projectId, op });
  assert.equal(projectId, comfy.id);
  if (op === 'list') return [profile];
  assert.equal(op, 'save');
  assert.equal(request.expectedRevision, profile.revision);
  if (rejectSave) {
    rejectSave = false;
    throw Error('连接保存失败，请重试。');
  }
  await providerSaveGate;
  profile = { ...profile, name: request.input.name, revision: profile.revision + 1 };
  return [profile];
}
const bridge = createServer((req, res) => {
  let raw = ''; req.on('data', chunk => { raw += chunk; }); req.on('end', () => { void (async () => {
    try {
      const { command, provider } = JSON.parse(raw);
      if (provider) { res.end(JSON.stringify(await providerReply(provider))); return; }
      const reply = command.type === 'catalog'
        ? { ...(await engine.command({ type: 'snapshot' })), catalog: { models: [{ id: 'fixture-model', name: 'Fixture model' }], skills: [], plugins: [], errors: [] } }
        : await engine.command(command);
      res.end(JSON.stringify(reply));
    }
    catch (error) { res.statusCode = 500; res.end(JSON.stringify({ error: error.message })); }
  })(); });
});
bridge.listen(0, '127.0.0.1'); await once(bridge, 'listening');
const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`, preload = join(fixture, 'preload.cjs');
writeFileSync(preload, `const{contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('mixcat',{command:e=>ipcRenderer.invoke('command',e),subscribe:()=>()=>{},comfyProviders:provider=>ipcRenderer.invoke('command',{provider}),chooseDirectory:async()=>null,chooseAttachments:async()=>[],setUnsaved:async()=>{},panel:async()=>({panels:[],activePanelId:null}),subscribePanels:()=>()=>{}});`);
writeFileSync(join(fixture, 'main.cjs'), `const{app,BrowserWindow,ipcMain}=require('electron');const{join}=require('node:path');for(const name of ['userData','sessionData','logs','crashDumps','temp'])app.setPath(name,join(${JSON.stringify(fixture)},name));app.commandLine.appendSwitch('disk-cache-dir',join(${JSON.stringify(fixture)},'cache'));ipcMain.handle('command',async(_,body)=>{const response=await fetch(${JSON.stringify(bridgeUrl)},{method:'POST',body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw Error(result.error);return result;});app.on('window-all-closed',()=>app.quit());app.whenReady().then(()=>{const win=new BrowserWindow({width:1550,height:1050,show:false,webPreferences:{preload:${JSON.stringify(preload)},contextIsolation:true,nodeIntegration:false,offscreen:true,backgroundThrottling:false}});win.loadFile(${JSON.stringify(join(root,'dist/client/renderer/index.html'))});});`);
let browser;
try {
  browser = await openRendererFixture(root, fixture);
  const { click, evaluate, fill, poll, pressKey, rpc, screenshot } = browser;
  await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await poll(() => evaluate("!!document.querySelector('.workspace-sidebar')"));
  await click('nav[aria-label=工作空间] button', '项目'); await click('.sidebar-project-list button', 'Ordinary config'); await click('#tab-config');
  assert.equal(await evaluate("!!document.querySelector('input[aria-label=get_comfy_workflow]')"), false);
  const oldKey = `mixcat:comfy-drafts:${comfy.id}`;
  const oldValue = JSON.stringify({ [node.id]: { text: 'Legacy input that remains on disk', attachments: [] } });
  await evaluate(`localStorage.setItem(${JSON.stringify(oldKey)},${JSON.stringify(oldValue)})`);
  await click('.sidebar-project-list button', 'Comfy config');
  const composer = '[aria-label="节点消息"]';
  await poll(() => evaluate(`!!document.querySelector(${JSON.stringify(composer)})`));
  await click('.comfy-workspace button[aria-expanded]', '收起助手');
  await poll(() => evaluate(`document.querySelector('[aria-label="ComfyUI 助手"]')?.hidden === true`));
  await click('.comfy-workspace button[aria-expanded]', '打开助手');
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(composer)})?.getClientRects().length > 0`));
  assert.equal(await evaluate(editorText(composer)), '');
  await fill(composer, '等待继续的节点输入');
  await poll(async () => (await evaluate(editorText(composer))) === '等待继续的节点输入');
  assert.equal(await evaluate(`localStorage.getItem(${JSON.stringify(oldKey)})`), oldValue);
  const assistantToggle = '.comfy-workspace .project-controls button[aria-expanded]';
  await evaluate("document.querySelector('.comfy-workspace [aria-label=收起节点详情]').focus()");
  await pressKey('Enter', 'Enter', 13);
  await poll(() => evaluate(`document.querySelector('[aria-label="ComfyUI 助手"]').hidden`));
  assert.equal(await evaluate('document.activeElement.textContent.trim()'), '打开助手');
  assert(await evaluate(`document.activeElement.matches(${JSON.stringify(assistantToggle)})`));
  await pressKey('Enter', 'Enter', 13);
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(composer)})?.getClientRects().length > 0`));
  assert.equal(await evaluate(editorText(composer)), '等待继续的节点输入');

  await rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
  await poll(() => evaluate('innerWidth === 880'));
  await click('.icon-rail [aria-label="设置"]');
  await evaluate("document.querySelector('.theme-picker input:checked').focus()");
  await pressKey('ArrowRight', 'ArrowRight', 39);
  await poll(() => evaluate("document.documentElement.dataset.theme === 'dark'"));
  await click('.settings-navigation button', 'Codex 账号');
  assert(await evaluate("!document.querySelector('.account-settings').hidden && !!document.querySelector('.account-access-login')"));
  await screenshot('081-account-compact.png');
  await click('.settings-navigation button', '外观');
  await pressKey('Tab', 'Tab', 9);
  assert(await evaluate("document.querySelector('.theme-picker input:checked').value === 'dark'"));
  assert.equal(providerOps.length, 0);
  await click('.icon-rail [aria-label="项目"]');
  assert.equal(await evaluate(editorText(composer)), '等待继续的节点输入');

  const opener = '.comfy-workspace .project-controls button[aria-haspopup=dialog]';
  const dialog = 'dialog[aria-label="供应商连接"][open]';
  const field = `${dialog} input[aria-label=连接名称]`;
  const opened = () => poll(() => evaluate(`document.querySelector(${JSON.stringify(field)})?.disabled === false`));
  await click('.comfy-workspace .project-controls button', '供应商');
  await opened();
  const dimensions = await evaluate(`(() => {
    const dialog = document.querySelector(${JSON.stringify(dialog)});
    const fields = [...dialog.querySelectorAll('input:not([type=checkbox]), select')];
    return { heading: getComputedStyle(dialog.querySelector('h2')).fontSize, motion: getComputedStyle(dialog).animationDuration,
      controls: [...new Set(fields.map(field => Number(field.getBoundingClientRect().height.toFixed(2))))], outerOverflow: dialog.scrollHeight > dialog.clientHeight };
  })()`);
  await evaluate(`Promise.all(document.querySelector(${JSON.stringify(dialog)}).getAnimations().map(animation=>animation.finished.catch(()=>{})))`);
  await screenshot('081-provider-open.png');
  assert.deepEqual(dimensions, { heading: '18px', motion: '0.16s', controls: [32], outerOverflow: false });

  const savedProfile = `${dialog} select[aria-label=连接]`;
  await evaluate(`document.querySelector(${JSON.stringify(savedProfile)}).focus()`);
  await pressKey('End', 'End', 35);
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(field)}).value === '图像工作室'`));
  await fill(field, '工作室图像接口');
  await click(`${dialog} button[type=submit]`);
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(`${dialog} [role=alert]`)})?.textContent.includes('请重试')`));
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(`${dialog} [role=alert]`)}).textContent`), '连接保存失败，请重试。');
  const footer = await evaluate(`(() => {
    const dialog = document.querySelector(${JSON.stringify(dialog)}), fields = dialog.querySelector('.provider-connection-fields');
    const header = dialog.querySelector('.modal-heading'), submit = dialog.querySelector('button[type=submit]');
    const measure = () => ({ header:header.getBoundingClientRect().top, submit:submit.getBoundingClientRect().top });
    const start = measure(); fields.scrollTop = fields.scrollHeight;
    return { scroll:fields.scrollTop>0, still:JSON.stringify(measure())===JSON.stringify(start),
      height: Number(submit.getBoundingClientRect().height.toFixed(2)), within:submit.getBoundingClientRect().bottom<=dialog.getBoundingClientRect().bottom,
      alertVisible:dialog.querySelector('[role=alert]').getBoundingClientRect().top>=fields.getBoundingClientRect().bottom };
  })()`);
  assert.deepEqual(footer, { scroll: true, still: true, height: 32, within: true, alertVisible: true });
  await screenshot('081-provider-retry.png');
  await click(`${dialog} button[type=submit]`);
  await poll(() => providerOps.filter(request => request.op === 'save').length === 2);
  const saveStatus = `${dialog} .provider-connection-footer [role=status]`;
  assert(await evaluate(`document.querySelector(${JSON.stringify(`${dialog} button[type=submit]`)}).disabled`));
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(saveStatus)})?.textContent.trim() || ''`), '');
  assert.equal(profile.name, '图像工作室');
  releaseProviderSave();
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(saveStatus)})?.textContent === '连接已保存，待实际调用验证'`));
  assert.equal(profile.name, '工作室图像接口');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(field)}).value`), '工作室图像接口');
  await screenshot('081-provider-saved.png');
  await fill(field, '未提交的名称');
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(saveStatus)}).textContent`), '已配置，待实际调用验证');
  await pressKey('Escape', 'Escape', 27);
  await poll(() => evaluate(`!document.querySelector(${JSON.stringify(dialog)}) && document.activeElement?.matches('${opener}') && document.activeElement.textContent === '供应商'`));
  assert.equal(await evaluate(editorText(composer)), '等待继续的节点输入');

  await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await pressKey('Enter', 'Enter', 13);
  await opened();
  assert.equal(await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(dialog)})).animationDuration`), '0s');
  await evaluate(`document.querySelector(${JSON.stringify(savedProfile)}).focus()`);
  await pressKey('End', 'End', 35);
  await poll(() => evaluate(`document.querySelector(${JSON.stringify(field)}).value === '工作室图像接口'`));
  await pressKey('Escape', 'Escape', 27);
  await poll(() => evaluate(`!document.querySelector(${JSON.stringify(dialog)})`));
  assert.deepEqual(providerOps.map(request => request.op), ['list', 'save', 'save', 'list']);
  assert(providerOps.every(request => request.projectId === comfy.id));
  await rpc('Emulation.clearDeviceMetricsOverride');
  await click('#tab-config');
  assert.equal(await evaluate("document.querySelectorAll('.node-config input[aria-label*=comfy]').length"), 7);
  await click('.node-config input[aria-label=apply_comfy_workflow]');
  await poll(async () => !(await engine.command({ type: 'snapshot', projectId: comfy.id })).snapshot.selected.nodes[0].tools.includes('apply_comfy_workflow'));
  await screenshot('comfy-grants.png');
  console.log(JSON.stringify({ passed: true, providerSettings081: true, ordinaryHidden: true, comfyTools: 7, savedRevocation: true, proof: fixture }));
} catch (error) {
  if (browser) await browser.screenshot('081-config-failure.png').catch(() => {});
  console.log(JSON.stringify({ proof: fixture }));
  throw error;
} finally { releaseProviderSave(); await browser?.close(); await engine.close(); await new Promise(done => bridge.close(done)); }
