import { copyFileSync, lstatSync } from 'node:fs';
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
  const base = join(projectDirectory(root, relative(root,target), 'sidecars'), 'mixcat-engine');
  copyFileSync(source, insideProject(root, base + '-' + triple));
  return { bundle: { externalBin: [base] } };
}
