import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bundledEngine, installedDesktop } from './desktop-binaries.ts';
import { dir, env, root, run, target } from './native-build.mjs';
import { insideProject, projectDirectory } from '../src/core/paths.ts';

if (process.argv[2] !== '--install') throw Error('Use --install to verify a newly built installer.');
const windows = process.platform === 'win32';
if (!windows && process.platform !== 'darwin') throw Error('Use Windows or macOS.');
const folder = insideProject(root, join(target, 'release', 'bundle', windows ? 'nsis' : 'dmg'));
const candidates = readdirSync(folder).filter((file) => file.endsWith(windows ? '-setup.exe' : '.dmg'));
if (candidates.length !== 1) throw Error('Expected one installer for this release.');
const installer = insideProject(root, join(folder, candidates[0]));
// An overlay install could retain a missing engine or media sidecar from a previous run.
const base = mkdtempSync(join(dir('installed'), 'run-'));
const app = insideProject(base, join(base, windows ? 'Mixcat' : 'Mixcat.app'));
if (windows) {
  await run(installer, ['/S', '/NS', '/D=' + app], root, env);
} else {
  const mount = projectDirectory(base, 'mount');
  await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, installer], root, env);
  try {
    await run('/usr/bin/ditto', [join(mount, 'Mixcat.app'), app], root, env);
  } finally {
    await run('/usr/bin/hdiutil', ['detach', mount], root, env);
  }
}
const binary = installedDesktop(root, app);
const engine = bundledEngine(root, binary);
const manifest = insideProject(
  root,
  join(windows ? join(app, 'resources') : join(app, 'Contents', 'Resources'), 'comfy', 'runtime-manifest.json')
);
const media = insideProject(root, join(dirname(binary), windows ? 'ffmpeg.exe' : 'ffmpeg'));
if (!existsSync(binary) || !existsSync(manifest) || !existsSync(media))
  throw Error('The installed desktop or its ComfyUI resources are missing.');
const configuration = { MIXCAT_DESKTOP_BINARY: binary, MIXCAT_ENGINE_BINARY: engine };
await run(process.execPath, ['scripts/verify-rust-desktop.mjs', 'frontend'], root, { ...env, ...configuration });
const evidence = dir('evidence');
const report = JSON.parse(readFileSync(join(evidence, 'frontend.json'), 'utf8'));
if (!report.ok || !report.launches[0]?.frontend.startup?.deleteConfirmed || !report.launches[1]?.frontend.review)
  throw Error('Installed workbench did not finish the settings and project checks.');
const result = { installer, binary, engine, media, chromiumVersion: report.chromiumVersion };
writeFileSync(insideProject(root, join(evidence, 'installation.json')), JSON.stringify(result, null, 2));
if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_ENV) {
  for (const [name, path] of Object.entries(configuration)) {
    if (/[\n\r]/.test(path)) throw Error('Unexpected installation path.');
    appendFileSync(process.env.GITHUB_ENV, name + '=' + path + '\n');
  }
}
console.log(result);
