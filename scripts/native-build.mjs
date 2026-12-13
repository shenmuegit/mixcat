import { spawn, execFileSync } from 'node:child_process';
import { cpSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideProject, projectDirectory } from '../src/core/paths.ts';
import { stageWindowsCefRuntime } from './tauri-cef-runtime.ts';
import {
  bundledEngine,
  desktopExecutable,
  macEngineBundle,
  windowsBundle,
  stageMediaTool,
} from './desktop-binaries.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = projectDirectory(root, '.runtime', 'migration-task1');
const dir = (...parts) => projectDirectory(scratch, ...parts);
const target = dir('target');
const desktop = join(root, 'native', 'desktop');
const tmp = dir('tmp');
const env = {
  ...process.env,
  TMPDIR: tmp,
  TMP: tmp,
  TEMP: tmp,
  CARGO_HOME: dir('cache', 'cargo'),
  CARGO_TARGET_DIR: target,
  CEF_PATH: dir('cache', 'cef'),
  npm_config_cache: dir('cache', 'npm'),
};

function run(command, args, cwd, environment, timeout) {
  return new Promise((done, fail) => {
    const startedAt = new Date().toISOString();
    const child = spawn(command, args, { cwd, env: environment, stdio: 'inherit', windowsHide: true });
    let expired = false;
    const timer =
      timeout &&
      setTimeout(() => {
        expired = true;
        child.kill();
      }, timeout);
    child.once('error', (error) => {
      clearTimeout(timer);
      fail(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      const processResult = {
        pid: child.pid,
        startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: code,
        signal,
        timedOut: expired,
      };
      if (expired || code !== 0)
        fail(Object.assign(Error(`${command} exited with ${expired ? 'timeout' : (code ?? signal)}`), processResult));
      else done(processResult);
    });
  });
}

export { dir, env, root, run, scratch, target };

export async function buildDesktop({ installer = false } = {}) {
  if (!['darwin', 'win32'].includes(process.platform)) throw Error('Use Windows or macOS to build Mixcat.');
  const cli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
  const host = /^host: (.+)$/m.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))?.[1];
  Object.assign(process.env, env);
  const { build } = await import('vite');
  const outDir = dir('frontend-dist');
  await build({
    configFile: join(root, 'vite.config.ts'),
    root: join(desktop, 'frontend'),
    cacheDir: dir('cache', 'vite'),
    publicDir: join(root, 'public'),
    build: { outDir },
  });
  const assets = fileURLToPath(new URL('./fonts', import.meta.resolve('@excalidraw/excalidraw')));
  cpSync(assets, projectDirectory(outDir, 'excalidraw', 'fonts'), { recursive: true });
  await run(
    'cargo',
    ['build', '--release', '--locked', '--manifest-path', join(root, 'native', 'Cargo.toml'), '-p', 'mixcat-engine'],
    root,
    env
  );
  const helper = stageMediaTool(root, target, host);
  const notices = insideProject(target, join(target, 'media-notices'));
  if (process.platform === 'darwin') {
    const config = macEngineBundle(root, target, host);
    config.bundle.externalBin.push(helper);
    config.bundle.resources = { [insideProject(root, join(root, 'resources', 'comfy'))]: 'comfy', [notices]: 'ffmpeg' };
    config.bundle.useLocalToolsDir = true;
    const output = installer ? 'app,dmg' : 'app';
    await run(
      process.execPath,
      [cli, 'build', '--ci', '--config', JSON.stringify(config), '--bundles', output, '--', '--locked'],
      desktop,
      env
    );
  } else {
    await run('cargo', ['build', '--release', '--locked', '--manifest-path', join(desktop, 'Cargo.toml')], root, env);
    const runtime = await stageWindowsCefRuntime({
      root,
      cefPath: env.CEF_PATH,
      targetDir: join(target, 'release'),
      lockFile: join(root, 'native', 'Cargo.lock'),
    });
    writeFileSync(join(dir('evidence'), 'windows-cef-runtime.json'), JSON.stringify(runtime, null, 2) + '\n');
    const assets = projectDirectory(target, 'release', 'resources', 'comfy');
    cpSync(insideProject(root, join(root, 'resources', 'comfy')), assets, { recursive: true });
    cpSync(helper + '-' + host + '.exe', insideProject(target, join(target, 'release', 'ffmpeg.exe')));
    if (installer) {
      const config = windowsBundle(root, target, host, runtime.files);
      config.bundle.externalBin.push(helper);
      config.bundle.resources[notices] = 'resources/ffmpeg';
      const path = insideProject(root, join(dir('evidence'), 'nsis.json'));
      writeFileSync(path, JSON.stringify(config));
      await run(process.execPath, [cli, 'bundle', '--ci', '--config', path, '--bundles', 'nsis'], desktop, env);
    }
  }
  const binary = desktopExecutable(root, target);
  console.log('Mixcat desktop', binary);
  console.log('Mixcat engine', bundledEngine(root, binary));
}
