'use strict';
// Connectors: the outside services the Center calls, in one list. Each entry
// says what the connector is, where its configuration comes from (the names of
// environment variables, never their values), whether it is configured and
// switched on, whether it runs on a schedule or on demand, and when it last
// succeeded and last failed. Nothing here calls an outside service: the state
// is read from what each connector already keeps, and for connectors that keep
// nothing, from rssd_connector_state. See CONNECTORS.md.
const fs=require('node:fs/promises');
const {admin}=require('./store.cjs');

// Rows of rssd_connector_state that belong to the whole Center, not to one organization.
const CENTER='*';
const HOUR=3600000,MINUTE=60000;

// mode: scheduled (a worker process reads on a plan), on_demand (asked when a
// caller needs it), outbound (the publication queue sends to it), inbound (the
// service calls the Center), host (a timer on the host, outside the Center's
// processes). config.kind: private_file (a variable gives the path of a private
// file), environment (plain variables), database (set by the owner on the page).
const CONNECTORS=Object.freeze([
 {id:'hot',name:'全网热榜',service:'NewsNow',mode:'scheduled',config:{kind:'private_file',variables:['RSSD_HOT_CONFIG']},switch:'RSSD_HOT_ENABLED',doc:'HOT.md'},
 {id:'labels',name:'平台热词',service:'TikHub',mode:'scheduled',config:{kind:'private_file',variables:['RSSD_LABELS_CONFIG']},switch:'RSSD_LABELS_COLLECTION_ENABLED',doc:'LABELS.md'},
 {id:'site-metrics-ga4',name:'站点数据',service:'Google Analytics 4',mode:'scheduled',schedule:'每天一次',config:{kind:'private_file',variables:['RSSD_SITE_METRICS_CONFIG']},switch:'RSSD_SITE_METRICS_ENABLED',doc:'README.md'},
 {id:'site-metrics-clarity',name:'站点数据',service:'Microsoft Clarity',mode:'scheduled',schedule:'每天一次',config:{kind:'private_file',variables:['RSSD_SITE_METRICS_CONFIG']},switch:'RSSD_SITE_METRICS_ENABLED',doc:'README.md'},
 {id:'sources',name:'RSS 源动态',service:'各订阅源的公开地址',mode:'scheduled',config:{kind:'environment',variables:['RSSD_SOURCES_PROBE_HOURS']},switch:'RSSD_SOURCES_PROBE_ENABLED',doc:'SOURCES.md'},
 {id:'minicod',name:'期刊与论文',service:'Minicod',mode:'on_demand',config:{kind:'private_file',variables:['RSSD_MINICOD_CONFIG']},switch:null,doc:'MINICOD.md'},
 {id:'site-ai',name:'站点 AI',service:'模型上游',mode:'on_demand',config:{kind:'database',variables:[]},switch:null,doc:'SITE-SERVICES.md'},
 {id:'mail',name:'邮件',service:'SMTP',mode:'on_demand',config:{kind:'environment',variables:['EMAIL_PROVIDER','EMAIL_HOST','EMAIL_FROM_ADDRESS']},switch:null,doc:'SITE-SERVICES.md'},
 {id:'publish-site',name:'发布',service:'站点接收端',mode:'outbound',config:{kind:'database',variables:[]},switch:'RSSD_DISPATCH_ENABLED',doc:'README.md'},
 {id:'publish-postiz',name:'外发',service:'Postiz',mode:'outbound',config:{kind:'database',variables:[]},switch:'RSSD_DISPATCH_ENABLED',doc:'POSTIZ-CONNECTOR.md'},
 {id:'publish-discourse',name:'社区话题',service:'Discourse',mode:'outbound',config:{kind:'database',variables:[]},switch:'RSSD_DISPATCH_ENABLED',doc:'README.md'},
 {id:'community',name:'社区讨论链接',service:'Discourse 回调',mode:'inbound',config:{kind:'private_file',variables:['RSSD_COMMUNITY_CONFIG']},switch:null,doc:'COMMUNITY.md'},
 {id:'backup',name:'备份',service:'远端存储',mode:'host',schedule:'每天一次',config:{kind:'private_file',variables:['RSSD_BACKUP_STATUS_FILE']},switch:null,doc:'BACKUP.md'},
]);

const iso=value=>{
 if(value===null||value===undefined||value==='')return null;
 const time=value instanceof Date?value.getTime():typeof value==='number'?value:Date.parse(value);
 return Number.isFinite(time)?new Date(time).toISOString():null;
};
const time=value=>{const at=iso(value);return at?Date.parse(at):NaN;};
const latest=values=>{const times=values.map(time).filter(Number.isFinite);return times.length?new Date(Math.max(...times)).toISOString():null;};
const short=(value,max=200)=>typeof value==='string'?value.replace(/\s+/g,' ').trim().slice(0,max)||null:null;

// ---------- Recording (for connectors that keep no ledger of their own) ----------
const WRITE_SUCCESS=`INSERT INTO rssd_connector_state ("orgId",connector,"lastSuccessAt",failures) VALUES ($1,$2,$3::timestamptz,0)
 ON CONFLICT ("orgId",connector) DO UPDATE SET "lastSuccessAt"=EXCLUDED."lastSuccessAt",failures=0,"updatedAt"=CURRENT_TIMESTAMP`;
const WRITE_FAILURE=`INSERT INTO rssd_connector_state ("orgId",connector,"lastFailureAt","lastError",failures) VALUES ($1,$2,$3::timestamptz,$4,1)
 ON CONFLICT ("orgId",connector) DO UPDATE SET "lastFailureAt"=EXCLUDED."lastFailureAt","lastError"=EXCLUDED."lastError",failures=rssd_connector_state.failures+1,"updatedAt"=CURRENT_TIMESTAMP`;

// Notes the outcome of a call to an outside service. `run(sql,params)` writes
// to the Center's database. A note never fails the call it describes: errors
// are swallowed. Successes in a row are written at most once a minute; a
// failure, and the first success after one, are written at once. The reason is
// the connector's own wording for its callers and must not carry a key, an
// address or a file path.
class ConnectorLog{
 constructor(run,{now=Date.now,quietMs=MINUTE}={}){this.run=run;this.now=now;this.quietMs=quietMs;this.written=new Map();this.failing=new Set();}
 async success(orgId,connector){
  const key=orgId+'\n'+connector,now=this.now();
  if(!this.failing.has(key)&&now-(this.written.get(key)??-Infinity)<this.quietMs)return;
  this.written.set(key,now);this.failing.delete(key);
  try{await this.run(WRITE_SUCCESS,[orgId,connector,new Date(now).toISOString()]);}catch{this.written.delete(key);}
 }
 async failure(orgId,connector,reason){
  this.failing.add(orgId+'\n'+connector);
  try{await this.run(WRITE_FAILURE,[orgId,connector,new Date(this.now()).toISOString(),short(String(reason??''),300)||'failed']);}catch{}
 }
}

// ---------- Reading ----------
// What a recorded connector says now: the last outcome decides.
function recorded(row){
 if(!row)return {state:'waiting',lastSuccessAt:null,lastFailureAt:null,lastError:null};
 return {state:row.failures>0?'failed':'healthy',lastSuccessAt:iso(row.lastSuccessAt),lastFailureAt:iso(row.lastFailureAt),lastError:row.failures>0?short(row.lastError):null};
}
const NOT_CONFIGURED={configured:false,state:'not_configured'};

// The workers of the scheduled connectors report each cycle as `worker:<name>` (connector-loop.cjs). A worker
// whose last cycle failed, or that has reported nothing for an hour, shows on its connector: without this a
// stopped worker looks healthy until its data goes stale. A connector with no such row yet is left as it reads.
const WORKERS={hot:'worker:hot','site-metrics-ga4':'worker:site-metrics','site-metrics-clarity':'worker:site-metrics',sources:'worker:sources'};
function withWorker(value,row,now){
 if(!row||value.configured!==true||value.state==='unavailable')return value;
 if(row.failures>0)return {...value,state:'failed',lastFailureAt:latest([value.lastFailureAt,row.lastFailureAt]),lastError:`采集进程出错：${short(row.lastError)||'原因不明'}`};
 const heard=latest([row.lastSuccessAt,row.lastFailureAt]);
 if(!(now-time(heard)<HOUR))return {...value,state:'stale',detail:(value.detail?value.detail+'；':'')+'采集进程没有在运行'};
 return value;
}

async function hotStatus({store,ctx,env,now}){
 const {configuration}=require('./hot.cjs'),config=await configuration(env.RSSD_HOT_CONFIG);
 if(!config||config.orgId!==ctx.orgId)return NOT_CONFIGURED;
 const ids=new Set(config.sources.map(source=>source.id));
 const rows=(await store.db.$queryRawUnsafe('SELECT "sourceId",state,"lastAttemptAt","lastSuccessAt",error FROM rssd_hot_sources WHERE "orgId"=$1',ctx.orgId)).filter(row=>ids.has(row.sourceId));
 const failed=rows.filter(row=>row.state==='failed').sort((a,b)=>time(b.lastAttemptAt)-time(a.lastAttemptAt));
 const lastSuccessAt=latest(rows.map(row=>row.lastSuccessAt));
 const state=!rows.length?'waiting':failed.length===rows.length?'failed':now-time(lastSuccessAt)>3*config.intervalMinutes*MINUTE?'stale':failed.length?'partial':'healthy';
 return {configured:true,state,schedule:`每个榜 ${config.intervalMinutes} 分钟`,lastSuccessAt,lastFailureAt:iso(failed[0]?.lastAttemptAt),lastError:short(failed[0]?.error),
  detail:`${config.sources.length} 个榜`+(failed.length?`，${failed.length} 个读取失败`:'')};
}

async function labelsStatus({ctx,labels,now}){
 if(!labels)return {configured:false,state:'unavailable'};
 let value;
 try{value=await labels.health(ctx);}catch(error){if(error?.code==='labels_unavailable'||error?.status===403)return NOT_CONFIGURED;throw error;}
 const platforms=value.platforms.map(row=>({...row,failed:row.status==='error'||row.status==='collecting'&&row.lastAttemptAt!==null&&now-time(row.lastAttemptAt)>2*MINUTE}));
 const failed=platforms.filter(row=>row.failed).sort((a,b)=>time(b.lastAttemptAt)-time(a.lastAttemptAt)),held=platforms.filter(row=>row.status==='budget_exhausted').length;
 const lastSuccessAt=latest(platforms.map(row=>row.lastObservedAt)),workerAt=time(value.worker?.lastWorkerAt);
 const state=!(now-workerAt<5*MINUTE)?'stale':platforms.length&&failed.length===platforms.length?'failed':failed.length?'partial':lastSuccessAt?'healthy':'waiting';
 return {configured:true,enabled:value.collectionEnabled,state,schedule:value.times?`每天 ${value.times.join('、')}（北京时间）`:null,lastSuccessAt,lastFailureAt:iso(failed[0]?.lastAttemptAt),lastError:short(failed[0]?.message),
  detail:`${platforms.length} 个平台`+(failed.length?`，${failed.length} 个采集失败`:'')+(held?`，${held} 个因月预算暂停`:'')+(state==='stale'?'；采集进程没有在运行':'')};
}

async function siteMetricsStatus({store,ctx,env,now}){
 const {RssdSiteMetrics}=require('./site-metrics.cjs');
 const value=await new RssdSiteMetrics({configFile:env.RSSD_SITE_METRICS_CONFIG||null,now:()=>now}).freshness(store,ctx);
 if(!value.configured)return {ga4:NOT_CONFIGURED,clarity:NOT_CONFIGURED};
 const failures=await store.db.$queryRawUnsafe(`SELECT DISTINCT ON (source) source,"startedAt",error FROM rssd_site_metrics_runs WHERE "orgId"=$1 AND state='failed' ORDER BY source,"startedAt" DESC`,ctx.orgId);
 const one=source=>{
  const row=value[source],failure=failures.find(item=>item.source===source);
  if(row.state==='not_configured')return NOT_CONFIGURED;
  return {configured:true,state:row.state,lastSuccessAt:row.lastSuccessAt||null,lastFailureAt:iso(failure?.startedAt),lastError:row.state==='failed'?short(row.error):null,
   detail:row.lastWindowEnd?`已归档到 ${row.lastWindowEnd}`:null};
 };
 return {ga4:one('ga4'),clarity:one('clarity')};
}

async function sourcesStatus({store,ctx,env,now}){
 const {settings}=require('./source-activity.cjs'),{enabled,intervalHours}=settings(env);
 const [catalog]=await store.db.$queryRawUnsafe('SELECT 1 AS present FROM rssd_source_catalogs WHERE "orgId"=$1',ctx.orgId);
 if(!catalog)return {...NOT_CONFIGURED,enabled};
 const [row]=await store.db.$queryRawUnsafe(`SELECT count(*)::integer AS addresses,count(*) FILTER (WHERE failures>0)::integer AS failing,max("okAt") AS ok,max("checkedAt") AS checked,
   max("checkedAt") FILTER (WHERE failures>0) AS failed FROM rssd_source_activity WHERE "orgId"=$1`,ctx.orgId);
 const addresses=row?.addresses||0,failing=row?.failing||0;
 // A failing address is asked as rarely as once in four intervals, so only a longer silence means the worker stopped.
 const state=!addresses?'waiting':now-time(row.checked)>5*intervalHours*HOUR?'stale':failing===addresses?'failed':'healthy';
 return {configured:true,enabled,state,schedule:`每个地址 ${intervalHours} 小时`,lastSuccessAt:iso(row?.ok),lastFailureAt:iso(row?.failed),lastError:null,
  detail:`${addresses} 个地址`+(failing?`，${failing} 个读取失败`:'')};
}

async function minicodStatus({ctx,env,states}){
 const {configuration}=require('./minicod.cjs'),config=await configuration(env.RSSD_MINICOD_CONFIG);
 if(!config||config.orgId!==ctx.orgId)return NOT_CONFIGURED;
 return {configured:true,...recorded(states.get('minicod'))};
}
async function siteAiStatus({store,ctx,states}){
 const [upstream]=await store.db.$queryRawUnsafe('SELECT 1 AS present FROM rssd_ai_upstreams WHERE "orgId"=$1',ctx.orgId);
 if(!upstream)return NOT_CONFIGURED;
 return {configured:true,...recorded(states.get('site-ai'))};
}
function mailStatus({env,states}){
 if(env.EMAIL_PROVIDER!=='nodemailer'||!env.EMAIL_HOST||!env.EMAIL_FROM_ADDRESS)return NOT_CONFIGURED;
 return {configured:true,...recorded(states.get('mail'))};
}

// The three kinds of publication destination, from the publications sent to them.
async function publishStatus({store,ctx}){
 const [kinds,failures]=await Promise.all([
  store.db.$queryRawUnsafe(`SELECT d.kind,count(DISTINCT d.id)::integer AS destinations,count(DISTINCT d.id) FILTER (WHERE d.enabled)::integer AS enabled,
    max(p."updatedAt") FILTER (WHERE p.state='published') AS ok,count(DISTINCT p.id) FILTER (WHERE p.state='blocked')::integer AS blocked
   FROM rssd_destinations d LEFT JOIN rssd_publications p ON p."orgId"=d."orgId" AND p."destinationId"=d.id WHERE d."orgId"=$1 GROUP BY d.kind`,ctx.orgId),
  store.db.$queryRawUnsafe(`SELECT DISTINCT ON (d.kind) d.kind,p."updatedAt" AS at,p.error,p.receipt->>'failureCode' AS code
   FROM rssd_destinations d JOIN rssd_publications p ON p."orgId"=d."orgId" AND p."destinationId"=d.id
   WHERE d."orgId"=$1 AND p.error IS NOT NULL AND p.state IN ('queued','blocked','dispatching') ORDER BY d.kind,p."updatedAt" DESC`,ctx.orgId)]);
 const one=kind=>{
  const row=kinds.find(item=>item.kind===kind),failure=failures.find(item=>item.kind===kind);
  if(!row)return NOT_CONFIGURED;
  const ok=time(row.ok),failed=time(failure?.at);
  const state=!row.enabled?'disabled':Number.isFinite(failed)&&!(ok>failed)?'failed':Number.isFinite(ok)?(row.blocked?'partial':'healthy'):'waiting';
  return {configured:true,enabled:row.enabled>0,state,lastSuccessAt:iso(row.ok),lastFailureAt:iso(failure?.at),lastError:failure?short(failure.code?`${failure.code}：${failure.error}`:failure.error):null,
   detail:`${row.destinations} 个去向`+(row.enabled<row.destinations?`，${row.destinations-row.enabled} 个已停用`:'')+(row.blocked?`，${row.blocked} 条发布需要处理`:'')};
 };
 return {site:one('site'),postiz:one('postiz'),discourse:one('discourse')};
}

async function communityStatus({ctx,community}){
 if(!community)return {configured:false,state:'unavailable'};
 let value;
 try{value=await community.status(ctx);}catch(error){if(error?.status===403)return NOT_CONFIGURED;throw error;}
 if(!value.configured)return NOT_CONFIGURED;
 // A quiet forum sends nothing, so silence is not a failure.
 return {configured:true,state:value.lastEventAt?'healthy':'waiting',lastSuccessAt:iso(value.lastEventAt),lastFailureAt:null,lastError:null,detail:`${value.links} 条链接，${value.events} 次回调`};
}

async function backupStatus(file,now=Date.now()){
 if(!file)return {state:'not_configured'};
 try{
  if((await fs.stat(file)).size>16384)throw Error('Oversize status');
  const value=JSON.parse(await fs.readFile(file,'utf8')),last=value.lastSuccess?.verifiedAt;
  const at=Date.parse(last),fresh=Number.isFinite(at)&&at<=now+60000&&now-at<36*3600000;
  return {state:value.state==='failed'?'failed':value.state==='running'?'running':fresh?'healthy':'stale',lastVerifiedAt:Number.isFinite(at)?last:null,bytes:Number(value.lastSuccess?.bytes)||0};
 }catch{return {state:'unavailable'};}
}

/**
 * Every connector with its state, for the owner. `labels` and `community` are
 * the backend's own instances (they hold open ledgers); without them those two
 * connectors report `unavailable`. A connector whose state cannot be read
 * reports `unavailable`, and the others are not affected. No value of a
 * variable, no address and no file path appears in the answer.
 */
async function connectorsStatus(store,ctx,{env=process.env,now=Date.now(),labels=null,community=null,backupFile=env.RSSD_BACKUP_STATUS_FILE}={}){
 admin(ctx);
 const input={store,ctx,env,now,labels,community,states:new Map()};
 const guard=async(read,fallback)=>{try{return await read(input);}catch{return fallback;}};
 const unavailable=variable=>({configured:Boolean(variable&&env[variable]),state:'unavailable'});
 try{
  const rows=await store.db.$queryRawUnsafe(`SELECT "orgId",connector,"lastSuccessAt","lastFailureAt","lastError",failures FROM rssd_connector_state WHERE "orgId"=$1 OR "orgId"='${CENTER}'`,ctx.orgId);
  for(const row of rows)if(row.orgId===ctx.orgId||!input.states.has(row.connector))input.states.set(row.connector,row);
 }catch{}
 const [hot,labelsState,metrics,sources,minicod,siteAi,mail,publish,communityState,backup]=await Promise.all([
  guard(hotStatus,unavailable('RSSD_HOT_CONFIG')),guard(labelsStatus,unavailable('RSSD_LABELS_CONFIG')),
  guard(siteMetricsStatus,{ga4:unavailable('RSSD_SITE_METRICS_CONFIG'),clarity:unavailable('RSSD_SITE_METRICS_CONFIG')}),
  guard(sourcesStatus,unavailable('RSSD_SOURCES_PROBE_ENABLED')),guard(minicodStatus,unavailable('RSSD_MINICOD_CONFIG')),guard(siteAiStatus,unavailable()),
  guard(mailStatus,unavailable('EMAIL_HOST')),guard(publishStatus,{site:unavailable(),postiz:unavailable(),discourse:unavailable()}),
  guard(communityStatus,unavailable('RSSD_COMMUNITY_CONFIG')),backupStatus(backupFile,now)]);
 const read={hot,labels:labelsState,'site-metrics-ga4':metrics.ga4,'site-metrics-clarity':metrics.clarity,sources,minicod,'site-ai':siteAi,mail,
  'publish-site':publish.site,'publish-postiz':publish.postiz,'publish-discourse':publish.discourse,community:communityState,
  backup:{configured:backup.state!=='not_configured',state:backup.state,lastSuccessAt:backup.lastVerifiedAt||null}};
 return CONNECTORS.map(entry=>{
  const value=withWorker(read[entry.id],input.states.get(WORKERS[entry.id]),now),configured=value.configured===true;
  // A connector with a switch runs only when the switch is on; one without runs whenever it is configured.
  const enabled=configured&&(entry.switch?env[entry.switch]==='1':true)&&value.enabled!==false;
  const state=configured&&!enabled&&value.state!=='unavailable'?'disabled':value.state;
  return {id:entry.id,name:entry.name,service:entry.service,mode:entry.mode,schedule:value.schedule||entry.schedule||null,config:entry.config,switch:entry.switch,doc:entry.doc,
   configured,enabled,state,lastSuccessAt:value.lastSuccessAt||null,lastFailureAt:value.lastFailureAt||null,lastError:value.lastError||null,detail:value.detail||null};
 });
}

module.exports={CONNECTORS,CENTER,ConnectorLog,connectorsStatus,backupStatus,recorded};
