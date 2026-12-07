'use strict';
// Site metrics: daily aggregates from Google Analytics 4 and Microsoft Clarity,
// archived in Center so the owner reads them on the /rssd page instead of on
// each provider. Only aggregate numbers are fetched; no visitor-level data.
// Clarity keeps just the last 1-3 days, so the worker must archive every day.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto'),p=require('./protocol.cjs');
const {admin}=require('./store.cjs');

const GA4_METRICS=['screenPageViews','activeUsers','sessions','userEngagementDuration','engagedSessions'];
const GA4_PAGE_SIZE=10000,GA4_MAX_PAGES=10;
const CLARITY_ROW_LIMIT=1000,CLARITY_DAILY_CAP=7;
const CLARITY_REQUESTS=[['URL'],['URL','Device']];
const DAY=86400000;

async function privateFile(file,max,label){
 if(typeof file!=='string'||!path.isAbsolute(file))throw Error(label+' must be an absolute path');
 const info=await fs.stat(file);
 if(!info.isFile()||info.size>max||process.platform!=='win32'&&(info.mode&0o077))throw Error(label+' must be a private file');
 return fs.readFile(file,'utf8');
}

// The configuration file is private: it names the key files and the sites.
// Shape: {orgId, timezone, runAfterHour, sites:[{siteId,origin,aliases}], ga4:{propertyId,keyFile}, clarity:{tokenFile}}
async function configuration(file=process.env.RSSD_SITE_METRICS_CONFIG){
 if(!file)return null;
 const config=JSON.parse(await privateFile(file,16384,'Site metrics configuration'));
 p.id(config.orgId,'orgId');
 const timezone=config.timezone||'Asia/Shanghai';new Intl.DateTimeFormat('en-CA',{timeZone:timezone});
 const runAfterHour=config.runAfterHour===undefined?6:Number(config.runAfterHour);
 if(!Number.isInteger(runAfterHour)||runAfterHour<0||runAfterHour>23)throw Error('runAfterHour must be an hour');
 if(!Array.isArray(config.sites)||!config.sites.length)throw Error('Site metrics needs at least one site');
 const sites=config.sites.map(site=>{
  p.id(site.siteId,'siteId');if(site.siteId==='unknown')throw Error('unknown is reserved');
  const origin=new URL(site.origin).origin;
  const hosts=[origin,...(site.aliases||[])].map(value=>new URL(/^https?:/.test(value)?value:'https://'+value).hostname.toLowerCase());
  return {siteId:site.siteId,origin,hosts:[...new Set(hosts)]};
 });
 const ga4=config.ga4?.propertyId?{propertyId:String(config.ga4.propertyId),keyFile:config.ga4.keyFile}:null;
 if(ga4&&!/^\d{1,20}$/.test(ga4.propertyId))throw Error('GA4 propertyId must be numeric');
 const clarity=config.clarity?.tokenFile?{tokenFile:config.clarity.tokenFile}:null;
 return {orgId:config.orgId,timezone,runAfterHour,sites,ga4,clarity};
}

// Dates are local calendar days in the configured time zone, as YYYY-MM-DD.
function localDay(time,timezone){return new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(time));}
function localHour(time,timezone){return Number(new Intl.DateTimeFormat('en-GB',{timeZone:timezone,hour:'2-digit',hourCycle:'h23'}).format(new Date(time)));}
function addDays(day,count){return new Date(Date.parse(day+'T00:00:00Z')+count*DAY).toISOString().slice(0,10);}
function daysBetween(from,to){return Math.round((Date.parse(to+'T00:00:00Z')-Date.parse(from+'T00:00:00Z'))/DAY);}

// One page key per site: hosts outside the configuration are kept as
// siteId "unknown" with path "*" so spam or old hosts stay visible but small.
function siteIndex(config){const index=new Map();for(const site of config.sites)for(const host of site.hosts)index.set(host,site.siteId);return index;}
function normalizePath(value){
 let pathname=String(value||'/').split(/[?#]/)[0]||'/';
 if(!pathname.startsWith('/'))pathname='/'+pathname;
 pathname=pathname.replace(/\/{2,}/g,'/');
 const last=pathname.slice(pathname.lastIndexOf('/')+1);
 if(!pathname.endsWith('/')&&!last.includes('.'))pathname+='/';
 return pathname.slice(0,1000);
}
function locate(index,host,pagePath){
 const siteId=index.get(String(host||'').toLowerCase());
 return siteId?{siteId,path:normalizePath(pagePath)}:{siteId:'unknown',path:'*'};
}
function locateUrl(index,value){
 try{const url=new URL(value);return locate(index,url.hostname,url.pathname);}catch{return {siteId:'unknown',path:'*'};}
}
const number=value=>{const n=Number(value);return Number.isFinite(n)?n:0;};

// ---------- Google Analytics 4 ----------
const base64url=value=>Buffer.from(value).toString('base64url');
function serviceAccountAssertion(key,now=Date.now()){
 if(!key?.client_email||!key?.private_key)throw Error('GA4 key file is not a service account key');
 const iat=Math.floor(now/1000),aud=key.token_uri||'https://oauth2.googleapis.com/token';
 const unsigned=base64url(JSON.stringify({alg:'RS256',typ:'JWT'}))+'.'+base64url(JSON.stringify({iss:key.client_email,scope:'https://www.googleapis.com/auth/analytics.readonly',aud,iat,exp:iat+3600}));
 return {aud,assertion:unsigned+'.'+crypto.createSign('RSA-SHA256').update(unsigned).sign(key.private_key).toString('base64url')};
}
// Provider failures are reported by HTTP status and Google's status word only:
// response bodies may echo tokens or account details.
async function providerError(label,response){
 let detail='';try{const body=await response.json();const status=body?.error?.status||body?.error;if(typeof status==='string'&&/^[A-Za-z_]{1,40}$/.test(status))detail=' '+status;}catch{}
 const error=Error(label+' failed (HTTP '+response.status+detail+')');error.httpStatus=response.status;return error;
}
async function ga4AccessToken(config,{fetchImpl=fetch,now=Date.now()}={}){
 const key=JSON.parse(await privateFile(config.ga4.keyFile,16384,'GA4 key file'));
 const {aud,assertion}=serviceAccountAssertion(key,now);
 const response=await fetchImpl(aud,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}).toString(),redirect:'error'});
 if(!response.ok)throw await providerError('GA4 sign-in',response);
 const token=(await response.json()).access_token;if(typeof token!=='string'||!token)throw Error('GA4 sign-in returned no token');
 return token;
}
async function ga4Report(config,token,{dimensions,startDate,endDate},{fetchImpl=fetch}={}){
 const rows=[];let quota=null;
 for(let page=0;page<GA4_MAX_PAGES;page++){
  const response=await fetchImpl(`https://analyticsdata.googleapis.com/v1beta/properties/${config.ga4.propertyId}:runReport`,{method:'POST',redirect:'error',
   headers:{authorization:'Bearer '+token,'content-type':'application/json'},
   body:JSON.stringify({dateRanges:[{startDate,endDate}],dimensions:dimensions.map(name=>({name})),metrics:GA4_METRICS.map(name=>({name})),limit:GA4_PAGE_SIZE,offset:page*GA4_PAGE_SIZE,returnPropertyQuota:true})});
  if(!response.ok)throw await providerError('GA4 report',response);
  const body=await response.json();quota=body.propertyQuota||quota;
  const dimensionNames=(body.dimensionHeaders||[]).map(h=>h.name),metricNames=(body.metricHeaders||[]).map(h=>h.name);
  for(const row of body.rows||[]){
   const value={};dimensionNames.forEach((name,i)=>{value[name]=row.dimensionValues?.[i]?.value;});
   const metrics={};metricNames.forEach((name,i)=>{metrics[name]=number(row.metricValues?.[i]?.value);});
   rows.push({dimensions:value,metrics});
  }
  if(rows.length>=number(body.rowCount)||!(body.rows||[]).length)return {rows,quota,truncated:false};
 }
 return {rows,quota,truncated:true};
}
const gaDay=value=>/^\d{8}$/.test(value||'')?`${value.slice(0,4)}-${value.slice(4,6)}-${value.slice(6,8)}`:null;
function addMetrics(target,metrics){for(const [name,value] of Object.entries(metrics))target[name]=(target[name]||0)+value;return target;}

// GA4 keeps processing for a day or two, so each run refetches the last three
// complete days and replaces them.
async function collectGa4(config,{fetchImpl=fetch,now=Date.now()}={}){
 const endDate=addDays(localDay(now,config.timezone),-1),startDate=addDays(endDate,-2);
 const token=await ga4AccessToken(config,{fetchImpl,now}),index=siteIndex(config),out=new Map();let truncated=false,quota=null,requests=0;
 const put=(day,siteId,pathValue,segment,metrics)=>{
  if(!day)return;const key=[day,siteId,pathValue,segment].join('\u0000');let row=out.get(key);
  if(!row){row={day,siteId,path:pathValue,segment,metrics:{}};out.set(key,row);}
  addMetrics(row.metrics,metrics);
 };
 for(const [dimensions,map] of [
  // Pages of unknown hosts are dropped here; the host totals below still count them.
  [['date','hostName','pagePath'],(d,m)=>{const at=locate(index,d.hostName,d.pagePath);if(at.siteId!=='unknown')put(gaDay(d.date),at.siteId,at.path,'',m);}],
  [['date','hostName'],(d,m)=>{put(gaDay(d.date),locate(index,d.hostName,'/').siteId,'*','',m);}],
  [['date','hostName','sessionDefaultChannelGroup'],(d,m)=>{put(gaDay(d.date),locate(index,d.hostName,'/').siteId,'*','channel='+String(d.sessionDefaultChannelGroup||'(not set)').slice(0,80),m);}],
 ]){
  const report=await ga4Report(config,token,{dimensions,startDate,endDate},{fetchImpl});requests++;
  truncated||=report.truncated;quota=report.quota||quota;for(const row of report.rows)map(row.dimensions,row.metrics);
 }
 return {source:'ga4',windowStart:startDate,windowEnd:endDate,rows:[...out.values()],truncated,quota:{requests,tokensPerDay:quota?.tokensPerDay||null}};
}

// ---------- Microsoft Clarity ----------
// The export answers "the last N x 24 hours" from the moment of the request.
// The worker asks once a day after runAfterHour, so windows meet end to end;
// the rows are filed under the day before the run. After an outage of two or
// three days one request covers the gap and is filed with windowDays>1.
const CLARITY_AVERAGE=/average|percentage|avg/i;
function clarityRows(body,dimensions,index,day,windowDays){
 const out=new Map();let truncated=false;
 for(const block of Array.isArray(body)?body:[]){
  const metricName=String(block?.metricName||'').replace(/[^A-Za-z0-9]/g,'').slice(0,40);if(!metricName)continue;
  const information=Array.isArray(block.information)?block.information:[];if(information.length>=CLARITY_ROW_LIMIT)truncated=true;
  for(const info of information){
   const lower=Object.fromEntries(Object.entries(info||{}).map(([k,v])=>[k.toLowerCase(),v]));
   const at=dimensions.includes('URL')?locateUrl(index,lower.url):{siteId:'unknown',path:'*'};
   const segment=dimensions.filter(name=>name!=='URL').map(name=>name.toLowerCase()+'='+String(lower[name.toLowerCase()]??'(not set)').slice(0,80)).join('&');
   const key=[at.siteId,at.path,segment].join('\u0000');
   if(!out.has(key))out.set(key,{day,siteId:at.siteId,path:at.path,segment,metrics:{windowDays}});
   const target=out.get(key).metrics,existing=target[metricName];const fields={};
   for(const [name,value] of Object.entries(info||{})){if(dimensions.some(d=>d.toLowerCase()===name.toLowerCase()))continue;const n=Number(value);if(Number.isFinite(n))fields[name.replace(/[^A-Za-z0-9]/g,'').slice(0,40)]=n;}
   if(!existing){target[metricName]=fields;continue;}
   // Paths that collapse together (e.g. /a and /a/) add their counts; averages keep the first value.
   for(const [name,value] of Object.entries(fields))if(!CLARITY_AVERAGE.test(name))existing[name]=(existing[name]||0)+value;
  }
 }
 return {rows:[...out.values()],truncated};
}
async function collectClarity(config,{fetchImpl=fetch,now=Date.now(),numOfDays=1,requestsLeft=CLARITY_DAILY_CAP}={}){
 if(![1,2,3].includes(numOfDays))throw Error('Clarity numOfDays must be 1, 2 or 3');
 if(requestsLeft<CLARITY_REQUESTS.length)throw Error('Clarity daily request budget is exhausted');
 const token=(await privateFile(config.clarity.tokenFile,8192,'Clarity token file')).trim();if(!token)throw Error('Clarity token file is empty');
 const day=addDays(localDay(now,config.timezone),-1),index=siteIndex(config),rows=[];let truncated=false,requests=0;
 for(const dimensions of CLARITY_REQUESTS){
  const query=new URLSearchParams({numOfDays:String(numOfDays)});dimensions.forEach((name,i)=>query.set('dimension'+(i+1),name));
  requests++;
  const response=await fetchImpl('https://www.clarity.ms/export-data/api/v1/project-live-insights?'+query,{headers:{authorization:'Bearer '+token,'content-type':'application/json'},redirect:'error'});
  if(!response.ok){const error=await providerError('Clarity export',response);error.requests=requests;throw error;}
  const parsed=clarityRows(await response.json(),dimensions,index,day,numOfDays);truncated||=parsed.truncated;rows.push(...parsed.rows);
 }
 return {source:'clarity',windowStart:addDays(day,1-numOfDays),windowEnd:day,rows,truncated,quota:{requests,numOfDays}};
}

// ---------- Storage (worker side, a pg client) ----------
async function startRun(client,orgId,source,{windowStart,windowEnd}){
 const id=crypto.randomUUID();
 await client.query('INSERT INTO rssd_site_metrics_runs ("orgId",id,source,"windowStart","windowEnd",state) VALUES ($1,$2,$3,$4::date,$5::date,\'running\')',[orgId,id,source,windowStart,windowEnd]);
 return id;
}
async function finishRun(client,orgId,id,{state,rows=0,truncated=false,quota={},error=null,windowStart,windowEnd}){
 await client.query('UPDATE rssd_site_metrics_runs SET state=$3,rows=$4,truncated=$5,quota=$6::jsonb,error=$7,"finishedAt"=CURRENT_TIMESTAMP,"windowStart"=COALESCE($8::date,"windowStart"),"windowEnd"=COALESCE($9::date,"windowEnd") WHERE "orgId"=$1 AND id=$2',
  [orgId,id,state,rows,truncated,JSON.stringify(quota),error&&String(error).slice(0,300),windowStart||null,windowEnd||null]);
}
// One transaction replaces the whole window for a source, so a refetch never double counts.
async function replaceWindow(client,orgId,runId,result){
 await client.query('BEGIN');
 try{
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('rssd-site-metrics:'||$1,0))",[orgId]);
  await client.query('DELETE FROM rssd_site_metrics_daily WHERE "orgId"=$1 AND source=$2 AND day BETWEEN $3::date AND $4::date',[orgId,result.source,result.windowStart,result.windowEnd]);
  for(let i=0;i<result.rows.length;i+=500){
   const chunk=result.rows.slice(i,i+500),params=[orgId,result.source,runId],values=[];
   for(const row of chunk){const n=params.length;params.push(row.day,row.siteId,row.path,row.segment,JSON.stringify(row.metrics));values.push(`($1,$2,$${n+1}::date,$${n+2},$${n+3},$${n+4},$${n+5}::jsonb,$3)`);}
   await client.query('INSERT INTO rssd_site_metrics_daily ("orgId",source,day,"siteId",path,segment,metrics,"runId") VALUES '+values.join(','),params);
  }
  await client.query('COMMIT');
 }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
}
async function recordedRun(client,config,source,window,collect){
 const id=await startRun(client,config.orgId,source,window);
 try{
  const result=await collect();await replaceWindow(client,config.orgId,id,result);
  await finishRun(client,config.orgId,id,{state:result.truncated?'partial':'succeeded',rows:result.rows.length,truncated:result.truncated,quota:result.quota,windowStart:result.windowStart,windowEnd:result.windowEnd});
  return {state:result.truncated?'partial':'succeeded',rows:result.rows.length};
 }catch(error){
  await finishRun(client,config.orgId,id,{state:'failed',error:error.message,quota:{requests:error.requests||0}});
  return {state:'failed',error:error.message};
 }
}

// Decides what one worker cycle should do. Returns [] when everything for the
// current local day is done, before runAfterHour, or when retries are spent.
async function due(client,config,now=Date.now()){
 if(localHour(now,config.timezone)<config.runAfterHour)return [];
 const target=addDays(localDay(now,config.timezone),-1),jobs=[];
 const {rows}=await client.query(`SELECT source,
   max("windowEnd") FILTER (WHERE state IN ('succeeded','partial'))::text AS "lastEnd",
   count(*) FILTER (WHERE state='failed' AND "startedAt">CURRENT_TIMESTAMP-interval '24 hours')::integer AS failures,
   COALESCE(sum((quota->>'requests')::integer) FILTER (WHERE "startedAt">CURRENT_TIMESTAMP-interval '24 hours'),0)::integer AS requests
  FROM rssd_site_metrics_runs WHERE "orgId"=$1 GROUP BY source`,[config.orgId]);
 const state=Object.fromEntries(rows.map(row=>[row.source,row]));
 if(config.ga4){const s=state.ga4;if(s?.lastEnd!==target&&(s?.failures||0)<3)jobs.push({source:'ga4'});}
 if(config.clarity){
  const s=state.clarity,left=CLARITY_DAILY_CAP-(s?.requests||0);
  if(s?.lastEnd!==target&&left>=CLARITY_REQUESTS.length){
   const gap=s?.lastEnd?daysBetween(s.lastEnd,target):1;
   if(gap>0)jobs.push({source:'clarity',numOfDays:Math.min(Math.max(gap,1),3),requestsLeft:left});
  }
 }
 return jobs;
}
async function runDue(client,config,{fetchImpl=fetch,now=Date.now()}={}){
 const results=[];
 for(const job of await due(client,config,now)){
  const end=addDays(localDay(now,config.timezone),-1);
  if(job.source==='ga4')results.push({source:'ga4',...await recordedRun(client,config,'ga4',{windowStart:addDays(end,-2),windowEnd:end},()=>collectGa4(config,{fetchImpl,now}))});
  else results.push({source:'clarity',...await recordedRun(client,config,'clarity',{windowStart:addDays(end,1-job.numOfDays),windowEnd:end},()=>collectClarity(config,{fetchImpl,now,numOfDays:job.numOfDays,requestsLeft:job.requestsLeft}))});
 }
 return results;
}

// ---------- Reading (backend side, Prisma raw queries) ----------
const STALE_HOURS={ga4:48,clarity:36};
const PERIODS=[7,28,90];
function sourceFreshness(source,configured,row,now){
 if(!configured)return {state:'not_configured'};
 if(!row)return {state:'waiting',lastSuccessAt:null,lastRunAt:null};
 const success=row.lastSuccessAt?new Date(row.lastSuccessAt).getTime():NaN;
 const stale=!Number.isFinite(success)||now-success>STALE_HOURS[source]*3600000;
 return {state:row.lastState==='failed'?'failed':stale?'stale':row.lastState==='partial'?'partial':'healthy',
  lastSuccessAt:Number.isFinite(success)?new Date(success).toISOString():null,lastRunAt:row.lastRunAt?new Date(row.lastRunAt).toISOString():null,
  lastWindowEnd:row.lastWindowEnd||null,truncated:Boolean(row.truncated),error:row.lastState==='failed'?row.error||null:null};
}
class RssdSiteMetrics{
 constructor({configFile,now=Date.now}={}){this.configFile=configFile;this.now=now;}
 async config(ctx){
  admin(ctx);
  const config=await configuration(this.configFile===undefined?process.env.RSSD_SITE_METRICS_CONFIG:this.configFile);
  return config&&config.orgId===ctx.orgId?config:null;
 }
 async freshness(store,ctx){
  const config=await this.config(ctx),now=this.now();
  if(!config)return {configured:false,ga4:{state:'not_configured'},clarity:{state:'not_configured'}};
  const rows=await store.db.$queryRawUnsafe(`SELECT DISTINCT ON (source) source,state AS "lastState","startedAt" AS "lastRunAt",error,truncated,
    (SELECT max(r."finishedAt") FROM rssd_site_metrics_runs r WHERE r."orgId"=t."orgId" AND r.source=t.source AND r.state IN ('succeeded','partial')) AS "lastSuccessAt",
    (SELECT max(r."windowEnd")::text FROM rssd_site_metrics_runs r WHERE r."orgId"=t."orgId" AND r.source=t.source AND r.state IN ('succeeded','partial')) AS "lastWindowEnd"
   FROM rssd_site_metrics_runs t WHERE "orgId"=$1 AND state<>'running' ORDER BY source,"startedAt" DESC`,ctx.orgId);
  const by=Object.fromEntries(rows.map(row=>[row.source,row]));
  return {configured:true,timezone:config.timezone,ga4:sourceFreshness('ga4',Boolean(config.ga4),by.ga4,now),clarity:sourceFreshness('clarity',Boolean(config.clarity),by.clarity,now)};
 }
 range(config,days){
  days=Number(days||7);if(!PERIODS.includes(days))p.fail('days must be 7, 28 or 90',400);
  const end=addDays(localDay(this.now(),config.timezone),-1),start=addDays(end,1-days);
  return {days,start,end,previousStart:addDays(start,-days),previousEnd:addDays(start,-1)};
 }
 async overview(store,ctx,query={}){
  const config=await this.config(ctx);if(!config)return {configured:false,sites:[]};
  const range=this.range(config,query.days),freshness=await this.freshness(store,ctx);
  const rows=await store.db.$queryRawUnsafe(`SELECT "siteId",day::text AS day,metrics FROM rssd_site_metrics_daily
   WHERE "orgId"=$1 AND source='ga4' AND path='*' AND segment='' AND day BETWEEN $2::date AND $3::date`,ctx.orgId,range.previousStart,range.end);
  const total=()=>({views:0,sessions:0,users:0,engagement:0,days:0});
  const add=(t,m)=>{t.views+=number(m.screenPageViews);t.sessions+=number(m.sessions);t.users+=number(m.activeUsers);t.engagement+=number(m.userEngagementDuration);t.days++;return t;};
  const summary=t=>({views:t.views,sessions:t.sessions,usersPerDay:Math.round(t.users/(range.days)),engagementPerUser:t.users?Math.round(t.engagement/t.users):0});
  const sites=new Map(config.sites.map(site=>[site.siteId,{siteId:site.siteId,origin:site.origin,current:total(),previous:total(),trend:new Map()}]));let unknownViews=0;
  for(const row of rows){
   const site=sites.get(row.siteId);if(!site){if(row.day>=range.start)unknownViews+=number(row.metrics?.screenPageViews);continue;}
   if(row.day>=range.start){add(site.current,row.metrics||{});site.trend.set(row.day,number(row.metrics?.screenPageViews));}else add(site.previous,row.metrics||{});
  }
  const trendDays=Array.from({length:range.days},(_,i)=>addDays(range.start,i));
  return {configured:true,range,freshness,unknownViews,sites:[...sites.values()].map(site=>({siteId:site.siteId,origin:site.origin,current:summary(site.current),previous:summary(site.previous),
   trend:trendDays.map(day=>({day,views:site.trend.get(day)||0}))}))};
 }
 async site(store,ctx,siteId,query={}){
  const config=await this.config(ctx);if(!config)return {configured:false};
  const site=config.sites.find(s=>s.siteId===siteId);if(!site)p.fail('Unknown site',404,'not_found');
  const range=this.range(config,query.days);
  const [pages,channels]=await Promise.all([
   store.db.$queryRawUnsafe(`SELECT path,sum((metrics->>'screenPageViews')::float)::float AS views,sum((metrics->>'activeUsers')::float)::float AS users,
     sum((metrics->>'userEngagementDuration')::float)::float AS engagement FROM rssd_site_metrics_daily
    WHERE "orgId"=$1 AND source='ga4' AND "siteId"=$2 AND path<>'*' AND segment='' AND day BETWEEN $3::date AND $4::date
    GROUP BY path ORDER BY views DESC,path LIMIT 100`,ctx.orgId,siteId,range.start,range.end),
   store.db.$queryRawUnsafe(`SELECT substring(segment from 9) AS channel,sum((metrics->>'sessions')::float)::float AS sessions,sum((metrics->>'activeUsers')::float)::float AS users,
     sum((metrics->>'screenPageViews')::float)::float AS views FROM rssd_site_metrics_daily
    WHERE "orgId"=$1 AND source='ga4' AND "siteId"=$2 AND path='*' AND segment LIKE 'channel=%' AND day BETWEEN $3::date AND $4::date
    GROUP BY segment ORDER BY sessions DESC`,ctx.orgId,siteId,range.start,range.end),
  ]);
  const paths=pages.map(row=>row.path);
  const [scroll,works]=paths.length?await Promise.all([
   store.db.$queryRawUnsafe(`SELECT path,avg((metrics->'ScrollDepth'->>'averageScrollDepth')::float)::float AS "scrollDepth" FROM rssd_site_metrics_daily
    WHERE "orgId"=$1 AND source='clarity' AND "siteId"=$2 AND segment='' AND path=ANY($3::text[]) AND day BETWEEN $4::date AND $5::date GROUP BY path`,ctx.orgId,siteId,paths,range.start,range.end),
   store.db.$queryRawUnsafe(`SELECT DISTINCT ON (p."workId",p.locale) p."workId",p.locale,p.receipt->>'url' AS url,
     (SELECT e.payload->>'title' FROM rssd_editions e WHERE e."orgId"=p."orgId" AND e."workId"=p."workId" AND e.locale=p.locale ORDER BY e.revision DESC LIMIT 1) AS title
    FROM rssd_publications p WHERE p."orgId"=$1 AND p.state IN ('published','legacy_published') AND p.receipt->>'url' LIKE $2
    ORDER BY p."workId",p.locale,p."updatedAt" DESC`,ctx.orgId,site.origin+'/%'),
  ]):[[],[]];
  const depth=new Map(scroll.map(row=>[row.path,row.scrollDepth])),work=new Map();
  for(const row of works){try{work.set(normalizePath(new URL(row.url).pathname),{workId:row.workId,locale:row.locale,title:row.title||null});}catch{}}
  return {configured:true,siteId,origin:site.origin,range,
   pages:pages.map(row=>({path:row.path,url:site.origin+row.path,views:number(row.views),users:number(row.users),engagementPerUser:row.users?Math.round(number(row.engagement)/number(row.users)):0,
    scrollDepth:depth.has(row.path)&&depth.get(row.path)!==null?Math.round(number(depth.get(row.path))):null,work:work.get(row.path)||null})),
   channels:channels.map(row=>({channel:row.channel,sessions:number(row.sessions),users:number(row.users),views:number(row.views)}))};
 }
}
// Health summary without extra queries when site metrics are not configured.
async function siteMetricsHealth(store,ctx,{configFile=process.env.RSSD_SITE_METRICS_CONFIG,now=Date.now()}={}){
 if(!configFile)return {ga4:{state:'not_configured'},clarity:{state:'not_configured'}};
 try{const value=await new RssdSiteMetrics({configFile,now:()=>now}).freshness(store,ctx);return {ga4:value.ga4,clarity:value.clarity};}
 catch{return {ga4:{state:'unavailable'},clarity:{state:'unavailable'}};}
}

module.exports={configuration,localDay,localHour,addDays,normalizePath,locate,locateUrl,siteIndex,serviceAccountAssertion,ga4AccessToken,ga4Report,collectGa4,
 clarityRows,collectClarity,replaceWindow,recordedRun,due,runDue,RssdSiteMetrics,siteMetricsHealth,CLARITY_DAILY_CAP,CLARITY_REQUESTS};
