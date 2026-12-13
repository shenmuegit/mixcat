// Real legacy host, with only Electron's native view/session boundary replaced.
import { registerHooks } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
registerHooks({resolve(specifier,context,next){if(specifier==='electron')return{url:'fixture:electron',shortCircuit:true};return next(specifier,context);},load(url,context,next){if(url==='fixture:electron')return{format:'module',shortCircuit:true,source:`
import {EventEmitter} from 'node:events';
export const dialog={}; export const session={fromPath(){return{setPermissionCheckHandler(){},setPermissionRequestHandler(){},on(){},protocol:{handle(){}}}}};
export class WebContentsView {constructor(){this.webContents=new EventEmitter();Object.assign(this.webContents,{isDestroyed:()=>false,close(){},getURL:()=>this.url||'',getTitle:()=>'',isLoading:()=>true,canGoBack:()=>false,canGoForward:()=>false,loadURL:url=>{this.url=url;return Promise.resolve();},setWindowOpenHandler(){},goBack(){},goForward(){},reload(){}});}setVisible(){}setBounds(){}}
`};return next(url,context);}});
const {PanelHost}=await import('../../../../tests/fixtures/legacy-desktop/panels.js');
const {EventEmitter}=await import('node:events');
const root=resolve(process.argv[2]);for(const name of ['a','b'])mkdirSync(join(root,name),{recursive:true});writeFileSync(join(root,'a','readme.txt'),'test');
const window=Object.assign(new EventEmitter(),{webContents:new EventEmitter(),contentView:{addChildView(){},removeChildView(){}},getContentBounds:()=>({width:800,height:600})});
const host=new PanelHost(window as never,()=>{});const ids:string[]=[];const names=new Map<string,string>();
const observed=(id:string,revision:number)=>({generation:1,revision,projects:[{id:'a',root:join(root,'a')},{id:'b',root:join(root,'b')}],selected:{project:{id,root:join(root,id)},nodes:[{id:'n'}]}});
function normalize(value:unknown):unknown{if(typeof value==='string'){if(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)){if(!names.has(value))names.set(value,`panel-${names.size}`);return names.get(value);}return value.replaceAll(root,'$ROOT');}if(Array.isArray(value))return value.map(normalize);if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,value])=>[key,normalize(value)]));return value;}
const steps:unknown[]=[];const base={projectId:'a',nodeId:'n'};
host.observe(observed('a',1) as never);
for(const command of [
 {type:'bind'}, {type:'list'}, {type:'open',target:{type:'url',url:'https://example.test/a'}}, {type:'open',target:{type:'url',url:'https://example.test/a'}},
 {type:'open',target:{type:'url',url:'https://example.test/b'},title:'Second'}, {type:'activate',ref:0}, {type:'close',ref:0}, {type:'navigate',ref:1,url:'https://example.test/changed'},
 {type:'close',ref:1}, {type:'list'}, {type:'open',target:{type:'file',path:'readme.txt'}}, {type:'open',target:{type:'file',path:'readme.txt'}},
 {type:'navigate',ref:2,url:'https://example.test/denied'}, {type:'bind'}, {type:'layout',generation:1,bounds:{x:1,y:1,width:40,height:50}}, {type:'layout',generation:2,bounds:{x:5,y:10,width:2000,height:2000}},
 {type:'unknown'},
]){
 const request={...base,...command} as Record<string,unknown>;if('ref'in request){request.panelId=ids[request.ref as number];delete request.ref;}
 try{const result=await host.command(request as never);for(const panel of result.panels)if(!ids.includes(panel.id))ids.push(panel.id);steps.push({command:normalize({...base,...command}),expected:{value:normalize(result)}});}catch(error){steps.push({command:normalize({...base,...command}),expected:{error:(error as Error).message}});}
}
process.stdout.write(JSON.stringify(steps));
