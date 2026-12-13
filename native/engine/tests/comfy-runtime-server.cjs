const http = require('node:http');
const crypto = require('node:crypto');
const port = Number(process.argv[2]);
let busy=false, pending=[], histories={};
http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  let chunks=[];for await(const chunk of req)chunks.push(chunk);const raw=Buffer.concat(chunks).toString();
  if(req.method==='POST'){
    const signature=crypto.createHmac('sha256',process.env.MIXCAT_COMFY_ADMISSION_SECRET||'').update(process.env.MIXCAT_COMFY_INSTANCE_ID+'\n'+raw).digest('hex');
    if(req.headers['x-mixcat-admission']!==signature){res.writeHead(403,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'Mixcat admission required'}));return;}
  }
  if(url.pathname==='/test/busy')busy=true;
  if(url.pathname==='/test/idle')busy=false;
  if(url.pathname==='/test/exit'){res.end('{}');setTimeout(()=>process.exit(0),10);return;}
  if(url.pathname==='/test/succeed'){const id=url.searchParams.get('id');pending=pending.filter(item=>item[1]!==id);histories[id]={prompt:[0,id],status:{completed:true},outputs:{'7':{images:[{filename:'fixture.png',subfolder:'',type:'output'}]}}};}
  let result;
  if(url.pathname==='/prompt'&&req.method==='POST'){const body=JSON.parse(raw);pending.push([0,body.prompt_id]);result={prompt_id:body.prompt_id,number:1,node_errors:{}};}
  else if(url.pathname==='/mixcat/stop'){const id=JSON.parse(raw).prompt_id;const removed=pending.some(item=>item[1]===id);pending=pending.filter(item=>item[1]!==id);result={removed,interrupted:false};}
  else if(url.pathname==='/mixcat/connections-changed')result={ok:true};
  else if(url.pathname==='/system_stats')result={system:{comfyui_version:'0.43.0',required_frontend_version:'1.57.4',python_version:'3.14.10 fixture'}};
  else if(url.pathname==='/object_info')result={KSampler:{},SaveImage:{},EmptyLatentImage:{},CheckpointLoaderSimple:{}};
  else if(url.pathname.startsWith('/object_info/')){const kind=decodeURIComponent(url.pathname.slice('/object_info/'.length));result=kind==='SaveImage'?{SaveImage:{input:{required:{images:['IMAGE']}},output:[]}}:{};}
  else if(url.pathname==='/extensions')result=[];
  else if(url.pathname==='/queue')result={queue_running:busy?[[1,'owned-prompt']]:[],queue_pending:pending};
  else if(url.pathname.startsWith('/history/')){const id=decodeURIComponent(url.pathname.slice('/history/'.length));result=histories[id]?{[id]:histories[id]}:{};}
  else if(url.pathname==='/fixture-env')result={instanceId:process.env.MIXCAT_COMFY_INSTANCE_ID,home:process.env.HOME,temp:process.env.TEMP,broker:process.env.MIXCAT_COMFY_BROKER_ORIGIN,token:process.env.MIXCAT_COMFY_BROKER_TOKEN};
  else if(url.pathname.startsWith('/test/'))result={ok:true};
  res.setHeader('Content-Type',result!==undefined?'application/json':url.pathname==='/'?'text/html':'text/javascript');
  res.end(result!==undefined?JSON.stringify(result):url.pathname==='/'?'<html><script type="module" src="/assets/app.js"></script></html>':'export const native=true;');
}).listen(port,'127.0.0.1',()=>console.log(`To see the GUI go to: http://127.0.0.1:${port}`));
