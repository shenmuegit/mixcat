async function serve() {
  const { createInterface } = await import('node:readline');
  const { appendFileSync, existsSync } = await import('node:fs');
  const write = message => process.stdout.write(JSON.stringify(message) + '\n');
  const notify = (method,params) => write({method,params});
  let active;
  let installed=false;
  let count = 0;
  const input=createInterface({input:process.stdin});
  input.on('close',()=>process.exit(0));
  const finish=status=>{
    if(!active)return;
    const {threadId,turnId}=active;
    active=undefined;
    notify('turn/completed',{threadId,turn:{id:turnId,status,items:[{id:'reply-'+turnId,type:'agentMessage',text:'已完成 '+turnId}]}});
  };
  input.on('line',line=>{
    const {method,id,params,result}=JSON.parse(line);
    if (id===undefined) return;
    const reply=result=>write({id,result});
    if(id==='question' && result){
      appendFileSync('answers',JSON.stringify(result)+'\n');
      notify('serverRequest/resolved',{requestId:id});
      finish('completed');
      return;
    }
    if(method==='initialize')return reply({userAgent:'controlled/1',codexHome:process.env.CODEX_HOME});
    if(method==='account/read')return reply({account:{type:'chatgpt',planType:'plus'}});
    if(method==='account/login/start')return reply({type:'chatgptAuthTokens'});
    if(method==='model/list')return reply({data:[{model:'feed-model',displayName:'Fixture model',isDefault:true}],nextCursor:null});
    if(method==='plugin/list'||method==='plugin/installed') {
      const plugin={name:'example',id:'example@approved',installed,enabled:installed};
      return reply({marketplaces:[{name:'approved',path:null,plugins:[plugin]}]});
    }
    if(method==='plugin/read') {
      if(params.pluginName!=='example'||params.remoteMarketplaceName!=='approved')throw Error('unknown plugin');
      return reply({plugin:{marketplaceName:'approved',summary:{id:'example@approved',name:'example'}}});
    }
    if(method==='plugin/install'){
      if(params.pluginName!=='example'||params.remoteMarketplaceName!=='approved')throw Error('unknown plugin');
      installed=true;appendFileSync('installs',params.pluginName);return reply({});
    }
    if(method==='skills/list')return reply({data:[{skills:[{name:'summarize',path:'controlled/SKILL.md',enabled:true}],errors:[]}]});
    if(['skills/list','hooks/list','mcpServerStatus/list','plugin/list'].includes(method))return reply({data:[],nextCursor:null});
    if(method==='thread/start'||method==='thread/resume'){
      if(!params.config.mcp_servers.mixcat_feed?.enabled)throw Error('missing feed tools');
      return reply({thread:{id:params.threadId??'feed-thread'},model:'feed-model'});
    }
    if(method==='thread/read')return reply({thread:{id:params.threadId,status:{type:'idle'},turns:[
      {id:'t-1',status:'completed',items:[{id:'recovered',type:'agentMessage',text:'来自原生会话'}]}]}});
    if(method==='thread/items/list')return reply({data:[{turnId:'t-1',item:{id:'more',type:'agentMessage',text:'补齐记录'},startedAtMs:1796957200000,completedAtMs:1796957201000}],nextCursor:params.cursor?null:'native-next'});
    if(method==='turn/interrupt'){
      if(existsSync('reject-interrupt'))return write({id,error:{code:-32000,message:'lost interruption confirmation'}});
      reply({});finish('interrupted');return;
    }
    if(method==='turn/steer'){
      appendFileSync('guidance',JSON.stringify(params)+'\n');
      reply({turnId:params.expectedTurnId});
      notify('item/completed',{threadId:params.threadId,turnId:params.expectedTurnId,item:{type:'userMessage',clientId:params.clientUserMessageId,id:'guide',content:params.input}});
      return;
    }
    if(method!=='turn/start')return reply({});
    const threadId=params.threadId,turnId='t-'+(++count),turn={id:turnId,status:'inProgress',items:[]};
    active={threadId,turnId};
    appendFileSync('starts',JSON.stringify(params)+'\n');
    const text=params.input[0].text;
    notify('turn/started',{threadId,turn});
    if(text==='waiting-start'){
      const gate=setInterval(()=>{
        if(!existsSync('allow-start-reply'))return;
        clearInterval(gate);
        reply({turn});
      },35);
      return;
    }
    reply({turn});
    if(text==='question'||text==='self-resolving'){
      write({id:'question',method:'item/tool/requestUserInput',params:{threadId,turnId,questions:[{id:'q',header:'确认',question:'确认？',options:null}]}});
      if(text==='self-resolving'){
        const gate=setInterval(()=>{
          if(!existsSync('resolve'))return;
          clearInterval(gate);
          notify('serverRequest/resolved',{requestId:'question'});
          finish('completed');
        },25);
      }
    }else if(text==='disconnect'){setTimeout(()=>process.exit(2),120);}
    else if(text!=='hold') finish('completed');
  });
}
serve().catch(error=>{console.error(error);process.exitCode=1;});
