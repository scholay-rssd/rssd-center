'use strict';
// Storage: objects a client keeps at the Center for its account, so that the account's other devices have
// them. An object is bytes the client encrypted with a key the Center never sees. The Center stores them,
// orders their changes and hands them out, and reads nothing in them.
// An object is found by `collection` and `id`. It has a `version`, one more with every accepted write: a write
// names the version it was made from and is accepted only while that is still the current one. Deleting leaves
// a tombstone for 90 days. Every accepted write gets the account's next change number (`rev`), which is what a
// client's cursor counts in. The account's storage has an `epoch`, which moves on when it is emptied: what a
// client knew of the server is then void, and the objects it holds are not to be taken for deleted.
// Writing needs a membership that entitles to `sync`. A former member reads what it stored for a while
// longer and then the storage is emptied. Contract: SITE-SERVICES.md, Storage.
const {randomUUID}=require('node:crypto');
const p=require('./protocol.cjs'),{admin}=require('./store.cjs'),{sizeOf,live}=require('./site-devices.cjs'),{servedAsMember}=require('./site-accounts.cjs');

const MINUTE=60000,HOUR=3600000,DAY=86400000,TOMBSTONE_DAYS=90,ANSWER_BYTES=2097152;
const DEFAULTS={maxObjectBytes:262144,maxObjects:5000,maxBytes:33554432,keepLapsedDays:90,writesPerMinute:60};
const LIMITS={maxObjectBytes:[1024,2097152],maxObjects:[1,100000],maxBytes:[1024,1073741824],keepLapsedDays:[0,3650],writesPerMinute:[1,600]};
const COLLECTION=/^[a-z0-9][a-z0-9._-]{0,63}$/,OBJECT_ID=/^[A-Za-z0-9._~-]{1,128}$/;
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
// `detail` is told to the caller beside the code and the message.
const fail=(message,status,code,detail)=>{throw Object.assign(new p.ProtocolError(message,status,code),detail?{detail}:{});};
const INVALID=['请求格式不正确',400,'storage_invalid_request'],OVER=['登录已过期',401,'account_token_invalid'],RATE={message:'操作过于频繁，请稍后再试',code:'storage_rate_limited'};
const iso=value=>value===null||value===undefined?null:new Date(value).toISOString();
const whole=(value,min,max=Number.MAX_SAFE_INTEGER)=>Number.isInteger(value)&&value>=min&&value<=max;
// A cursor as a client is given it and hands it back: the change it has seen up to. In a list that was begun at 0
// and is not done it also says, behind a hyphen, how far tombstones had been cleared away when the list was begun:
// what was gone by then was never in it, and the client misses nothing of that.
const CURSOR=/^(0|[1-9][0-9]{0,15})(?:-([1-9][0-9]{0,15}))?$/;
const cursor=(rev,cleared=0)=>cleared>rev?rev+'-'+cleared:String(rev);
const place=value=>{const parts=typeof value==='string'?CURSOR.exec(value):null;return parts?{after:Number(parts[1]),cleared:Number(parts[2]??0)}:null;};
// Whether the account of a row may write: it is a member by any source, or its site asks no membership
// (site-accounts.cjs). $1 is the time, $2 the plans of a grant that entitle to `sync`.
const member=(site,account)=>servedAsMember(site,account,'$1','$2');

function settings(input,previous={}){
 p.object(input,'storage settings');
 if(Object.keys(input).some(key=>!(key in DEFAULTS)))fail('Unknown storage setting',400,'invalid_request');
 const value={...DEFAULTS,...previous,...input};
 for(const [key,[min,max]] of Object.entries(LIMITS))p.integer(value[key],key,min,max);
 if(value.maxBytes<value.maxObjectBytes)fail('An account\'s storage cannot hold less than one object',400,'invalid_request');
 return Object.fromEntries(Object.keys(DEFAULTS).map(key=>[key,value[key]]));
}
function fields(body,names){
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!names.includes(key)))fail(...INVALID);
 return body;
}
// A number in a query string: digits only.
const counted=(value,fallback)=>value===undefined?fallback:typeof value==='string'&&/^(0|[1-9][0-9]{0,15})$/.test(value)?Number(value):NaN;
// An account that has stored nothing here yet stands at the beginning.
const START={epoch:1,rev:0,purgedRev:0,objects:0,tombstones:0,bytes:0,lapsedAt:null};
const standing=row=>row?{epoch:row.epoch,rev:Number(row.rev),purgedRev:Number(row.purgedRev),objects:row.objects,tombstones:row.tombstones,bytes:Number(row.bytes),lapsedAt:row.lapsedAt}:null;
const STATE='SELECT epoch,rev,"purgedRev",objects,tombstones,bytes,"lapsedAt" FROM rssd_storage_accounts WHERE "siteId"=$1 AND "accountId"=$2';
const shown=row=>({version:Number(row.version),deleted:row.deleted,ciphertext:row.deleted?null:row.ciphertext,updatedAt:iso(row.updatedAt)});

class SiteStorage{
 // `accounts` is the site's account service. `changed(accountId)` is told when the account's objects changed or
 // its storage was emptied, so that its open streams hear of it (site-events.cjs). `plans()` names the plans
 // that entitle to `sync`.
 constructor(store,services,{accounts,changed=()=>{},plans=()=>['member']}={}){this.store=store;this.db=store.db;this.services=services;this.accounts=accounts;this.changed=changed;this.plans=plans;}
 audit(orgId,actor,action,payload){return x(this.db,'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',orgId,randomUUID(),actor,action,JSON.stringify(payload));}

 // Owner settings.
 async save(ctx,siteId,input){
  admin(ctx);p.object(input,'storage service');
  const previous=await this.services.row(ctx,siteId,'storage'),config=settings(input.settings??{},previous?.config),enabled=input.enabled??previous?.enabled??false;
  // Objects are an account's: without accounts there is nobody to keep them for.
  if(enabled&&!(await this.services.row(ctx,siteId,'account'))?.enabled)fail('Switch the site\'s account service on first',409,'site_account_required');
  const saved=await this.services.save(ctx,siteId,'storage',{workspaceId:input.workspaceId??previous?.workspaceId,enabled,config});
  return {...saved,settings:config};
 }
 // For the owner's overview: each site that has the service, with what it holds now.
 async overview(ctx){
  admin(ctx);
  const {services}=await this.services.list(ctx),held=await this.held(ctx);
  return new Map(services.filter(row=>row.service==='storage').map(row=>[row.siteId,{workspaceId:row.workspaceId,enabled:row.enabled,settings:{...DEFAULTS,...row.config},...(held.get(row.siteId)||{accounts:0,objects:0,bytes:0})}]));
 }
 async held(ctx){
  const rows=await q(this.db,`SELECT s."siteId",count(*) FILTER (WHERE s.objects>0)::integer AS accounts,COALESCE(sum(s.objects),0)::integer AS objects,COALESCE(sum(s.bytes),0)::bigint AS bytes
   FROM rssd_storage_accounts s JOIN rssd_site_access a ON a."siteId"=s."siteId" WHERE a."orgId"=$1 GROUP BY s."siteId"`,ctx.orgId);
  return new Map(rows.map(row=>[row.siteId,{accounts:row.accounts,objects:row.objects,bytes:Number(row.bytes)}]));
 }

 // Who calls: a client's sign-in. A site saved before a setting existed has that setting's default.
 async caller(siteId,headers){
  const c=await this.services.authorized(siteId,'storage',headers),who=await this.accounts.identify(c,headers,{});
  if(!who?.client)fail(...OVER);
  await this.accounts.seen(who);
  // `writable`: a write would be taken, which for an account that never had its trial starts one. `served`: it may
  // write as things are, with nothing started.
  const standing=await this.accounts.standing(c,who,'sync');
  return {c,config:{...DEFAULTS,...c.config},who,writable:Boolean(standing),served:standing==='member'||standing==='open'};
 }
 reads(c,who){return this.services.take(c,'storage:read:'+who.sessionId,120,MINUTE,RATE);}
 async state(db,siteId,accountId){return standing(await one(db,STATE,siteId,accountId))||{...START};}
 // A transaction that holds an account's standing, one after another for an account.
 alone(siteId,accountId,work){return this.services.inTurn('storage:'+siteId+':'+accountId,()=>this.store.transaction(work));}
 // The account's standing, held until the transaction ends. One writer at a time for an account on a site:
 // change numbers are then handed out in the order in which they become visible, and a reader's cursor never
 // passes a change it has not been given.
 // The account's own row is held with it, shared. An account that is being deleted holds that row for itself
 // (site-accounts.cjs): it is either gone already, and null is returned and nothing written for it, or it
 // waits for this transaction and then deletes what was written.
 async hold(db,siteId,accountId){
  if(!await one(db,'SELECT id FROM rssd_accounts WHERE id=$1 FOR SHARE',accountId))return null;
  await x(db,'INSERT INTO rssd_storage_accounts ("siteId","accountId") VALUES ($1,$2) ON CONFLICT DO NOTHING',siteId,accountId);
  return standing(await one(db,STATE+' FOR UPDATE',siteId,accountId));
 }
 // The same for a client's call, which may have waited for its turn: null as well when its sign-in has ended since.
 // A device that is removed is not to write, or to empty the storage, after the removal was answered.
 async holdFor(db,siteId,who){
  const state=await this.hold(db,siteId,who.id);
  return state&&await live(db,who.sessionId,this.services.now())?state:null;
 }
 // Notes since when an account may no longer write, or that it may again. An account that stores nothing has no such time.
 async lapse(siteId,accountId,writable){
  const row=await one(this.db,`UPDATE rssd_storage_accounts SET "lapsedAt"=CASE WHEN $3::boolean THEN NULL ELSE $4::timestamptz END
   WHERE "siteId"=$1 AND "accountId"=$2 AND ("lapsedAt" IS NOT NULL)=$3::boolean RETURNING "lapsedAt"`,siteId,accountId,writable,iso(this.services.now()));
  return row?{changed:true,lapsedAt:row.lapsedAt}:{changed:false};
 }

 async status(siteId,headers){
  const {c,config,who,writable,served}=await this.caller(siteId,headers);
  await this.reads(c,who);
  const state=await this.state(this.db,siteId,who.id),noted=await this.lapse(siteId,who.id,served);
  const lapsedAt=noted.changed?noted.lapsedAt:state.lapsedAt,stores=state.objects>0||state.tombstones>0;
  return {body:{epoch:state.epoch,cursor:cursor(state.rev),objects:state.objects,bytes:state.bytes,writable,
   deleteAt:!served&&lapsedAt&&stores?iso(new Date(lapsedAt).getTime()+config.keepLapsedDays*DAY):null,
   limits:{objects:config.maxObjects,bytes:config.maxBytes,objectBytes:config.maxObjectBytes}}};
 }

 // What changed after a cursor, oldest change first. An object changed several times since appears once, as it is now.
 async changes(siteId,headers,query={}){
  const {c,who}=await this.caller(siteId,headers);
  const from=place(query.after??'0'),limit=counted(query.limit,100),epoch=counted(query.epoch,null),collection=query.collection;
  if(!from||!whole(from.after,0)||!whole(limit,1,200)||epoch!==null&&!whole(epoch,1)||collection!==undefined&&(typeof collection!=='string'||!COLLECTION.test(collection)))fail(...INVALID);
  await this.reads(c,who);
  // The standing and the objects are read in one statement, so that they are of one moment: the storage may be
  // emptied, or a tombstone cleared away, between two of them, and the list would lack something without a word of it.
  // An answer of a bounded size: as many as fit, and always the first. The bytes of the others are not read.
  const rows=await q(this.db,`WITH held AS (${STATE}),
    page AS (SELECT * FROM rssd_storage_objects WHERE "siteId"=$1 AND "accountId"=$2 AND rev>$3 AND ($4::text IS NULL OR collection=$4) ORDER BY rev LIMIT ${limit+1}),
    counted AS (SELECT page.*,row_number() OVER (ORDER BY rev) AS nth,sum(size) OVER (ORDER BY rev) AS upto,(count(*) OVER ())::integer AS found FROM page)
   SELECT held.epoch,held.rev AS "accountRev",held."purgedRev",o.collection,o."objectId",o.version,o.rev,o.deleted,o.ciphertext,o."updatedAt",o.found
   FROM held LEFT JOIN counted o ON o.nth=1 OR o.nth<=${limit} AND o.upto<=${ANSWER_BYTES} ORDER BY o.rev`,siteId,who.id,from.after,collection??null);
  const state=rows.length?{epoch:rows[0].epoch,rev:Number(rows[0].accountRev),purgedRev:Number(rows[0].purgedRev)}:START;
  if(epoch!==null&&epoch!==state.epoch)fail('云端的数据已被清空',409,'storage_epoch_changed',{epoch:state.epoch});
  // A deletion behind the cursor may have been cleared away since: the client cannot learn of it from here on.
  const cleared=from.after?Math.max(from.after,from.cleared):state.purgedRev;
  if(cleared<state.purgedRev)fail('需要重新取回全部数据',410,'storage_cursor_expired',{epoch:state.epoch});
  const taken=rows.filter(row=>row.objectId!==null),more=taken.length>0&&taken.length<taken[0].found;
  return {body:{epoch:state.epoch,cursor:more?cursor(Number(taken.at(-1).rev),cleared):cursor(state.rev),more,changes:taken.map(row=>({collection:row.collection,id:row.objectId,...shown(row)}))}};
 }

 // Writes and deletions, taken in order, each on its own: one that is refused does not hold back the others.
 async write(siteId,headers,body){
  const {c,config,who}=await this.caller(siteId,headers);
  // Every call counts, whatever becomes of it.
  await this.services.take(c,'storage:write:'+who.id,config.writesPerMinute,MINUTE,RATE);
  const input=fields(body,['epoch','writes']);
  if(!whole(input.epoch,1)||!Array.isArray(input.writes)||!input.writes.length||input.writes.length>100)fail(...INVALID);
  if(!await this.accounts.entitled(c,who,'sync'))fail('设置同步是会员功能',403,'storage_membership_required');
  const at=iso(this.services.now()),own=['"siteId"=$1 AND "accountId"=$2 AND collection=$3 AND "objectId"=$4',siteId,who.id];
  const done=await this.alone(siteId,who.id,async db=>{
   const state=await this.holdFor(db,siteId,who);
   if(!state)return {over:true};
   if(input.epoch!==state.epoch)return {epoch:state.epoch};
   let {rev,objects,tombstones,bytes,purgedRev}=state,told=0;const results=[];
   for(const entry of input.writes){
    const named=entry&&typeof entry==='object'&&!Array.isArray(entry)&&typeof entry.collection==='string'&&COLLECTION.test(entry.collection)&&typeof entry.id==='string'&&OBJECT_ID.test(entry.id);
    const name=named?{collection:entry.collection,id:entry.id}:{},removal=named&&entry.deleted===true,size=named&&!removal?sizeOf(entry.ciphertext):0;
    // An entry either carries bytes or says `deleted: true`. `deleted: false` beside the bytes says nothing and is let through.
    if(!named||!whole(entry.base,0)||Object.keys(entry).some(key=>!['collection','id','base','deleted','ciphertext'].includes(key))||entry.deleted!==undefined&&typeof entry.deleted!=='boolean'
     ||removal&&entry.ciphertext!==undefined&&entry.ciphertext!==null||!removal&&size<1){results.push({...name,error:'storage_invalid'});continue;}
    const current=await one(db,'SELECT version,deleted,size,"updatedAt" FROM rssd_storage_objects WHERE '+own[0],...own.slice(1),entry.collection,entry.id);
    const version=current?Number(current.version):0,live=Boolean(current)&&!current.deleted;
    if(entry.base!==version){
     // The object as it is now comes with the refusal, as long as the answer stays of a bounded size.
     const conflict={...name,error:'storage_conflict'};results.push(conflict);
     if(!current)conflict.current={version:0,deleted:false,ciphertext:null,updatedAt:null};
     else if(told+current.size<=ANSWER_BYTES){
      told+=current.size;
      conflict.current=shown({...current,...(live?await one(db,'SELECT ciphertext FROM rssd_storage_objects WHERE '+own[0],...own.slice(1),entry.collection,entry.id):{})});
     }
     continue;
    }
    if(removal){
     // Deleting what is not there changes nothing.
     if(live){
      rev++;objects--;bytes-=current.size;tombstones++;
      await x(db,'UPDATE rssd_storage_objects SET version=$5,rev=$6,deleted=true,size=0,ciphertext=NULL,"updatedAt"=$7::timestamptz WHERE '+own[0],...own.slice(1),entry.collection,entry.id,version+1,rev,at);
     }
     results.push({...name,version:live?version+1:version});continue;
    }
    if(size>config.maxObjectBytes){results.push({...name,error:'storage_too_large'});continue;}
    // A limit that was lowered since does not stand in the way of a write that makes nothing larger.
    const nextObjects=objects+(live?0:1),nextBytes=bytes-(live?current.size:0)+size;
    if(nextObjects>config.maxObjects&&nextObjects>objects||nextBytes>config.maxBytes&&nextBytes>bytes){results.push({...name,error:'storage_full'});continue;}
    rev++;objects=nextObjects;bytes=nextBytes;if(current?.deleted)tombstones--;
    await x(db,`INSERT INTO rssd_storage_objects ("siteId","accountId",collection,"objectId",version,rev,deleted,size,ciphertext,"updatedAt") VALUES ($1,$2,$3,$4,$5,$6,false,$7,$8,$9::timestamptz)
     ON CONFLICT ("siteId","accountId",collection,"objectId") DO UPDATE SET version=EXCLUDED.version,rev=EXCLUDED.rev,deleted=false,size=EXCLUDED.size,ciphertext=EXCLUDED.ciphertext,"updatedAt"=EXCLUDED."updatedAt"`,
     siteId,who.id,entry.collection,entry.id,version+1,rev,size,entry.ciphertext,at);
    results.push({...name,version:version+1});
   }
   // An account keeps at most as many tombstones as it may keep objects: beyond that the oldest go early.
   if(tombstones>config.maxObjects){
    const gone=await q(db,`DELETE FROM rssd_storage_objects WHERE "siteId"=$1 AND "accountId"=$2 AND deleted AND rev IN (SELECT rev FROM rssd_storage_objects WHERE "siteId"=$1 AND "accountId"=$2 AND deleted ORDER BY rev LIMIT ${tombstones-config.maxObjects}) RETURNING rev`,siteId,who.id);
    tombstones-=gone.length;purgedRev=Math.max(purgedRev,...gone.map(row=>Number(row.rev)));
   }
   const moved=rev!==state.rev;
   // An account that writes is a member: whatever time was running against it stops.
   await x(db,`UPDATE rssd_storage_accounts SET rev=$3,objects=$4,tombstones=$5,bytes=$6,"purgedRev"=$7,"lapsedAt"=NULL,"updatedAt"=CASE WHEN $8::boolean THEN $9::timestamptz ELSE "updatedAt" END WHERE "siteId"=$1 AND "accountId"=$2`,
    siteId,who.id,rev,objects,tombstones,bytes,purgedRev,moved,at);
   return {results,epoch:state.epoch,moved};
  });
  if(done.over)fail(...OVER);
  if(!done.results)fail('云端的数据已被清空',409,'storage_epoch_changed',{epoch:done.epoch});
  if(done.moved)this.changed(who.id);
  return {body:{epoch:done.epoch,results:done.results}};
 }

 // Empties an account's storage on a site: objects and tombstones go, the epoch moves on, and every cursor
 // handed out before stops working. The caller's transaction holds the account's standing.
 async empty(db,siteId,accountId,at){
  await x(db,'DELETE FROM rssd_storage_objects WHERE "siteId"=$1 AND "accountId"=$2',siteId,accountId);
  return standing(await one(db,`UPDATE rssd_storage_accounts SET epoch=epoch+1,rev=rev+1,"purgedRev"=rev+1,objects=0,tombstones=0,bytes=0,"lapsedAt"=NULL,"updatedAt"=$3::timestamptz
   WHERE "siteId"=$1 AND "accountId"=$2 RETURNING epoch,rev,"purgedRev",objects,tombstones,bytes,"lapsedAt"`,siteId,accountId,at));
 }
 // The user empties it: every device is gone and the key with them, or the server is to hold nothing.
 async reset(siteId,headers,body){
  const {c,who}=await this.caller(siteId,headers);
  await this.services.take(c,'storage:reset:'+who.id,5,HOUR,RATE);
  const input=fields(body,['epoch']);
  if(!whole(input.epoch,1))fail(...INVALID);
  const at=iso(this.services.now());
  const done=await this.alone(siteId,who.id,async db=>{
   const state=await this.holdFor(db,siteId,who);
   if(!state)return {over:true};
   // The epoch the client knows: two devices do not empty it one after the other by mistake.
   if(input.epoch!==state.epoch)return {epoch:state.epoch};
   return {was:state,now:await this.empty(db,siteId,who.id,at)};
  });
  if(done.over)fail(...OVER);
  if(!done.now)fail('云端的数据已被清空',409,'storage_epoch_changed',{epoch:done.epoch});
  await this.audit(c.orgId,'account:'+who.id,'storage.reset',{accountId:who.id,siteId,clientId:who.clientId,objects:done.was.objects,bytes:done.was.bytes});
  this.changed(who.id);
  return {body:{epoch:done.now.epoch,cursor:cursor(done.now.rev)}};
 }

 // Tombstones past their 90 days, and what former members stored past the site's `keepLapsedDays`; at most once
 // an hour. The backend's timer calls here.
 async sweep(){
  const now=this.services.now();if(this.sweptAt&&now-this.sweptAt<HOUR)return;this.sweptAt=now;
  const at=iso(now),old=iso(now-TOMBSTONE_DAYS*DAY),plans=JSON.stringify(this.plans()),failed=[];
  // An account whose clearing fails does not keep the others from theirs. Its own is tried again in an hour.
  const each=async(rows,work)=>{for(const row of rows)try{await work(row);}catch(error){failed.push(error);}};
  // Account by account, and the standing before the objects, as a write takes them: neither then holds what the other waits for.
  await each(await q(this.db,'SELECT DISTINCT "siteId","accountId" FROM rssd_storage_objects WHERE deleted AND "updatedAt"<$1::timestamptz',old),({siteId,accountId})=>this.alone(siteId,accountId,async db=>{
   if(!await this.hold(db,siteId,accountId))return;
   // A cursor older than a tombstone that is gone may have missed its deletion: `purgedRev` remembers how far that reaches.
   await x(db,`WITH gone AS (DELETE FROM rssd_storage_objects WHERE "siteId"=$1 AND "accountId"=$2 AND deleted AND "updatedAt"<$3::timestamptz RETURNING rev)
    UPDATE rssd_storage_accounts SET "purgedRev"=GREATEST("purgedRev",(SELECT max(rev) FROM gone)),tombstones=tombstones-(SELECT count(*) FROM gone)::integer WHERE "siteId"=$1 AND "accountId"=$2`,siteId,accountId,old);
  }));
  // Since when an account that stores something has no membership that entitles to `sync`, or that it has one again.
  await x(this.db,`UPDATE rssd_storage_accounts s SET "lapsedAt"=CASE WHEN m.member THEN NULL ELSE $1::timestamptz END
   FROM (SELECT a."siteId",a."accountId",${member('a."siteId"','a."accountId"')} AS member FROM rssd_storage_accounts a) m
   WHERE m."siteId"=s."siteId" AND m."accountId"=s."accountId" AND (s."lapsedAt" IS NOT NULL)=m.member`,at,plans);
  const due=await q(this.db,`SELECT s."siteId",s."accountId",a."orgId" FROM rssd_storage_accounts s JOIN rssd_site_access a ON a."siteId"=s."siteId" LEFT JOIN rssd_site_services v ON v."siteId"=s."siteId" AND v.service='storage'
   WHERE s."lapsedAt" IS NOT NULL AND (s.objects>0 OR s.tombstones>0) AND s."lapsedAt"<=$1::timestamptz-make_interval(days=>COALESCE((v.config->>'keepLapsedDays')::integer,$2::integer))`,at,DEFAULTS.keepLapsedDays);
  await each(due,async row=>{
   const was=await this.alone(row.siteId,row.accountId,async db=>{
    const state=await this.hold(db,row.siteId,row.accountId);
    // A membership granted, or a write, since the list was made leaves it alone. So does an account that is gone.
    if(!state?.lapsedAt||(await one(db,`SELECT ${member('$3','$4')} AS member`,at,plans,row.siteId,row.accountId)).member)return null;
    await this.empty(db,row.siteId,row.accountId,at);return state;
   });
   if(!was)return;
   await this.audit(row.orgId,'timer','storage.lapsed',{accountId:row.accountId,siteId:row.siteId,objects:was.objects,bytes:was.bytes});
   this.changed(row.accountId);
  });
  if(failed.length)throw failed[0];
 }
}
module.exports={SiteStorage,settings,DEFAULTS,TOMBSTONE_DAYS};
