import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('the configuration check refuses to generate or use implicit project and provider arguments', () => {
  for (const args of [[], ['--project', '.', '--provider', 'id', '--accept-live'], ['--project', '', '--provider', 'id']]) {
    const result = spawnSync(process.execPath, ['scripts/verify-comfy-live.mjs', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage: verify-comfy-live/);
  }
});
