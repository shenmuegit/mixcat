import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WorkflowEngine } from '../src/core/engine.ts';
import { CommandDispatcher } from '../src/core/commands.ts';
import { insideProject, projectDirectory } from '../src/core/paths.ts';
import { openRendererFixture } from './human-review-electron-fixture.mjs';
export async function openFeedFixture(t, options = {}) {
  const { chooseDirectory = null, openExternal, prepare, seed, onCommand, onUnsaved, subscribeApp = false, inspectCommands = false, comfyWorkspace, attachments, ...engineOptions } = options;
  const root = resolve('.'), fixture = mkdtempSync(join(projectDirectory(root, '.runtime', 'implementation', 'feed'), 'races-'));
  const rendererEntry = insideProject(root, resolve(process.env.MIXCAT_TEST_RENDERER_ENTRY ?? 'dist/client/renderer/index.html'));
  process.env.MIXCAT_HOST_CODEX_HOME ??= join(fixture, 'host');
  await seed?.(fixture);
  const models = { data: [{ model: 'fixture-model', displayName: 'Fixture', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }] }], nextCursor: null };
  let sequence = 0;
  const engine = new WorkflowEngine({ workbenchRoot: fixture, executable: 'unused', accountFactory: () => ({ async connect() {}, async close() {}, async rpc(method) { return method === 'model/list' ? models : { account: null }; } }), nativeFactory: options => ({ async connect() {}, async close() {}, async rpc(method, params) {
    if (method === 'model/list') return models;
    if (['skills/list', 'hooks/list', 'mcpServerStatus/list'].includes(method)) return { data: [], nextCursor: null };
    if (['plugin/list', 'plugin/installed'].includes(method)) return { marketplaces: [], marketplaceLoadErrors: [] };
    if (['thread/start', 'thread/resume'].includes(method)) return { thread: { id: params.threadId ?? `thread-${++sequence}` }, model: 'fixture-model', sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request' };
    if (method === 'turn/start') {
      const id = `turn-${++sequence}`;
      options.onEvent({ method: 'turn/started', params: { threadId: params.threadId, turn: { id } } });
      queueMicrotask(() => options.onEvent({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id, status: 'completed', items: [] } } }));
      return { turn: { id } };
    }
    return {};
  } }), ...engineOptions });
  const releases = [], subscribers = new Set(), appSubscribers = new Set(), openedUrls = []; let browser, hold, rejectAfter, rejectBefore;
  const unsubscribe = engine.subscribeFeed(value => { for (const response of subscribers) response.write(JSON.stringify(value)+'\n'); });
  const unsubscribeApp = subscribeApp
    ? engine.subscribe(value => { for (const response of appSubscribers) response.write(JSON.stringify(value)+'\n'); }) : undefined;
  await engine.init();
  const dispatcher = new CommandDispatcher(engine);
  const bridge = createServer((request, response) => {
    if (request.method === 'GET') {
      const listeners = subscribeApp && request.url === '/app-updates' ? appSubscribers : subscribers;
      response.writeHead(200, {'Content-Type':'application/x-ndjson'});
      response.write('\n'); listeners.add(response); request.on('close',()=>listeners.delete(response)); return;
    }
    let body = ''; request.on('data', data => body += data); request.on('end', () => { void (async () => {
      try {
        const envelope = JSON.parse(body), command = envelope.command; let reply, rejection;
        if (inspectCommands && typeof envelope.inspectAction === 'string') {
          const receipt = dispatcher.inspect(envelope.inspectAction);
          response.end(JSON.stringify(typeof inspectCommands === 'function' ? inspectCommands(receipt) : receipt));
          return;
        }
        if (typeof envelope.openExternal === 'string') { await openExternal?.(envelope.openExternal); openedUrls.push(envelope.openExternal); response.end('{}'); return; }
        if (comfyWorkspace && envelope.comfyWorkspace) {
          response.end(JSON.stringify(await comfyWorkspace(envelope.comfyWorkspace)));
          return;
        }
        if (attachments && envelope.attachment) {
          const { action, args } = envelope.attachment;
          const result = action === 'choose' ? await attachments.choose(...args) : await attachments.preview(...args);
          response.end(JSON.stringify(result));
          return;
        }
        if (onUnsaved && envelope.unsaved) {
          onUnsaved(...envelope.unsaved);
          response.end('null');
          return;
        }
        onCommand?.(command, envelope.id);
        if (hold?.before && hold.match(command)) { const gate = hold; hold = null; gate.entered(command); await gate.promise; }
        if (rejectBefore?.match(command)) { const { error } = rejectBefore; rejectBefore = null; throw Error(error); }
        try { reply = await dispatcher.dispatch(envelope); } catch (error) { rejection = error; }
        if (hold?.match(command)) { const gate = hold; hold = null; gate.entered(rejection ? { error: rejection.message } : reply); await gate.promise; }
        if (rejection) throw rejection;
        if (rejectAfter?.(command)) { rejectAfter = null; throw Error('已提交但确认丢失'); }
        response.end(JSON.stringify(reply));
      } catch (error) { response.statusCode = 500; response.end(JSON.stringify({ error: error.message })); }
    })(); });
  });
  bridge.listen(0, '127.0.0.1'); await once(bridge, 'listening');
  const url = `http://127.0.0.1:${bridge.address().port}`;
  writeFileSync(join(fixture, 'preload.cjs'), `
    const { contextBridge, ipcRenderer } = require('electron');
    function subscribe(channel, callback) {
      const listener = (_, value) => callback(value);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    }
    contextBridge.exposeInMainWorld('mixcat', {
      command: envelope => ipcRenderer.invoke('command', envelope),
      ${inspectCommands ? "inspect: id => ipcRenderer.invoke('command', { inspectAction: id })," : ''}
      openExternal: url => ipcRenderer.invoke('command', { openExternal: url }),
      ${comfyWorkspace ? "comfyWorkspace: request => ipcRenderer.invoke('command', { comfyWorkspace: request })," : ''}
      subscribe: callback => ${subscribeApp} ? subscribe('snapshot', callback) : () => {},
      subscribeFeed: callback => subscribe('feed', callback),
      setFeedUnsaved: async () => {},
      setUnsaved: ${onUnsaved ? "(...unsaved) => ipcRenderer.invoke('command', { unsaved })" : 'async () => {}'},
      chooseDirectory: async () => ${JSON.stringify(chooseDirectory)},
      ${attachments ? `chooseAttachments: (...args) => ipcRenderer.invoke('command', { attachment: { action: 'choose', args } }),
      previewAttachment: (...args) => ipcRenderer.invoke('command', { attachment: { action: 'preview', args } }),` : ''}
      panel: async () => ({ panels: [], activePanelId: null }), subscribePanels: () => () => {},
    });
  `);
  writeFileSync(join(fixture, 'main.cjs'), `
    const { app, BrowserWindow, ipcMain } = require('electron');
    const { join } = require('node:path');
    const { get, request } = require('node:http');
    const bridge = ${JSON.stringify(url)};
    for (const name of ['userData', 'sessionData', 'logs', 'crashDumps', 'temp']) app.setPath(name, join(${JSON.stringify(fixture)}, name));
    app.commandLine.appendSwitch('disk-cache-dir', join(${JSON.stringify(fixture)}, 'cache'));
    ipcMain.handle('command', (_, body) => new Promise((resolve, reject) => {
      const req = request(bridge, { method: 'POST', agent: false }, response => {
        let data = '';
        response.on('data', chunk => data += chunk);
        response.on('end', () => {
          const value = JSON.parse(data);
          response.statusCode >= 400 ? reject(Error(value.error)) : resolve(value);
        });
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    }));
    app.on('window-all-closed', () => app.quit());
    app.whenReady().then(() => {
      const win = new BrowserWindow({ width: 1460, height: 960, show: false,
        webPreferences: { preload: ${JSON.stringify(join(fixture, 'preload.cjs'))}, contextIsolation: true,
          nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
      function forward(path, channel) {
        get(bridge + path, response => {
          let buffer = '';
          response.on('data', chunk => {
            buffer += chunk;
            let index;
            while ((index = buffer.indexOf('\\n')) >= 0) {
              const line = buffer.slice(0, index);
              buffer = buffer.slice(index + 1);
              if (line && !win.isDestroyed()) win.webContents.send(channel, JSON.parse(line));
            }
          });
        }).on('error', () => {});
      }
      forward('', 'feed');
      if (${subscribeApp}) forward('/app-updates', 'snapshot');
      win.loadFile(${JSON.stringify(rendererEntry)});
    });
  `);
  t.after(async () => {
    for (const release of releases) release();
    await browser?.close();
    unsubscribe();
    unsubscribeApp?.();
    for (const response of [...subscribers, ...appSubscribers]) response.end();
    bridge.closeAllConnections();
    await new Promise(done => bridge.close(done));
    await engine.close();
    console.log(JSON.stringify({ test: t.name, fixture }));
  });
  await prepare?.(engine, fixture);
  browser = await openRendererFixture(root, fixture);
  if (subscribeApp) await browser.poll(() => appSubscribers.size > 0);
  await browser.click('.icon-rail button', '信息流');
  return { ...browser, engine, fixture, openedUrls, emitFeed(value) { for (const response of subscribers) response.write(JSON.stringify(value)+'\n'); }, hold(match, { before = false } = {}) { let entered, release; const arrived = new Promise((done, reject) => { const timer = setTimeout(() => reject(Error('Expected held command did not arrive')), 10000); entered = reply => { clearTimeout(timer); done(reply); }; }), promise = new Promise(done => release = done); hold = { match, before, entered, promise }; releases.push(release); return { arrived, release }; }, rejectCommitted(match) { rejectAfter = match; }, rejectNext(match, error) { rejectBefore = { match, error }; } };
}

export async function reloadFeed(f) {
  const origin = await f.evaluate('performance.timeOrigin'); await f.rpc('Page.reload');
  await f.poll(async () => { try { return await f.evaluate(`performance.timeOrigin!==${origin}&&document.readyState==='complete'&&!!document.querySelector('.workspace-sidebar nav')`); } catch (error) { if (/Execution context|Cannot find context|Inspected target navigated or closed/i.test(String(error))) return false; throw error; } });
  await f.click('.icon-rail button', '信息流');
}
export async function createCollection(f, name) { return (await f.engine.command({ type: 'create_feed_collection', requestId: crypto.randomUUID(), name, instruction: '', input: { text: `沟通 ${name}` } })).feed.admission; }
export async function openCollection(f, name) {
  if (await f.evaluate('!!document.querySelector(".feed-collection,.feed-new")')) await f.click('.feed-collection>header button,.feed-new>button', '返回信息流');
  await f.click('.feed-card', name); await f.poll(() => f.evaluate(`document.querySelector('.feed-collection h2')?.textContent===${JSON.stringify(name)}`));
}
export function saveResult(f, admission, title, body = '完整结果正文') {
  return f.engine.feed.service.saveResult(crypto.randomUUID(), { title, body, coverage: 'full' }, { kind: 'agent', collectionId: admission.collectionId, runId: admission.runId, threadId: 'fixture-thread', turnId: 'fixture-turn', callId: crypto.randomUUID() });
}
