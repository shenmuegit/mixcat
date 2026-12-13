import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { projectDirectory } from '../src/core/paths.js';
import { probeReceipt, runDesktopProbe } from '../scripts/desktop-probe.ts';

test('probe keeps a nonzero exit, the complete log tail and a broken receipt independently', async () => {
  const dir = mkdtempSync(join(projectDirectory(process.cwd(), '.runtime', 'verification', 'desktop-probe'), 'case-'));
  const receipt = join(dir, 'report.json');
  const env = { ...process.env, TEMP: dir, TMPDIR: dir, TMP: dir };
  const result = await runDesktopProbe(process.execPath, ['-e',
    'process.stdout.write("x".repeat(128*1024)+"最终回执");process.exitCode=7;',
  ], process.cwd(), env, dir);
  assert.equal(result.code, 7);
  assert.equal(result.expired, false);
  assert(readFileSync(join(dir, 'stdout.log'), 'utf8').endsWith('最终回执'));
  assert.equal(probeReceipt(receipt).receiptSaved, false);
  writeFileSync(receipt, '{"ok":');
  const bad = probeReceipt(receipt);
  assert.equal(bad.receiptSaved, true);
  assert.equal(bad.receipt, null);
  assert(bad.receiptError);
  writeFileSync(receipt, '{"ok":true}');
  assert.equal(probeReceipt(receipt).receipt?.ok, true);
});
