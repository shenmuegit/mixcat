import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { projectDirectory, insideProject } from '../src/core/paths.ts';
import { launchFeedProductionFixture } from './feed-production-ipc-fixture.mjs';

const root = resolve('.');
const fixture = mkdtempSync(join(projectDirectory(root, '.runtime', 'implementation', 'builtin-templates-20261103'), 'production-ipc-'));
cpSync(join(root, 'dist/client'), insideProject(fixture, join(fixture, 'dist/client')), { recursive: true });
const projectRoot = projectDirectory(fixture, 'research');
writeFileSync(join(projectRoot, 'app-server'), `import{createInterface}from'node:readline';const write=value=>process.stdout.write(JSON.stringify(value)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const request=JSON.parse(line);if(request.id===undefined)return;let result={};if(request.method==='initialize')result={userAgent:'fixture'};if(request.method==='model/list')result={data:[],nextCursor:null};if(request.method==='plugin/installed')result={marketplaces:[],marketplaceLoadErrors:[]};if(request.method==='skills/list')result={data:[{skills:[],errors:[]}]};if(request.method==='hooks/list')result={data:[]};if(request.method==='mcpServerStatus/list')result={data:[],nextCursor:null};write({id:request.id,result})});`);
let browser;
try {
  browser = await launchFeedProductionFixture(root, fixture, 1);
  const requestId = 'create-research';
  const command = { type: 'create_project', root: projectRoot, name: 'IPC research', template: 'research-analysis' };
  const created = await browser.evaluate(`window.mixcat.command({id:${JSON.stringify(requestId)},command:${JSON.stringify(command)}})`);
  assert.equal(created.projectCreated, true, 'production command IPC must preserve the creation flag');
  const receipt = await browser.evaluate(`window.mixcat.inspect(${JSON.stringify(requestId)})`);
  assert.equal(receipt.result.projectCreated, true, 'production receipt IPC must preserve the creation flag');
  const setupId = 'inspect-template-setup';
  const setup = await browser.evaluate(`window.mixcat.command({id:${JSON.stringify(setupId)},command:{type:'template_setup',projectId:${JSON.stringify(created.snapshot.selected.project.id)},phase:'inspect'}})`);
  assert.deepEqual(setup.templateSetup?.items.map(item => item.id), ['ecc', 'superpowers', 'planning-with-files'], 'production command IPC must preserve the template setup report');
  const setupReceipt = await browser.evaluate(`window.mixcat.inspect(${JSON.stringify(setupId)})`);
  assert.equal(setupReceipt.result.templateSetup.observation, setup.templateSetup.observation, 'receipt IPC preserves the observed overwrite decision boundary');
  const node = created.snapshot.selected.nodes[0];
  await browser.evaluate(`window.mixcat.command({id:crypto.randomUUID(),command:${JSON.stringify({ type: 'save_node', projectId: created.snapshot.selected.project.id, node: { ...node, name: 'User coordinator', skills: [], plugins: [] } })}})`);
  const known = await browser.evaluate(`window.mixcat.command({id:crypto.randomUUID(),command:${JSON.stringify(command)}})`);
  assert.equal(known.projectCreated, false);
  assert.equal(known.snapshot.selected.nodes[0].name, 'User coordinator');
  await browser.close(); browser = await launchFeedProductionFixture(root, fixture, 2);
  const restored = await browser.evaluate(`window.mixcat.command({id:crypto.randomUUID(),command:${JSON.stringify(command)}})`);
  assert.equal(restored.projectCreated, false, 'cold project restoration must not look like a fresh creation');
  assert.equal(restored.snapshot.selected.nodes[0].name, 'User coordinator');
  assert.deepEqual(restored.snapshot.selected.nodes[0].skills, []);
  assert.deepEqual(restored.snapshot.selected.tasks, []);
  const projectId = restored.snapshot.selected.project.id;
  const runCommand = command => browser.evaluate(`window.mixcat.command({id:crypto.randomUUID(),command:${JSON.stringify(command)}})`);
  await assert.rejects(runCommand({ type: 'snapshot', projectId: 'missing-project' }), /找不到项目/);
  const additional = { ...restored.snapshot.selected.nodes[0], id: 'after-failure', name: 'After failure', revision: 0 };
  await runCommand({ type: 'save_node', projectId, node: additional });
  const panel = await browser.evaluate(`window.mixcat.panel(${JSON.stringify({ type: 'list', projectId, nodeId: additional.id })})`);
  assert.equal(panel.nodeId, additional.id, 'after failed navigation the desktop must see new nodes in the original project');
  const report = { passed: true, fixture, commandCreationFlag: true, receiptCreationFlag: true, knownProjectFlag: false, coldRestorationFlag: false, userEditsPersist: true, productionMainPreloadWorker: true };
  writeFileSync(join(fixture, 'result.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report));
} catch (error) { await browser?.cleanupFailure(error); throw error; }
finally { await browser?.close(); }
