import assert from 'node:assert/strict';
import test from 'node:test';
import { installComfyGuest } from '../../../frontend/comfy-guest.js';

const config={nonce:'page-private',generation:'desktop-generation',projectId:'p',instanceId:'i',origin:'http://127.0.0.1:8188',generationId:'legacy'};
function storage(values:Record<string,string>={}){const result:any={...values};Object.defineProperties(result,{getItem:{value:(key:string)=>Object.hasOwn(result,key)?result[key]:null},setItem:{value:(key:string,value:string)=>{result[key]=String(value)}},removeItem:{value:(key:string)=>{delete result[key]}}});return result;}
function page(path='/',initialLocal:Record<string,string>={},initialSession:Record<string,string>={},storageReply:any=null){
  const calls:any[]=[];const listeners=new Map<string,Function[]>();const window:any={location:new URL(config.origin+path),localStorage:storage(initialLocal),sessionStorage:storage(initialSession),addEventListener:(name:string,fn:Function)=>listeners.set(name,[...(listeners.get(name)??[]),fn]),removeEventListener:()=>{},__TAURI_INTERNALS__:{invoke:async(command:string,{payload}:any)=>{assert.equal(command,'comfy_guest');calls.push(structuredClone(payload));if(payload.op==='connect')return{projectId:'p',instanceId:'i',initializeGraph:true};if(payload.op==='storage')return storageReply;if(payload.op==='queue')return{ok:true};if(payload.op==='admit')return{status:200,body:{prompt_id:'accepted'}};return true;}}};window.top=window;window.self=window;(globalThis as any).window=window;return{window,calls,listeners};
}
async function settled(){for(let attempt=0;attempt<30;attempt++){await new Promise(resolve=>setTimeout(resolve,1));}}
const observation={projectId:'p',instanceId:'i',workflowId:'w',tabId:'workflows/a.json',revision:'r'};
test('only the owned main document receives a narrow frozen bridge with validated guest calls',async()=>{
  const {window,calls}=page();assert.equal(installComfyGuest(config),true);assert.deepEqual(Object.keys(window.mixcatComfy).sort(),['admit','connect','listen','queue','ready','reply']);assert(Object.isFrozen(window.mixcatComfy));assert.equal(Object.getOwnPropertyDescriptor(window,'mixcatComfy')!.writable,false);assert.equal(window.mixcat,undefined);
  assert.throws(()=>window.mixcatComfy.listen(()=>{}),/握手/);const metadata=await window.mixcatComfy.connect('i');assert.deepEqual(metadata,{projectId:'p',instanceId:'i',initializeGraph:true});await assert.rejects(window.mixcatComfy.connect('i'),/一次/);window.mixcatComfy.listen(()=>{});assert.throws(()=>window.mixcatComfy.listen(()=>{}),/状态/);
  assert.deepEqual(await window.mixcatComfy.queue({type:'queue_graph',requestId:'queue',expected:observation},{number:0,batchCount:1,options:{}}),{ok:true});
  await assert.rejects(async()=>window.mixcatComfy.queue({type:'queue_graph',requestId:'foreign',expected:{...observation,projectId:'other'}},{number:0,batchCount:1,options:{}}),/身份/);
  await assert.rejects(async()=>window.mixcatComfy.queue({type:'read_graph'},{number:0,batchCount:1,options:{}}),/队列/);
  const payload={client_id:'native',prompt:{},extra_data:{comfy_usage_source:'comfyui-frontend',extra_pnginfo:{workflow:{nodes:[]}}}};assert.equal((await window.mixcatComfy.admit('session',observation,payload)).status,200);await assert.rejects(async()=>window.mixcatComfy.admit('session',{...observation,instanceId:'other'},payload),/身份/);window.mixcatComfy.ready();await settled();assert(calls.some(call=>call.op==='ready'));assert(calls.every(call=>call.nonce===config.nonce));assert(!calls.some(call=>['command','request','engine'].includes(call.op)));
});
test('storage bootstrap archives only legacy workflow keys and imports only user preferences before ready',async()=>{
  const legacy='{"paths":["workflows/old.json"],"activeIndex":0}';const {window,calls}=page('/system_stats',{'Comfy.Workflow.OpenPaths:native':legacy,preference:'old','Mixcat.GenerationImported':'before'},{'Comfy.Workflow.Draft:old':'{"nodes":[]}',clientId:'old'},{local:{preference:'restored','Comfy.Workflow.Draft:forbidden':'ignored'},session:{clientId:'restored'},generationId:'legacy'});assert.equal(installComfyGuest(config),true);await settled();assert.equal(window.mixcatComfy,undefined);assert.deepEqual(calls.filter(call=>call.op==='storage')[0].acquired,{local:{'Comfy.Workflow.OpenPaths:native':legacy},session:{'Comfy.Workflow.Draft:old':'{"nodes":[]}'}});assert.equal(window.localStorage.getItem('Comfy.Workflow.OpenPaths:native'),legacy);assert.equal(window.localStorage.getItem('Comfy.Workflow.Draft:forbidden'),null);assert.equal(window.localStorage.getItem('preference'),'restored');assert.equal(window.sessionStorage.getItem('clientId'),'restored');assert.equal(window.localStorage.getItem('Mixcat.GenerationImported'),'legacy');assert(calls.some(call=>call.op==='storage_ready'));
});
test('subframes and unrelated documents never acquire the Comfy bridge',()=>{
  for(const url of ['https://tauri.localhost','https://example.com','http://127.0.0.1:8189/','http://127.0.0.1:8188/other']){const {window,calls}=page();window.location=new URL(url);assert.equal(installComfyGuest(config),false);assert.equal(window.mixcatComfy,undefined);assert.equal(calls.length,0);}
  const {window,calls}=page();window.top={};assert.equal(installComfyGuest(config),false);assert.equal(window.mixcatComfy,undefined);assert.equal(calls.length,0);
});
test('native delivery binds generation, project, deadline and private page token and returns one reply',async()=>{
  const {window,calls}=page();installComfyGuest(config);await window.mixcatComfy.connect('i');window.mixcatComfy.listen((message:any)=>window.mixcatComfy.reply({type:'comfy_reply',id:message.id,generation:message.generation,projectId:message.projectId,result:{ok:true}}));
  const message={type:'comfy_request',id:'read',generation:config.generation,projectId:'p',instanceId:'i',expiresAt:Date.now()+1000,request:{type:'read_graph'},actor:{kind:'user'}};
  assert.equal(window.__mixcatComfyNativeDeliver('foreign',{kind:'request',message}),false);
  assert.equal(window.__mixcatComfyNativeDeliver(config.nonce,{kind:'request',message:{...message,projectId:'foreign'}}),false);
  assert.equal(window.__mixcatComfyNativeDeliver(config.nonce,{kind:'request',message:{...message,expiresAt:Date.now()-1}}),false);
  assert.equal(window.__mixcatComfyNativeDeliver(config.nonce,{kind:'request',message}),true);await settled();assert.equal(calls.filter(call=>call.op==='reply').length,1);
  window.mixcatComfy.reply({type:'comfy_reply',id:'read',generation:config.generation,projectId:'p',result:{ok:true}});await settled();assert.equal(calls.filter(call=>call.op==='reply').length,1);
});
test('native rebind preserves a live page and rejects stale mutations while quiesced',async()=>{
  const {window,calls}=page();installComfyGuest({...config});await window.mixcatComfy.connect('i');window.mixcatComfy.listen(()=>{});
  assert.equal(window.__mixcatComfyNativeDeliver(config.nonce,{kind:'rebind',generation:'next'}),true);
  assert.equal(window.__mixcatComfyNativeDeliver(config.nonce,{kind:'freeze',blocked:true}),true);
  await assert.rejects(async()=>window.mixcatComfy.queue({type:'queue_graph',requestId:'queue',expected:observation},{number:0,batchCount:1,options:{}}),/处理/);
  assert.equal(window.__mixcatComfyNativeDeliver(config.nonce,{kind:'freeze',blocked:false}),true);
  assert.equal(window.__mixcatComfyNativeDeliver(config.nonce,{kind:'request',message:{type:'comfy_request',id:'stale',generation:config.generation,projectId:'p',instanceId:'i',expiresAt:Date.now()+1000,request:{type:'read_graph'},actor:{kind:'user'}}}),false);assert(!calls.some(call=>call.op==='reply'));
});
