import { FeedStore } from '../../../src/core/feed-store.js';
import { FeedCollections } from '../../../src/core/feed-collections.js';
import { FeedEngine } from '../../../src/core/feed-runtime.js';
import type { SharedAccount } from '../../../src/core/account.js';

const [operation,root,at] = process.argv.slice(2);
const store=new FeedStore(root),collections=new FeedCollections(store);
function snapshot() {
  const decode=(value:unknown)=>{try{return JSON.parse(String(value));}catch{return String(value);}};
  return {revision:store.revision,generation:store.generation,collections:collections.list(),runs:collections.runs(),
    receipts:store.db.prepare('SELECT key,input,response FROM feed_receipts ORDER BY rowid').all().map(row=>({key:decode(row.key),input:decode(row.input),response:decode(row.response)})),
    history:store.db.prepare('SELECT body FROM feed_history ORDER BY seq').all().map(row=>JSON.parse(String(row.body)))};
}
try {
  if (operation==='create') {
    const admission=collections.create({type:'create_feed_collection',requestId:'fixture-create',name:'已配置计划',instruction:'收集有来源的新闻',input:{text:'首轮'}});
    const first=collections.run(admission.runId);first.status='completed';first.goalChecked=true;collections.saveRun(first);
    const collection=collections.get(admission.collectionId);
    Object.assign(collection,{queueHeld:true,schedule:{frequency:'daily',enabled:true,time:'09:00',timeZone:'Asia/Shanghai'},scheduleRevision:1,scheduleCoverageStart:'2026-10-26T02:00:00.000Z',nextDueAt:'2026-10-27T01:00:00.000Z'});
    collections.save(collection);
    process.stdout.write(JSON.stringify(snapshot()));
  } else if (operation==='reconcile') {
    const engine=new FeedEngine({store,account:{credentials:async()=>null} as unknown as SharedAccount,executable:'fixture',now:()=> '2026-10-26T02:00:00.000Z'});
    await engine.init();engine.reconcileSchedules(at);process.stdout.write(JSON.stringify(snapshot()));await engine.close();
  } else if(operation==='hold') {
    process.stdout.write('owned\n');
    await new Promise<void>(resolve=>{process.stdin.once('end',resolve);process.stdin.resume();});
  } else if(operation==='snapshot') process.stdout.write(JSON.stringify(snapshot()));
  else throw Error('Unknown feed fixture operation');
} finally {store.close();}
