import { app, BrowserWindow, protocol, session } from 'electron';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const profile = join(__dirname, '..', 'profile');
function profileDirectory(name: string) {
  const directory = join(profile, name);
  if ([profile, directory].some(path => existsSync(path) && lstatSync(path).isSymbolicLink())) {
    throw new Error('评审资料目录不能使用目录联接。');
  }
  mkdirSync(directory, { recursive: true });
  return directory;
}

app.setName('Mixcat 设计评审');
for (const path of ['userData', 'sessionData', 'logs', 'crashDumps', 'temp'] as const) {
  app.setPath(path, profileDirectory(path));
}
app.commandLine.appendSwitch('disk-cache-dir', profileDirectory('cache'));
const origin = 'mixcat-review://local';
const files = [
  ['index.html', 'text/html; charset=utf-8'],
  ['renderer.js', 'text/javascript; charset=utf-8'],
  ['renderer.css', 'text/css; charset=utf-8'],
] as const;
protocol.registerSchemesAsPrivileged([{ scheme: 'mixcat-review', privileges: { standard: true, secure: true } }]);

function startReview() {
  app.on('window-all-closed', () => app.quit());
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });
  void app.whenReady().then(openReview).catch(error => {
    console.error(error instanceof Error ? error.message : '无法打开 Mixcat 设计评审。');
    app.exit(1);
  });
}

async function openReview() {
  const assets = new Map(files.map(([name, type]) => [`${origin}/${name}`, { type, bytes: readFileSync(join(__dirname, name)) }]));
  const reviewSession = session.defaultSession;
  reviewSession.setPermissionCheckHandler(() => false);
  reviewSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  reviewSession.on('will-download', event => event.preventDefault());
  reviewSession.protocol.handle('mixcat-review', request => {
    const asset = assets.get(request.url.split('#', 1)[0]);
    return asset && request.method === 'GET'
      ? new Response(asset.bytes, { headers: { 'Content-Type': asset.type } })
      : new Response(null, { status: 404 });
  });
  reviewSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    callback({ cancel: !assets.has(details.url.split('#', 1)[0]) });
  });
  const win = new BrowserWindow({
    title: 'Mixcat 设计评审', width: 1160, height: 820, minWidth: 480, minHeight: 480,
    show: false, autoHideMenuBar: true, backgroundColor: '#141415',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  await win.loadURL(`${origin}/index.html`);
  win.show();
  console.log('Mixcat 设计评审已就绪');
}

if (app.requestSingleInstanceLock()) startReview();
else app.quit();
