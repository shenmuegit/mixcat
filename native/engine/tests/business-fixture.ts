import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WorkflowEngine } from '../../../src/core/engine.js';
import type { AppCommand } from '../../../src/shared/types.js';
import { ProjectStore } from '../../../src/core/store.js';

const [operation, directory] = process.argv.slice(2);
const workbench = resolve(directory);
mkdirSync(workbench, { recursive: true });
const engine = new WorkflowEngine({ workbenchRoot: workbench, executable: 'unused-in-project-fixture' });
const created: Record<string, unknown> = {};
const templates = ['default', 'research-analysis', 'content-creation', 'bug-fix', 'web-product', 'comfyui', 'demo'] as const;
const token = '__MIXCAT_PROJECT_NAME__';

async function submit(command: AppCommand) {
  try {
    const reply = await engine.command(command);
    return { selected: reply.snapshot.selected, projectCreated: reply.projectCreated };
  } catch (error) { return { error: (error as Error).message }; }
}

function webFiles(root:string){
  const files:Record<string,string>={};
  for(const base of ['docs','.planning']){
    const folder=join(root,base);
    for(const entry of readdirSync(folder,{recursive:true,withFileTypes:true})){
      if(!entry.isFile()) continue;
      const path=join(entry.parentPath,entry.name);
      files[path.slice(root.length+1).replaceAll('\\','/')]=readFileSync(path,'utf8');
    }
  }
  return files;
}

await engine.init();
try {
  if(operation==='read'){
    const command={type:'snapshot',projectId:process.argv[4]} as const;
    console.log(JSON.stringify(await submit(command)));
  } else if (operation==='cases'){
    const root=join(workbench,'original');
    mkdirSync(root,{recursive:true});
    const first=await submit({type:'create_project',name:'  业务项目  ',root});
    const projectId=first.selected!.project.id;
    const invalid=await submit({type:'rename_project',projectId,name:' '});
    const renamed=await submit({type:'rename_project',projectId,name:'  新名称  '});
    const again=await submit({type:'create_project',name:'ignored',root});
    const reset=await submit({type:'reset_workflow',projectId,confirmed:false});
    const emptyHistory=await submit({type:'read_history',projectId,nodeId:'missing'});
    console.log(JSON.stringify({first,invalid,renamed,again,reset,emptyHistory}));
  } else {
    for(const key of templates) {
      const root=join(workbench,key);
      mkdirSync(root,{recursive:true});
      const reply=await engine.command(key==='demo'?{type:'create_demo'}:{type:'create_project',name:token,root,...(key==='default'?{}:{template:key})});
      const selected=reply.snapshot.selected!;
      created[key]=operation==='templates'? selected : selected.project.root;
    }
    if(operation==='templates')console.log(JSON.stringify(created));
  }
} finally { await engine.close(); }

if(operation==='export'){
  for(const [key,path] of Object.entries(created)){
    const store=new ProjectStore(path as string);
    try{
      const state=store.read({recover:false})!;
      created[key]={nodes:state.nodes,edges:state.edges,groups:state.groups,edgeLayouts:state.edgeLayouts,reviewPolicy:state.reviewPolicy,templateSetup:state.templateSetup,
        ...(key==='web-product'?{documents:webFiles(path as string)}:{})};
    }finally{ store.close(); }
  }
  writeFileSync(join(workbench,'templates.json'),JSON.stringify(created,null,2)+'\n');
}
