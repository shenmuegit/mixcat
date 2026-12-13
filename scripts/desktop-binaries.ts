import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, readFileSync, chmodSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { insideProject, projectDirectory } from '../src/core/paths.ts';

export function bundledEngine(root: string, desktop: string, platform = process.platform) {
  const name = platform === 'win32' ? 'mixcat-engine.exe' : 'mixcat-engine';
  const path = insideProject(root, join(dirname(desktop), name));
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || !file.size) throw Error('Missing bundled engine ' + path);
  return path;
}

export function macEngineBundle(root: string, target: string, triple: string) {
  if (!/^(aarch64|x86_64)-apple-darwin$/.test(triple)) throw Error('Unexpected macOS Rust host');
  const source = insideProject(root, join(target, 'release', 'mixcat-engine'));
  const base = join(projectDirectory(root, relative(root, target), 'sidecars'), 'mixcat-engine');
  copyFileSync(source, insideProject(root, base + '-' + triple));
  return { bundle: { externalBin: [base] } };
}

export function desktopExecutable(
  root: string,
  target = join(root, '.runtime', 'migration-task1', 'target'),
  platform = process.platform
) {
  const release = insideProject(root, join(target, 'release'));
  if (platform === 'win32') return insideProject(root, join(release, 'mixcat-desktop.exe'));
  if (platform !== 'darwin') throw Error('Mixcat requires Windows or macOS.');
  return installedDesktop(root, join(release, 'bundle', 'macos', 'Mixcat.app'));
}

export function installedDesktop(root: string, installation: string, platform = process.platform) {
  if (platform === 'win32') return insideProject(root, join(installation, 'mixcat-desktop.exe'));
  const contents = insideProject(root, join(installation, 'Contents'));
  const file = insideProject(contents, join(contents, 'Info.plist'));
  const name = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', file], {
    encoding: 'utf8',
  }).trim();
  return insideProject(contents, join(contents, 'MacOS', name));
}

export function windowsBundle(root: string, target: string, triple: string, files: string[]) {
  if (!/^(aarch64|x86_64)-pc-windows-msvc$/.test(triple)) throw Error('Unexpected Windows Rust host');
  const release = insideProject(root, join(target, 'release'));
  if (!files.includes('libcef.dll') || !files.includes('resources.pak') || !files.includes('LICENSE.txt'))
    throw Error('Missing Windows CEF runtime inventory');
  const resources: Record<string, string> = {};
  for (const name of files) {
    const path = insideProject(release, join(release, name));
    const file = lstatSync(path);
    if (!file.isFile() || !file.size) throw Error('Missing runtime file ' + name);
    resources[path] = name;
  }
  resources[insideProject(root, join(root, 'resources', 'comfy'))] = 'resources/comfy';
  const base = join(projectDirectory(root, relative(root, target), 'sidecars'), 'mixcat-engine');
  copyFileSync(
    bundledEngine(root, join(release, 'mixcat-desktop.exe'), 'win32'),
    insideProject(root, base + '-' + triple + '.exe')
  );
  // The alpha bundler's built-in file list still requires libEGL.dll. The
  // locked Chromium distribution supplies its own list, including locales.
  return {
    bundle: {
      useLocalToolsDir: true,
      cef: { embed: false },
      resources,
      externalBin: [base],
      windows: { webviewInstallMode: { type: 'skip' }, nsis: { installMode: 'currentUser', compression: 'zlib' } },
    },
  };
}

// SHA-256 of the uncompressed release assets published at
// https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1
const mediaChecksums: Record<string, string> = {
  'darwin-arm64': 'a90e3db6a3fd35f6074b013f948b1aa45b31c6375489d39e572bea3f18336584',
  'darwin-x64': 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894',
  'win32-x64': '04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00',
};

export function stageMediaTool(root: string, target: string, triple: string) {
  const key = process.platform + '-' + process.arch;
  if (!mediaChecksums[key] || !/^(aarch64|x86_64)-(apple-darwin|pc-windows-msvc)$/.test(triple))
    throw Error('Unsupported native media target ' + triple);
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const source = insideProject(root, join(root, 'node_modules', 'ffmpeg-static', 'ffmpeg' + suffix));
  if (createHash('sha256').update(readFileSync(source)).digest('hex') !== mediaChecksums[key])
    throw Error('FFmpeg checksum mismatch. Install the locked native release.');
  const base = join(projectDirectory(root, relative(root, target), 'sidecars'), 'ffmpeg');
  const binary = insideProject(root, base + '-' + triple + suffix);
  copyFileSync(source, binary);
  if (!suffix) chmodSync(binary, 0o755);
  const notices = projectDirectory(root, relative(root, target), 'media-notices');
  for (const name of ['README', 'LICENSE']) {
    copyFileSync(insideProject(root, source + '.' + name), insideProject(root, join(notices, name)));
  }
  return base;
}
