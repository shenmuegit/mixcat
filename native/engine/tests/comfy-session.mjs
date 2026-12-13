import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

export async function run(endpoint, threadId, turnId, _input, notify) {
  async function invoke(method, params) {
    const response=await fetch(endpoint.url, {
      method: 'POST',
      headers: {...endpoint.http_headers, Accept:'application/json, text/event-stream', 'Content-Type':'application/json'},
      body: JSON.stringify({id:1,jsonrpc:'2.0',method,params}),
      signal: AbortSignal.timeout(10000),
    });
    const reply=await response.json();
    assert(!reply.error, JSON.stringify(reply.error));
    return reply.result;
  }
  const call = (name,args,id) => invoke('tools/call', {name,arguments:args,_meta:{threadId,callId:id,'x-codex-turn-metadata':{turn_id:turnId}}});
  const tools=(await invoke('tools/list',{})).tools;
  assert.equal(tools.filter(t=>t.name.includes('comfy')).length,7);
  const context=(await call('get_project_context',{},'context')).structuredContent;
  assert.equal(context.comfy.runtime.status,'unprepared');
  assert.deepEqual(context.comfy.providers,[]);
  const id=context.comfy.recentRuns[0].id;
  const run=(await call('get_comfy_run',{run_id:id},'run')).structuredContent;
  assert.equal(run.status,'succeeded');
  assert.equal((await call('get_comfy_run',{run_id:id,actor:{}},'spoof')).isError,true);
  assert.equal((await call('get_comfy_run',{run_id:'missing'},'missing')).isError,true);
  assert.equal((await call('inspect_comfy_nodes',{node_types:['A','A']},'duplicates')).isError,true);
  assert.equal((await call('apply_comfy_workflow',{observation:run.observation,request_id:'path',workflow_path:'../secret.json'},'path')).isError,true);
  assert.equal((await call('run_comfy_workflow',{observation:run.observation,request_id:'unknown'},'invalid call')).isError,true);
  writeFileSync('comfy-result.json',JSON.stringify(run));
  notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});
}
