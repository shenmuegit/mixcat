import { mkdirSync,readFileSync,writeFileSync,renameSync,linkSync } from 'node:fs';
import {createHash} from 'node:crypto';
import { join,resolve } from 'node:path';
import { importAttachment,panelFilePath,readAttachmentPreview,safeDownloadName } from '../../../../tests/fixtures/legacy-desktop/panel-files.js';
const [mode,folder]=process.argv.slice(2);const root=resolve(folder,'project');
if(mode==='prepare'){
  mkdirSync(root,{recursive:true});const external=resolve(folder,'external');mkdirSync(external,{recursive:true});
  writeFileSync(join(root,'readme.txt'),'project text');writeFileSync(join(external,'same-name.png'),Buffer.from('89504e470d0a1a0a','hex'));writeFileSync(join(external,'song.M4A'),'audio fixture');
  for(const path of ['.mixcat/codex/config.toml','.git/config','auth.json']){mkdirSync(resolve(root,path,'..'),{recursive:true});writeFileSync(join(root,path),'private fixture');}
  const legacy=importAttachment(root,join(external,'same-name.png'),'node');
  const preview=await readAttachmentPreview(root,'node',legacy.mixcatAttachment!.artifact_id,true);
  const values=['readme.txt','.mixcat/codex/config.toml','.git/config','auth.json','readme.txt:secret','../external/same-name.png','https://example.test/file','\\\\?\\G:\\private'];
  const paths=values.map(value=>{try{return{input:value,value:panelFilePath(root,value).replace(root,'$ROOT')}}catch(error){return{input:value,error:(error as Error).message}}});
  const name=safeDownloadName('../../CON.:secret').slice(37);
  console.log(JSON.stringify({root,legacy,preview,paths,safeName:name}));
}else if(mode==='read-rust'){
  const value=JSON.parse(readFileSync(join(folder,'rust.json'),'utf8'));
  console.log(JSON.stringify(await readAttachmentPreview(root,'node',value.mixcatAttachment.artifact_id,false)));
}else if(mode==='security'){
  mkdirSync(root,{recursive:true});const external=resolve(folder,'external');mkdirSync(external,{recursive:true});
  const results:unknown[]=[];
  for(const [name,size,thumbnail,change]of [
    ['audio.m4a',12,true,'none'],['exact-thumbnail.png',512*1024,true,'none'],['large-thumbnail.png',512*1024+1,true,'none'],['exact-preview.png',16*1024*1024,false,'none'],['large-preview.png',16*1024*1024+1,false,'none'],
    ['replace.png',8,false,'replace'],['identity.png',8,false,'identity'],['size.png',8,false,'size'],['hardlink.png',8,false,'hardlink'],['registration.png',8,false,'registration'],['filename.png',8,false,'filename'],
  ] as const){
    const source=join(external,name);writeFileSync(source,Buffer.alloc(size,42));const input=importAttachment(root,source,'node');const attachment=input.mixcatAttachment!;
    const registration=join(root,'.mixcat','attachment-previews',`${attachment.artifact_id}.json`);const record=JSON.parse(readFileSync(registration,'utf8'));
    if(change==='replace'){renameSync(attachment.path,`${attachment.path}.old`);writeFileSync(attachment.path,Buffer.alloc(size,42));}
    if(change==='identity'){record.identity='0:0';writeFileSync(registration,JSON.stringify(record));}
    if(change==='size'){record.size--;writeFileSync(registration,JSON.stringify(record));}
    if(change==='hardlink')linkSync(attachment.path,`${attachment.path}.link`);
    if(change==='registration')linkSync(registration,`${registration}.link`);
    if(change==='filename'){record.filename=`${attachment.artifact_id}-../secret.png`;writeFileSync(registration,JSON.stringify(record));}
    try{const preview=await readAttachmentPreview(root,'node',attachment.artifact_id,thumbnail);let value:unknown=null;if(preview){const bytes=Buffer.from(preview.url.split(',')[1],'base64');value={mime:preview.mime,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};}results.push({name,size,thumbnail,change,expected:{value}});}catch(error){results.push({name,size,thumbnail,change,expected:{error:(error as Error).message}});}
  }
  console.log(JSON.stringify(results));
}else throw Error('Unknown file oracle mode');
