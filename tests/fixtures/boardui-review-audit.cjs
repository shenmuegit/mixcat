const { app, ipcMain } = require('electron');
const fs = require('node:fs');
const promises = require('node:fs/promises');
const processes = require('node:child_process');
const { dirname, isAbsolute, relative, resolve, sep, join } = require('node:path');

const fixture = dirname(__dirname);
const writeAudit = fs.writeFileSync;
const counts = { ipc: 0, externalReads: 0, externalWrites: 0, nativeProcesses: 0 };
let watching = false;

function outsideFixture(file) {
  if (typeof file !== 'string') return false;
  const part = relative(fixture, resolve(file));
  return part === '..' || part.startsWith(`..${sep}`) || isAbsolute(part);
}

function observeFiles(owner, names, counter) {
  for (const name of names) {
    const original = owner[name];
    owner[name] = function (file, ...args) {
      if (watching && outsideFixture(file)) counts[counter]++;
      return original.call(this, file, ...args);
    };
  }
}
observeFiles(fs, ['readFile', 'readFileSync', 'readdir', 'readdirSync', 'open', 'openSync', 'createReadStream'], 'externalReads');
observeFiles(fs, ['writeFile', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'createWriteStream'], 'externalWrites');
observeFiles(promises, ['readFile', 'readdir', 'open'], 'externalReads');
observeFiles(promises, ['writeFile', 'appendFile', 'mkdir', 'rename', 'unlink'], 'externalWrites');
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const original = processes[name];
  processes[name] = function (...args) {
    if (watching) counts.nativeProcesses++;
    return original.apply(this, args);
  };
}
const originalHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => originalHandle(channel, (event, ...args) => {
  if (watching) counts.ipc++;
  return listener(event, ...args);
});
app.on('browser-window-created', (_event, window) => {
  window.webContents.on('ipc-message', () => { if (watching) counts.ipc++; });
  window.webContents.on('ipc-message-sync', () => { if (watching) counts.ipc++; });
  window.webContents.once('did-finish-load', () => { watching = true; });
});
app.on('before-quit', () => writeAudit(join(fixture, 'observed-calls.json'), JSON.stringify({ watching, ...counts })));
require('./review-entry.cjs');
