import { boundedComfy, comfyText, validateComfyRequest, validateNativeQueue, validateObservation, validatePrompt, validateRpcRequest } from '../../../src/shared/comfy-bridge.js';
import { isWorkflowStorageKey, WORKFLOW_STORAGE_PATH } from '../../../src/shared/comfy-workflow-storage.js';
import { captureWorkspace, restoreSavedTabs } from './comfy-workspace.js';
export interface ComfyGuestConfig {nonce:string;generation:string;projectId:string;instanceId:string;origin:string;generationId:string;}
const playbackInstalled=new WeakSet<object>();
export function installComfyPlayback(page:any,origin:string,preview:(url:string)=>Promise<any>):boolean{
  const probe=page.document?.createElement('video');
  if(!probe||typeof probe.canPlayType!=='function'||probe.canPlayType('video/mp4; codecs="avc1.42E01E"')||playbackInstalled.has(page))return false;
  const media=page.HTMLMediaElement?.prototype,element=page.Element?.prototype,source=page.HTMLSourceElement?.prototype;
  const descriptor=media&&Object.getOwnPropertyDescriptor(media,'src'),sourceDescriptor=source&&Object.getOwnPropertyDescriptor(source,'src');
  if(!descriptor?.set||!element?.setAttribute)return false;
  const nativeAttribute=element.setAttribute,nativeLoad=media.load,state=new WeakMap<object,{url:string}>();
  const video=(target:any)=>target.tagName==='VIDEO'?target:target.tagName==='SOURCE'&&target.parentElement?.tagName==='VIDEO'?target.parentElement:null;
  const owned=(value:unknown,extension:string)=>{try{const url=new URL(String(value),origin);const name=url.searchParams.get('filename')??'',folder=url.searchParams.get('subfolder')??'',type=url.searchParams.get('type')??'output';if(url.origin!==origin||!['/view','/api/view'].includes(url.pathname)||url.username||url.password||url.hash||!['output','temp'].includes(type)||['filename','type','subfolder'].some(key=>url.searchParams.getAll(key).length>1)||!name.toLowerCase().endsWith(extension)||!name||name.length>1000||/[\\/:\x00-\x1f\x7f]/.test(name)||folder.startsWith('/')||/[\\:\x00-\x1f\x7f]/.test(folder)||folder.split('/').some(part=>part==='.'||part==='..'))return null;return url;}catch{return null;}};
  const rewrite=(target:any,value:unknown,set:(value:string)=>void)=>{
    const owner=video(target),url=owner&&owned(value,'.mp4');
    if(!url){state.delete(target);set(String(value));return;}
    const current=state.get(target);if(current?.url===url.href)return;
    const token={url:url.href};state.set(target,token);
    // SaveVideo discards its detached video on the first load error. An empty
    // src would fire that error before the playback copy has been prepared.
    if(target.getAttribute('src')!==null){
      target.removeAttribute('src');
      nativeLoad.call(owner);
    }
    void preview(url.href).then(result=>{if(state.get(target)!==token)return;const rewritten=owned(result?.url,'.webm');if(!rewritten||rewritten.searchParams.get('type')!=='temp'||!rewritten.searchParams.get('subfolder')?.startsWith('mixcat-playback-'))throw Error('Comfy 视频预览来源不正确。');if(target.tagName==='SOURCE')nativeAttribute.call(target,'type','video/webm');set(rewritten.href);nativeLoad.call(owner);}).catch(()=>{if(state.get(target)!==token)return;set(url.href);nativeLoad.call(owner);page.console?.warn('Comfy 视频兼容预览准备失败。');});
  };
  Object.defineProperty(media,'src',{...descriptor,set(this:any,value:unknown){rewrite(this,value,next=>descriptor.set!.call(this,next));}});
  if(sourceDescriptor?.set)Object.defineProperty(source,'src',{...sourceDescriptor,set(this:any,value:unknown){rewrite(this,value,next=>sourceDescriptor.set!.call(this,next));}});
  element.setAttribute=function(this:any,name:string,value:unknown){if(String(name).toLowerCase()==='src'&&video(this))rewrite(this,value,next=>nativeAttribute.call(this,name,next));else nativeAttribute.call(this,name,value);};
  const scan=(target:any)=>{if(!target)return;if(video(target)){const raw=target.getAttribute?.('src');if(raw&&owned(raw,'.mp4')){const set=target.tagName==='VIDEO'?descriptor.set:sourceDescriptor?.set;rewrite(target,raw,next=>set?set.call(target,next):nativeAttribute.call(target,'src',next));}}for(const child of target.querySelectorAll?.('video,source')??[])scan(child);};
  const observe=()=>{if(!page.document.documentElement)return;const observer=new page.MutationObserver((records:any[])=>{for(const record of records){if(record.type==='attributes')scan(record.target);for(const node of record.addedNodes??[])scan(node);}});observer.observe(page.document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:['src']});for(const node of page.document.querySelectorAll('video'))scan(node);};
  if(page.MutationObserver){if(page.document.documentElement)observe();else page.document.addEventListener('DOMContentLoaded',observe,{once:true});}
  playbackInstalled.add(page);return true;
}
export function installComfyGuest(configuration:ComfyGuestConfig):boolean {
  configuration={...configuration};
  const page=window as any;
  let origin:string;try{origin=new URL(configuration.origin).origin;}catch{return false;}
  if(page!==page.top||page.location.origin!==origin||!['/',WORKFLOW_STORAGE_PATH].includes(page.location.pathname))return false;
  const native=page.__TAURI_INTERNALS__?.invoke;if(typeof native!=='function')throw Error('Comfy 窄桥不可用。');
  const invoke=(op:string,data:Record<string,unknown>={})=>{const payload={op,nonce:configuration.nonce,...data};boundedComfy(payload);return native.call(page.__TAURI_INTERNALS__,'comfy_guest',{payload});};
  const failure=(error:unknown)=>{void invoke('page_error',{message:String((error as any)?.message??error).slice(0,1000)}).catch(()=>{});};
  if(page.location.pathname===WORKFLOW_STORAGE_PATH){
    void(async()=>{
      const collect=(storage:Storage)=>Object.fromEntries(Object.keys(storage).sort().filter(isWorkflowStorageKey).map(key=>[key,storage.getItem(key)]));
      const imported=page.localStorage.getItem('Mixcat.GenerationImported');
      const workspace=await invoke('storage',{imported,acquired:{local:collect(page.localStorage),session:collect(page.sessionStorage)}});
      if(workspace){if(workspace.error)throw Error(workspace.error);boundedComfy(workspace);for(const[storage,entries]of[[page.localStorage,workspace.local],[page.sessionStorage,workspace.session]] as const){if(!entries||typeof entries!=='object'||Array.isArray(entries))throw Error('Comfy 工作区缓存格式不正确。');for(const[key,value]of Object.entries(entries)){if(typeof value!=='string')throw Error('Comfy 工作区缓存格式不正确。');if(!isWorkflowStorageKey(key))storage.setItem(key,value);}}page.localStorage.setItem('Mixcat.GenerationImported',workspace.generationId);}
      await invoke('storage_ready');
    })().catch(()=>failure(Error('无法保留 Comfy 旧工作流缓存。请核对项目存储后重试。')));
    return true;
  }
  let connected=false,listening=false,blocked=false,composing=false;
  installComfyPlayback(page,origin,url=>invoke('preview',{url}));
  const style=()=>{if(!page.document)return;const element=page.document.createElement('style');element.textContent='[data-setting-id="Comfy.Workflow.Persist"], [id="Comfy.Workflow.Persist"] { display: none !important; }';page.document.head?.appendChild(element);};if(page.document?.readyState==='loading')page.document.addEventListener('DOMContentLoaded',style,{once:true});else style();
  let receiver:((message:unknown)=>unknown)|undefined;
  const pending=new Map<string,any>(),local=new Map<string,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const input=(event:any)=>{if(blocked||[...pending.values()].some(message=>['apply_graph','native_queue'].includes(message.request.type))){event.preventDefault();event.stopImmediatePropagation();}};
  for(const type of ['keydown','keyup','pointerdown','pointerup','mousedown','mouseup','click','dblclick','contextmenu','wheel','beforeinput','input','paste','drop','dragstart','touchstart','touchmove'])page.addEventListener(type,input,true);
  page.addEventListener('compositionstart',()=>{composing=true;},true);page.addEventListener('compositionend',()=>{composing=false;},true);
  const localRequest=(request:any,expiresAt=Date.now()+30000)=>new Promise<any>((resolve,reject)=>{const id='mixcat-local-'+crypto.randomUUID();const timer=setTimeout(()=>{local.delete(id);reject(Error('Comfy 页面操作超时。'));},Math.max(1,expiresAt-Date.now()));local.set(id,{resolve,reject,timer});try{Promise.resolve(receiver!({type:'comfy_request',id,generation:configuration.generation,projectId:configuration.projectId,expiresAt,request,actor:{kind:'user'}})).catch(error=>{const call=local.get(id);if(call){clearTimeout(call.timer);local.delete(id);call.reject(error);}});}catch(error){clearTimeout(timer);local.delete(id);reject(error);}});
  const check=()=>{if(!connected||!listening)throw Error('Comfy 尚未握手。');};
  const identity=(observation:any)=>{if(observation.projectId!==configuration.projectId||observation.instanceId!==configuration.instanceId)throw Error('Comfy 提交身份冲突。');};
  const bridge=Object.freeze({
    connect:async(instanceId:unknown)=>{if(connected)throw Error('Comfy 握手只能执行一次。');connected=true;comfyText(instanceId);if(instanceId!==configuration.instanceId)throw Error('Comfy 实例握手不正确。');const metadata=await invoke('connect',{instanceId});boundedComfy(metadata);if(metadata.projectId!==configuration.projectId||metadata.instanceId!==configuration.instanceId)throw Error('Comfy 实例握手不正确。');return metadata;},
    listen:(callback:(message:unknown)=>unknown)=>{if(!connected)throw Error('Comfy 尚未握手。');if(listening||typeof callback!=='function')throw Error('Comfy 桥状态不正确。');listening=true;receiver=callback;},
    reply:(message:any)=>{if(!connected)throw Error('Comfy 尚未握手。');boundedComfy(message);if(message?.type!=='comfy_reply'||message.generation!==configuration.generation||message.projectId!==configuration.projectId)return;const call=local.get(message.id);if(call){local.delete(message.id);clearTimeout(call.timer);if(typeof message.error==='string')call.reject(Error(message.error));else if(Object.hasOwn(message,'result'))call.resolve(message.result);else call.reject(Error('Comfy 回复格式不正确。'));return;}if(!pending.has(message.id))return;pending.delete(message.id);void invoke('reply',{message}).catch(failure);},
    queue:(request:unknown,queue:unknown)=>{check();if(blocked)throw Error('Comfy 工作区正在处理，请稍后重试。');validateComfyRequest(request);if(request.type!=='queue_graph')throw Error('Comfy 队列请求不正确。');validateNativeQueue(queue);identity(request.expected);return invoke('queue',{request,queue});},
    admit:(sessionId:unknown,source:unknown,payload:unknown)=>{check();comfyText(sessionId);validateObservation(source);validatePrompt(payload);identity(source);return invoke('admit',{sessionId,source,payload});},
    ready:()=>{if(connected&&listening)void invoke('ready').catch(failure);},
  });
  Object.defineProperty(page,'mixcatComfy',{value:bridge,writable:false,configurable:false});
  const capture=async(closing:boolean,hold:boolean)=>{if(composing||pending.size||local.size)throw Error('Comfy 工作流仍在处理，请稍后重试。');blocked=true;try{const result=await captureWorkspace(page,()=>localRequest({type:'read_graph'}),closing);if(!hold)blocked=false;return result;}catch(error){blocked=false;throw error;}};
  const deliver=(nonce:unknown,packet:any)=>{
    if(nonce!==configuration.nonce)return false;
    try{boundedComfy(packet);if(packet.kind==='freeze'){blocked=packet.blocked===true;return true;}if(packet.kind==='rebind'){comfyText(packet.generation);if(pending.size||local.size)return false;configuration.generation=packet.generation;if(packet.callId)void invoke('page_reply',{callId:packet.callId,result:true});return true;}
      if(packet.kind==='request'){check();const message=packet.message;validateRpcRequest(message);if(message.generation!==configuration.generation||message.projectId!==configuration.projectId||(message as any).instanceId!==configuration.instanceId||message.expiresAt<=Date.now()||pending.has(message.id)||message.id.startsWith('mixcat-local-'))return false;if(blocked&&message.request.type!=='read_graph')return false;
        if(message.request.type==='snapshot_workspace'||message.request.type==='close_project'){
          void (message.request.type==='close_project'&&message.request.deleting?Promise.resolve({snapshot:null,savedTabs:{paths:[],activePath:null}}):capture(message.request.type==='close_project',message.request.type==='close_project')).then(result=>invoke('reply',{message:{type:'comfy_reply',id:message.id,generation:message.generation,projectId:message.projectId,result:message.request.type==='close_project'?result.savedTabs:result.snapshot}})).catch(error=>invoke('reply',{message:{type:'comfy_reply',id:message.id,generation:message.generation,projectId:message.projectId,error:String(error.message??error).slice(0,1000)}}));return true;
        }
        pending.set(message.id,message);Promise.resolve(receiver!(message)).catch(error=>bridge.reply({type:'comfy_reply',id:message.id,generation:message.generation,projectId:message.projectId,error:String(error.message??error).slice(0,1000)}));return true;
      }
      if(packet.kind==='control'){check();comfyText(packet.callId);const control=async()=>{if(packet.op==='capture')return capture(packet.closing===true,packet.hold===true);if(packet.op==='finish_open'){const deadline=Math.min(packet.expiresAt??Date.now()+30000,Date.now()+30000);while(page.comfyAPI?.app?.app?.extensionManager?.spinner!==false){if(Date.now()>=deadline)throw Error('Comfy 原生工作区恢复尚未完成。');await new Promise(resolve=>setTimeout(resolve,25));}const saved=packet.workspace?{paths:packet.workspace.tabs.filter((tab:any)=>!tab.temporary).map((tab:any)=>tab.path),activePath:packet.workspace.active?.path??null}:packet.savedTabs;const opened=saved?.paths?.length?await restoreSavedTabs(page,saved):null;if(opened&&packet.workspace?.active?.path===opened&&packet.workspace.tabs.some((tab:any)=>tab.path===opened&&!tab.modified))await localRequest({type:'restore_context',context:packet.workspace.active},deadline);return{ready:true};}throw Error('Comfy 页面控制不受支持。');};void control().then(result=>invoke('page_reply',{callId:packet.callId,result})).catch(error=>invoke('page_reply',{callId:packet.callId,error:String(error.message??error).slice(0,1000)}));return true;}
    }catch{return false;}return false;
  };
  Object.defineProperty(page,'__mixcatComfyNativeDeliver',{value:deliver,writable:false,configurable:false});
  return true;
}
