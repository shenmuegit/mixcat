import { isWorkflowStorageKey, savedPathsFromLegacy } from '../../../../../src/shared/comfy-workflow-storage.js';
const keys=['Comfy.Workflow.OpenPaths:native','Comfy.Workflow.Draft.v2:personal:a','Comfy.OpenWorkflowsPaths','Comfy.OpenWorkflowsPaths:legacy','Comfy.ActiveWorkflowIndex','Comfy.PreviousWorkflow','workflow','workflow:old','Comfy.FeatureUsage','auth.json','Mixcat.GenerationImported'];
const inputs=[
  {session:{'Comfy.Workflow.OpenPaths:native':'{"paths":["workflows/a.json","invalid","workflows/a.json","workflows/b.json"],"activeIndex":3}'},local:{}},
  {session:{'Comfy.Workflow.OpenPaths:bad':'invalid JSON'},local:{'Comfy.Workflow.LastOpenPaths:local':'["workflows/local.json"]'}},
  {session:{},local:{'Comfy.Workflow.LastActivePath:legacy':'{"path":"workflows/old.json"}'}},
  {session:{'Comfy.OpenWorkflowsPaths':'{"paths":["workflows/a.json","workflows/b.json"],"activeIndex":"1"}'},local:{}},
  {session:{'Comfy.Workflow.ActivePath:native':'{"path":"outside.json"}'},local:{}},
  {session:{},local:{}},
];
process.stdout.write(JSON.stringify({keys:keys.map(key=>({key,reply:isWorkflowStorageKey(key)})),storage:inputs.map(input=>({input,reply:savedPathsFromLegacy(input)??null}))}));
