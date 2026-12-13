import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { WorkflowEngine } from '../../../src/core/engine.js';
import { ComfyStore } from '../../../src/core/comfy-store.js';
import { registerArtifact } from '../../../src/core/comfy-artifacts.js';

const [directory, mode, knownId] = process.argv.slice(2);
const root = realpathSync(directory);
if (!root.startsWith(realpathSync(resolve('.runtime','verification','comfy-process')) + sep)) throw Error('Expected test directory');
const project = join(root, '图像项目');
if (mode === 'seed' || mode === 'pending' || mode === 'image') {
  mkdirSync(project);
  const engine = new WorkflowEngine({ workbenchRoot:root, executable:'unused-in-comfy-fixture' });
  await engine.init();
  const created = await engine.command({type:'create_project',name:'图像项目',root:project,template:'comfyui'});
  const projectId = created.snapshot.selected!.project.id;
  await engine.close();
  const store = new ComfyStore(project, projectId);
  try {
    const observation = {projectId,instanceId:'native-instance',workflowId:'graph',tabId:'first',revision:'v1'};
    const before = {observation,workflow:{nodes:[]},subgraphPath:[],selectedNodeIds:[]};
    store.beginOperation('edit','edit');
    const edit=store.commitEdit('edit',before,{...before,observation:{...observation,revision:'v2'},workflow:{nodes:[{id:1}]}});
    store.beginOperation('old','old');
    const run=store.createRun({requestId:'old',observation});
    const path=join(project,mode==='image'?'output.png':'output.txt');
    writeFileSync(path,mode==='image'?Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'):'测试成果');
    const file=await registerArtifact(project,path,true);
    store.registerArtifact(run.id,file);
    const final=store.updateRun(run.id,{status:mode==='pending'?'submitting':'succeeded',assets:[file]});
    console.log(JSON.stringify({projectId,edit,run:final,file,versions:store.listVersions()}));
  } finally { store.close(); }
} else {
  const store = new ComfyStore(project,knownId);
  try { console.log(JSON.stringify({runs:store.listRuns(),versions:store.listVersions()})); }
  finally {store.close();}
}
