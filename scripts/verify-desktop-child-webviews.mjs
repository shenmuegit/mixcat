import assert from 'node:assert/strict';
import { runDesktopProbe } from './desktop-probe.ts';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideProject, projectDirectory } from '../src/core/paths.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = insideProject(root, resolve(process.env.CARGO_TARGET_DIR ?? join(root, '.runtime/migration-task1/target')));
const name = process.platform === 'win32' ? 'child-webviews.exe' : 'child-webviews';
const binary = insideProject(root, join(target, 'release', name));
assert(existsSync(binary), 'Build --bin child-webviews --features cef-child-verification before running this check.');
const session = mkdtempSync(join(projectDirectory(root, '.runtime', 'verification', 'child-webview-runner'), 'run-'));
const temporary = projectDirectory(session, 'temporary');
const summary = { ok: false, platform: process.platform, binary };
try {
  const env = { ...process.env, MIXCAT_ROOT: root, TEMP: temporary, TMP: temporary, TMPDIR: temporary };
  const result = await runDesktopProbe(binary, [], root, env, session);
  Object.assign(summary, result);
  assert.equal(result.expired, false, 'The child webviews did not complete their bridge roundtrips.');
  assert.equal(result.code, 0, 'The multi-webview native process did not exit cleanly.');
  const output = readFileSync(join(session, 'stdout.log'), 'utf8');
  const line = output.split(/\r?\n/).find(line => line.startsWith('child webview receipt: '));
  assert(line, 'The native child-webview receipt is missing.');
  let reportedPath = line.slice('child webview receipt: '.length);
  if (reportedPath.startsWith('\\\\?\\')) reportedPath = reportedPath.slice(4);
  const receiptPath = insideProject(root, reportedPath);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  const labels = ['probe-left', 'probe-main', 'probe-right'];
  assert.equal(receipt.ok, true);
  assert.equal(receipt.windows, 1);
  assert.equal(receipt.visible, true);
  assert.deepEqual(receipt.children, labels);
  assert.deepEqual(receipt.roundtrips, labels);
  for (const label of labels) assert(receipt.viewSizes[label][0] > 0 && receipt.viewSizes[label][1] > 0);
  assert.match(receipt.chromiumVersion, /^\d+\.\d+\.\d+\.\d+$/);
  Object.assign(summary, { ok: true, receipt, receiptPath });
} catch (error) {
  summary.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  writeFileSync(join(session, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ ok: summary.ok, summary: join(session, 'summary.json') }));
}
