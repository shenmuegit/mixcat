import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

async function waitFor(path) {
  const deadline = Date.now() + 25000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw Error('Missing controlled workflow step: ' + path);
    await delay(20);
  }
}

export async function run(endpoint, threadId, turnId, input, notify) {
  let sequence = 0;
  async function rpc(method, params) {
    const response = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.http_headers, 'Content-Type':'application/json', Accept:'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc:'2.0', id: ++sequence, method, params }),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert(!body.error, 'Unexpected JSON-RPC error');
    return body.result;
  }
  const call = (name, args, callId, givenTurn = turnId) => rpc('tools/call', {
    name, arguments: args,
    _meta: { threadId, callId, 'x-codex-turn-metadata': JSON.stringify({ turn_id: givenTurn }) },
  });
  const { tools } = await rpc('tools/list', {});
  const edges = tools.filter(t => t.name.startsWith('edge_'));
  assert.equal(edges.length, 1);
  const route = threadId === 'thread-existing' ? ['out', 'node-write'] : ['back', 'node-review'];
  assert.equal(edges[0].name, 'edge_' + createHash('sha256').update(JSON.stringify(route)).digest('hex').slice(0,32));
  assert(!tools.some(t => ['send_message','handoff'].includes(t.name)));
  const edge = edges[0].name;
  // Native notifications can race with the turn/start response.
  const deadline = Date.now()+10000;
  while (!(await call('get_project_context', {}, 'context')).structuredContent?.task) {
    if (Date.now() > deadline) throw Error('Current turn was not bound');
    await delay(20);
  }
  if (turnId === 'turn-1') {
    await waitFor('allow-delivery');
    for (const name of ['get_project_context', 'get_delivery', 'read_history']) {
      const invalid = await call(name, {}, 'wrong-reader', 'foreign-turn');
      assert.equal(invalid.structuredContent?.error?.code, 'PERMISSION_DENIED', name + ' accepted a foreign Turn');
    }
    const args = {request_id:'compose',content:{title:'初稿',notes:[null,false,0]},reason:'请撰写'};
    const foreign = await call(edge, args, 'foreign', 'another-turn');
    assert(foreign.isError);
    const result = await call(edge,args,'send');
    const receipt = result.structuredContent;
    assert(receipt?.accepted, 'a valid bound tool call must be accepted');
    const replay = await call(edge,args,'replay');
    assert.deepEqual(replay.structuredContent,receipt);
    const reused = await call('complete_task',{result:'unexpected'},'send');
    assert.equal(reused.structuredContent?.error?.code,'REQUEST_CONFLICT','a delivery call cannot also complete a task');
    assert((await call(edge,{...args,content:'different'},'conflict')).isError);
    writeFileSync('original-message',receipt.message_id);
    await waitFor('reply-accepted');
    const status = await call('get_delivery',{request_id:'compose'},'inspect');
    assert(!status.isError);
    writeFileSync('delivery-receipt.json',JSON.stringify(status.structuredContent));
  } else if (turnId === 'turn-2') {
    assert.equal(threadId,'thread-new');
    assert(JSON.stringify(input).includes('初稿'));
    await waitFor('original-message');
    const reply = await call(edge,{request_id:'review',content:'请核对正文',reason:'初稿已完成',reply_to:readFileSync('original-message','utf8')},'reply');
    assert(reply.structuredContent?.accepted);
    writeFileSync('reply-accepted','ok');
  } else {
    assert.equal(turnId,'turn-3');
    assert.equal(threadId,'thread-existing');
    assert(JSON.stringify(input).includes('请核对正文'));
    const terminal = { result: { reviewed: true, title: '交付' } };
    const submitted = await call('complete_task', terminal, 'finish');
    assert.equal(submitted.structuredContent?.accepted, true);
    assert.deepEqual((await call('complete_task',terminal,'finish')).structuredContent,submitted.structuredContent);
    assert((await call('complete_task',{result:null},'replace')).isError);
  }
  notify('item/completed',{threadId,turnId,item:{type:'agentMessage',id:'out-'+turnId,text:'finished '+turnId}});
  notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});
}
