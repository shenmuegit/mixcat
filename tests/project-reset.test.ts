import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fixture, until } from './runtime-fixture.js';
import { WorkflowEngine } from '../src/core/engine.js';
import { readWorkflowDefinition, resetProjectData } from '../src/core/project-reset.js';

test('reset refuses an owned project before removing any runtime data', async t => {
  const f = await fixture(t);
  const marker = join(f.root, '.mixcat', 'reset-protection.txt');
  writeFileSync(marker, 'active engine data must survive');
  const database = join(f.root, '.mixcat', 'state', 'workflow.sqlite');
  const before = readFileSync(database);
  const graph = readWorkflowDefinition(f.root);

  assert.throws(() => resetProjectData(f.root, graph), /项目已由其他 Mixcat 工作台打开/);
  assert.equal(readFileSync(marker, 'utf8'), 'active engine data must survive');
  assert.deepEqual(readFileSync(database), before);
});

test('a failed reset write preserves the previous state and project resources', async t => {
  const f = await fixture(t);
  await f.engine.close();
  const marker = join(f.root, '.mixcat', 'previous.txt');
  writeFileSync(marker, 'retained');
  const graph = readWorkflowDefinition(f.root);
  const db = new DatabaseSync(join(f.root, '.mixcat', 'state', 'workflow.sqlite'));
  db.exec("CREATE TRIGGER fail_reset BEFORE INSERT ON project_state BEGIN SELECT RAISE(ABORT, 'reset write failed'); END");
  db.close();
  assert.throws(() => resetProjectData(f.root, graph), /reset write failed/);
  assert.deepEqual(readWorkflowDefinition(f.root), graph);
  assert.equal(readFileSync(marker, 'utf8'), 'retained');
});

for (const name of ['mixcat-desktop', 'mixcat-engine']) {
  test(`reset refuses a running ${name} for the target before removing data`, async t => {
    const f = await fixture(t);
    await f.engine.close();
    const executable = join(f.root, name + (process.platform === 'win32' ? '.exe' : ''));
    copyFileSync(process.execPath, executable);
    const hostArgs = name === 'mixcat-desktop' ? [`--workbench-root=${f.root}`] : ['--workbench', f.root, '--background'];
    const child = spawn(executable, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000);', '--', ...hostArgs], {
      cwd: f.root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    });
    await once(child.stdout!, 'data');
    const marker = join(f.root, '.mixcat', 'reset-protection.txt');
    writeFileSync(marker, 'native host data must survive');
    const database = join(f.root, '.mixcat', 'state', 'workflow.sqlite');
    const before = readFileSync(database);
    const graph = readWorkflowDefinition(f.root);

    assert.throws(() => resetProjectData(f.root, graph), /Mixcat.*(?:桌面|引擎)/);
    assert.equal(readFileSync(marker, 'utf8'), 'native host data must survive');
    assert.deepEqual(readFileSync(database), before);
  });
}

test('one-time reset retains the complete node graph and clears runtime/business state without deleting source', async t => {
  const f = await fixture(t);
  await f.engine.command({ type: 'save_edge', projectId: f.projectId, edge: { id: 'plan-implement', sourceNodeId: 'plan', targetNodeId: 'implement', condition: '工作已明确', revision: 0 } });
  await f.engine.command({ type: 'update_project_item', projectId: f.projectId, input: { request_id: 'old', operation: 'create', kind: 'todo', title: '待清理测试数据' } });
  await f.send('plan'); await until(() => !!f.clients[0]?.calls.some(call => call.method === 'turn/start'));
  await f.engine.close();
  writeFileSync(join(f.root, 'source.ts'), 'source must survive');
  const graph = readWorkflowDefinition(f.root);
  const result = resetProjectData(f.root, graph);
  assert.equal(readFileSync(join(f.root, 'source.ts'), 'utf8'), 'source must survive');
  assert.deepEqual(JSON.parse(readFileSync(result.definitionPath, 'utf8')).nodes, graph.nodes);
  const reopened = new WorkflowEngine({ workbenchRoot: f.root, executable: 'unused', nativeFactory() { assert.fail('Reset must not start native work'); } });
  t.after(() => reopened.close()); await reopened.init();
  const snapshot = (await reopened.command({ type: 'snapshot', projectId: f.projectId })).snapshot.selected!;
  assert.deepEqual(snapshot.nodes.map(({ threadId, status, ...node }) => node), graph.nodes);
  assert.deepEqual(snapshot.edges, graph.edges);
  assert(snapshot.nodes.every(node => node.threadId === null && node.status === 'idle'));
  assert.equal(snapshot.tasks.length, 0); assert.equal(snapshot.conversation!.length, 0);
  assert.equal((await reopened.command({ type: 'search_project_items', projectId: f.projectId })).projectItems!.total, 0);
});
