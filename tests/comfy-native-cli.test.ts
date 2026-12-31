import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { projectDirectory } from '../scripts/paths.ts';
test('the maintenance CLI reports its native usage before attempting to load a desktop runtime', () => {
  const child = spawnSync(process.execPath, ['scripts/comfy-maintain.mjs'], {
    cwd: resolve('.'),
    encoding: 'utf8',
    env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
  });
  assert.equal(child.status, 1);
  assert.match(child.stdout + child.stderr, /Usage: comfy-maintain PROJECT prepare MANIFEST TAG SHA/);
  assert.doesNotMatch(child.stdout + child.stderr, /Cannot find.*electron|comfy-maintenance-launch/);
});
test('the maintenance CLI requires project.sqlite and rejects retired workflow.sqlite directories', () => {
  const base = mkdtempSync(join(projectDirectory(resolve('.'), '.runtime', 'verification'), 'comfy-cli-'));
  const runCli = () => spawnSync(
    process.execPath,
    ['scripts/comfy-maintain.mjs', base, 'rollback', 'a'.repeat(64)],
    {
      cwd: resolve('.'),
      encoding: 'utf8',
      env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1', MIXCAT_DESKTOP_BINARY: join(base, 'missing-desktop.exe') },
    },
  );
  try {
    mkdirSync(join(base, '.mixcat', 'state'), { recursive: true });
    writeFileSync(join(base, '.mixcat', 'state', 'workflow.sqlite'), '');
    const rejected = runCli();
    assert.equal(rejected.status, 1);
    assert.match(rejected.stdout + rejected.stderr, /只接受已存在的 Mixcat 项目/);

    rmSync(join(base, '.mixcat', 'state', 'workflow.sqlite'));
    writeFileSync(join(base, '.mixcat', 'state', 'project.sqlite'), '');
    const accepted = runCli();
    assert.equal(accepted.status, 1);
    assert.match(accepted.stdout + accepted.stderr, /Build the Rust desktop before running Comfy commands/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
test('native verification rejects unknown arguments before touching a project or launching a runtime', () => {
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/verify-comfy-native-live.ts', '--native-only', '--unknown'],
    { cwd: resolve('.'), encoding: 'utf8', env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' } }
  );
  assert.equal(child.status, 1);
  assert.match(child.stdout + child.stderr, /Usage: verify-comfy-native-live/);
  assert.doesNotMatch(child.stdout + child.stderr, /Cannot find.*electron/);
});
