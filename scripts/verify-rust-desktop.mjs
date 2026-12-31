import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { insideProject, projectDirectory } from './paths.ts';
import { desktopExecutable } from './desktop-binaries.ts';
import { buildDesktop, dir, env, root, run, scratch, target } from './native-build.mjs';

async function verifyFrontend() {
  const evidence = dir('evidence');
  const record = { ok: false, platform: process.platform, startedAt: new Date().toISOString(), launches: [] };
  const summary = insideProject(scratch, join(evidence, 'frontend.json'));
  const session = mkdtempSync(join(dir('runs'), 'frontend-'));
  record.session = relative(scratch, session);
  let phase;
  try {
    const binary = process.env.MIXCAT_DESKTOP_BINARY
      ? insideProject(root, resolve(process.env.MIXCAT_DESKTOP_BINARY))
      : desktopExecutable(root, target);
    if (!existsSync(binary)) throw Error('Build the desktop before verification.');
    for (phase of ['open', 'reopen']) {
      const report = join(session, phase + '.json');
      let processResult, processError;
      try {
        processResult = await run(binary, [], root, {
          ...env, MIXCAT_ROOT: root, MIXCAT_VERIFY_REPORT: report, MIXCAT_CEF_PROFILE: projectDirectory(session, 'profile'),
          ...(phase === 'reopen' ? { MIXCAT_VERIFY_ENGINE_PHASE: 'review' } : {}),
        }, 90000);
      } catch (error) {
        processError = error;
        processResult = {
          pid: error.pid, startedAt: error.startedAt, finishedAt: error.finishedAt,
          exitCode: error.exitCode, signal: error.signal, timedOut: error.timedOut,
        };
      }
      let result, receiptError;
      const nativeReceipt = join(evidence, basename(session) + '-' + phase + '.native.json');
      try {
        if (existsSync(report)) cpSync(report, nativeReceipt);
        result = JSON.parse(readFileSync(report, 'utf8'));
      } catch (error) { receiptError = String(error); }
      record.launches.push({
        ...result, phase, ...processResult, receiptError,
        nativeReceipt: existsSync(nativeReceipt) ? relative(evidence, nativeReceipt) : undefined,
      });
      writeFileSync(summary, JSON.stringify(record, null, 2) + '\n');
      if (processError) throw processError;
      if (receiptError) throw Error(receiptError);
      const fe = result.frontend;
      if (fe?.workspace !== true || fe?.sidebar !== true || fe?.issueWorkspace !== true)
        throw Error('Missing workspace/sidebar/issueWorkspace UI receipt ' + (fe?.error ?? phase));
      if (phase === 'open'
        ? !fe.startup?.deleteConfirmed
        : (fe.review?.sessionScope !== true || fe.review?.issueSessionScope !== true))
        throw Error('Missing UI receipt ' + (fe?.error ?? phase));
      if (result.ok !== true || !/^\d+\.\d+\.\d+\.\d+$/.test(result.chromiumVersion))
        throw Error('Candidate did not confirm frontend checks and the full Chromium version.');
    }
    if (record.launches[0].chromiumVersion !== record.launches[1].chromiumVersion)
      throw Error('Loaded Chromium version changed between launches.');
    record.chromiumVersion = record.launches[0].chromiumVersion;
    record.ok = true;
  } catch (error) {
    record.failure = { phase, message: String(error), exitCode: error.exitCode, signal: error.signal, timedOut: error.timedOut };
    throw error;
  } finally {
    writeFileSync(summary, JSON.stringify(record, null, 2) + '\n');
    console.log(JSON.stringify(record));
  }
}

if (!['darwin', 'win32'].includes(process.platform)) throw Error('Use Windows or macOS for Mixcat.');
if (process.argv[2] === 'build') await buildDesktop();
else if (process.argv[2] === 'frontend') await verifyFrontend();
else if (process.argv[2] === 'lifecycle') await import('./verify-engine-workbench.mjs');
else throw Error('Usage: node scripts/verify-rust-desktop.mjs build|frontend|lifecycle');
