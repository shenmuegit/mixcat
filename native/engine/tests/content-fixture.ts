import { mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { CanvasStore } from '../../../src/core/canvases.js';
import { DocumentMediaStore } from '../../../src/core/document-media.js';
import { WorkflowEngine } from '../../../src/core/engine.js';
import type { AppCommand } from '../../../src/shared/types.js';

const [mode, path, existing, item, board] = process.argv.slice(2);
const root = realpathSync(path);
if (!root.startsWith(realpathSync(resolve('.runtime', 'verification', 'content-tests')) + sep)
    || (mode === 'seed' && readdirSync(root).length)) throw new Error('Expected a private content fixture');
const project = join(root, '资料项目');
const engine = new WorkflowEngine({ workbenchRoot: root, executable: 'unused-in-content-fixture' });
const canvases = new CanvasStore(root);
const media = new DocumentMediaStore(root, id => {
  if (id !== projectId) throw new Error('Unexpected project');
  return project;
});
async function attempt(command: AppCommand) {
  try { return await engine.command(command); }
  catch (error) { return { error: (error as Error).message }; }
}
let projectId = existing;
await engine.init();
try {
  if (mode === 'seed') {
    mkdirSync(project);
    const created = await engine.command({type:'create_project', name:'资料项目', root:project});
    projectId = created.snapshot.selected!.project.id;
    const document = { type:'update_project_item',projectId,input:{
      operation:'create',request_id:'create-doc',kind:'document',title:'指南',body:'# 旧版正文',path:'docs/指南.md'
    }} as const;
    const issue = await engine.command({type:'update_project_item',projectId,input:{
      operation:'create',request_id:'create-issue',kind:'issue',title:'验证读取',body:'关联材料'
    }});
    const doc = await engine.command(document);
    const note = { type:'update_note',input:{operation:'create',request_id:'seed',id:'n1',title:'旧笔记',body:'笔记原文',expected_revision:0} } as const;
    const storedNote = await engine.command(note);
    const noteConflict = await attempt({...note,input:{...note.input,body:'新正文'}});
    const conflict = await attempt({...document,input:{...document.input,body:'冲突'}});
    const canvas = canvases.desktopCommand({operation:'create',requestId:'seed-board',name:'流程'});
    const source = {kind:'project',projectId,path:'docs/指南.md'} as const;
    const asset = media.command({operation:'import',source,name:'sample.png',mime:'image/png',base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII='});
    const read = {operation:'read',source,href:asset.href!} as const;
    console.log(JSON.stringify({projectId,issue:issue.itemReceipt!,document,receipt:doc.itemReceipt!,conflict,
      note,notes:storedNote.notes,noteConflict,canvas:canvas.canvas,read,asset:media.command(read)}));
  } else if (mode === 'read') {
    const doc = await engine.command({type:'get_project_item',projectId,itemId:item});
    const notes = await engine.command({type:'get_notes'});
    const canvas = canvases.desktopCommand({operation:'read',id:board});
    console.log(JSON.stringify({notes:notes.notes,doc:doc.projectItem,canvas:canvas.canvas}));
  }
} finally { canvases.close(); await engine.close(); }
