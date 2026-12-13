import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FeedStore } from '../../../src/core/feed-store.js';
import { FeedCollections } from '../../../src/core/feed-collections.js';

const [root, mode] = process.argv.slice(2);
const store = new FeedStore(root);
try {
  const service = new FeedCollections(store);
  if (mode === 'read') {
    const collection = service.list()[0];
    console.log(JSON.stringify({runs: service.runs(collection.id),results:service.page('results',collection.id)}));
  } else {
    const live = mode === 'live';
    const added=service.create({type:'create_feed_collection',requestId:'create-feed',name:'定时验证',
      instruction:'这是空白项目的定时采集验证，仅调用 save_feed_result 一次。参数 requestId 用 live_result，body 用 MIXCAT_FEED_OK，coverage 用 full。不读取任何文件、网页或外部信息，不使用其他工具。受理后只回复已保存。',
      input:{text:'初始化计划'}});
    const collection=service.get(added.collectionId);
    const initial=service.run(added.runId);
    initial.status='completed';
    initial.completedAt=new Date().toISOString();
    initial.goalChecked=true;
    if(mode==='cleared-effort'){
      initial.startedAt=initial.completedAt;
      initial.threadId='existing-feed';
      initial.capabilitiesSnapshot={model:'fixture',reasoningEffort:'high',skills:[],plugins:[]};
    }
    service.saveRun(initial);
    const at=new Date((Math.floor(Date.now()/60000)+(live||mode==='background'?2:mode==='lifecycle'?3:-1))*60000).toISOString();
    collection.schedule={frequency:'daily',timeZone:'UTC',time:at.slice(11,16),enabled:true};
    collection.scheduleRevision=1;
    collection.nextDueAt=at;
    collection.threadId=live?null:'existing-feed';
    service.save(collection);
    if(!live){
      const home=join(root,'host-codex');
      mkdirSync(home,{recursive:true});
      writeFileSync(join(home,'auth.json'),JSON.stringify({tokens:{access_token:'fixture-access',account_id:'fixture-account'}}));
      const workspace=join(root,'.runtime/client/feed/collections',collection.id,'workspace');
      mkdirSync(workspace,{recursive:true});
      writeFileSync(join(workspace,'app-server'),`
import {createInterface} from 'node:readline';
import {writeFileSync,appendFileSync} from 'node:fs';
const write=v=>process.stdout.write(JSON.stringify(v)+'\\n');
let endpoint;
createInterface({input:process.stdin}).on('line',async line=>{
 const {id,method,params:p}=JSON.parse(line);
 if(id===undefined)return;
 const reply=result=>write({id,result});
 if(method==='initialize')return reply({userAgent:'fixture/1',codexHome:process.env.CODEX_HOME});
 if(method==='account/login/start')return reply({type:'chatgptAuthTokens'});
 if(method==='account/read')return reply({account:{type:'chatgpt',planType:'plus'}});
 if(method==='model/list')return reply({data:[],nextCursor:null});
 if(method==='thread/resume'){
   endpoint=p.config.mcp_servers.mixcat_feed;
   if(p.threadId!=='existing-feed'||!endpoint?.required)throw Error('wrong thread or tool');
   return reply({thread:{id:p.threadId},model:'fixture'});
 }
 if(method!=='turn/start')return reply({});
 const threadId=p.threadId, turn={id:'feed-turn',status:'inProgress',startedAt:1735689600};
 if(!JSON.stringify(p.input).includes('${at}')||!JSON.stringify(p.input).includes('MIXCAT_FEED_OK'))throw Error('missing snapshot');
 appendFileSync('starts','1');
 write({method:'turn/started',params:{threadId,turn}});
 reply({turn});
 if('${mode}'==='native-error'){
   write({method:'error',params:{threadId,turnId:turn.id,willRetry:false,error:{message:'原生请求尚未接入：fixture'}}});
   return;
 }
 if('${mode}'==='cleared-effort')throw Error('turn/start must not reuse a prior override');
 const rpc=async(method,params)=> (await (await fetch(endpoint.url,{method:'POST',
   headers:{...endpoint.http_headers,Accept:'application/json, text/event-stream','Content-Type':'application/json'},
   body:JSON.stringify({id:1,jsonrpc:'2.0',method,params})})).json()).result;
 const listed=await rpc('tools/list',{});
 if(listed.tools.length!==1 || listed.tools[0].name!=='save_feed_result')throw Error('wrong feed tools');
 const save=turn_id=>rpc('tools/call',{name:'save_feed_result',arguments:{requestId:'save-one',body:'MIXCAT_FEED_OK',coverage:'full'},
   _meta:{threadId,callId:'collect','x-codex-turn-metadata':JSON.stringify({turn_id})}});
 if(!(await save('foreign-turn')).isError)throw Error('wrong turn accepted');
 const result=await save(turn.id);
 if(result.isError || !JSON.parse(result.content[0].text).accepted)throw Error('save failed');
 if((await save(turn.id)).isError)throw Error('replay failed');
 write({method:'item/agentMessage/delta',params:{threadId,turnId:turn.id,itemId:'draft',delta:'保存'}});
 write({method:'item/agentMessage/delta',params:{threadId,turnId:turn.id,itemId:'draft',delta:'中'}});
 write({method:'turn/completed',params:{threadId,turn:{...turn,status:'completed',items:[{type:'agentMessage',id:'assistant',text:'已保存'}]}}});
 writeFileSync('finished','ok');
});
`);
    }
    console.log(JSON.stringify({collectionId:collection.id,at}));
  }
} finally {store.close();}
