'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),p=require('./protocol.cjs'),{labelsPlan,planBudget}=require('./labels-schedule.cjs');
async function configuration(file=process.env.RSSD_LABELS_CONFIG){
 if(!file)p.fail('热词缓存尚未迁移到中心',503,'labels_unavailable');
 const info=await fs.stat(file);if(info.size>16384||process.platform!=='win32'&&(info.mode&0o077))throw Error('Labels configuration must be private');
 const config=JSON.parse(await fs.readFile(file,'utf8'));p.id(config.orgId);if(!path.isAbsolute(config.database))throw Error('Absolute labels database path required');
 if(!(await fs.stat(config.database)).isFile())throw Error('Existing migrated labels ledger is required');
 return config;
}
class RssdLabels{
 constructor({configFile,now=Date.now}={}){this.configFile=configFile;this.now=now;this.cached=null;this.reads=new Map();}
 async feed(ctx){
  const config=await configuration(this.configFile);
  if(!ctx?.orgId||ctx.orgId!==config.orgId||!ctx.admin&&!ctx.workerId)p.fail('热词缓存访问被拒绝',403);
  const key=ctx.workerId||ctx.userId||'owner',now=this.now();for(const [id,row] of this.reads)if(row.until<=now)this.reads.delete(id);
  const read=this.reads.get(key)||{count:0,until:now+60000};if(++read.count>90)p.fail('热词缓存读取过于频繁',429);this.reads.set(key,read);
  const {labelsFeed}=await import('./legacy-labels/labels-store.mjs');
  // A bad collectAt or monthLimitMicros stops the board, as it stops the worker.
  const feed=labelsFeed(await this.open(config),now);
  return {...feed,budget:planBudget(feed.budget,labelsPlan(config))};
 }
 // What the collection says about itself, for the connector list (connectors.cjs): no snapshot is parsed,
 // nothing is counted against a reader, and only platforms with a collection endpoint are listed.
 async health(ctx){
  const config=await configuration(this.configFile);
  if(!ctx?.admin||ctx.orgId!==config.orgId)p.fail('热词缓存访问被拒绝',403);
  const db=await this.open(config),iso=value=>value==null?null:new Date(value).toISOString();
  const worker=JSON.parse(db.prepare("SELECT value FROM label_meta WHERE key='worker'").get()?.value||'null');
  const rows=db.prepare('SELECT p.id,p.status,p.message,p.last_attempt,(SELECT max(s.observed) FROM label_snapshots s WHERE s.platform_id=p.id) AS observed FROM label_platforms p WHERE p.endpoint_id IS NOT NULL ORDER BY p.id').all();
  let times=null;try{times=labelsPlan(config).times;}catch{}
  return {collectionEnabled:config.collectionEnabled===true,times,worker:worker?{configured:worker.configured===true,lastWorkerAt:worker.lastWorkerAt||null}:null,
   platforms:rows.map(row=>({id:row.id,status:row.status,message:row.message,lastAttemptAt:iso(row.last_attempt),lastObservedAt:iso(row.observed)}))};
 }
 async open(config){
  const {DatabaseSync}=await import('node:sqlite');
  if(this.cached?.path!==config.database){this.cached?.db.close();this.cached={path:config.database,db:new DatabaseSync(config.database,{readOnly:true})};}
  return this.cached.db;
 }
 close(){this.cached?.db.close();this.cached=null;}
}
module.exports={RssdLabels,configuration};
