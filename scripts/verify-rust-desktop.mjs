import { spawn, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideProject, projectDirectory } from '../src/core/paths.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = projectDirectory(root, '.runtime', 'migration-task1');
const dir = (...parts) => projectDirectory(scratch, ...parts);
const target = dir('target');
const desktop = join(root, 'native', 'desktop');
const tmp = dir('tmp');
const env = {
  ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
  CARGO_HOME: dir('cache', 'cargo'), CARGO_TARGET_DIR: target, CEF_PATH: dir('cache', 'cef'),
  npm_config_cache: dir('cache', 'npm'),
};

function run(command, args, cwd, environment, timeout) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, env: environment, stdio: 'inherit', windowsHide: true });
    let expired = false;
    const timer = timeout && setTimeout(() => { expired = true; child.kill(); }, timeout);
    child.once('error', error => { clearTimeout(timer); fail(error); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (expired || code !== 0) fail(Object.assign(Error(`${command} exited with ${expired ? 'timeout' : code ?? signal}`), { exitCode: code, signal, timedOut: expired }));
      else done();
    });
  });
}

async function buildCandidate() {
  Object.assign(process.env, env);
  const { build } = await import('vite');
  const outDir = dir('frontend-dist');
  await build({
    configFile: join(root, 'vite.config.ts'),
    root: join(desktop, 'frontend'), cacheDir: dir('cache', 'vite'),
    publicDir: join(root, 'public'), build: { outDir },
  });
  const assets = fileURLToPath(new URL('./fonts', import.meta.resolve('@excalidraw/excalidraw')));
  cpSync(assets, projectDirectory(outDir, 'excalidraw', 'fonts'), { recursive: true });
  if (process.platform === 'darwin') {
    await run(process.execPath, [join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js'), 'build', '--bundles', 'app', '--', '--locked'], desktop, env);
  } else {
    await run('cargo', ['build', '--release', '--locked', '--manifest-path', join(desktop, 'Cargo.toml')], root, env);
  }
}

function executable() {
  if (process.platform === 'win32') return join(target, 'release', 'mixcat-desktop.exe');
  const contents = join(target, 'release', 'bundle', 'macos', 'Mixcat.app', 'Contents');
  const name = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', join(contents, 'Info.plist')], { encoding: 'utf8' }).trim();
  return insideProject(contents, join(contents, 'MacOS', name));
}

async function verifyFrontend() {
  const evidence = dir('evidence');
  const record = { ok: false, platform: process.platform, launches: [] };
  const summary = insideProject(scratch, join(evidence, 'frontend.json'));
  const session = mkdtempSync(join(dir('runs'), 'frontend-'));
  let phase;
  try {
    const binary = executable();
    if (!existsSync(binary)) throw Error('Build the candidate desktop before verification.');
    for (phase of ['open', 'reopen']) {
      const report = join(session, phase + '.json');
      await run(binary, [], root, {
        ...env, MIXCAT_VERIFY_REPORT: report, MIXCAT_CEF_PROFILE: projectDirectory(session, 'profile'),
      }, 90000);
      const result = JSON.parse(readFileSync(report, 'utf8'));
      if (result.ok !== true || !/^\d+\.\d+\.\d+\.\d+$/.test(result.chromiumVersion))
        throw Error('Candidate did not confirm frontend checks and the full Chromium version.');
      record.launches.push({ phase, exitCode: 0, ...result });
    }
    if (record.launches[0].chromiumVersion !== record.launches[1].chromiumVersion)
      throw Error('Loaded Chromium version changed between launches.');
    record.chromiumVersion = record.launches[0].chromiumVersion;
    record.ok = true;
  } catch (error) {
    record.failure = { phase, message: String(error), exitCode: error.exitCode, signal: error.signal, timedOut: error.timedOut };
    throw error;
  } finally {
    writeFileSync(summary, JSON.stringify(record, null, 2) + '\n');
    console.log(JSON.stringify(record));
  }
}

if (!['darwin', 'win32'].includes(process.platform)) throw Error('Use Windows or macOS for this candidate.');
if (process.argv[2] === 'build') await buildCandidate();
else if (process.argv[2] === 'frontend') await verifyFrontend();
else throw Error('Usage: node scripts/verify-rust-desktop.mjs build|frontend');
