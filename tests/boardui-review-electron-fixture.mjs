import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { projectDirectory } from '../src/core/paths.ts';
import { openRendererFixture } from './human-review-electron-fixture.mjs';

export async function openBoarduiReviewFixture(t, prefix) {
  const root = resolve('.');
  const reviewRoot = projectDirectory(root, '.runtime', 'boardui-review');
  const published = join(reviewRoot, 'app');
  const build = join(published, readFileSync(join(published, 'current'), 'utf8'));
  const fixture = mkdtempSync(join(reviewRoot, `${prefix}-electron-`));
  const app = projectDirectory(fixture, 'app');
  for (const name of ['main.cjs', 'index.html', 'renderer.js', 'renderer.css']) {
    const exposedName = name === 'main.cjs' ? 'review-entry.cjs' : name;
    copyFileSync(join(build, name), join(app, exposedName));
  }
  copyFileSync(join(root, 'tests/fixtures/boardui-review-audit.cjs'), join(app, 'main.cjs'));
  const window = await openRendererFixture(root, app);
  t.after(async () => {
    await window.close();
    console.log(JSON.stringify({ fixture }));
    assert.deepEqual(JSON.parse(readFileSync(join(fixture, 'observed-calls.json'), 'utf8')), {
      watching: true, ipc: 0, externalReads: 0, externalWrites: 0, nativeProcesses: 0,
    });
  });
  return window;
}
