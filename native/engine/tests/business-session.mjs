import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

export async function run(endpoint,threadId,turnId,input,notify){
  const rpc=async (method,params)=>{
    const response=await fetch(endpoint.url,{method:'POST',
      headers:{...endpoint.http_headers,Accept:'application/json, text/event-stream','Content-Type':'application/json'},
      body:JSON.stringify({id:1,jsonrpc:'2.0',method,params}),signal:AbortSignal.timeout(10000)});
    assert.equal(response.status,200);
    const payload=await response.json();
    assert(!payload.error,JSON.stringify(payload.error));
    return payload.result;
  };
  const call=(name,args,id)=>rpc('tools/call',{name,arguments:args,_meta:{threadId,callId:id,'x-codex-turn-metadata':{turn_id:turnId}}});
  const listed=(await rpc('tools/list',{})).tools.map(t=>t.name);
  for (const name of ['request_review','get_review','update_workflow','search_project_items','get_project_item','update_project_item']) assert(listed.includes(name),name);
  if(turnId==='turn-1'){
    const catalog=(await call('get_project_context',{include_capabilities:true},'context')).structuredContent;
    assert.equal(catalog.capabilities.models[0].id,'fixture');
    assert(catalog.management_tools.includes('update_project_item'));
    const document={request_id:'write-doc',operation:'create',kind:'document',title:'材料',path:'docs/review.md',body:'原始内容'};
    const written=(await call('update_project_item',document,'write-doc')).structuredContent;
    assert(written.receipt?.accepted,JSON.stringify(written));
    const itemId=written.receipt.itemId;
    const replay=(await call('update_project_item',document,'replay')).structuredContent;
    assert.deepEqual(replay.receipt,written.receipt);
    assert.equal((await call('get_project_item',{id:itemId},'read-doc')).structuredContent.item.body,document.body);
    const docs=(await call('search_project_items',{kind:'document'},'search-doc')).structuredContent;
    assert.equal(docs.items[0].id,itemId);
    const edit={operation:'save_edge',request_id:'new-edge',edge:{id:'plan-write',sourceNodeId:'plan',targetNodeId:'implement',revision:0,condition:'准备好后交接'}};
    const accepted=await call('update_workflow',edit,'add-edge');
    assert(!accepted.isError,JSON.stringify(accepted.structuredContent));
    assert.deepEqual((await call('update_workflow',edit,'repeat')).structuredContent,accepted.structuredContent);
    const args={request_id:'format',title:'格式',content:{raw:'  保留原文  ',options:['A','B']},item_ids:[itemId]};
    const receipt=(await call('request_review',args,'ask')).structuredContent;
    assert(receipt?.accepted,JSON.stringify(receipt));
    assert.deepEqual((await call('request_review',args,'again')).structuredContent,receipt);
    const detail=(await call('get_review',{request_id:'format'},'read')).structuredContent;
    assert.equal(detail.content.raw,args.content.raw);
    assert.equal(detail.itemMaterials[0].body,document.body);
    assert.equal(detail.attachments[0].name,'review.md');
    assert.equal(detail.status,'pending');
    writeFileSync('submitted',receipt.review_id);
  }else{
    assert.equal(turnId,'turn-2');
    assert(listed.some(name=>name.startsWith('edge_')),'changed tool catalog was not rebound');
    assert(JSON.stringify(input).includes('选 B'));
    assert(JSON.stringify(input).includes('review.md'));
    const detail=(await call('get_review',{request_id:'format'},'read-answer')).structuredContent;
    assert.equal(detail.status,'approved',JSON.stringify(detail));
  }
  notify('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});
}
