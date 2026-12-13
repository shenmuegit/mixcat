import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.ts';
import { bundledEngine, macEngineBundle } from '../scripts/desktop-binaries.ts';

test('macOS launches the embedded engine, even when a loose release executable exists', () => {
  const root = mkdtempSync(join(projectDirectory(process.cwd(), '.runtime', 'verification'), 'mac-bundle-'));
  const target = projectDirectory(root, 'target');
  const release = projectDirectory(root, 'target', 'release');
  const directory = projectDirectory(release, 'bundle', 'macos', 'Mixcat.app', 'Contents', 'MacOS');
  const desktop = join(directory, 'Mixcat');
  writeFileSync(desktop, 'desktop');
  writeFileSync(join(release, 'mixcat-engine'), 'engine');
  assert.throws(() => bundledEngine(root, desktop, 'darwin'), /mixcat-engine/);
  const config = macEngineBundle(root, target, 'aarch64-apple-darwin');
  assert.equal(config.bundle.externalBin.length, 1);
  const [source] = config.bundle.externalBin;
  assert.ok(source.endsWith('mixcat-engine'));
  const engine = join(directory, 'mixcat-engine');
  copyFileSync(source + '-aarch64-apple-darwin', engine);
  assert.equal(bundledEngine(root, desktop, 'darwin'), engine);
});

test('Windows loads mixcat-engine.exe from the desktop directory', () => {
  const root = mkdtempSync(join(projectDirectory(process.cwd(), '.runtime', 'verification'), 'win-bundle-'));
  const engine = join(root, 'mixcat-engine.exe');
  writeFileSync(engine, 'engine');
  assert.equal(bundledEngine(root, join(root,'mixcat-desktop.exe'), 'win32'), engine);
});
