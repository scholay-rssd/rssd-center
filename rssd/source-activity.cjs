'use strict';
// Source activity: whether each feed address of the source catalogue (sources.cjs) still answers and how
// recently it had a new entry. A worker asks every distinct address from time to time and keeps the answer's
// state and the dates of its entries. No title, link or text of an entry is kept: the Center shows sources,
// not what they publish. A feed served by a connector on a writing device is not asked at all.
const http=require('node:http'),https=require('node:https'),dns=require('node:dns'),net=require('node:net'),zlib=require('node:zlib'),{createHash}=require('node:crypto');
const DAY=86400000,HOUR=3600000,SLACK_MS=60000;
// Node refuses response headers over 16 KB; some sites send two 8 KB security policies and a little more.
const TIMEOUT_MS=20000,BODY_LIMIT=12<<20,HEADER_LIMIT=64<<10,REDIRECTS=5,DATES=100;
const CYCLE_LIMIT=150,HOST_LIMIT=20,CONCURRENCY=4,HOST_PAUSE_MS=1000,BACKOFF=4;
const AGENT='Mozilla/5.0 (compatible; feed-activity-check)';

// ---------- Which addresses the Center may ask ----------
// Everything that is not a public unicast address: this host, private and link-local networks, carrier NAT,
// documentation and benchmark ranges, multicast and the reserved top of IPv4.
const closed=new net.BlockList();
for(const [prefix,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],
 ['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]])closed.addSubnet(prefix,bits,'ipv4');
for(const [prefix,bits] of [['::',127],['64:ff9b::',96],['fc00::',7],['fe80::',10],['ff00::',8],['2001:db8::',32]])closed.addSubnet(prefix,bits,'ipv6');
function publicAddress(address){
 const family=net.isIP(address);
 return family!==0&&!closed.check(address,family===6?'ipv6':'ipv4');
}
const refusal=()=>Object.assign(Error('The address is not on the public internet'),{code:'RSSD_PRIVATE_ADDRESS'});
// Name resolution for a request: every address the name resolves to must be public, so a name cannot be
// pointed at this host or its network between the check and the connection.
function guardedLookup(hostname,options,callback){
 if(typeof options==='function'){callback=options;options={};}
 dns.lookup(hostname,{...options,all:true},(error,found)=>{
  if(error)return callback(error);
  if(!found.length||found.some(entry=>!publicAddress(entry.address)))return callback(refusal());
  options.all?callback(null,found):callback(null,found[0].address,found[0].family);
 });
}

// ---------- One request ----------
const say={timeout:'The source did not answer in time',unreachable:'The source could not be reached',private:'The address is not on the public internet',
 redirects:'The source redirected too many times',large:'The source returned too much',unreadable:'The source did not return a feed'};
const fail=(message,extra)=>Object.assign(Error(message),{probe:true,...extra});
function once(url,{headers,timeoutMs,limit,lookup}){
 return new Promise((resolve,reject)=>{
  const host=url.hostname.replace(/^\[|\]$/g,'');
  // A literal address never reaches the resolver, so it is checked here.
  if(lookup===guardedLookup&&net.isIP(host)&&!publicAddress(host))return reject(fail(say.private));
  // What a 200 answer has delivered so far. A timeout or the size limit hands it on with the error, so a feed too
  // slow or too large to arrive whole can still be read from its beginning, where its newest entries are.
  let settled=false,request,received=null;
  const cut=message=>fail(message,received?.length?{partial:Buffer.concat(received)}:{});
  const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);if(error){request?.destroy();reject(error);}else resolve(value);};
  // The whole answer has this long, however slowly it trickles in.
  const timer=setTimeout(()=>finish(cut(say.timeout)),timeoutMs);
  request=(url.protocol==='https:'?https:http).request(url,{method:'GET',headers,lookup,agent:false,maxHeaderSize:HEADER_LIMIT},response=>{
   const status=response.statusCode,encoding=String(response.headers['content-encoding']||'').toLowerCase();
   if(status!==200){response.resume();return finish(null,{status,headers:response.headers,body:null});}
   const unpack=encoding==='gzip'||encoding==='x-gzip'?zlib.createGunzip():encoding==='deflate'?zlib.createInflate():encoding==='br'?zlib.createBrotliDecompress():null;
   const stream=unpack?response.pipe(unpack):response;let size=0;received=[];
   stream.on('data',chunk=>{size+=chunk.length;if(size>limit)finish(cut(say.large));else received.push(chunk);});
   stream.on('end',()=>finish(null,{status,headers:response.headers,body:Buffer.concat(received)}));
   stream.on('error',()=>finish(fail(say.unreadable)));
   response.on('error',()=>finish(fail(say.unreachable)));
  });
  request.on('error',error=>finish(fail(error.code==='RSSD_PRIVATE_ADDRESS'?say.private:say.unreachable)));
  request.end();
 });
}
/**
 * GET one feed address, following redirects, each hop checked like the first. `validators` are the ETag and
 * Last-Modified of the last good answer, so an unchanged feed answers 304 without a body. `allowLocal` is for
 * tests that serve fixtures from this host. Answers {status, body, etag, lastModified}.
 */
async function get(address,{validators={},timeoutMs=TIMEOUT_MS,limit=BODY_LIMIT,allowLocal=false}={}){
 const deadline=Date.now()+timeoutMs;let url=new URL(address);
 for(let hop=0;hop<=REDIRECTS;hop++){
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw fail(say.unreachable);
  const left=deadline-Date.now();if(left<=0)throw fail(say.timeout);
  const headers={'user-agent':AGENT,accept:'application/rss+xml, application/atom+xml, application/feed+json, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5','accept-encoding':'gzip, deflate, br',
   ...(hop===0&&validators.etag?{'if-none-match':validators.etag}:{}),...(hop===0&&validators.lastModified?{'if-modified-since':validators.lastModified}:{})};
  const answer=await once(url,{headers,timeoutMs:left,limit,lookup:allowLocal?undefined:guardedLookup});
  if([301,302,303,307,308].includes(answer.status)&&answer.headers.location){
   try{url=new URL(answer.headers.location,url);}catch{throw fail(say.unreachable);}
   continue;
  }
  const header=name=>typeof answer.headers[name]==='string'?answer.headers[name].slice(0,300):null;
  return {status:answer.status,body:answer.body,etag:header('etag'),lastModified:header('last-modified')};
 }
 throw fail(say.redirects);
}

// ---------- Reading a feed for its dates ----------
const inner=value=>value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').trim();
function stamp(value,now){
 if(typeof value!=='string'||!value||value.length>100)return null;
 const time=Date.parse(value);
 // A date before the web or after tomorrow says nothing about activity.
 return Number.isFinite(time)&&time>Date.UTC(1995,0,1)&&time<=now+DAY?time:null;
}
// An optional namespace prefix, as XML allows: some publishers write Atom as <ns6:feed> and <ns6:entry>,
// and some RSS has <a10:updated>.
const PREFIX='(?:[a-z_][\\w.-]*:)?';
const ROOT=new RegExp(`<${PREFIX}(?:rss|feed|RDF)[\\s>]`,'i'),ENTRY=new RegExp(`<${PREFIX}(?:item|entry)(?=[\\s>])`,'i'),ENTRY_END=new RegExp(`</${PREFIX}(?:item|entry)>`,'i');
// When an entry was published, else when it was last changed. A closing tag carries its opening tag's prefix.
const DATE_TAGS=['pubDate','published','dc:date','updated','date'].map(name=>new RegExp(`<(${PREFIX})${name}(?:\\s[^>]*)?>([\\s\\S]{0,200}?)</\\1${name}>`,'i'));
/**
 * The entries of a feed document as a count and the dates they carry, newest first. RSS 2.0, RSS 1.0 (RDF),
 * Atom and JSON Feed are read. Anything else, an HTML page for one, is not a feed. Only the date of an entry is
 * looked at: when it was published, else when it was last changed. An element may carry a namespace prefix.
 */
function entries(text,now=Date.now()){
 const body=text.replace(/^﻿/,'').trimStart(),times=[];let count=0;
 if(body.startsWith('{')){
  let feed;try{feed=JSON.parse(body);}catch{throw fail(say.unreadable);}
  if(typeof feed?.version!=='string'||!feed.version.includes('jsonfeed')||!Array.isArray(feed.items))throw fail(say.unreadable);
  for(const item of feed.items){count++;const time=stamp(item?.date_published,now)??stamp(item?.date_modified,now);if(time)times.push(time);}
 }else{
  if(!ROOT.test(body.slice(0,20000)))throw fail(say.unreadable);
  for(const chunk of body.split(ENTRY).slice(1)){
   count++;
   const entry=chunk.split(ENTRY_END)[0];let time=null;
   for(const tag of DATE_TAGS){
    const found=tag.exec(entry);
    if(found&&(time=stamp(inner(found[2]),now)))break;
   }
   if(time)times.push(time);
  }
 }
 return {entries:count,dates:[...new Set(times)].sort((a,b)=>b-a).slice(0,DATES).map(time=>new Date(time).toISOString())};
}
/**
 * Ask one address. Answers {ok:true, unchanged, httpStatus, entries, dates, etag, lastModified} or
 * {ok:false, httpStatus, error}. The error is one of a few fixed sentences, never the address or a page's text.
 */
async function probe(address,{validators,getImpl=get,now=Date.now()}={}){
 let answer;
 try{answer=await getImpl(address,{validators});}catch(error){
  // A feed that did not arrive whole within the time or size limit is read from the part that came. Feeds list their
  // newest entries first, so that part still says how recently the source had one. Without an entry in it, the
  // address fails for the reason the download stopped.
  if(error?.partial){try{const read=entries(error.partial.toString('utf8'),now);if(read.entries)return {ok:true,unchanged:false,httpStatus:200,...read,etag:null,lastModified:null};}catch{}}
  return {ok:false,httpStatus:null,error:error?.probe?error.message:say.unreachable};
 }
 if(answer.status===304&&(validators?.etag||validators?.lastModified))return {ok:true,unchanged:true,httpStatus:304};
 if(answer.status!==200)return {ok:false,httpStatus:answer.status,error:`The source answered HTTP ${answer.status}`};
 try{return {ok:true,unchanged:false,httpStatus:200,...entries(answer.body.toString('utf8'),now),etag:answer.etag,lastModified:answer.lastModified};}
 catch(error){return {ok:false,httpStatus:200,error:error?.probe?error.message:say.unreadable};}
}

// ---------- The worker's side (pg client) ----------
const key=url=>createHash('sha256').update(url).digest('hex');
const hostOf=url=>{try{return new URL(url).host;}catch{return '';}};
// The addresses worth asking: each once, however many workspaces subscribe to it, and only where at least
// one subscription is neither archived nor served by a connector.
function targets(catalog){
 const urls=new Set();
 for(const space of catalog?.spaces||[])for(const feed of space.feeds||[])if(!feed.connectorId&&!feed.archived)urls.add(feed.url);
 return [...urls];
}
function settings(env=process.env){
 const hours=env.RSSD_SOURCES_PROBE_HOURS===undefined||env.RSSD_SOURCES_PROBE_HOURS===''?12:Number(env.RSSD_SOURCES_PROBE_HOURS);
 if(!Number.isInteger(hours)||hours<1||hours>168)throw Error('RSSD_SOURCES_PROBE_HOURS must be between 1 and 168');
 return {enabled:env.RSSD_SOURCES_PROBE_ENABLED==='1',intervalHours:hours};
}
// The addresses whose turn it is, oldest first. One that keeps failing is asked less often, down to once in
// four intervals. A cycle takes a bounded number, and a bounded number from one host.
function due(urls,known,{intervalHours,now,limit=CYCLE_LIMIT,hostLimit=HOST_LIMIT}){
 const waiting=[];
 for(const url of urls){
  const row=known.get(key(url));
  if(!row){waiting.push({url,at:0});continue;}
  const at=new Date(row.checkedAt).getTime();
  if(now-at>=intervalHours*HOUR*Math.min(Math.max(row.failures,1),BACKOFF)-SLACK_MS)waiting.push({url,at,row});
 }
 waiting.sort((a,b)=>a.at-b.at||(a.url<b.url?-1:1));
 const perHost=new Map(),taken=[];
 for(const item of waiting){
  if(taken.length>=limit)break;
  const host=hostOf(item.url),count=perHost.get(host)||0;
  if(count>=hostLimit)continue;
  perHost.set(host,count+1);taken.push(item);
 }
 return taken;
}
async function record(client,orgId,url,now,result){
 const at=new Date(now).toISOString(),id=key(url);
 if(!result.ok)return client.query(`INSERT INTO rssd_source_activity ("orgId","urlHash",url,"checkedAt",failures,"httpStatus",error) VALUES ($1,$2,$3,$4::timestamptz,1,$5,$6)
  ON CONFLICT ("orgId","urlHash") DO UPDATE SET "checkedAt"=EXCLUDED."checkedAt",failures=rssd_source_activity.failures+1,"httpStatus"=EXCLUDED."httpStatus",error=EXCLUDED.error`,
  [orgId,id,url,at,result.httpStatus,result.error]);
 // An unchanged feed keeps the entries and dates of its last full answer.
 if(result.unchanged)return client.query(`UPDATE rssd_source_activity SET "checkedAt"=$3::timestamptz,"okAt"=$3::timestamptz,failures=0,"httpStatus"=304,error=NULL WHERE "orgId"=$1 AND "urlHash"=$2`,[orgId,id,at]);
 return client.query(`INSERT INTO rssd_source_activity ("orgId","urlHash",url,"checkedAt","okAt",failures,"httpStatus",error,entries,dates,etag,"lastModified") VALUES ($1,$2,$3,$4::timestamptz,$4::timestamptz,0,200,NULL,$5,$6::jsonb,$7,$8)
  ON CONFLICT ("orgId","urlHash") DO UPDATE SET "checkedAt"=EXCLUDED."checkedAt","okAt"=EXCLUDED."okAt",failures=0,"httpStatus"=200,error=NULL,entries=EXCLUDED.entries,dates=EXCLUDED.dates,
   etag=EXCLUDED.etag,"lastModified"=EXCLUDED."lastModified"`,[orgId,id,url,at,result.entries,JSON.stringify(result.dates),result.etag,result.lastModified]);
}
/**
 * One worker cycle over every organization that has a catalogue. Hosts are asked side by side, the addresses
 * of one host one after another with a pause between them. An address that left the catalogue is forgotten.
 * `orgId` keeps the cycle to one organization.
 */
async function runDue(client,{intervalHours=12,now=Date.now(),getImpl=get,limit=CYCLE_LIMIT,hostLimit=HOST_LIMIT,concurrency=CONCURRENCY,pauseMs=HOST_PAUSE_MS,orgId=null}={}){
 const {rows:catalogs}=await client.query('SELECT "orgId",catalog FROM rssd_source_catalogs WHERE $1::text IS NULL OR "orgId"=$1 ORDER BY "orgId"',[orgId]),summary={checked:0,failed:0,waiting:0};
 for(const row of catalogs){
  const urls=targets(typeof row.catalog==='string'?JSON.parse(row.catalog):row.catalog),ids=urls.map(key);
  await client.query('DELETE FROM rssd_source_activity WHERE "orgId"=$1 AND NOT ("urlHash"=ANY($2::text[]))',[row.orgId,ids]);
  const {rows:kept}=await client.query('SELECT "urlHash","checkedAt",failures,etag,"lastModified" FROM rssd_source_activity WHERE "orgId"=$1',[row.orgId]);
  const known=new Map(kept.map(item=>[item.urlHash,item])),all=due(urls,known,{intervalHours,now,limit:Infinity,hostLimit:Infinity}).length;
  const taken=due(urls,known,{intervalHours,now,limit:Math.max(0,limit-summary.checked),hostLimit});
  const queues=new Map();for(const item of taken)queues.set(hostOf(item.url),[...(queues.get(hostOf(item.url))||[]),item]);
  const pending=[...queues.values()];
  const work=async()=>{
   for(let queue;(queue=pending.shift());)for(const [index,item] of queue.entries()){
    if(index&&pauseMs)await new Promise(resolve=>setTimeout(resolve,pauseMs));
    // A failing address is asked for the whole document: its validators may be what it answers badly to.
    const result=await probe(item.url,{getImpl,now,validators:item.row&&!item.row.failures?{etag:item.row.etag,lastModified:item.row.lastModified}:undefined});
    await record(client,row.orgId,item.url,now,result);
    summary.checked++;if(!result.ok)summary.failed++;
   }
  };
  await Promise.all(Array.from({length:Math.min(concurrency,pending.length)},work));
  summary.waiting+=all-taken.length;
 }
 return summary;
}

// ---------- Reading (backend side, Prisma raw queries) ----------
const iso=value=>value?new Date(value).toISOString():null;
// What one stored answer says now. `active` had an entry in the last 30 days, `quiet` in the last 180,
// `dormant` longer ago. `undated` answers with a feed whose entries carry no usable date. `refused` is an
// address whose last answer turned the Center's server away: 403, 418 or 429, a 451, or the 202 that bot
// challenges answer with. Such sites often turn away data-centre addresses and let a writing device through,
// so the Center cannot tell whether the feed is alive. `failed` is any other address whose last answer was not
// a feed. Both keep what was known of the entries before.
const REFUSED=new Set([202,403,418,429,451]);
function describe(row,now){
 const dates=(Array.isArray(row.dates)?row.dates:JSON.parse(row.dates||'[]')).map(value=>Date.parse(value)).filter(Number.isFinite);
 const latest=dates.length?Math.max(...dates):null,within=days=>dates.filter(time=>now-time<=days*DAY).length;
 return {url:row.url,state:row.failures>0?(REFUSED.has(row.httpStatus)?'refused':'failed'):latest===null?'undated':now-latest<=30*DAY?'active':now-latest<=180*DAY?'quiet':'dormant',
  checkedAt:iso(row.checkedAt),okAt:iso(row.okAt),failures:row.failures,httpStatus:row.httpStatus??null,error:row.failures>0?row.error||null:null,
  entries:row.entries??null,latestEntryAt:latest===null?null:new Date(latest).toISOString(),recent7:within(7),recent30:within(30)};
}
/** The stored activity of an organization's addresses, for the board: {enabled, intervalHours, addresses}. */
async function activity(db,orgId,{now=Date.now(),env=process.env}={}){
 const rows=await db.$queryRawUnsafe('SELECT url,"checkedAt","okAt",failures,"httpStatus",error,entries,dates FROM rssd_source_activity WHERE "orgId"=$1 ORDER BY url',orgId);
 // A setting the worker would refuse must not take the board down with it.
 let state;try{state=settings(env);}catch{state={enabled:false,intervalHours:null};}
 return {...state,addresses:rows.map(row=>describe(row,now))};
}

module.exports={publicAddress,guardedLookup,get,entries,probe,targets,settings,due,record,runDue,describe,activity,key};
