'use strict';
// The device relay: one account's devices pass sealed envelopes to each other through the Center. An envelope
// is bytes that the sending device sealed for the receiving one. The Center keeps it until that device fetches
// and acknowledges it, seven days at most, and never reads it: it is told only who it is for, its number and
// how long it is worth delivering. Sender and receiver are devices of the same account on the same site
// (site-devices.cjs), and sending needs a membership that entitles to `relay`.
// Nothing of an envelope is logged or audited. Contract: SITE-SERVICES.md, The device relay.
const p=require('./protocol.cjs'),{admin}=require('./store.cjs'),{sizeOf,live,DEVICE_ID}=require('./site-devices.cjs');

const MINUTE=60000,DAY=86400000,ANSWER_BYTES=1048576;
// How often one sign-in may call each of the three routes.
const CALLS_PER_MINUTE=120;
const DEFAULTS={maxEnvelopeBytes:98304,inboxEnvelopes:200,inboxBytes:8388608,keepDays:7,sendsPerMinute:60,sendsPerDay:2000};
const LIMITS={maxEnvelopeBytes:[1024,262144],inboxEnvelopes:[1,5000],inboxBytes:[1024,268435456],keepDays:[1,7],sendsPerMinute:[1,600],sendsPerDay:[1,100000]};
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
const fail=(message,status,code)=>p.fail(message,status,code);
// What `inbox` gives an envelope and `ack` and `after` take back: its number, as a string.
const RECEIPT=/^[1-9][0-9]{0,17}$/;
const INVALID=['请求格式不正确',400,'relay_invalid_request'],OVER=['登录已过期',401,'account_token_invalid'],RATE={message:'操作过于频繁，请稍后再试',code:'relay_rate_limited'};
const iso=value=>new Date(value).toISOString();

function settings(input,previous={}){
 p.object(input,'relay settings');
 if(Object.keys(input).some(key=>!(key in DEFAULTS)))fail('Unknown relay setting',400,'invalid_request');
 const value={...DEFAULTS,...previous,...input};
 for(const [key,[min,max]] of Object.entries(LIMITS))p.integer(value[key],key,min,max);
 if(value.inboxBytes<value.maxEnvelopeBytes)fail('A device\'s inbox cannot hold less than one envelope',400,'invalid_request');
 return Object.fromEntries(Object.keys(DEFAULTS).map(key=>[key,value[key]]));
}
function fields(body,names){
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!names.includes(key)))fail(...INVALID);
 return body;
}
// An ISO 8601 time with its zone, as milliseconds; NaN for anything else.
const instant=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)?Date.parse(value):NaN;

class SiteRelay{
 // `accounts` and `devices` are the site's account service and its devices. `arrived(accountId)` is told when
 // an envelope was stored for one of the account's devices, so that its open stream hears of it (site-events.cjs).
 constructor(store,services,{accounts,devices,arrived=()=>{}}={}){this.store=store;this.db=store.db;this.services=services;this.accounts=accounts;this.devices=devices;this.arrived=arrived;}

 // Owner settings.
 async save(ctx,siteId,input){
  admin(ctx);p.object(input,'relay service');
  const previous=await this.services.row(ctx,siteId,'relay'),config=settings(input.settings??{},previous?.config),enabled=input.enabled??previous?.enabled??false;
  // Envelopes pass between the devices of an account: without accounts there is nobody to pass them.
  if(enabled&&!(await this.services.row(ctx,siteId,'account'))?.enabled)fail('Switch the site\'s account service on first',409,'site_account_required');
  const saved=await this.services.save(ctx,siteId,'relay',{workspaceId:input.workspaceId??previous?.workspaceId,enabled,config});
  return {...saved,settings:config};
 }
 // For the owner's overview: each site that has the service, with what waits there now.
 async overview(ctx){
  admin(ctx);
  const {services}=await this.services.list(ctx),held=await this.held(ctx);
  return new Map(services.filter(row=>row.service==='relay').map(row=>[row.siteId,{workspaceId:row.workspaceId,enabled:row.enabled,settings:{...DEFAULTS,...row.config},...(held.get(row.siteId)||{waiting:0,bytes:0})}]));
 }
 async held(ctx){
  const rows=await q(this.db,`SELECT e."siteId",count(*)::integer AS waiting,COALESCE(sum(e.size),0)::bigint AS bytes FROM rssd_relay_envelopes e JOIN rssd_site_access a ON a."siteId"=e."siteId"
   WHERE a."orgId"=$1 AND e.expires>$2 GROUP BY e."siteId"`,ctx.orgId,this.services.now());
  return new Map(rows.map(row=>[row.siteId,{waiting:row.waiting,bytes:Number(row.bytes)}]));
 }

 // Who calls: a client's sign-in that has registered its device. A site saved before a setting existed has that setting's default.
 async caller(siteId,headers){
  const c=await this.services.authorized(siteId,'relay',headers),who=await this.accounts.identify(c,headers,{});
  if(!who?.client)fail(...OVER);
  await this.accounts.seen(who);
  const deviceId=await this.devices.of(siteId,who.sessionId);
  if(!deviceId)fail('请先登记这台设备',409,'relay_device_required');
  return {c,config:{...DEFAULTS,...c.config},who,deviceId};
 }

 // Stores an envelope for another device of the same account. The sender is the device of the calling sign-in.
 async send(siteId,headers,body){
  const {c,config,who,deviceId}=await this.caller(siteId,headers);
  // Every call counts here, whatever becomes of it. The two counts further down are of envelopes that were stored.
  await this.services.take(c,'relay:send:'+who.sessionId,CALLS_PER_MINUTE,MINUTE,RATE);
  const input=fields(body,['to','id','expiresAt','ciphertext']);
  // A member may send, and so may whoever the site lets in without a membership or on a trial (site-accounts.cjs, `entitled`).
  if(!await this.accounts.entitled(c,who,'relay'))fail('设备间传递是会员功能',403,'relay_membership_required');
  if(typeof input.to!=='string'||!DEVICE_ID.test(input.to)||typeof input.id!=='string'||!/^[-_A-Za-z0-9]{16,64}$/.test(input.id))fail(...INVALID);
  const size=sizeOf(input.ciphertext),now=this.services.now(),longest=now+config.keepDays*DAY;
  if(size<1)fail(...INVALID);
  if(size>config.maxEnvelopeBytes)fail('内容过长',413,'relay_too_large');
  let expires=longest;
  if(input.expiresAt!==undefined){
   const asked=instant(input.expiresAt);
   if(!(asked>now))fail(...INVALID);
   expires=Math.min(asked,longest);
  }
  // Only an envelope that was stored counts: what is refused below, and a repeat, are given back.
  const counted=[['relay:minute:'+who.id,config.sendsPerMinute,MINUTE],['relay:day:'+c.day+':'+who.id,config.sendsPerDay,2*DAY]],taken=[];
  const release=()=>Promise.all(taken.splice(0).map(key=>this.services.giveBack(c,key)));
  let done;
  try{
   for(const [key,max,windowMs] of counted){await this.services.take(c,key,max,windowMs,RATE);taken.push(key);}
   done=await this.services.inTurn('relay:'+siteId+':'+who.id,()=>this.store.transaction(async db=>{
    // It may have waited for its turn, and the sending device been removed meanwhile. A removal holds the account's row
    // for itself: with the row held here, shared, it comes wholly before this look at the sign-in or after the envelope.
    if(!await one(db,'SELECT id FROM rssd_accounts WHERE id=$1 FOR SHARE',who.id)||!await live(db,who.sessionId,now))return {refused:OVER};
    // The receiving device's row is held while its inbox is counted: two envelopes cannot both take the last place,
    // and a device that is being removed is either still there for this envelope to go with it, or already gone.
    // It is held before the envelope gets its receipt and until the envelope is there to be seen. So the receipts of
    // one device's envelopes follow the order in which they appear, and none turns up behind an `after` (inbox) that
    // has passed it. Keep the lock ahead of the INSERT.
    // Its sign-in may be over and the row still there, until the timer comes by or its client has finished signing out.
    const to=await one(db,'SELECT "sessionId" FROM rssd_account_devices WHERE "siteId"=$1 AND "accountId"=$2 AND "deviceId"=$3 FOR UPDATE',siteId,who.id,input.to);
    if(!to||!await live(db,to.sessionId,now))return {refused:['没有这台设备',404,'relay_recipient_unknown']};
    const same=['"siteId"=$1 AND "accountId"=$2 AND "fromDeviceId"=$3 AND "messageId"=$4',siteId,who.id,deviceId,input.id];
    // One that waited past its time is not a repeat's first: it makes way.
    await x(db,'DELETE FROM rssd_relay_envelopes WHERE '+same[0]+' AND expires<=$5',...same.slice(1),now);
    const first=await one(db,'SELECT expires FROM rssd_relay_envelopes WHERE '+same[0],...same.slice(1));
    if(first)return {stored:false,expires:Number(first.expires)};
    const inbox=await one(db,'SELECT count(*)::integer AS n,COALESCE(sum(size),0)::bigint AS bytes FROM rssd_relay_envelopes WHERE "siteId"=$1 AND "accountId"=$2 AND "toDeviceId"=$3 AND expires>$4',siteId,who.id,input.to,now);
    if(inbox.n>=config.inboxEnvelopes||Number(inbox.bytes)+size>config.inboxBytes)return {refused:['对方设备还有太多没有取走的内容',409,'relay_inbox_full']};
    // Two sends of one number at the same moment, to two devices: one is stored, the other is the repeat.
    const made=await x(db,`INSERT INTO rssd_relay_envelopes ("siteId","accountId","fromDeviceId","toDeviceId","messageId",size,ciphertext,expires,"createdAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz) ON CONFLICT ("siteId","accountId","fromDeviceId","messageId") DO NOTHING`,siteId,who.id,deviceId,input.to,input.id,size,input.ciphertext,expires,iso(now));
    return made?{stored:true,expires}:{stored:false,expires};
   }));
  }catch(error){await release();throw error;}
  if(done.refused){await release();fail(...done.refused);}
  if(done.stored)this.arrived(who.id);else await release();
  return {body:{id:input.id,stored:done.stored,expiresAt:iso(done.expires)}};
 }

 // The envelopes waiting for the calling device, oldest first. They stay until acknowledged. With `after`, a
 // receipt it was given before, those behind it: a device may leave some where they are and still reach the rest.
 async inbox(siteId,headers,query){
  const {c,who,deviceId}=await this.caller(siteId,headers);
  const asked=query?.limit===undefined?20:Number(query.limit);
  if(!Number.isInteger(asked)||asked<1||asked>50||query?.after!==undefined&&(typeof query.after!=='string'||!RECEIPT.test(query.after)))fail(...INVALID);
  await this.services.take(c,'relay:inbox:'+who.sessionId,CALLS_PER_MINUTE,MINUTE,RATE);
  // An answer of a bounded size: as many as fit, and always the first. The bytes of the others are not read.
  const rows=await q(this.db,`WITH page AS (SELECT * FROM rssd_relay_envelopes WHERE "siteId"=$1 AND "accountId"=$2 AND "toDeviceId"=$3 AND expires>$4 AND seq>$5::bigint ORDER BY seq LIMIT ${asked+1}),
    counted AS (SELECT page.*,row_number() OVER (ORDER BY seq) AS nth,sum(size) OVER (ORDER BY seq) AS upto,(count(*) OVER ())::integer AS found FROM page)
   SELECT seq::text AS receipt,"messageId","fromDeviceId","createdAt",expires,ciphertext,found FROM counted WHERE nth=1 OR nth<=${asked} AND upto<=${ANSWER_BYTES} ORDER BY seq`,
   siteId,who.id,deviceId,this.services.now(),query?.after??'0');
  const envelopes=rows.map(row=>({receipt:row.receipt,id:row.messageId,from:row.fromDeviceId,sentAt:iso(row.createdAt),expiresAt:iso(Number(row.expires)),ciphertext:row.ciphertext}));
  return {body:{envelopes,more:rows.length>0&&rows.length<rows[0].found}};
 }

 // The device has what it fetched: those envelopes are deleted at once. A receipt that is not its own is passed over.
 async ack(siteId,headers,body){
  const {c,who,deviceId}=await this.caller(siteId,headers),receipts=fields(body,['receipts']).receipts;
  if(!Array.isArray(receipts)||!receipts.length||receipts.length>200||receipts.some(receipt=>typeof receipt!=='string'||!RECEIPT.test(receipt)))fail(...INVALID);
  await this.services.take(c,'relay:ack:'+who.sessionId,CALLS_PER_MINUTE,MINUTE,RATE);
  const deleted=await x(this.db,`DELETE FROM rssd_relay_envelopes WHERE "siteId"=$1 AND "accountId"=$2 AND "toDeviceId"=$3 AND seq IN (SELECT value::bigint FROM jsonb_array_elements_text($4::jsonb))`,siteId,who.id,deviceId,JSON.stringify(receipts));
  return {body:{deleted:Number(deleted)}};
 }

 // Envelopes nobody fetched in time, and any left without a device to fetch them. The backend's timer calls here each minute.
 async sweep(){
  await x(this.db,'DELETE FROM rssd_relay_envelopes WHERE expires<=$1',this.services.now());
  await x(this.db,`DELETE FROM rssd_relay_envelopes e WHERE NOT EXISTS (SELECT 1 FROM rssd_account_devices d WHERE d."siteId"=e."siteId" AND d."accountId"=e."accountId" AND d."deviceId"=e."toDeviceId")`);
 }
}
module.exports={SiteRelay,settings,DEFAULTS};
