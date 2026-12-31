import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { openSync, closeSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { insideProject, projectDirectory } from './paths.ts';
import { bundledEngine } from './desktop-binaries.ts';

const SESSION_TOOLS = [
  'get_project_context',
  'read_history',
  'request_review',
  'get_review',
  'search_project_items',
  'get_project_item',
  'update_project_item',
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lifecycle = process.argv[2] === 'lifecycle';
const background = process.argv[2] === 'background';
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
      if (error && env.MIXCAT_VERIFY_REPORT) {
        const milestones = readFileSync(join(session, label + '.stdout.log'), 'utf8').split(/\r?\n/)
          .filter(line => /^(desktop ready|workbench page loaded|workbench verification (started|result received|receipt saved))$/.test(line));
        const folder = join(session, '.mixcat', 'canvases', 'exports');
        summary.failedLaunch = {
          label, milestones, panelPages, receiptSaved: existsSync(env.MIXCAT_VERIFY_REPORT),
          canvasExports: existsSync(folder) ? readdirSync(folder).filter(name => /\.(excalidraw|svg|png)$/.test(name)).length : 0,
        };
      }
      error ? fail(error) : done();
    };
    child.once('error', finish);
    child.once('exit', (code, signal) => finish(expired || code !== 0
      ? Error(label + ' exited with ' + (expired ? 'timeout' : code ?? signal)) : null));
  });
}

function startEngine(workbench, env = environment) {
  const errors = openSync(join(session, 'engine.stderr.log'), 'w');
  const args = ['--workbench', workbench];
  if (background) {
    // Model a fresh login that cannot inherit the desktop's CLI environment.
    args.push('--background', '--codex', process.execPath);
    env = { ...env };
    for (const key of Object.keys(env)) {
      if (/^(path|mixcat_codex)$/i.test(key)) delete env[key];
    }
    env.PATH = temporary;
  }
  const child = spawn(engineBinary, args, {
    cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', errors],
  });
  closeSync(errors);
  if (background) return { child, ready: new Promise((done, fail) => {
    child.once('spawn', done);
    child.once('error', fail);
  }) };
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

function readCommand(ready, command) {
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
      envelope: { id, command },
    }) + '\n'));
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, newline));
        if (reply.id !== id || reply.error || !reply.result?.snapshot) throw Error('Invalid background snapshot.');
        finish(null, reply.result);
      } catch { finish(Error('The continuing engine did not return the project.')); }
    });
    socket.once('end', () => finish(Error('The background snapshot ended without a reply.')));
  });
}

async function readProject(ready, projectId) {
  return (await readCommand(ready,{ type:'snapshot', projectId, background:true })).snapshot.selected;
}

async function scheduledResult(ready, scheduled, closedAt) {
  const due = Date.parse(scheduled.at);
  assert(due > closedAt, 'The desktop must be closed before the scheduled trigger');
  const deadline = due + 60_000;
  while (Date.now() <= deadline) {
    if (Date.now() >= due) {
      const {feed} = await readCommand(ready, {type:'list_feed_runs', collectionId:scheduled.collectionId});
      const completed = feed.runs.items.find(run=>run.trigger==='schedule' && run.status==='completed');
      if (completed) {
        assert(Date.parse(completed.createdAt) >= closedAt);
        const results = await readCommand(ready, {type:'list_feed_results', collectionId:scheduled.collectionId, runId:completed.id});
        assert.equal(results.feed.results.items.length, 1);
        return { collectionId:scheduled.collectionId, runId:completed.id, entryId:results.feed.results.items[0].entryId,
          dueAt:scheduled.at, closedAt:new Date(closedAt).toISOString(), completedAt:completed.completedAt };
      }
    }
    await new Promise(done=>setTimeout(done, Math.max(100,Math.min(1000, due-Date.now()))));
  }
  throw Error('The scheduled collection did not complete while the workbench was closed.');
}

function seedStateDatabase(dbPath, schemaVersion, body) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE project_state (
        id INTEGER PRIMARY KEY CHECK(id=1),
        schema_version INTEGER NOT NULL,
        body TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO project_state(id, schema_version, body) VALUES(1, ?, ?)').run(schemaVersion, JSON.stringify(body));
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }
}

function seedWorkbenchProjects(workbench) {
  const projectRoot = projectDirectory(workbench, '项目 空间');
  projectDirectory(projectRoot, '.mixcat', 'state');
  const sessionDefinition = {
    id: 'default-session',
    kind: 'chat',
    primaryIssueId: null,
    name: '默认会话',
    instructions: 'Read the document',
    tools: [...SESSION_TOOLS],
    revision: 1,
    model: null,
    reasoningEffort: null,
    skills: [],
    plugins: [],
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
  };
  const projectSummary = {
    id: 'project-fixture',
    name: '已有项目',
    root: projectRoot,
    status: 'completed',
    mode: 'codex',
    updatedAt: '2026-12-11T00:00:00.000Z',
  };
  const stored = {
    project: projectSummary,
    management: {
      revision: 1,
      items: [{
        id: 'issue-1',
        kind: 'issue',
        number: 1,
        title: '验证 Issue 执行工作区',
        body: '验证单屏进入 Issue 专属会话',
        acceptance: '顶栏与会话面板正常渲染',
        status: 'open',
        priority: 'normal',
        ownerId: 'agent',
        parentId: null,
        position: 0,
        issueType: 'task',
        path: null,
        archived: false,
        revision: 1,
        createdAt: '2026-12-11T00:00:00.000Z',
        updatedAt: '2026-12-11T00:00:00.000Z',
        comments: [],
      }],
      events: [],
      receipts: [],
    },
    sessions: [{ ...sessionDefinition, threads: { codex: 'thread-existing' }, status: 'completed' }],
    tasks: [{
      id: 'task-existing',
      sessionId: 'default-session',
      instruction: '检查已有正文',
      status: 'completed',
      nativeThreadId: 'thread-existing',
      turnId: 'turn-existing',
      attempt: 1,
      input: null,
      result: { text: '审阅完成' },
      error: null,
      createdAt: '2026-12-11T00:00:00.000Z',
      finishedAt: '2026-12-11T00:00:00.000Z',
      runId: 'run-private',
      sessionSnapshot: sessionDefinition,
      mode: 'codex',
    }],
    activities: [],
    conversation: [{
      id: 'output-existing',
      seq: 1,
      sessionId: 'default-session',
      taskId: 'task-existing',
      nativeThreadId: 'thread-existing',
      turnId: 'turn-existing',
      itemId: 'message-existing',
      direction: 'output',
      source: { kind: 'session', sessionId: 'default-session', name: '默认会话' },
      content: { type: 'agentMessage', text: '原始会话正文' },
      text: '原始会话正文',
      createdAt: '2026-12-11T00:00:00.000Z',
      status: 'completed',
      rawItem: { type: 'agentMessage', text: '原始会话正文' },
      nativeRole: 'assistant',
    }],
    humanReviews: [],
  };
  seedStateDatabase(join(projectRoot, '.mixcat', 'state', 'project.sqlite'), 1, stored);

  const legacyRoot = projectDirectory(workbench, '旧版项目');
  projectDirectory(legacyRoot, '.mixcat', 'state');
  projectDirectory(legacyRoot, 'docs');
  const legacyDocContent = '# 旧版保留文档\n升级后自动发现\n';
  writeFileSync(join(legacyRoot, 'docs', 'legacy-keep.md'), legacyDocContent);
  seedStateDatabase(join(legacyRoot, '.mixcat', 'state', 'workflow.sqlite'), 4, {
    project: {
      id: 'legacy-old-id',
      name: '旧版升级项目',
      root: legacyRoot,
      status: 'idle',
      mode: 'codex',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    nodes: [{ id: 'plan', name: '规划' }],
    edges: [],
    tasks: [],
  });

  const uiCreatedRoot = projectDirectory(workbench, 'CEF界面新建项目');
  const clientDir = projectDirectory(workbench, '.runtime', 'client');
  writeFileSync(join(clientDir, 'projects.json'), JSON.stringify([projectRoot, legacyRoot]));

  return {
    expected: {
      project: projectSummary,
      sessions: [{ ...sessionDefinition, nativeThreadId: 'thread-existing', status: 'completed' }],
      tasks: stored.tasks,
      conversation: stored.conversation,
    },
    projectRoot,
    legacyRoot,
    uiCreatedRoot,
    legacyDocContent,
  };
}

async function verifyLegacyUpgrade(ready, legacyRoot, legacyDocContent) {
  assert.equal(existsSync(join(legacyRoot, '.mixcat', 'state', 'workflow.sqlite')), false, 'Legacy workflow.sqlite must be cleaned');
  assert.equal(existsSync(join(legacyRoot, '.mixcat', 'state', 'project.sqlite')), true, 'Upgraded project.sqlite must be initialized');
  assert.equal(readFileSync(join(legacyRoot, 'docs', 'legacy-keep.md'), 'utf8'), legacyDocContent, 'User markdown files outside .mixcat must remain untouched');
  const listed = await readCommand(ready, { type: 'snapshot' });
  const upgraded = listed.snapshot.projects.find(item => item.root === legacyRoot);
  assert.ok(upgraded && !upgraded.unavailable, 'Upgraded legacy project must be available');
  assert.equal(upgraded.name, '旧版升级项目');
  const selected = await readProject(ready, upgraded.id);
  assert.equal(selected.sessions.length, 1);
  assert.equal(selected.sessions[0].kind, 'chat');
  assert.equal(selected.sessions[0].name, '默认会话');
  const docs = await readCommand(ready, { type: 'search_project_items', projectId: upgraded.id, query: { kind: 'document' } });
  assert.equal(docs.projectItems?.items.some(item => item.path === 'docs/legacy-keep.md'), true, 'Existing markdown documents must be rediscovered');
  return { projectId: upgraded.id, sessionId: selected.sessions[0].id, discoveredDocument: 'docs/legacy-keep.md' };
}

async function verifyLifecycle(ready, workbench, expected, scheduled) {
  const launches = [];
  let collection;
  for (const phase of ['running', 'completed']) {
    const reportPath = join(session, 'session-' + phase + '.json');
    await run(desktopBinary, [], {
      ...environment,
      ...(lifecycle ? { MIXCAT_VERIFY_WORKBENCH: workbench, MIXCAT_VERIFY_ENGINE_BINARY: engineBinary }
        : { MIXCAT_ENGINE_READY: JSON.stringify(ready) }),
      MIXCAT_VERIFY_REPORT: reportPath,
      MIXCAT_VERIFY_ENGINE_PHASE: phase,
      MIXCAT_CEF_PROFILE: projectDirectory(session, 'cef-profile'),
    }, 'session-' + phase);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.frontend.source, 'rust-engine');
    assert.equal(report.frontend.workflow.phase, phase);
    assert.equal(report.frontend.workflow.sessionId, expected.sessions[0].id);
    assert.equal(report.frontend.workflow.nativeThreadId, 'thread-existing');
    assert.equal(report.frontend.workflow.turnId, 'turn-1');
    if (lifecycle) assert.equal(report.enginePid, engine.child.pid);
    assert.equal(engine.child.exitCode, null);
    launches.push(report);
    if (phase === 'running') {
      const closedAt = Date.now();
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
      if (scheduled) collection = await scheduledResult(ready, scheduled, closedAt);
    }
  }
  const started = launches[0].frontend.workflow, restored = launches[1].frontend.workflow;
  assert.equal(restored.taskId, started.taskId);
  assert.equal(restored.output, '独立引擎执行完成');
  assert.equal(launches[0].chromiumVersion, launches[1].chromiumVersion);
  if (collection) {
    const visible = launches[1].frontend.scheduled;
    assert.equal(visible?.runId, collection.runId);
    assert.equal(visible.entryId, collection.entryId);
    assert.equal(visible.collectionId, collection.collectionId);
    assert.equal(visible.rendered,true);
  }
  const issueExecution = launches[1].frontend.issueExecution;
  assert.ok(issueExecution?.issueId && issueExecution?.sessionId, 'Missing real CEF lazy Issue session execution receipt');
  assert.equal(issueExecution.sessionKind, 'issue');
  assert.equal(issueExecution.primaryIssueId, issueExecution.issueId);
  assert.equal(issueExecution.status, 'completed');
  const fixtureAfter = await readProject(ready, expected.project.id);
  const persistedIssueSessions = fixtureAfter.sessions.filter(
    candidate => candidate.kind === 'issue' && candidate.primaryIssueId === issueExecution.issueId,
  );
  assert.equal(persistedIssueSessions.length, 1, 'Engine must persist exactly one 1:1 Issue session');
  assert.equal(persistedIssueSessions[0].id, issueExecution.sessionId);

  const uiCreated = launches[1].frontend.uiCreatedProject;
  const uiCreatedRoot = join(workbench, 'CEF界面新建项目');
  assert.ok(uiCreated?.projectId, 'Missing real CEF UI CreateProject receipt');
  assert.equal(uiCreated.name, 'CEF 界面无模板项目');
  assert.equal(uiCreated.defaultSessionName, '默认会话');
  assert.equal(existsSync(join(uiCreatedRoot, '.mixcat', 'state', 'project.sqlite')), true);
  assert.equal(existsSync(join(uiCreatedRoot, '.mixcat', 'state', 'workflow.sqlite')), false);
  const uiCreatedSelected = await readProject(ready, uiCreated.projectId);
  assert.equal(uiCreatedSelected.project.name, 'CEF 界面无模板项目');
  assert.equal(uiCreatedSelected.project.template, undefined);
  assert.equal(uiCreatedSelected.sessions.length, 1);
  assert.equal(uiCreatedSelected.sessions[0].kind, 'chat');
  assert.equal(uiCreatedSelected.sessions[0].name, '默认会话');

  return { enginePid: engine.child.pid, taskId: started.taskId, sessionId: started.sessionId,
    nativeThreadId: started.nativeThreadId, turnId: started.turnId, completedWhileClosed: true,
    issueExecution, uiCreatedProjectId: uiCreated.projectId, collection, launches };
}

// The login command runs without a stdout handoff. Observe the committed
// scheduled run before launching the first desktop that can discover it.
async function verifyBackground(workbench, scheduled) {
  const due = Date.parse(scheduled.at);
  assert.ok(due > Date.now(), 'Engine must start before the schedule is due');
  const db = new DatabaseSync(insideProject(session, join(workbench, '.runtime/client/feed/feed.sqlite')), { readOnly: true });
  let completed;
  try {
    const runs = db.prepare('SELECT body FROM feed_runs WHERE collection_id = ?');
    while (Date.now() <= due + 60_000) {
      assert.equal(engine.child.exitCode, null, 'Background engine exited before the first desktop launch');
      assert.equal(engine.child.signalCode, null);
      if (Date.now() >= due) {
        completed = runs.all(scheduled.collectionId).map(row => JSON.parse(row.body))
          .find(run => run.trigger === 'schedule' && run.status === 'completed');
        if (completed) break;
      }
      await new Promise(done => setTimeout(done, 500));
    }
  } finally {
    db.close();
  }
  assert.ok(completed && Date.parse(completed.createdAt) >= due, 'No completed schedule before first launch');
  const firstLaunch = new Date().toISOString();
  const report = join(session, 'background.json');
  await run(desktopBinary, [], {
    ...environment, MIXCAT_VERIFY_WORKBENCH: workbench, MIXCAT_VERIFY_ENGINE_BINARY: engineBinary,
    MIXCAT_VERIFY_REPORT: report, MIXCAT_VERIFY_ENGINE_PHASE: 'background',
    MIXCAT_CEF_PROFILE: projectDirectory(session, 'cef-profile'),
  }, 'desktop-background');
  const result = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(result.ok, true);
  assert.equal(result.enginePid, engine.child.pid);
  assert.equal(result.frontend.scheduled?.runId, completed.id);
  assert.equal(result.frontend.scheduled?.collectionId, scheduled.collectionId);
  assert.equal(result.frontend.scheduled?.rendered, true);
  summary.background = { dueAt: scheduled.at, completedAt: completed.completedAt, firstLaunch, ...result };
}

const summary = { ok: false, platform: process.platform, source: 'rust-engine', launches: [] };
const panelPages = [];
let engine;
let panels;
async function verify() {
  const workbench = projectDirectory(session, 'workbench');
  const { expected, projectRoot, legacyRoot, uiCreatedRoot, legacyDocContent } = seedWorkbenchProjects(workbench);
  if (!lifecycle && !background) {
    panels = createServer((request,response) => {
      if (request.url === '/one' || request.url === '/two') panelPages.push(request.url);
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<title>Mixcat ' + (request.url === '/one' ? 'One' : 'Two') + '</title><p>panel</p>');
    });
    await new Promise((done,fail) => panels.once('error',fail).listen(0,'127.0.0.1',done));
    writeFileSync(insideProject(workbench, join(projectRoot,'panel.html')), '<body><script src="./sibling.js"></script>');
    writeFileSync(insideProject(workbench, join(projectRoot,'sibling.js')), 'document.body.dataset.proof="Mixcat";');
    // One second of silence in a PCM WAV file.
    const wav = Buffer.alloc(8044,128);
    wav.write('RIFF',0); wav.writeUInt32LE(8036,4); wav.write('WAVEfmt ',8); wav.writeUInt32LE(16,16);
    wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22); wav.writeUInt32LE(8000,24); wav.writeUInt32LE(8000,28);
    wav.writeUInt16LE(1,32); wav.writeUInt16LE(8,34); wav.write('data',36); wav.writeUInt32LE(8000,40);
    copyFileSync(insideProject(root,join(root,'tests','fixtures','comfy-preview.mp4')),insideProject(workbench,join(projectRoot,'clip.mp4')));
    const source = insideProject(workbench, join(projectRoot,'sound.wav'));
    writeFileSync(source, wav);
    environment.MIXCAT_VERIFY_AUDIO_SESSION = expected.sessions[0].id;
  }
  let scheduled;
  if (lifecycle || background) {
    await run(process.execPath, ['--import','tsx','native/engine/tests/feed-process.ts',workbench,process.argv[2]],environment,'schedule');
    scheduled = JSON.parse(readFileSync(join(session,'schedule.stdout.log'),'utf8'));
  }
  const hostHome = projectDirectory(workbench, 'host-codex');
  writeFileSync(join(hostHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-access', account_id: 'fixture-account' } }));
  for (const directory of [workbench, projectRoot, legacyRoot, uiCreatedRoot]) {
    copyFileSync(join(root, 'native/engine/tests/workflow-server.cjs'), insideProject(root, join(directory, 'app-server')));
  }
  engine = startEngine(workbench, { ...environment, MIXCAT_CODEX: process.execPath, MIXCAT_HOST_CODEX_HOME: hostHome });
  const ready = await engine.ready;
  if (background) {
    await verifyBackground(workbench, scheduled);
    assert.equal(existsSync(join(legacyRoot, '.mixcat', 'state', 'workflow.sqlite')), false);
    assert.equal(existsSync(join(legacyRoot, '.mixcat', 'state', 'project.sqlite')), true);
    return;
  }
  summary.legacyUpgrade = await verifyLegacyUpgrade(ready, legacyRoot, legacyDocContent);
  // The token is passed to the native host only, never to a page or evidence file.
  for (const phase of (lifecycle ? [] : ['open', 'reopen'])) {
    const reportPath = join(session, phase + '.json');
    await run(desktopBinary, [], {
      ...environment,
      MIXCAT_ENGINE_READY: JSON.stringify(ready),
      MIXCAT_VERIFY_PANEL_PORT: phase === 'open' ? String(panels.address().port) : '',
      ...(phase === 'reopen' ? { MIXCAT_VERIFY_ENGINE_PHASE:'notes' } : {}),
      MIXCAT_VERIFY_REPORT: reportPath,
      MIXCAT_CEF_PROFILE: projectDirectory(session, 'cef-profile'),
    }, 'desktop-' + phase);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    const frontend = report.frontend;
    assert.equal(report.ok, true);
    assert.equal(frontend.source, 'rust-engine');
    assert.equal(frontend.personalTodos?.ok, true, 'Missing personal todo checks');
    assert.ok(frontend.personalTodos.id);
    if (phase === 'reopen') assert.equal(frontend.personalTodos.id, summary.launches[0].frontend.personalTodos.id);
    if (phase === 'reopen') assert.ok(frontend.notes, 'Missing notes and shared document checks');
    if (phase === 'open') {
      assert.equal(frontend.personalTodos.board, true, 'Missing todo board interaction');
      assert.equal(frontend.personalTodos.calendar, true, 'Missing todo calendar interaction');
      assert.equal(frontend.panels?.audioMetadata, true);
      assert.equal(frontend.panels?.attachment, true);
      assert.equal(frontend.panels?.videoPlayback,true);
      const folder = insideProject(session,join(session,'.mixcat','canvases','exports'));
      const files = readdirSync(folder);
      const asset = extension => {
        const file = files.find(name => name.endsWith(extension));
        assert.ok(file, 'Missing completed canvas export ' + extension);
        return readFileSync(insideProject(folder, join(folder, file)));
      };
      assert.equal(JSON.parse(asset('.excalidraw')).type,'excalidraw');
      assert.equal(asset('.png').readUInt32BE(0),0x89504e47);
      assert.match(asset('.svg').toString(), /<svg/);
    }
    assert.equal(frontend.engineProject.id, expected.project.id);
    assert.equal(frontend.engineProject.name, expected.project.name);
    assert.equal(frontend.engineProject.root, expected.project.root);
    assert.equal(frontend.engineProject.sessionId, expected.sessions[0].id);
    assert.equal(frontend.engineProject.sessionName, expected.sessions[0].name);
    assert.deepEqual(frontend.engineProject.taskIds, expected.tasks.map(task => task.id));
    assert.deepEqual(frontend.engineProject.conversation, expected.conversation.map(entry => ({ id: entry.id, text: entry.text })));
    assert.equal(frontend.receiptStatus, 'succeeded');
    assert.equal(engine.child.exitCode, null);
    summary.launches.push({ phase, exitCode: 0, engineStillRunning: true, ...report });
  }
  if (!lifecycle) assert.equal(summary.launches[0].chromiumVersion, summary.launches[1].chromiumVersion);
  summary.lifecycle = await verifyLifecycle(ready, workbench, expected, scheduled);
}
try {
  await verify();
  summary.ok = true;
} catch (error) {
  summary.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  panels?.close();
  if (engine?.child.pid && engine.child.exitCode === null) {
    const stopped = new Promise(resolveExit => engine.child.once('exit', resolveExit));
    if (engine.child.kill()) await stopped;
  }
  const summaryPath = join(session, 'summary.json');
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify({ ok: summary.ok, summary: summaryPath }));
}
