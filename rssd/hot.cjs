'use strict';
// Hot lists: the trending boards of other sites, read from a NewsNow service
// (github.com/ourongxing/newsnow, MIT) that runs beside the Center, and kept
// here so the owner reads them on the /rssd page. The Center stores a title,
// its links, the short note a board prints next to it and its rank; nothing
// else NewsNow answers is kept, and the Center never calls the sites itself.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto'),p=require('./protocol.cjs');
const {admin}=require('./store.cjs');

// Display names for the boards NewsNow marks as "hottest". A board that is not
// listed here can still be configured, with its own name.
const NAMES={weibo:'微博',zhihu:'知乎',baidu:'百度热搜',douyin:'抖音','bilibili-hot-search':'哔哩哔哩',toutiao:'今日头条',tieba:'百度贴吧',thepaper:'澎湃新闻',
 'wallstreetcn-hot':'华尔街见闻','cls-hot':'财联社','xueqiu-hotstock':'雪球','36kr-renqi':'36氪',juejin:'稀土掘金','github-trending-today':'GitHub',hackernews:'Hacker News',
 sspai:'少数派',coolapk:'酷安',douban:'豆瓣',hupu:'虎扑',kuaishou:'快手'};
const DEFAULT_SOURCES=['weibo','zhihu','baidu','douyin','bilibili-hot-search','toutiao','thepaper','36kr-renqi'];
const MAX_SOURCES=40,ITEM_LIMIT=50,BODY_LIMIT=1<<20,TIMEOUT_MS=20000,SLACK_MS=60000,DAY=86400000;

function bounded(value,fallback,min,max,name){
 const number=value===undefined?fallback:Number(value);
 if(!Number.isInteger(number)||number<min||number>max)throw Error(`${name} must be between ${min} and ${max}`);
 return number;
}
// The configuration file is private: it names the organization and where NewsNow answers.
// Shape: {orgId, endpoint, sources?:[id|{id,name}], intervalMinutes?, keepDays?}
async function configuration(file=process.env.RSSD_HOT_CONFIG){
 if(!file)return null;
 if(typeof file!=='string'||!path.isAbsolute(file))throw Error('Hot list configuration must be an absolute path');
 const info=await fs.stat(file);
 if(!info.isFile()||info.size>16384||process.platform!=='win32'&&(info.mode&0o077))throw Error('Hot list configuration must be a private file');
 const config=JSON.parse(await fs.readFile(file,'utf8'));
 p.id(config.orgId,'orgId');
 const url=new URL(config.endpoint);
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw Error('Hot list endpoint must be a plain http(s) address');
 const listed=config.sources===undefined?DEFAULT_SOURCES:config.sources;
 if(!Array.isArray(listed)||!listed.length||listed.length>MAX_SOURCES)throw Error(`Hot lists need 1 to ${MAX_SOURCES} sources`);
 const sources=listed.map(entry=>{
  const id=typeof entry==='string'?entry:entry?.id;
  if(typeof id!=='string'||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id))throw Error('Invalid hot list source');
  const name=typeof entry==='object'&&entry.name!==undefined?p.text(entry.name,'source name',40):NAMES[id]||id;
  return {id,name};
 });
 if(new Set(sources.map(source=>source.id)).size!==sources.length)throw Error('A hot list source is listed twice');
 return {orgId:config.orgId,endpoint:url.origin+url.pathname.replace(/\/*$/,'/'),sources,
  intervalMinutes:bounded(config.intervalMinutes,30,10,1440,'intervalMinutes'),keepDays:bounded(config.keepDays,7,1,90,'keepDays')};
}

const short=(value,max)=>typeof value==='string'?value.replace(/\s+/g,' ').trim().slice(0,max):'';
function link(value){
 if(typeof value!=='string'||value.length>2000)return null;
 try{const url=new URL(value);return ['http:','https:'].includes(url.protocol)?url.href:null;}catch{return null;}
}
// NewsNow's item ids are sometimes whole addresses; a long one is stored as its hash.
function itemId(value){const text=String(value);return text.length<=120?text:'sha256:'+crypto.createHash('sha256').update(text).digest('hex');}
// One board's answer, reduced to what the Center keeps. The rank is the position on the board.
function listing(body){
 if(!body||!Array.isArray(body.items))throw Error('NewsNow returned an unreadable list');
 const seen=new Set(),items=[];
 for(const raw of body.items){
  if(items.length>=ITEM_LIMIT)break;
  const title=short(raw?.title,300);
  if(!title||!['string','number'].includes(typeof raw.id)||raw.id==='')continue;
  const id=itemId(raw.id);if(seen.has(id))continue;seen.add(id);
  items.push({id,title,url:link(raw.url),mobileUrl:link(raw.mobileUrl),info:short(raw.extra?.info,80)||null,rank:items.length+1});
 }
 if(!items.length)throw Error('NewsNow returned an empty list');
 const time=new Date(typeof body.updatedTime==='string'&&/^\d+$/.test(body.updatedTime)?Number(body.updatedTime):body.updatedTime).getTime();
 return {items,listedAt:Number.isFinite(time)&&body.updatedTime!=null?new Date(time).toISOString():null};
}
// The messages name NewsNow, never its address: they are stored and shown on the board.
async function fetchList(config,sourceId,{fetchImpl=fetch}={}){
 let response,text;
 try{
  response=await fetchImpl(new URL('api/s?id='+encodeURIComponent(sourceId),config.endpoint),{headers:{accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(TIMEOUT_MS)});
  if(response.ok)text=await response.text();
 }catch(error){throw Error(error?.name==='TimeoutError'?'NewsNow did not answer in time':'NewsNow could not be reached');}
 if(!response.ok)throw Error(`NewsNow answered HTTP ${response.status}`);
 if(text.length>BODY_LIMIT)throw Error('NewsNow returned too much');
 let body;try{body=JSON.parse(text);}catch{throw Error('NewsNow returned an unreadable list');}
 return listing(body);
}

// A read replaces nothing: items already known keep when they were first seen and
// their best rank, and move to the new read. The items of the latest read are the
// ones whose lastSeenAt equals the source's lastSuccessAt.
async function record(client,orgId,sourceId,now,list){
 const at=new Date(now).toISOString(),params=[orgId,sourceId,at],values=[];
 for(const item of list.items){
  const n=params.length;params.push(item.id,item.title,item.url,item.mobileUrl,item.info,item.rank);
  values.push(`($1,$2,$${n+1},$${n+2},$${n+3},$${n+4},$${n+5},$${n+6}::integer,$${n+6}::integer,$3::timestamptz,$3::timestamptz)`);
 }
 await client.query('BEGIN');
 try{
  await client.query(`INSERT INTO rssd_hot_items ("orgId","sourceId","itemId",title,url,"mobileUrl",info,rank,"bestRank","firstSeenAt","lastSeenAt") VALUES ${values.join(',')}
   ON CONFLICT ("orgId","sourceId","itemId") DO UPDATE SET title=EXCLUDED.title,url=EXCLUDED.url,"mobileUrl"=EXCLUDED."mobileUrl",info=EXCLUDED.info,rank=EXCLUDED.rank,
    "bestRank"=LEAST(rssd_hot_items."bestRank",EXCLUDED.rank),"lastSeenAt"=EXCLUDED."lastSeenAt"`,params);
  await client.query(`INSERT INTO rssd_hot_sources ("orgId","sourceId",state,"lastAttemptAt","lastSuccessAt","listedAt",items) VALUES ($1,$2,'ready',$3::timestamptz,$3::timestamptz,$4::timestamptz,$5)
   ON CONFLICT ("orgId","sourceId") DO UPDATE SET state='ready',"lastAttemptAt"=EXCLUDED."lastAttemptAt","lastSuccessAt"=EXCLUDED."lastSuccessAt","listedAt"=EXCLUDED."listedAt",
    items=EXCLUDED.items,failures=0,error=NULL`,[orgId,sourceId,at,list.listedAt,list.items.length]);
  await client.query('COMMIT');
 }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
}
// A failed read keeps the last list and counts the failures in a row.
async function recordFailure(client,orgId,sourceId,now,message){
 await client.query(`INSERT INTO rssd_hot_sources ("orgId","sourceId",state,"lastAttemptAt",failures,error) VALUES ($1,$2,'failed',$3::timestamptz,1,$4)
  ON CONFLICT ("orgId","sourceId") DO UPDATE SET state='failed',"lastAttemptAt"=EXCLUDED."lastAttemptAt",failures=rssd_hot_sources.failures+1,error=EXCLUDED.error`,
  [orgId,sourceId,new Date(now).toISOString(),String(message).slice(0,300)]);
}
// The sources whose last read, failed or not, is one interval old.
async function due(client,config,now=Date.now()){
 const {rows}=await client.query('SELECT "sourceId","lastAttemptAt" FROM rssd_hot_sources WHERE "orgId"=$1',[config.orgId]);
 const last=new Map(rows.map(row=>[row.sourceId,new Date(row.lastAttemptAt).getTime()]));
 return config.sources.map(source=>source.id).filter(id=>!last.has(id)||now-last.get(id)>=config.intervalMinutes*60000-SLACK_MS);
}
// Drops what is older than keepDays and what belongs to a source no longer configured.
async function prune(client,config,now=Date.now()){
 const ids=config.sources.map(source=>source.id);
 await client.query('DELETE FROM rssd_hot_items WHERE "orgId"=$1 AND ("lastSeenAt"<$2::timestamptz OR NOT ("sourceId"=ANY($3::text[])))',[config.orgId,new Date(now-config.keepDays*DAY).toISOString(),ids]);
 await client.query('DELETE FROM rssd_hot_sources WHERE "orgId"=$1 AND NOT ("sourceId"=ANY($2::text[]))',[config.orgId,ids]);
}
// One worker cycle. Boards are read one after another; a board that fails does not stop the others.
async function runDue(client,config,{fetchImpl=fetch,now=Date.now()}={}){
 const results=[];
 for(const sourceId of await due(client,config,now)){
  let list;
  try{list=await fetchList(config,sourceId,{fetchImpl});}
  catch(error){await recordFailure(client,config.orgId,sourceId,now,error.message);results.push({sourceId,state:'failed',error:error.message});continue;}
  await record(client,config.orgId,sourceId,now,list);results.push({sourceId,state:'ready',items:list.items.length});
 }
 await prune(client,config,now);
 return results;
}

// ---------- Reading (backend side, Prisma raw queries) ----------
const iso=value=>value?new Date(value).toISOString():null;
class RssdHot{
 constructor({configFile,now=Date.now}={}){this.configFile=configFile;this.now=now;}
 async config(ctx){
  admin(ctx);
  const config=await configuration(this.configFile===undefined?process.env.RSSD_HOT_CONFIG:this.configFile);
  return config&&config.orgId===ctx.orgId?config:null;
 }
 // Every configured source with the state of its reads, and its latest list.
 // An item is `fresh` when it joined the board within the last two intervals
 // and the Center was already watching that board before.
 async feed(store,ctx){
  const config=await this.config(ctx),now=this.now();
  if(!config)return {configured:false,sources:[],lists:[]};
  const [states,items]=await Promise.all([
   store.db.$queryRawUnsafe(`SELECT s."sourceId",s.state,s."lastAttemptAt",s."lastSuccessAt",s."listedAt",s.items,s.failures,s.error,
     (SELECT min(i."firstSeenAt") FROM rssd_hot_items i WHERE i."orgId"=s."orgId" AND i."sourceId"=s."sourceId") AS since
    FROM rssd_hot_sources s WHERE s."orgId"=$1`,ctx.orgId),
   store.db.$queryRawUnsafe(`SELECT i."sourceId",i."itemId" AS id,i.title,i.url,i."mobileUrl",i.info,i.rank,i."bestRank",i."firstSeenAt"
    FROM rssd_hot_items i JOIN rssd_hot_sources s ON s."orgId"=i."orgId" AND s."sourceId"=i."sourceId" AND s."lastSuccessAt"=i."lastSeenAt"
    WHERE i."orgId"=$1 ORDER BY i."sourceId",i.rank`,ctx.orgId)]);
  const by=new Map(states.map(row=>[row.sourceId,row])),interval=config.intervalMinutes*60000,lists=new Map();
  for(const row of items){
   const state=by.get(row.sourceId),first=new Date(row.firstSeenAt).getTime(),list=lists.get(row.sourceId)||[];lists.set(row.sourceId,list);
   list.push({id:row.id,title:row.title,url:row.url,mobileUrl:row.mobileUrl,info:row.info,rank:row.rank,bestRank:row.bestRank,firstSeenAt:iso(row.firstSeenAt),
    fresh:first>new Date(state.since).getTime()&&now-first<=2*interval});
  }
  const sources=config.sources.map(source=>{
   const row=by.get(source.id);
   if(!row)return {id:source.id,name:source.name,state:'waiting',lastAttemptAt:null,lastSuccessAt:null,listedAt:null,items:0,error:null};
   const success=row.lastSuccessAt?new Date(row.lastSuccessAt).getTime():NaN;
   return {id:source.id,name:source.name,state:row.state==='failed'?'failed':now-success>3*interval?'stale':'ready',lastAttemptAt:iso(row.lastAttemptAt),lastSuccessAt:iso(row.lastSuccessAt),
    listedAt:iso(row.listedAt),items:lists.get(source.id)?.length||0,error:row.state==='failed'?row.error||null:null};
  });
  return {configured:true,intervalMinutes:config.intervalMinutes,keepDays:config.keepDays,sources,
   lists:config.sources.filter(source=>lists.has(source.id)).map(source=>({sourceId:source.id,items:lists.get(source.id)}))};
 }
}

module.exports={configuration,listing,fetchList,record,recordFailure,due,prune,runDue,RssdHot,NAMES,DEFAULT_SOURCES};
