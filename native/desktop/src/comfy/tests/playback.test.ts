import assert from 'node:assert/strict';import test from 'node:test';
import {installComfyPlayback} from '../../../frontend/comfy-guest.js';
const origin='http://127.0.0.1:8188';
function fixture(supported=false){
 class Element{tagName='';parentElement:any=null;children:any[]=[];values:Record<string,string>={};setAttribute(name:string,value:string){this.values[name]=String(value)}getAttribute(name:string){return this.values[name]??null}removeAttribute(name:string){delete this.values[name]}querySelectorAll(){return this.children.flatMap(child=>[child,...child.querySelectorAll()]);}}
 class Media extends Element{loads=0;get src(){return this.values.src??''}set src(value:string){this.values.src=String(value)}canPlayType(){return supported?'probably':''}load(){this.loads++;}}
 class Video extends Media{tagName='VIDEO';}
 class Source extends Element{tagName='SOURCE';get src(){return this.values.src??''}set src(value:string){this.values.src=String(value)}get type(){return this.values.type??''}set type(value:string){this.values.type=String(value)}}
 const videos:any[]=[];const callbacks:Function[]=[];const page:any={Element,HTMLMediaElement:Media,HTMLVideoElement:Video,HTMLSourceElement:Source,document:{createElement:()=>new Video(),documentElement:{},querySelectorAll:()=>videos},MutationObserver:class{constructor(fn:Function){callbacks.push(fn)}observe(){}disconnect(){}},console:{warn(){}}};return{page,Video,Source,videos,callbacks};
}
const local=(name:string)=>origin+'/view?type=output&filename='+name;
const copy=(name='preview.webm')=>origin+'/view?type=temp&subfolder=mixcat-playback-owned&filename='+name;
async function settled(){await new Promise(resolve=>setTimeout(resolve,0));}
test('a new SaveVideo preview does not load an empty src while waiting for the codec',async()=>{
  const {page,Video}=fixture();
  installComfyPlayback(page,origin,async()=>({url:copy()}));
  const video=new Video();
  video.src=local('pending.mp4');
  assert.equal(video.getAttribute('src'),null);
  assert.equal(video.loads,0);
  await settled();
  assert.equal(video.src,copy());
  assert.equal(video.loads,1);
});
test('SaveVideo and source-based viewer playback receive same-origin WebM copies without changing output references',async()=>{const f=fixture();const calls:string[]=[];assert.equal(installComfyPlayback(f.page,origin,async url=>{calls.push(url);return{url:copy()}}),true);const output={filename:'native.mp4',type:'output',subfolder:''};const video=new f.Video();video.src=local(output.filename);await settled();assert.equal(video.src,copy());assert(video.loads>0);const viewer=new f.Video(),source=new f.Source();source.parentElement=viewer;viewer.children.push(source);source.type='video/mp4';source.setAttribute('src',local(output.filename));await settled();assert.equal(source.src,copy());assert.equal(source.type,'video/webm');assert(viewer.loads>0);assert.deepEqual(output,{filename:'native.mp4',type:'output',subfolder:''});assert.equal(calls.length,2);});
test('unsupported codec fallback is limited to owned runtime MP4 view URLs',async()=>{const f=fixture();const calls:string[]=[];installComfyPlayback(f.page,origin,async url=>{calls.push(url);return{url:copy()}});for(const url of ['https://example.com/view?type=output&filename=secret.mp4',origin+'/other?type=output&filename=a.mp4',origin+'/view?type=input&filename=a.mp4',origin+'/view?type=output&filename=../auth.mp4',origin+'/view?type=output&filename=a.webm','file:///G:/secret.mp4']){const video=new f.Video();video.src=url;await settled();assert.equal(video.src,url);}assert.deepEqual(calls,[]);const supported=fixture(true);assert.equal(installComfyPlayback(supported.page,origin,async()=>{throw Error('unexpected')}),false);});
test('stale conversions cannot replace the latest video and conversion failures leave native media failure visible',async()=>{const f=fixture();const pending=new Map<string,{resolve:Function,reject:Function}>();installComfyPlayback(f.page,origin,url=>new Promise((resolve,reject)=>pending.set(url,{resolve,reject})));const video=new f.Video();video.src=local('first.mp4');video.src=local('second.mp4');pending.get(local('second.mp4'))!.resolve({url:copy('second.webm')});await settled();pending.get(local('first.mp4'))!.resolve({url:copy('first.webm')});await settled();assert.equal(video.src,copy('second.webm'));video.src=local('failed.mp4');pending.get(local('failed.mp4'))!.reject(Error('codec unavailable'));await settled();assert.equal(video.src,local('failed.mp4'));});
