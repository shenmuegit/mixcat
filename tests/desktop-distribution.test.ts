import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { projectDirectory } from '../scripts/paths.ts';
import { bundledEngine, desktopExecutable, windowsBundle, stageMediaTool } from '../scripts/desktop-binaries.ts';

function distribution() {
  const root = mkdtempSync(join(projectDirectory(process.cwd(), '.runtime', 'verification'), 'package-'));
  const target = projectDirectory(root, '.runtime', 'migration-task1', 'target');
  const release = projectDirectory(target, 'release');
  const runtime = ['libcef.dll', 'chrome_elf.dll', 'resources.pak', 'LICENSE.txt', 'locales/zh-CN.pak'];
  projectDirectory(release, 'locales');
  projectDirectory(root, 'resources', 'comfy');
  for (const name of [...runtime, 'mixcat-engine.exe', 'mixcat-desktop.exe']) writeFileSync(join(release, name), name);
  return { root, target, release, runtime };
}

test('Windows installer takes its complete Chromium inventory from the locked runtime stage', () => {
  const { root, target, release, runtime } = distribution();
  const { bundle } = windowsBundle(root, target, 'x86_64-pc-windows-msvc', runtime);
  assert.equal(bundle.useLocalToolsDir, true);
  assert.equal(bundle.cef.embed, false);
  assert.equal(bundle.windows.webviewInstallMode.type, 'skip');
  for (const file of runtime) assert.equal(bundle.resources[join(release, file)], file);
  assert.equal(bundle.resources[join(root, 'resources', 'comfy')], 'resources/comfy');
  assert.equal(readFileSync(bundle.externalBin[0] + '-x86_64-pc-windows-msvc.exe', 'utf8'), 'mixcat-engine.exe');
  assert.equal(desktopExecutable(root, target, 'win32'), join(release, 'mixcat-desktop.exe'));
  assert.equal(
    bundledEngine(root, desktopExecutable(root, target, 'win32'), 'win32'),
    join(release, 'mixcat-engine.exe')
  );
});

test('a missing or out-of-tree runtime file cannot be silently left out of the installer', () => {
  const { root, target, runtime } = distribution();
  for (const path of ['locales/missing.pak', '../../../../side.dll']) {
    assert.throws(() => windowsBundle(root, target, 'x86_64-pc-windows-msvc', [...runtime, path]));
  }
  assert.throws(() => windowsBundle(root, target, 'x86_64-pc-windows-msvc', []));
});

test('the package includes the verified native media executable and the upstream notices', () => {
  const root = process.cwd();
  const target = mkdtempSync(join(projectDirectory(root, '.runtime', 'verification'), 'media-'));
  const mac = process.platform === 'darwin';
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const triple = arch + (mac ? '-apple-darwin' : '-pc-windows-msvc');
  const tool = stageMediaTool(root, target, triple);
  const staged = tool + '-' + triple + (mac ? '' : '.exe');
  assert.ok(readFileSync(staged).length > 0);
  assert.ok(readFileSync(join(target, 'media-notices', 'LICENSE')).length > 0);
  assert.ok(readFileSync(join(target, 'media-notices', 'README')).length > 0);
  const { root: fake, target: destination } = distribution();
  const binaries = projectDirectory(fake, 'node_modules', 'ffmpeg-static');
  writeFileSync(join(binaries, mac ? 'ffmpeg' : 'ffmpeg.exe'), 'wrong version');
  assert.throws(() => stageMediaTool(fake, destination, triple), /checksum/);
});

test('production desktop and template installers have no Electron or business Worker runtime', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const packages = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages;
  assert.equal(manifest.main, undefined);
  assert.equal(manifest.scripts['package:desktop'], 'node scripts/package-desktop.mjs');
  assert.ok(!Object.keys(packages).some((key) => /node_modules\/(?:@electron[^/]*\/|electron$)/.test(key)));
  for (const file of [
    'scripts/dev.ps1',
    'scripts/start.mjs',
    'scripts/build.mjs',
    'scripts/native-build.mjs',
    'scripts/comfy-maintain.mjs',
    'native/engine/src/session_model.rs',
    'scripts/verify-comfy-live.mjs',
  ]) {
    const source = readFileSync(file, 'utf8');
    assert.ok(!/electron|core\/worker|desktop\/main\.cjs/i.test(source), file + ' still references the old runtime');
  }
  assert.equal(existsSync('native/engine/project-templates.json'), false);
});
