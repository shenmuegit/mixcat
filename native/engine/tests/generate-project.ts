import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WorkflowEngine } from '../../../src/core/engine.js';
import { ProjectStore } from '../../../src/core/store.js';
import type { ProjectState } from '../../../src/core/model.js';

const workbench = resolve(process.argv[2]);
const variant = process.argv[3] ?? 'current';
const projectRoot = join(workbench, '项目 空间');
mkdirSync(projectRoot, { recursive: true });
const stamp = '2026-12-11T00:00:00.000Z';
const definition = {
  id: 'node-review', name: '审阅', role: 'Review', instructions: 'Read the document',
  tools: [], model: null, skills: [], plugins: [],
  resultSchema: {}, position: { x: 0, y: 0 }, revision: 1,
};
const state: ProjectState = {
  project: { id: 'project-fixture', name: '已有项目', root: projectRoot, goal: 'legacy-private-goal', status: 'completed', mode: 'codex', updatedAt: stamp },
  nodes: [{ ...definition, threads: { codex: 'thread-existing' }, status: 'completed' }],
  tasks: [{ id: 'task-existing', nodeId: definition.id, instruction: '检查已有正文', status: 'completed', threadId: 'thread-existing', turnId: 'turn-existing', attempt: 1, input: null, result: { text: '审阅完成' }, error: null, createdAt: stamp, finishedAt: stamp, runId: 'run-private', nodeSnapshot: definition, terminal: { kind: 'complete', result: { text: '审阅完成' }, fingerprint: 'private-terminal' }, mode: 'codex' }],
  archivedNodes: [], handoffs: [], activities: [], edges: [], groups: [],
  conversation: [{ id: 'output-existing', seq: 1, nodeId: definition.id, taskId: 'task-existing', threadId: 'thread-existing', turnId: 'turn-existing', itemId: 'message-existing', direction: 'output', source: { kind: 'node', nodeId: definition.id, name: definition.name }, content: { type: 'agentMessage', text: '原始会话正文' }, text: '原始会话正文', createdAt: stamp, status: 'completed' }],
  messages: [], workflowReceipts: [], runId: 'run-private', maxSteps: 8,
  reviewPolicy: { revision: 0, checkpoints: [] }, humanReviews: [],
};
if (variant === 'edges') {
  const tools = ['get_project_context', 'get_delivery', 'read_history', 'complete_task'] as const;
  state.nodes[0].tools = [...tools];
  state.nodes.push({ ...definition, id:'node-write', name:'编写', threads:{}, tools:[...tools], status:'idle' });
  state.edges = [
    { id:'out',sourceNodeId:'node-review',targetNodeId:'node-write',condition:'需要撰写正文时发送',revision:1 },
    { id:'back',sourceNodeId:'node-write',targetNodeId:'node-review',condition:'完成撰写后回复',revision:1 },
  ];
}
if (variant === 'fresh') {
  state.nodes[0].threads = {};
  state.nodes[0].status = 'idle';
  state.project.status = 'idle';
  state.tasks = [];
  state.conversation = [];
  state.runId = null;
}
if (variant === 'rich') {
  state.archivedNodes = [{id:'archived-node',name:'归档节点',threads:{codex:'archived-thread'}}];
  state.messages.push({accepted:true,message_id:'message-sent',target_task_id:'task-target',accepted_at:stamp,fromNodeId:definition.id,fromName:definition.name,toNodeId:'archived-node',toName:'归档节点',sourceTaskId:'task-existing',threadId:'thread-existing',turnId:'turn-existing',callId:'native-call',attachments:[],edgeSnapshot:null,request:{request_id:'send-1',to_node_id:'archived-node',content:{text:'交接正文'},reason:'审阅完成'}});
  state.conversation.push({id:'sent-message',seq:2,nodeId:definition.id,taskId:'task-existing',threadId:'thread-existing',turnId:'turn-existing',itemId:null,direction:'event',source:{kind:'node',nodeId:definition.id,name:definition.name},content:{type:'messageSent'},text:'已发送',createdAt:stamp,messageId:'message-sent'});
  state.humanReviews.push({id:'review-existing',projectId:state.project.id,checkpointId:'checkpoint',checkpointRevision:1,version:1,requestId:'review-request',nodeId:definition.id,taskId:'task-existing',threadId:'thread-existing',turnId:'turn-existing',callId:'review-call',title:'检查正文',content:'固定正文',attachments:[],sourceFiles:[],upstreamDependencies:[],bundleHash:'test-hash',status:'approved',createdAt:stamp,decision:null,supersededBy:null,request:{request_id:'review-request',title:'检查正文',content:'固定正文'},bundle:'private-native-bundle',replayCalls:[]});
  state.templateSetup = {status:'partial',blocked:false,items:[{state:'skipped'} as any]};
  state.management = {revision:1,items:[],events:[],receipts:[]} as any;
  state.humanReviews[0].itemMaterials = [{id:'removed-document',kind:'document',title:'旧材料',revision:1,body:'旧正文',acceptance:'',issueType:'task',hash:'previous-content'}];
  const queued={...state.tasks[0],id:'queued-user',status:'queued' as const,nativeInput:[{type:'text',text:'排队输入'}],threadId:null,turnId:null,finishedAt:null,terminal:null};
  state.tasks.push(queued);
  state.conversation.push({id:'input:queued-user',seq:3,nodeId:definition.id,taskId:'queued-user',threadId:null,turnId:null,itemId:null,direction:'input',source:{kind:'user'},content:queued.nativeInput,text:'排队输入',createdAt:stamp,status:'queued'});
  state.nodes[0].status='queued'; state.project.status='running';
}
const store = new ProjectStore(projectRoot);
store.save(state);
store.close();
const dbPath = join(projectRoot, '.mixcat', 'state', 'workflow.sqlite');
if (variant.startsWith('legacy-')) {
  const legacy = structuredClone(state) as any;
  delete legacy.reviewPolicy; delete legacy.humanReviews;
  delete legacy.edges; delete legacy.groups; delete legacy.conversation;
  delete legacy.messages; delete legacy.workflowReceipts;
  for (const node of legacy.nodes) { delete node.model; delete node.skills; delete node.plugins; delete node.status; }
  legacy.activities = [{ id: 1, nodeId: definition.id, taskId: 'task-existing', kind: 'message:message-existing', text: '原始会话正文', createdAt: stamp }];
  legacy.tasks[0].nativeInput = [{type:'localImage',path:'existing-image.png'}];
  const db = new DatabaseSync(dbPath);
  db.prepare('UPDATE project_state SET schema_version=?, body=? WHERE id=1').run(Number(variant.slice(-1)),JSON.stringify(legacy));
  db.close();
}
if (variant === 'malformed') {
  const db=new DatabaseSync(dbPath);
  db.prepare('UPDATE project_state SET body=? WHERE id=1').run(JSON.stringify({...state,nodes:[17]}));
  db.close();
}
const sourceBytes = readFileSync(dbPath);
mkdirSync(join(workbench, '.runtime', 'client'), { recursive: true });
const roots = [projectRoot];
if (variant === 'unavailable') {
  const invalidRoot = join(workbench,'损坏项目');
  mkdirSync(invalidRoot,{recursive:true});
  const invalid = new ProjectStore(invalidRoot); invalid.close();
  const db = new DatabaseSync(join(invalidRoot,'.mixcat','state','workflow.sqlite'));
  db.prepare('INSERT INTO project_state VALUES(1,99,?)').run(JSON.stringify({...state, project:{...state.project, id:'invalid',root:invalidRoot}}));
  db.close();
  roots.push(invalidRoot);
  const emptyRoot=join(workbench,'空状态项目');
  mkdirSync(emptyRoot,{recursive:true});
  const empty=new ProjectStore(emptyRoot); empty.close();
  roots.push(emptyRoot);
}
writeFileSync(join(workbench, '.runtime', 'client', 'projects.json'), JSON.stringify(roots));
const engine = new WorkflowEngine({ workbenchRoot: workbench, executable: 'unused-fixture' });
let checkpointBody: string | undefined;
try {
  await engine.init();
  const reply = await engine.command({ type: 'snapshot', ...(variant==='malformed'?{}:{projectId:state.project.id}) });
  delete reply.snapshot.generation;
  delete reply.snapshot.revision;
  writeFileSync(join(workbench, 'expected.json'), JSON.stringify(reply));
  const reader=new DatabaseSync(dbPath);
  checkpointBody=String(reader.prepare('SELECT body FROM project_state WHERE id=1').get()!.body);
  reader.close();
} finally {
  await engine.close();
}
// The Rust reader receives the original bytes, before the TS reader's legacy upgrade.
if (variant.startsWith('legacy-')) writeFileSync(dbPath,sourceBytes);
else if (checkpointBody) {
  const db=new DatabaseSync(dbPath); db.prepare('UPDATE project_state SET body=? WHERE id=1').run(checkpointBody); db.close();
}
