'use strict';
// The notification stream: a signed-in client holds it open to learn that something waits for it: an
// envelope at the device relay, a change in storage, a change among the account's devices. It carries no
// content. Whatever it announces is fetched with that thing's own routes, and a client that was not
// listening misses nothing: at every connection it is told where things stand.
// A stream belongs to a client's sign-in and ends with it. One sign-in holds one stream.
// What is sent is worked out by comparing where things stand with what the stream was last told. That
// comparison runs for every open stream at each heartbeat, and for one account at once when something of
// it changed here (poke): a notice that was lost, or a change made by another process, is made up for at
// the next heartbeat. Contract: SITE-SERVICES.md, Notifications.
const p=require('./protocol.cjs');

const MINUTE=60000,HEARTBEAT_MS=25000,BACKLOG=200;
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const fail=(message,status,code)=>p.fail(message,status,code);
const LISTED='(SELECT jsonb_array_elements_text($1::jsonb))';
// Where an account's storage stands, as a client is told it: a cursor is a string (site-storage.cjs).
const stands=({epoch,cursor})=>({epoch,cursor:String(cursor)});

// One open stream: what is to be written to it, in order. The controller writes it out as fast as the client
// takes it, and sets `cut` to what closes the connection under a client that takes nothing.
class Stream{
 constructor(meta){Object.assign(this,meta);this.queue=[];this.wake=null;this.open=true;this.told=null;}
 push(event,data){
  if(!this.open)return;
  this.queue.push(Buffer.from('event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n'));
  // A client that reads nothing is not kept: it connects again when it is back.
  if(this.queue.length>BACKLOG){this.open=false;if(this.cut)this.cut();}
  if(this.wake)this.wake();
 }
 close(){this.open=false;if(this.wake)this.wake();}
 async *[Symbol.asyncIterator](){
  for(;;){
   while(this.queue.length)yield this.queue.shift();
   if(!this.open)return;
   await new Promise(resolve=>{this.wake=resolve;});this.wake=null;
  }
 }
}

class SiteEvents{
 // `accounts` is the site's account service. The streams open on the whole Center are counted here, apart from
 // the AI relay's answers in progress. `timer: false` leaves the heartbeat to whoever calls tick().
 constructor(store,services,accounts,{heartbeatMs=HEARTBEAT_MS,maxStreams=Number(process.env.RSSD_EVENTS_MAX_STREAMS)||300,timer=true}={}){
  this.store=store;this.db=store.db;this.services=services;this.accounts=accounts;this.heartbeatMs=heartbeatMs;this.maxStreams=maxStreams;this.timed=timer;
  this.streams=new Map();this.beat=null;
 }

 // Opens the stream of the calling sign-in. Returns {status, contentType, stream}: the caller writes the stream
 // out and aborts `signal` when the client goes away.
 async open(siteId,headers,{signal}={}){
  const c=await this.accounts.context(siteId,headers),account=await this.accounts.bearer(c,c.config.pool,headers);
  if(!account)fail('登录已过期',401,'account_token_invalid');
  await this.accounts.limit(c,'account:events:'+account.sessionId,20,MINUTE);
  await this.accounts.seen(account);
  // From here to the stream's place in the list nothing waits, so two calls of one sign-in cannot both stay.
  const earlier=this.streams.get(account.sessionId);
  if(!earlier&&this.streams.size>=this.maxStreams)fail('现在连接的设备较多，请稍后再试',503,'account_events_busy');
  if(earlier)this.end(earlier,'replaced');
  const stream=new Stream({siteId,accountId:account.id,sessionId:account.sessionId});
  this.streams.set(account.sessionId,stream);
  const gone=()=>this.drop(stream);
  if(signal){if(signal.aborted)gone();else signal.addEventListener('abort',gone,{once:true});}
  try{this.tell(stream,await this.survey([stream]));}catch(error){this.drop(stream);throw error;}
  if(this.timed&&!this.beat&&this.streams.size){
   // One heartbeat at a time: where the database takes longer than the interval, they do not pile up.
   let busy=false;
   this.beat=setInterval(()=>{if(busy)return;busy=true;this.tick().catch(()=>{}).finally(()=>{busy=false;});},this.heartbeatMs);
   if(this.beat.unref)this.beat.unref();
  }
  return {status:200,contentType:'text/event-stream; charset=utf-8',stream};
 }
 drop(stream){
  stream.close();
  if(this.streams.get(stream.sessionId)===stream)this.streams.delete(stream.sessionId);
  if(!this.streams.size&&this.beat){clearInterval(this.beat);this.beat=null;}
 }
 end(stream,reason){stream.push('end',{reason});this.drop(stream);}

 // Where things stand for these streams: which sign-ins are still good and which device each has, what the
 // site offers, the newest envelope waiting for each device, where each account's storage is, and a mark that
 // changes whenever the account's devices or their records do.
 async survey(streams){
  const now=this.services.now(),list=pick=>JSON.stringify([...new Set(streams.map(pick))]);
  const sessions=list(stream=>stream.sessionId),accounts=list(stream=>stream.accountId),sites=list(stream=>stream.siteId);
  const [live,offered,waiting,stored,devices]=await Promise.all([
   q(this.db,`SELECT s.id,s."revokedAt" IS NULL AND s.expires>$2 AND a.status='active' AS good,s."endReason" AS reason,d."deviceId",COALESCE(v.enabled,false) AS offered
    FROM rssd_account_sessions s JOIN rssd_accounts a ON a.id=s."accountId"
    LEFT JOIN rssd_site_services v ON v."siteId"=s."siteId" AND v.service='account' LEFT JOIN rssd_account_devices d ON d."sessionId"=s.id
    WHERE s.id IN ${LISTED} AND s.kind='client'`,sessions,now),
   q(this.db,`SELECT "siteId",service FROM rssd_site_services WHERE "siteId" IN ${LISTED} AND enabled AND service IN ('relay','storage')`,sites),
   q(this.db,`SELECT "siteId","accountId","toDeviceId",max(seq) AS seq FROM rssd_relay_envelopes WHERE "accountId" IN ${LISTED} AND expires>$2 GROUP BY "siteId","accountId","toDeviceId"`,accounts,now),
   q(this.db,`SELECT "siteId","accountId",epoch,rev FROM rssd_storage_accounts WHERE "accountId" IN ${LISTED}`,accounts),
   q(this.db,`SELECT d."siteId",d."accountId",md5(string_agg(d."deviceId"||':'||d.seq::text,',' ORDER BY d."deviceId")) AS mark FROM rssd_account_devices d JOIN rssd_account_sessions s ON s.id=d."sessionId" AND s."revokedAt" IS NULL AND s.expires>$2
    WHERE d."accountId" IN ${LISTED} GROUP BY d."siteId",d."accountId"`,accounts,now)]);
  const at=(...parts)=>parts.join('\n');
  return {live:new Map(live.map(row=>[row.id,{good:row.good,reason:row.reason,deviceId:row.deviceId||null,offered:row.offered}])),offered:new Set(offered.map(row=>at(row.siteId,row.service))),
   waiting:new Map(waiting.map(row=>[at(row.siteId,row.accountId,row.toDeviceId),Number(row.seq)])),
   stored:new Map(stored.map(row=>[at(row.siteId,row.accountId),{epoch:row.epoch,cursor:Number(row.rev)}])),
   devices:new Map(devices.map(row=>[at(row.siteId,row.accountId),row.mark])),at};
 }
 // Tells a stream what is new since it was last told, or, the first time, where things stand.
 tell(stream,survey){
  if(!stream.open){this.drop(stream);return;}
  const standing=survey.live.get(stream.sessionId);
  // A device that was removed is told so. Any other end, and a sign-in that is not there any more, is just that.
  if(!standing?.good){this.end(stream,standing?.reason==='device_removed'?'device_removed':'signed_out');return;}
  // The site's accounts are switched off: the sign-in is as it was, and has nothing to listen to until they are on again.
  if(!standing.offered){this.end(stream,'unavailable');return;}
  const deviceId=standing.deviceId,key=survey.at(stream.siteId,stream.accountId);
  const relays=survey.offered.has(survey.at(stream.siteId,'relay'))&&Boolean(deviceId),stores=survey.offered.has(survey.at(stream.siteId,'storage'));
  const now={relay:relays?survey.waiting.get(survey.at(stream.siteId,stream.accountId,deviceId))||0:0,storage:stores?survey.stored.get(key)||{epoch:1,cursor:0}:null,devices:survey.devices.get(key)||''};
  const was=stream.told;
  if(!was){
   stream.push('ready',{relay:relays?{waiting:now.relay>0}:null,storage:now.storage&&stands(now.storage),heartbeat:Math.round(this.heartbeatMs/1000)});
   stream.told=now;return;
  }
  // An envelope is numbered above every one before it: a higher number is one the device has not been told of.
  if(now.relay>was.relay)stream.push('relay',{waiting:true});
  // Storage only moves forward. Two looks can finish out of order, and the older one must not take the stream back.
  const ahead=now.storage&&(!was.storage||now.storage.epoch>was.storage.epoch||now.storage.epoch===was.storage.epoch&&now.storage.cursor>was.storage.cursor);
  if(ahead)stream.push('storage',stands(now.storage));
  if(now.devices!==was.devices)stream.push('devices',{});
  stream.told={relay:Math.max(now.relay,was.relay),storage:ahead||!now.storage?now.storage:was.storage,devices:now.devices};
 }
 // The heartbeat: every open stream is compared with where things stand, and hears that the connection is alive.
 async tick(){
  const streams=[...this.streams.values()];if(!streams.length)return;
  const survey=await this.survey(streams);
  for(const stream of streams){this.tell(stream,survey);if(stream.open)stream.push('ping',{});}
  // A sign-in that holds its stream is in use: what the account's other devices are shown as its "last seen" follows.
  const held=streams.filter(stream=>stream.open).map(stream=>stream.sessionId),now=this.services.now();
  // It waits for none of them: a row that is in another's hands is passed over, and is noted at the next heartbeat.
  if(held.length)await x(this.db,`UPDATE rssd_account_sessions SET "lastSeenAt"=$2::timestamptz WHERE id IN
    (SELECT id FROM rssd_account_sessions WHERE id IN ${LISTED} AND "revokedAt" IS NULL AND "lastSeenAt"<$3::timestamptz FOR UPDATE SKIP LOCKED)`,
   JSON.stringify(held),new Date(now).toISOString(),new Date(now-5*MINUTE).toISOString());
 }
 // Something of this account changed here: its streams are looked at now instead of at the next heartbeat.
 // It never fails the request that caused it.
 poke(accountId){
  const streams=[...this.streams.values()].filter(stream=>stream.accountId===accountId);
  if(!streams.length)return Promise.resolve();
  return this.survey(streams).then(survey=>{for(const stream of streams)this.tell(stream,survey);}).catch(()=>{});
 }
 // The backend stops: every stream is closed, and its client connects again to the next one.
 close(){for(const stream of [...this.streams.values()])this.drop(stream);}
}
module.exports={SiteEvents,Stream,HEARTBEAT_MS};
