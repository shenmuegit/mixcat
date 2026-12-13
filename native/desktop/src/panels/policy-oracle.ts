import { panelUrl, panelGeneration, panelBounds, allowedLoginUrl } from '../../../../tests/fixtures/legacy-desktop/policy.js';
import { previewType } from '../../../../tests/fixtures/legacy-desktop/panel-files.js';
import { attachmentPreviewMime } from '../../../../src/shared/attachment-preview.js';
const calls: {name:string,args:unknown[]}[] = [
  ...['http://127.0.0.1:1234/a','HTTPS://EXAMPLE.test:443/a b?q=你好','https://user:pass@example.test','file:///G:/a','javascript:alert(1)','not a URL','',null,3].map(value=>({name:'panelUrl',args:[value]})),
  ...[null,0,-1,1,2,1.2,'1',9007199254740991,9007199254740992].map(value=>({name:'generation',args:[value]})),
  ...[null,{x:5,y:10,width:200,height:200},{x:120,y:100,width:2,height:1},{x:0.5,y:10.5,width:50.5,height:20.5},{x:-1,y:0,width:1,height:1},{x:0,y:0,width:'5',height:1},{},false].map(value=>({name:'bounds',args:[value,{width:100,height:80}]})),
  ...['https://auth.openai.com/a','https://auth.openai.com:443/a','https://auth.openai.com:444/a','https://auth.openai.com.evil.test','https://u@auth.openai.com','https://chatgpt.com','http://openai.com',null].map(value=>({name:'login',args:[value]})),
  ...['video.MP4','sound.wav','model.webm','doc.pdf','secret.toml','photo.JPG','图像.png','.env','font.woff2'].map(value=>({name:'previewType',args:[value]})),
  ...['photo.PNG','song.m4a','movie.webm','file.pdf','file.png.exe','.png'].map(value=>({name:'attachmentMime',args:[value]})),
];
function run(call:typeof calls[number]) {try{const [a,b]=call.args;let value:unknown;switch(call.name){case'panelUrl':value=panelUrl(a);break;case'generation':value=panelGeneration(a);break;case'bounds':value=panelBounds(a,b as {width:number;height:number});break;case'login':value=allowedLoginUrl(a);break;case'previewType':value=previewType(a as string);break;case'attachmentMime':value=attachmentPreviewMime(a as string)??null;break;}return {value};}catch(error){return {error:(error as Error).message};}}
console.log(JSON.stringify(calls.map(call=>({...call,expected:run(call)}))));
