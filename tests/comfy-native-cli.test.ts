import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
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
