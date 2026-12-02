import { app, BrowserWindow, dialog, ipcMain, Menu, powerMonitor, protocol, safeStorage, shell, Tray, utilityProcess, type UtilityProcess, type IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { appendFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ensureProjectDirectory, insideProject, projectDirectory } from '../core/paths.js';
import { CanvasStore } from '../core/canvases.js';
import type { CanvasCommand } from '../shared/canvases.js';
import { safeDownloadName } from './panel-files.js';
import { openAccountLoginUrl } from './policy.js';
import type { AppReply, AppSnapshot, CommandEnvelope, CommandReceipt } from '../shared/types.js';
import { COMMAND_JSON_LIMIT } from '../shared/commands.js';
import type { PanelCommand } from '../shared/panels.js';
import { SnapshotReceiver } from '../shared/snapshots.js';
import { PanelHost } from './panels.js';
import { ComfyHost } from './comfy-host.js';
import { boundedComfy, comfyText, validateRpcRequest } from '../shared/comfy-bridge.js';
import { DocumentMediaStore } from '../core/document-media.js';
import type { DocumentMediaCommand } from '../shared/document-media.js';
import { ProviderSettingsService } from './provider-settings.js';
import { authorizeSettingsFrame, registerProviderSettingsIpc } from './provider-settings-ipc.js';
import type { CoreWorkerRequest } from '../shared/worker.js';
import { registerComfyWorkspaceIpc } from './comfy-workspace-ipc.js';

protocol.registerSchemesAsPrivileged([{ scheme: 'mixcat-preview', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

const arg = (name: string) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const root = ensureProjectDirectory(arg('workbench-root') ?? process.env.MIXCAT_ROOT ?? process.cwd());
const runtime = projectDirectory(root, '.runtime', 'client', 'desktop');
for (const name of ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const) app.setPath(name, projectDirectory(root, '.runtime', 'client', 'desktop', name));
app.setAppLogsPath(projectDirectory(root, '.runtime', 'client', 'desktop', 'logs'));
app.commandLine.appendSwitch('disk-cache-dir', projectDirectory(root, '.runtime', 'client', 'desktop', 'cache'));
app.commandLine.appendSwitch('disable-http-cache');
process.env.TEMP = app.getPath('temp'); process.env.TMP = process.env.TEMP;
if (!app.requestSingleInstanceLock()) app.exit(0);
let window: BrowserWindow | undefined, tray: Tray | undefined, worker: UtilityProcess | undefined;
let panels: PanelHost | undefined, lastSnapshot: AppSnapshot | undefined;
let comfy: ComfyHost | undefined;
let quitting = false, quitReady = false, startupError: string | undefined;
let coreShutdown = false, coreShutdownRequested = false;
let providerEpoch = 0, providerNavigations = 0;
const providerSettings = new ProviderSettingsService(safeStorage, () => ({ owner: !startupError ? worker : undefined, epoch: providerEpoch, snapshot: lastSnapshot, settingsReady: !quitting && !coreShutdown && providerNavigations === 0 }), (projectId, id, revision) => {
  if (!comfy) throw Error('供应商任务引用检查尚未就绪。');
  comfy.assertProviderMutable(projectId, id, revision);
}, projectId => { void comfy?.refreshProviders(projectId).catch(console.error); });
let feedUnsaved = false;
const unsavedProjects = new Set<string>();
let canvasStore: CanvasStore | undefined;
app.on('will-quit', () => canvasStore?.close());
const documentMedia = new DocumentMediaStore(root, id => {
  const project = lastSnapshot?.projects.find(project => project.id === id && !project.unavailable);
  if (!project) throw new Error('媒体所属项目不在当前工作台中。');
  return project.root;
});
const pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
let readyResolve!: () => void, readyReject!: (error: Error) => void;
const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
ready.catch(() => {});
const htmlPath = join(root, 'dist', 'client', 'renderer', 'index.html');
const logPath = join(runtime, 'logs', 'desktop.log');
const log = (message: string) => appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`);

function resolveCodex(): string {
  const explicit = arg('codex') ?? process.env.MIXCAT_CODEX;
  if (explicit) return explicit;
  const candidates = (process.env.PATH ?? '').split(';').map(p => join(p, 'codex.exe'));
  const found = candidates.find(p => existsSync(p));
  if (found) return found;
  return 'codex';
}
function request(data: Omit<CoreWorkerRequest, 'id'>, timeout = data.shutdown ? 12000 : 90000): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!worker) { reject(new Error(startupError ?? '本地后台尚未启动。')); return; }
    const id = randomUUID();
    const timer = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error('后台请求超时。'), { code: 'COMMAND_TIMEOUT' })); }, timeout);
    pending.set(id, { resolve, reject, timer }); worker.postMessage({ id, ...data });
  });
}
function authorize(event: IpcMainInvokeEvent) {
  authorizeSettingsFrame(event, window, htmlPath);
  if (coreShutdown) throw Error('Mixcat 已进入安全关闭状态，请从退出提示或托盘重试退出。');
}
function showWindow() { if (window && !window.isDestroyed()) { window.show(); window.focus(); } }
const snapshots = new SnapshotReceiver(async id => (await request({ envelope: { id: randomUUID(), command: { type: 'snapshot', projectId: id, background: true } } })).snapshot, snapshot => { if (lastSnapshot?.selected?.project.id !== snapshot.selected?.project.id) providerEpoch++; lastSnapshot = snapshot; panels?.observe(snapshot); comfy?.observe(snapshot); }, error => log('snapshot resync: ' + String(error)));
function observe(snapshot: AppSnapshot, creationToken?: number) { snapshots.accept({ kind: 'full', snapshot }, creationToken); }

app.on('second-instance', showWindow);
app.on('window-all-closed', () => {});
app.on('activate', showWindow);
void app.whenReady().then(() => powerMonitor.on('resume', () => {
  if (quitting || coreShutdown || !worker) return;
  void ready.then(() => { if (!quitting && worker) return request({ systemEvent: 'power-resume' }); }).catch(error => log(`power resume: ${String(error)}`));
}));
app.on('before-quit', event => {
  if (quitReady) return;
  event.preventDefault(); if (quitting) return; quitting = true;
  void (async () => {
    if (!coreShutdown && (unsavedProjects.size || feedUnsaved)) {
      const decision = await dialog.showMessageBox({ type: 'question', title: '有未保存的输入', message: '退出会放弃当前尚未保存的输入。', buttons: ['继续编辑', '放弃输入并退出'], defaultId: 0, cancelId: 0 });
      if (decision.response !== 1) { quitting = false; return; }
    }
    if (!coreShutdown) { await comfy?.dispose(); coreShutdown = true; panels?.hide(); window?.setEnabled(false); window?.setTitle('Mixcat — 正在安全关闭'); }
    const owner = worker;
    if (owner) {
      const retryShutdown = coreShutdownRequested; coreShutdownRequested = true;
      try { await request({ shutdown: true, retryShutdown }); } catch (error) { if (worker) throw error; }
      if (worker && worker !== owner) throw Error('后台实例已更换，请重新核对退出状态。');
      if (worker === owner) owner.kill();
    }
    tray?.destroy(); quitReady = true; app.quit();
  })().catch(error => {
    log(`quit: ${String(error)}`); showWindow();
    if (!coreShutdown) { quitting = false; void dialog.showMessageBox({ type: 'warning', title: '暂不能退出 Mixcat', message: String(error instanceof Error ? error.message : error) }); return; }
    void dialog.showMessageBox({ type: 'warning', title: '后台关闭尚未完成', message: (error as any).code === 'COMMAND_TIMEOUT' ? '后台关闭尚未确认，仍在保留原来的关闭操作。' : String(error instanceof Error ? error.message : error), detail: 'Mixcat 已进入关闭状态，工作区操作已停用。重试只会继续等待或重试失败的清理；也可稍后从托盘选择退出。', buttons: ['重试安全退出', '稍后从托盘重试'], defaultId: 0, cancelId: 1 }).then(result => { quitting = false; if (result.response === 0) app.quit(); }).catch(failure => { quitting = false; log(`quit recovery: ${String(failure)}`); });
  });
});

app.whenReady().then(async () => {
  const executable = resolveCodex();
  const accountRoot = process.env.MIXCAT_ACCOUNT_ROOT ? ensureProjectDirectory(process.env.MIXCAT_ACCOUNT_ROOT) : root;
  worker = utilityProcess.fork(join(root, 'dist', 'client', 'core', 'worker.cjs'), [root, executable, accountRoot], { cwd: root, stdio: 'pipe', serviceName: 'Mixcat workflow core' });
  worker.stdout?.on('data', chunk => log(String(chunk).trimEnd()));
  worker.stderr?.on('data', chunk => log(String(chunk).trimEnd()));
  const owner = worker;
  worker.on('message', (message: any) => {
    if (message.type === 'comfy_request') {
      void (async () => {
        try {
          validateRpcRequest(message);
          if (worker !== owner || !comfy) throw new Error('Comfy 后台世代已失效。');
          if (message.request.type === 'native_queue' || message.request.type === 'flush_graph' || message.request.type === 'snapshot_workspace' || message.request.type === 'restore_context' || message.request.type === 'restore_workspace') throw new Error('Comfy 原生操作仅允许宿主内部调用。');
          const result = message.request.type === 'close_project' ? await comfy.close(message.projectId, message.request.deleting).then(() => true) : await comfy.request(message.projectId, message.request, message.actor, message.expiresAt);
          const reply = { type: 'comfy_reply', id: message.id, generation: message.generation, projectId: message.projectId, result }; boundedComfy(reply);
          if (worker === owner) owner.postMessage(reply);
        } catch (error) {
          try { comfyText(message.id); comfyText(message.generation); comfyText(message.projectId); if (worker === owner) owner.postMessage({ type: 'comfy_reply', id: message.id, generation: message.generation, projectId: message.projectId, error: String(error instanceof Error ? error.message : error).slice(0, 1000) }); } catch {}
        }
      })(); return;
    }
    if (message.type === 'ready') { readyResolve(); return; }
    if (message.type === 'fatal') { startupError = message.error; readyReject(new Error(message.error)); return; }
    if (message.type === 'feed_snapshot') { if (window && !window.isDestroyed()) window.webContents.send('mixcat:feed', message.snapshot); return; }
    if (message.type === 'snapshot') { snapshots.accept(message.snapshot); if (window && !window.isDestroyed()) window.webContents.send('mixcat:snapshot', message.snapshot); return; }
    const entry = pending.get(message.id); if (!entry) return;
    clearTimeout(entry.timer); pending.delete(message.id); message.error ? entry.reject(new Error(message.error)) : entry.resolve(message.result);
  });
  worker.on('exit', code => {
    if (comfy) { const lost = comfy; void lost.dispose(true).then(() => { if (comfy === lost) comfy = undefined; }).catch(error => log(`Comfy close: ${String(error)}`)); }
    startupError = `本地后台已退出（${code}）。请重新启动应用，未确认执行会保留。`; worker = undefined; readyReject(new Error(startupError));
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error(startupError)); } pending.clear();
    if (!quitting) { log(startupError); void dialog.showMessageBox({ type: 'error', title: 'Mixcat 后台已退出', message: startupError }); }
  });
  ipcMain.handle('mixcat:command', async (event, envelope: CommandEnvelope): Promise<AppReply> => {
    authorize(event); if (!envelope || typeof envelope !== 'object' || typeof envelope.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(envelope.id) || !envelope.command || typeof envelope.command !== 'object' || JSON.stringify(envelope).length > COMMAND_JSON_LIMIT) throw new Error('请求格式或大小不正确。');
    await ready;
    const navigating = envelope.command.type === 'create_project' || envelope.command.type === 'delete_project' || envelope.command.type === 'snapshot' && !envelope.command.background;
    if (navigating) { providerEpoch++; providerNavigations++; }
    try {
    if (envelope.command.type === 'snapshot' && envelope.command.projectId && !envelope.command.background) snapshots.navigate(envelope.command.projectId);
    const creationToken = envelope.command.type === 'create_project' || envelope.command.type === 'delete_project' && snapshots.snapshot?.selected?.project.id === envelope.command.projectId ? snapshots.navigate(null) : undefined;
    let result: AppReply;
    try { result = await request({ envelope }, envelope.command.type === 'template_setup' && envelope.command.phase === 'install' ? 15 * 60 * 1000 : 90000); }
    catch (error) {
      if ((error as any).code !== 'COMMAND_TIMEOUT') { if (creationToken !== undefined) snapshots.cancelNavigation(creationToken); throw error; }
      const receipt: CommandReceipt = await request({ inspectId: envelope.id }, 3000).catch(() => ({ id: envelope.id, status: 'unknown' }));
      if (receipt.status !== 'succeeded' || !receipt.result) { if (creationToken !== undefined) snapshots.cancelNavigation(creationToken); throw new Error(`命令 ${envelope.id} 的回执为 ${receipt.status}。${receipt.error ?? '请核对任务与原生会话，未自动重发。'}`); }
      result = receipt.result;
    }
    observe(result.snapshot, creationToken);
    if (result.authUrl) {
      const requestId = result.snapshot.account?.login?.requestId;
      await openAccountLoginUrl(result.authUrl, url => shell.openExternal(url), async () => {
        if (requestId) await request({ unopenedLoginId: requestId }, 4000);
      });
    }
    return { snapshot: result.snapshot, projectCreated: result.projectCreated, templateSetup: result.templateSetup, catalog: result.catalog, historyPending: result.historyPending, projectItems: result.projectItems, projectItem: result.projectItem, itemReceipt: result.itemReceipt, notes: result.notes, noteId: result.noteId, feed: result.feed,
      ...(result.feedExecutionComparison && { feedExecutionComparison: result.feedExecutionComparison }) };
    } finally { if (navigating) providerNavigations--; }
  });
  ipcMain.handle('mixcat:inspect', async (event, id: string): Promise<CommandReceipt> => {
    authorize(event); if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('命令编号不正确。');
    await ready; const receipt: CommandReceipt = await request({ inspectId: id }, 3000);
    if (receipt.result) receipt.result = { snapshot: receipt.result.snapshot, projectCreated: receipt.result.projectCreated, templateSetup: receipt.result.templateSetup, catalog: receipt.result.catalog, historyPending: receipt.result.historyPending, projectItems: receipt.result.projectItems, projectItem: receipt.result.projectItem, itemReceipt: receipt.result.itemReceipt, notes: receipt.result.notes, noteId: receipt.result.noteId, feed: receipt.result.feed,
      ...(receipt.result.feedExecutionComparison && { feedExecutionComparison: receipt.result.feedExecutionComparison }) };
    return receipt;
  });
  ipcMain.handle('mixcat:panel', async (event, command: PanelCommand) => { authorize(event); await ready; return panels!.command(command); });
  registerProviderSettingsIpc(providerSettings, authorize, ready);
  registerComfyWorkspaceIpc(() => comfy, authorize, () => ({ owner: !startupError ? worker : undefined, epoch: providerEpoch, snapshot: lastSnapshot, settingsReady: !quitting && !coreShutdown }));
  ipcMain.handle('mixcat:document-media', (event, command: DocumentMediaCommand) => { authorize(event); return documentMedia.command(command); });
  ipcMain.handle('mixcat:canvases', (event, command: CanvasCommand) => { authorize(event); return (canvasStore ??= new CanvasStore(root)).command(command); });
  ipcMain.handle('mixcat:choose-panel-file', async (event, projectId: string, nodeId: string, generation: number) => { authorize(event); await ready; return panels!.chooseFile(projectId, nodeId, generation); });
  ipcMain.handle('mixcat:attachments', async (event, projectId: string, nodeId: string) => { authorize(event); await ready; return panels!.attachments(projectId, nodeId); });
  ipcMain.handle('mixcat:attachment-preview', async (event, projectId: string, nodeId: string, artifactId: unknown, thumbnail: unknown) => {
    authorize(event);
    await ready;
    return panels!.previewAttachment(projectId, nodeId, artifactId, thumbnail);
  });
  ipcMain.handle('mixcat:directory', async event => {
    authorize(event); panels?.hide(); comfy?.hide(); const result = await dialog.showOpenDialog(window!, { title: '选择非 C 盘的项目目录', properties: ['openDirectory'], defaultPath: root });
    return result.canceled ? null : ensureProjectDirectory(result.filePaths[0]);
  });
  ipcMain.handle('mixcat:open-external', async (event, value: unknown) => {
    authorize(event);
    if (typeof value !== 'string' || value.length > 8192) throw new Error('链接格式不正确。');
    const url = new URL(value); if (!['https:', 'http:'].includes(url.protocol)) throw new Error('只能打开 HTTP 或 HTTPS 链接。');
    await shell.openExternal(url.href);
  });
  ipcMain.handle('mixcat:feed-unsaved', (event, dirty: unknown) => { authorize(event); if (typeof dirty !== 'boolean') throw new Error('保存状态格式不正确。'); feedUnsaved = dirty; });
  ipcMain.handle('mixcat:unsaved', (event, projectId: unknown, dirty: unknown) => {
    authorize(event);
    if (typeof projectId !== 'string' || typeof dirty !== 'boolean') throw new Error('保存状态格式不正确。');
    if (dirty && projectId !== 'notes' && projectId !== 'canvases' && !lastSnapshot?.projects.some(project => project.id === projectId)) throw new Error('项目不在当前工作台中。');
    dirty ? unsavedProjects.add(projectId) : unsavedProjects.delete(projectId);
  });
  const icon = join(root, 'dist', 'client', 'desktop', 'mixcat.ico');
  ipcMain.handle('mixcat:theme', (event, theme: unknown) => {
    authorize(event);
    if (theme !== 'light' && theme !== 'dark' && theme !== 'violet') throw new Error('主题格式不正确。');
    window!.setTitleBarOverlay(theme === 'violet' ? { color: '#15102f', symbolColor: '#f1edff' } : theme === 'dark' ? { color: '#0f0f10', symbolColor: '#ededed' } : { color: '#f3f3f5', symbolColor: '#242426' });
    window!.setBackgroundColor(theme === 'violet' ? '#211b46' : theme === 'dark' ? '#141415' : '#fafafa');
  });
  window = new BrowserWindow({ width: 1460, height: 960, minWidth: 1100, minHeight: 720, title: 'Mixcat', icon, backgroundColor: '#fafafa', show: false,
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#f3f3f5', symbolColor: '#242426', height: 32 },
    webPreferences: { preload: join(root, 'dist', 'client', 'desktop', 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false } });
  panels = new PanelHost(window, snapshot => { if (window && !window.isDestroyed()) window.webContents.send('mixcat:panels', snapshot); });
  comfy = new ComfyHost(window, join(root, 'dist', 'client', 'comfy'), join(root, 'dist', 'client', 'desktop', 'comfy-preload.cjs'), providerSettings);
  if (lastSnapshot) comfy.observe(lastSnapshot);
  if (lastSnapshot) panels.observe(lastSnapshot);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.session.on('will-download', (_event, item) => {
    try { item.setSavePath(insideProject(root, join(projectDirectory(root, '.mixcat', 'canvases', 'exports'), safeDownloadName(item.getFilename())))); }
    catch { item.cancel(); }
  });
  window.webContents.on('will-navigate', (event, url) => { if (url !== pathToFileURL(htmlPath).href) event.preventDefault(); });
  window.on('close', event => { if (!quitReady) { event.preventDefault(); if (!quitting && !coreShutdown) window?.hide(); } });
  window.once('ready-to-show', () => window?.show());
  window.webContents.on('render-process-gone', (_event, details) => log(`renderer exited: ${details.reason}`));
  Menu.setApplicationMenu(null);
  tray = new Tray(icon); tray.setToolTip('Mixcat · 本地会话工作台'); tray.setContextMenu(Menu.buildFromTemplate([{ label: '打开工作台', click: showWindow }, { label: '退出 Mixcat', click: () => app.quit() }])); tray.on('double-click', showWindow);
  await window.loadFile(htmlPath);
  log('desktop ready');
}).catch(error => { log(`startup: ${error.message}`); void dialog.showMessageBox({ type: 'error', title: 'Mixcat 启动失败', message: error.message }).then(() => app.exit(1)); });
