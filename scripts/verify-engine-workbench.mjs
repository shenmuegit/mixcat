import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { openSync, closeSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideProject, projectDirectory } from '../src/core/paths.ts';
import { bundledEngine } from './desktop-binaries.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = projectDirectory(root, '.runtime', 'migration-task1');
const session = mkdtempSync(join(projectDirectory(scratch, 'engine-workbench'), 'run-'));
const temporary = projectDirectory(session, 'temporary');
const environment = {
  ...process.env, MIXCAT_ROOT: root,
  TMP: temporary, TEMP: temporary, TMPDIR: temporary,
  TSX_DISABLE_CACHE: '1', NODE_DISABLE_COMPILE_CACHE: '1',
};
delete environment.MIXCAT_ENGINE_READY;
delete environment.MIXCAT_VERIFY_ENGINE_PHASE;
const target = insideProject(root, resolve(process.env.CARGO_TARGET_DIR ?? join(scratch, 'target')));
let desktopBinary;
if (process.env.MIXCAT_DESKTOP_BINARY) {
  desktopBinary = insideProject(root, resolve(process.env.MIXCAT_DESKTOP_BINARY));
} else if (process.platform === 'win32') {
  desktopBinary = join(target, 'release', 'mixcat-desktop.exe');
} else if (process.platform === 'darwin') {
  const contents = join(target, 'release', 'bundle', 'macos', 'Mixcat.app', 'Contents');
  const name = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', join(contents, 'Info.plist')], { encoding: 'utf8' }).trim();
  desktopBinary = insideProject(contents, join(contents, 'MacOS', name));
} else {
  throw Error('Use Windows or macOS for the connected workbench verification.');
}
const engineBinary = process.env.MIXCAT_ENGINE_BINARY
  ? insideProject(root, resolve(process.env.MIXCAT_ENGINE_BINARY))
  : bundledEngine(root, desktopBinary);
for (const binary of [engineBinary, desktopBinary]) {
  if (!existsSync(binary)) throw Error('Build both the independent engine and candidate desktop before verification.');
}

function run(command, args, env, label, timeout = 90_000) {
  return new Promise((done, fail) => {
    const output = openSync(join(session, label + '.stdout.log'), 'w');
    const errors = openSync(join(session, label + '.stderr.log'), 'w');
    const child = spawn(command, args, { cwd: root, env, windowsHide: true, stdio: ['ignore', output, errors] });
    let expired = false;
    let finished = false;
    const timer = setTimeout(() => { expired = true; child.kill(); }, timeout);
    const finish = error => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      closeSync(output); closeSync(errors);
      error ? fail(error) : done();
    };
    child.once('error', finish);
    child.once('exit', (code, signal) => finish(expired || code !== 0
      ? Error(label + ' exited with ' + (expired ? 'timeout' : code ?? signal)) : null));
  });
}

function startEngine(workbench, env = environment) {
  const errors = openSync(join(session, 'engine.stderr.log'), 'w');
  const child = spawn(engineBinary, ['--workbench', workbench], {
    cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', errors],
  });
  closeSync(errors);
  const ready = new Promise((done, fail) => {
    let buffer = '';
    let finished = false;
    const timer = setTimeout(() => reject('Engine readiness deadline exceeded'), 20_000);
    function reject(message) {
      if (finished) return;
      finished = true; clearTimeout(timer); fail(Error(message));
    }
    child.once('error', () => reject('Could not start the independent engine.'));
    child.once('exit', () => reject('The independent engine exited before readiness.'));
    child.stdout.on('data', data => {
      if (finished) return;
      buffer += data.toString('utf8');
      if (buffer.length > 2048) { reject('Engine readiness frame exceeded its limit.'); return; }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const message = JSON.parse(buffer.slice(0, newline));
        if (message.type !== 'ready'
          || !/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(message.address)
          || Number(message.address.split(':')[1]) > 65535
          || !/^[a-f0-9]{64}$/.test(message.token)) throw Error('Invalid engine readiness data.');
        finished = true; clearTimeout(timer); buffer = ''; done(message);
      } catch { reject('Invalid engine readiness data.'); }
    });
  });
  return { child, ready };
}

function readProject(ready, projectId) {
  return new Promise((done, fail) => {
    const [host, port] = ready.address.split(':');
    const socket = createConnection({ host, port: Number(port) });
    const id = 'verify-background-' + crypto.randomUUID();
    let buffer = '', finished = false;
    function finish(error, value) {
      if (finished) return;
      finished = true; socket.destroy();
      error ? fail(error) : done(value);
    }
    socket.setTimeout(10_000, () => finish(Error('The background snapshot exceeded its deadline.')));
    socket.once('error', () => finish(Error('Could not read the continuing engine.')));
    socket.once('connect', () => socket.write(JSON.stringify({ token: ready.token, id,
      envelope: { id, command: { type: 'snapshot', projectId, background: true } },
    }) + '\n'));
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, newline));
        if (reply.id !== id || reply.error || !reply.result?.snapshot?.selected) throw Error('Invalid background snapshot.');
        finish(null, reply.result.snapshot.selected);
      } catch { finish(Error('The continuing engine did not return the project.')); }
    });
    socket.once('end', () => finish(Error('The background snapshot ended without a reply.')));
  });
}

async function verifyLifecycle(ready, expected) {
  const launches = [];
  for (const phase of ['running', 'completed']) {
    const reportPath = join(session, 'workflow-' + phase + '.json');
    await run(desktopBinary, [], {
      ...environment,
      MIXCAT_ENGINE_READY: JSON.stringify(ready),
      MIXCAT_VERIFY_REPORT: reportPath,
      MIXCAT_VERIFY_ENGINE_PHASE: phase,
      MIXCAT_CEF_PROFILE: projectDirectory(session, 'cef-profile'),
    }, 'workflow-' + phase);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.frontend.source, 'rust-engine');
    assert.equal(report.frontend.workflow.phase, phase);
    assert.equal(report.frontend.workflow.threadId, 'thread-existing');
    assert.equal(report.frontend.workflow.turnId, 'turn-1');
    assert.equal(engine.child.exitCode, null);
    launches.push(report);
    if (phase === 'running') {
      const before = await readProject(ready, expected.project.id);
      const task = before.tasks.find(task => task.id === report.frontend.workflow.taskId);
      assert.equal(task.status, 'running');
      // Release the native result after the running-task desktop has exited.
      writeFileSync(insideProject(root, join(expected.project.root, 'release-turn')), 'complete');
      const deadline = Date.now() + 30_000;
      let completed = false;
      while (Date.now() < deadline) {
        const snapshot = await readProject(ready, expected.project.id);
        if (snapshot.tasks.find(candidate => candidate.id === task.id)?.status === 'completed'
          && snapshot.conversation.some(entry => entry.taskId === task.id && entry.text === '独立引擎执行完成')) {
          completed = true; break;
        }
        await new Promise(done => setTimeout(done, 100));
      }
      assert.equal(completed, true, 'the same task finishes while no desktop is running');
    }
  }
  const started = launches[0].frontend.workflow, restored = launches[1].frontend.workflow;
  assert.equal(restored.taskId, started.taskId);
  assert.equal(restored.output, '独立引擎执行完成');
  assert.equal(launches[0].chromiumVersion, launches[1].chromiumVersion);
  return { enginePid: engine.child.pid, taskId: started.taskId, threadId: started.threadId,
    turnId: started.turnId, completedWhileClosed: true, launches };
}

const summary = { ok: false, platform: process.platform, source: 'rust-engine', launches: [] };
let engine;
try {
  const workbench = projectDirectory(session, 'workbench');
  await run(process.execPath, ['--import', 'tsx', 'native/engine/tests/generate-project.ts', workbench], environment, 'generate-project');
  const expected = JSON.parse(readFileSync(join(workbench, 'expected.json'), 'utf8')).snapshot.selected;
  const projectRoot = insideProject(workbench, expected.project.root);
  const hostHome = projectDirectory(workbench, 'host-codex');
  writeFileSync(join(hostHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-access', account_id: 'fixture-account' } }));
  for (const directory of [workbench, projectRoot]) {
    copyFileSync(join(root, 'native/engine/tests/workflow-server.cjs'), insideProject(root, join(directory, 'app-server')));
  }
  engine = startEngine(workbench, { ...environment, MIXCAT_CODEX: process.execPath, MIXCAT_HOST_CODEX_HOME: hostHome });
  const ready = await engine.ready;
  // The token is passed to the native host only, never to a page or evidence file.
  for (const phase of ['open', 'reopen']) {
    const reportPath = join(session, phase + '.json');
    await run(desktopBinary, [], {
      ...environment,
      MIXCAT_ENGINE_READY: JSON.stringify(ready),
      MIXCAT_VERIFY_REPORT: reportPath,
      MIXCAT_CEF_PROFILE: projectDirectory(session, 'cef-profile'),
    }, 'desktop-' + phase);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    const frontend = report.frontend;
    assert.equal(report.ok, true);
    assert.equal(frontend.source, 'rust-engine');
    assert.equal(frontend.engineProject.id, expected.project.id);
    assert.equal(frontend.engineProject.name, expected.project.name);
    assert.equal(frontend.engineProject.root, expected.project.root);
    assert.equal(frontend.engineProject.nodeId, expected.nodes[0].id);
    assert.equal(frontend.engineProject.nodeName, expected.nodes[0].name);
    assert.deepEqual(frontend.engineProject.taskIds, expected.tasks.map(task => task.id));
    assert.deepEqual(frontend.engineProject.conversation, expected.conversation.map(entry => ({ id: entry.id, text: entry.text })));
    assert.equal(frontend.receiptStatus, 'succeeded');
    assert.equal(engine.child.exitCode, null);
    summary.launches.push({ phase, exitCode: 0, engineStillRunning: true, ...report });
  }
  assert.equal(summary.launches[0].chromiumVersion, summary.launches[1].chromiumVersion);
  summary.lifecycle = await verifyLifecycle(ready, expected);
  summary.ok = true;
} catch (error) {
  summary.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  if (engine?.child.pid && engine.child.exitCode === null) {
    const stopped = new Promise(resolveExit => engine.child.once('exit', resolveExit));
    if (engine.child.kill()) await stopped;
  }
  const summaryPath = join(session, 'summary.json');
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({ ok: summary.ok, summary: summaryPath }));
}
