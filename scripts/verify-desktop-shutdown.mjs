import assert from 'node:assert/strict';
import { probeReceipt, runDesktopProbe } from './desktop-probe.ts';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideProject, projectDirectory } from './paths.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = insideProject(root, resolve(process.env.CARGO_TARGET_DIR ?? join(root, '.runtime/migration-task1/target')));
const binary = insideProject(root, resolve(process.env.MIXCAT_DESKTOP_BINARY
  ?? join(target, 'release', process.platform === 'win32' ? 'mixcat-desktop.exe' : 'mixcat-desktop')));
const iterations = Number(process.argv[2] ?? 32);
assert(Number.isSafeInteger(iterations) && iterations > 0 && iterations <= 1000, 'Pass an iteration count from 1 to 1000.');
assert(existsSync(binary), 'Build the candidate desktop before verifying shutdown.');
const session = mkdtempSync(join(projectDirectory(root, '.runtime', 'verification', 'desktop-shutdown'), 'run-'));
const temporary = projectDirectory(session, 'temporary');
const profile = projectDirectory(session, 'cef-profile');
const summary = { ok: false, platform: process.platform, binary, iterations, launches: [] };

try {
  for (let index = 0; index < iterations; index++) {
    const reportPath = join(session, `receipt-${index}.json`);
    const environment = { ...process.env, MIXCAT_ROOT: root, MIXCAT_CEF_PROFILE: profile,
      MIXCAT_VERIFY_REPORT: reportPath, TEMP: temporary, TMP: temporary, TMPDIR: temporary };
    // This test opens the bundled fixture workbench and never connects to a live engine.
    delete environment.MIXCAT_ENGINE_READY;
    delete environment.MIXCAT_VERIFY_ENGINE_PHASE;
    const result = await runDesktopProbe(binary, [], root, environment, session, `launch-${index}.`);
    const { receipt, receiptSaved, receiptError } = probeReceipt(reportPath);
    summary.launches.push({ index, ...result, receiptSaved, receiptError,
      receiptOk: receipt?.ok ?? null, chromiumVersion: receipt?.chromiumVersion ?? null });
    writeFileSync(join(session, 'summary.json'), JSON.stringify(summary, null, 2));
    assert.equal(result.expired, false, `Launch ${index} exceeded its shutdown deadline.`);
    assert.equal(result.code, 0, `Launch ${index} exited with ${result.code ?? result.signal}; receipt saved: ${receiptSaved}.`);
    assert.equal(receiptError, null, `Launch ${index} saved an invalid receipt.`);
    assert.equal(receipt?.ok, true, `Launch ${index} did not save a successful workbench receipt.`);
    assert.equal(receipt.frontend.workspace, true);
    assert.equal(receipt.frontend.sidebar, true);
    assert.equal(receipt.frontend.editor, true);
    assert.equal(receipt.frontend.text, 'Mixcat Rust 工作台输入验证');
    console.log(JSON.stringify({ index, exitCode: result.code, receiptSaved: true }));
  }
  summary.ok = true;
} catch (error) {
  summary.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  writeFileSync(join(session, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ ok: summary.ok, summary: join(session, 'summary.json') }));
}
