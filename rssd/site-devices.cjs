'use strict';
// The devices an account's clients run on. A client's sign-in registers the signed record of the device it
// runs on: one sign-in, one device, for as long as the sign-in lasts. The Center checks a record, keeps it and
// hands it to the account's other devices on the site, for showing and for delivery (site-relay.cjs). It
// vouches for nothing in it: devices trust each other by what they have checked between themselves.
// The record is the client's own format. The only one is the input method's device record v1
// (docs/protocols/identity.md in scholay-xsime/xsime), whose checks are repeated here.
// Contract: SITE-SERVICES.md, Devices.
const {createHash,createPublicKey,verify}=require('node:crypto'),{isIPv6}=require('node:net');
const p=require('./protocol.cjs');

const HOUR=3600000;
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
// `detail` is told to the caller beside the code and the message.
const fail=(message,status,code,detail)=>{throw Object.assign(new p.ProtocolError(message,status,code),detail?{detail}:{});};
const iso=value=>value===null||value===undefined?null:new Date(value).toISOString();

const PLATFORMS=['macos','ios','android','windows','linux'];
const SIGNED=Buffer.from('xsime-device-record-v1\0'),MAX_SEQ=(1n<<63n)-1n,SIGNATURE=64,FIXED=73;
// An Ed25519 public key as node:crypto takes it: the fixed SubjectPublicKeyInfo header, then the 32 bytes.
const SPKI=Buffer.from('302a300506032b6570032100','hex');
const BASE32='abcdefghijklmnopqrstuvwxyz234567';
function base32(bytes){
 let bits=0,value=0,out='';
 for(const byte of bytes){value=(value<<8)|byte;bits+=8;while(bits>=5){bits-=5;out+=BASE32[(value>>>bits)&31];}value&=(1<<bits)-1;}
 return bits?out+BASE32[(value<<(5-bits))&31]:out;
}
// A device is named by its signing key: the first 16 bytes of the key's SHA-256, base32, lowercase, no padding.
const deviceIdOf=signPub=>base32(createHash('sha256').update(signPub).digest().subarray(0,16));
const DEVICE_ID=/^[a-z2-7]{26}$/;
// Bytes written as base64url without padding, or null for anything else.
function unpadded(value,maxChars){
 if(typeof value!=='string'||!value||value.length>maxChars||!/^[A-Za-z0-9_-]+$/.test(value)||value.length%4===1)return null;
 return Buffer.from(value,'base64url');
}
// How many bytes such a string holds, without decoding it; -1 when it is not one.
const sizeOf=value=>typeof value==='string'&&value&&/^[A-Za-z0-9_-]+$/.test(value)&&value.length%4!==1?Math.floor(value.length*3/4):-1;
// A relay address as the Center takes it: `https://` or `wss://`, a host name or an IP address, a port if any,
// then a path and a query made of URL characters. No user name and no fragment. This is narrower than what
// any one URL parser accepts, and no parser is asked: an address registered here reads the same to every client.
const HOST_NAME=/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
const PATH_AND_QUERY=/^(?:\/(?:[A-Za-z0-9._~!$&'()*+,;=:@\/-]|%[0-9A-Fa-f]{2})*)?(?:\?(?:[A-Za-z0-9._~!$&'()*+,;=:@\/?-]|%[0-9A-Fa-f]{2})*)?$/;
function relayAddress(text){
 if(!text)return true;
 const parts=/^(?:https|wss):\/\/([^\/?#]*)([^]*)$/.exec(text);
 if(!parts||!PATH_AND_QUERY.test(parts[2]))return false;
 const port=/:([0-9]{1,5})$/.exec(parts[1]),host=port?parts[1].slice(0,port.index):parts[1];
 if(port&&!(Number(port[1])>=1&&Number(port[1])<=65535))return false;
 return host.startsWith('[')?/^\[[0-9A-Fa-f:.]+\]$/.test(host)&&isIPv6(host.slice(1,-1)):host.length<=253&&HOST_NAME.test(host);
}
const BAD=['设备记录不正确',400,'account_device_invalid'];
// Reads and checks a signed device record. Returns what the Center keeps of it.
function record(value){
 // The longest record: the fixed part, three length prefixes, 7 + 128 + 512 bytes of text, the signature.
 const bytes=unpadded(value,1100);
 if(!bytes||bytes.length<FIXED+6+SIGNATURE||bytes[0]!==1)fail(...BAD);
 const encoding=bytes.subarray(0,bytes.length-SIGNATURE),signature=bytes.subarray(bytes.length-SIGNATURE);
 const signPub=encoding.subarray(1,33),seq=encoding.readBigUInt64BE(65),texts=[];
 let at=FIXED;
 for(let index=0;index<3;index++){
  if(encoding.length<at+2)fail(...BAD);
  const size=encoding.readUInt16BE(at);at+=2;
  if(encoding.length<at+size)fail(...BAD);
  texts.push(encoding.subarray(at,at+size));at+=size;
 }
 if(at!==encoding.length||seq>MAX_SEQ)fail(...BAD);
 let platform,name,inboxRelay;
 try{[platform,name,inboxRelay]=texts.map(text=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(text));}catch{fail(...BAD);}
 if(!PLATFORMS.includes(platform)||!texts[1].length||texts[1].length>128||/[\u0000-\u001f\u007f-\u009f]/.test(name)||texts[2].length>512||!relayAddress(inboxRelay))fail(...BAD);
 let good=false;
 try{good=verify(null,Buffer.concat([SIGNED,encoding]),createPublicKey({key:Buffer.concat([SPKI,signPub]),format:'der',type:'spki'}),signature);}catch{}
 if(!good)fail(...BAD);
 return {deviceId:deviceIdOf(signPub),seq,platform,name,encoding,signedRecord:bytes.toString('base64url')};
}
function fields(body,names){
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!names.includes(key)))fail('请求格式不正确',400,'account_invalid_request');
 return body;
}
const OVER=['登录已过期',401,'account_token_invalid'];
const LIVE='s."revokedAt" IS NULL AND s.expires>';
// Whether a client's sign-in is still good. With `hold` it stays so until the transaction ends. Without it that is
// true only of what others do to it (a removed device, a new password, "sign out everywhere"), and only where the
// transaction has the account's row: they hold that row for themselves.
const live=(db,sessionId,now,hold=false)=>one(db,`SELECT s.id FROM rssd_account_sessions s WHERE s.id=$1 AND ${LIVE}$2${hold?' FOR UPDATE':''}`,sessionId,now);
// What ending a sign-in writes, wherever it is done: its tokens are no good from here on, and the name its device gave goes at once.
const ENDED='"revokedAt"=CURRENT_TIMESTAMP,"deviceName"=NULL';
// How many removed devices are remembered for one account on one site.
const REMOVED_KEPT=200;
// The account as its own devices are told of it: the same for all of them on a site for as long as the account
// exists, and never another account's. It gives away neither the address nor the Center's own number for the account.
const accountName=(siteId,accountId)=>p.hash('site-account:'+siteId+':'+accountId).slice(0,32);
// Deletes the devices of an account whose sign-in has ended, and the envelopes left without a device to fetch
// them. site-accounts.cjs calls it wherever a client's sign-in ends. The device goes first: a `send` that holds
// the device's row finishes before it, and its envelope is then deleted with the rest.
async function forget(db,accountId,now){
 const gone=await x(db,`DELETE FROM rssd_account_devices d WHERE d."accountId"=$1 AND NOT EXISTS (SELECT 1 FROM rssd_account_sessions s WHERE s.id=d."sessionId" AND ${LIVE}$2)`,accountId,now);
 await x(db,`DELETE FROM rssd_relay_envelopes e WHERE e."accountId"=$1 AND NOT EXISTS (SELECT 1 FROM rssd_account_devices d WHERE d."siteId"=e."siteId" AND d."accountId"=e."accountId" AND d."deviceId"=e."toDeviceId")`,accountId);
 return Number(gone);
}

class SiteDevices{
 // `accounts` is the site's account service (site-accounts.cjs). `changed(accountId)` is told when an
 // account's devices are no longer what they were, so that its open streams hear of it (site-events.cjs).
 constructor(store,services,accounts,{changed=()=>{}}={}){this.store=store;this.db=store.db;this.services=services;this.accounts=accounts;this.changed=changed;}

 // The sign-in a client's access token names. Every route here is a client's own call.
 async client(siteId,headers){
  const c=await this.accounts.context(siteId,headers),account=await this.accounts.bearer(c,c.config.pool,headers);
  if(!account)fail(...OVER);
  await this.accounts.seen(account);
  return {c,account};
 }
 shown(row,sessionId){return {deviceId:row.deviceId,signedRecord:row.record,platform:row.platform,name:row.name,registeredAt:iso(row.createdAt),lastSeenAt:iso(row.lastSeenAt),current:row.sessionId===sessionId};}
 row(db,siteId,accountId,deviceId){
  return one(db,`SELECT d."deviceId",d.record,d.platform,d.name,d."createdAt",d."sessionId",s."lastSeenAt" FROM rssd_account_devices d JOIN rssd_account_sessions s ON s.id=d."sessionId"
   WHERE d."siteId"=$1 AND d."accountId"=$2 AND d."deviceId"=$3`,siteId,accountId,deviceId);
 }

 // Registers the device of the calling sign-in, or replaces its record.
 async register(siteId,headers,body){
  const {c,account}=await this.client(siteId,headers),input=fields(body,['signedRecord']);
  // Every attempt counts, a record that is not good included.
  await this.accounts.limit(c,'account:device:'+account.sessionId,60,HOUR);
  const given=record(input.signedRecord);
  const now=this.services.now(),at=new Date(now).toISOString(),stale=seq=>({refused:['设备记录不是最新的',409,'account_device_stale',{seq}]});
  // What the answer shows is read before the lock is let go: the device may be removed right after.
  const kept=async(db,how)=>({how,row:await this.row(db,siteId,account.id,given.deviceId)});
  // Under the account's lock, and with the sign-in held: a client that signs out does not take that lock. Whatever
  // ends the sign-in comes wholly before this, or after it and then deletes the device.
  const done=await this.accounts.locked(account.id,async db=>{
   if(!await live(db,account.sessionId,now,true))return {refused:OVER};
   // The account removed this device: its key does not come back. The sign-in stays free, for the key the client makes next.
   if(await one(db,'SELECT "deviceId" FROM rssd_account_removed_devices WHERE "siteId"=$1 AND "accountId"=$2 AND "deviceId"=$3',siteId,account.id,given.deviceId))return {refused:['这台设备已经从账号里移除',409,'account_device_removed']};
   // What is left of sign-ins that have ended is not a device the account has.
   await forget(db,account.id,now);
   const mine=await one(db,'SELECT "deviceId" FROM rssd_account_devices WHERE "sessionId"=$1',account.sessionId);
   // Another signing key is another device, and that one signs in for itself.
   if(mine&&mine.deviceId!==given.deviceId)return {refused:['这次登录已经登记了另一台设备',409,'account_device_bound']};
   const stored=await one(db,'SELECT "sessionId",seq::text AS seq,record FROM rssd_account_devices WHERE "siteId"=$1 AND "accountId"=$2 AND "deviceId"=$3',siteId,account.id,given.deviceId);
   const write=[given.signedRecord,given.platform,given.name,given.seq.toString(),at];
   if(!stored){
    await x(db,`INSERT INTO rssd_account_devices ("siteId","accountId","deviceId","sessionId",record,platform,name,seq,"createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::bigint,$9::timestamptz,$9::timestamptz)`,siteId,account.id,given.deviceId,account.sessionId,...write);
    return kept(db,'registered');
   }
   const was=BigInt(stored.seq);
   if(stored.sessionId===account.sessionId){
    // The same number again is a call repeated: the same record, whatever its signature bytes.
    if(given.seq===was&&Buffer.from(stored.record,'base64url').subarray(0,-SIGNATURE).equals(given.encoding))return kept(db,'same');
    if(given.seq<=was)return stale(stored.seq);
    await x(db,`UPDATE rssd_account_devices SET record=$4,platform=$5,name=$6,seq=$7::bigint,"updatedAt"=$8::timestamptz WHERE "siteId"=$1 AND "accountId"=$2 AND "deviceId"=$3`,siteId,account.id,given.deviceId,...write);
    return kept(db,'replaced');
   }
   // Another sign-in of the account holds this device. A record above the stored one was signed after it, by
   // the key itself, which a copy of the stored record cannot be: the device takes its place and the earlier sign-in ends.
   if(given.seq<=was)return stale(stored.seq);
   await x(db,`UPDATE rssd_account_sessions SET ${ENDED} WHERE id=$1 AND "revokedAt" IS NULL`,stored.sessionId);
   await x(db,`UPDATE rssd_account_devices SET "sessionId"=$4,record=$5,platform=$6,name=$7,seq=$8::bigint,"updatedAt"=$9::timestamptz WHERE "siteId"=$1 AND "accountId"=$2 AND "deviceId"=$3`,siteId,account.id,given.deviceId,account.sessionId,...write);
   return kept(db,'taken');
  });
  if(done.refused)fail(...done.refused);
  if(done.how==='registered'||done.how==='taken')await this.accounts.audit(c.orgId,'account:'+account.id,'account.device-register',
   {accountId:account.id,poolId:c.config.pool,siteId,clientId:account.clientId,deviceId:given.deviceId,platform:given.platform,...(done.how==='taken'?{takenOver:true}:{})});
  if(done.how!=='same')this.changed(account.id);
  return {body:{device:this.shown(done.row,account.sessionId)}};
 }

 // The account's devices on this site, the calling one first, then the one seen last. `account` tells the client
 // whether the account is still the one it knew.
 async list(siteId,headers){
  const {account}=await this.client(siteId,headers);
  const rows=await q(this.db,`SELECT d."deviceId",d.record,d.platform,d.name,d."createdAt",d."sessionId",s."lastSeenAt" FROM rssd_account_devices d JOIN rssd_account_sessions s ON s.id=d."sessionId" AND ${LIVE}$3
   WHERE d."siteId"=$1 AND d."accountId"=$2 ORDER BY (d."sessionId"=$4) DESC,s."lastSeenAt" DESC,d."deviceId"`,siteId,account.id,this.services.now(),account.sessionId);
  return {body:{account:accountName(siteId,account.id),devices:rows.map(row=>this.shown(row,account.sessionId))}};
 }

 // Removes a device of the account, the caller's own or another: its sign-in ends, what waited for it goes, and
 // its key does not register here again.
 async remove(siteId,headers,body){
  const {c,account}=await this.client(siteId,headers),deviceId=fields(body,['deviceId']).deviceId;
  if(typeof deviceId!=='string'||!DEVICE_ID.test(deviceId))fail('请求格式不正确',400,'account_invalid_request');
  await this.accounts.limit(this.accounts.pool(c),'account:device-remove:'+account.id,30,HOUR);
  const now=this.services.now();
  const done=await this.accounts.locked(account.id,async db=>{
   // A sign-in that has ended since removes nothing any more: its own device may be the one that was just removed.
   if(!await live(db,account.sessionId,now))return {refused:OVER};
   // The device first: a `send` that holds its row finishes before this, and its envelope goes with the rest.
   const row=await one(db,'DELETE FROM rssd_account_devices WHERE "siteId"=$1 AND "accountId"=$2 AND "deviceId"=$3 RETURNING "sessionId",platform',siteId,account.id,deviceId);
   // Remembered also when the device is not here just now: one that lost its sign-in still has its key.
   await x(db,`INSERT INTO rssd_account_removed_devices ("siteId","accountId","deviceId","removedAt") VALUES ($1,$2,$3,$4::timestamptz)
    ON CONFLICT ("siteId","accountId","deviceId") DO UPDATE SET "removedAt"=EXCLUDED."removedAt"`,siteId,account.id,deviceId,new Date(now).toISOString());
   await x(db,`DELETE FROM rssd_account_removed_devices WHERE "siteId"=$1 AND "accountId"=$2 AND "deviceId" IN
    (SELECT "deviceId" FROM rssd_account_removed_devices WHERE "siteId"=$1 AND "accountId"=$2 ORDER BY "removedAt" DESC,"deviceId" OFFSET ${REMOVED_KEPT})`,siteId,account.id);
   if(!row)return {};
   await x(db,`UPDATE rssd_account_sessions SET ${ENDED},"endReason"='device_removed' WHERE id=$1 AND "revokedAt" IS NULL`,row.sessionId);
   await x(db,`DELETE FROM rssd_account_sessions WHERE id IN (SELECT id FROM rssd_account_sessions WHERE "accountId"=$1 AND "endReason" IS NOT NULL ORDER BY "revokedAt" DESC,id OFFSET ${REMOVED_KEPT})`,account.id);
   await x(db,'DELETE FROM rssd_relay_envelopes WHERE "siteId"=$1 AND "accountId"=$2 AND "toDeviceId"=$3',siteId,account.id,deviceId);
   return {removed:row};
  });
  if(done.refused)fail(...done.refused);
  const removed=done.removed;
  if(removed){
   await this.accounts.audit(c.orgId,'account:'+account.id,'account.device-remove',{accountId:account.id,poolId:c.config.pool,siteId,clientId:account.clientId,deviceId,platform:removed.platform,own:removed.sessionId===account.sessionId});
   this.changed(account.id);
  }
  return {body:{removed:Boolean(removed)}};
 }

 // The device a sign-in has registered on a site, for the device relay: its id, or null.
 async of(siteId,sessionId,db=this.db){return (await one(db,'SELECT "deviceId" FROM rssd_account_devices WHERE "siteId"=$1 AND "sessionId"=$2',siteId,sessionId))?.deviceId||null;}

 // Devices whose sign-in ran out of time. Every other end of a sign-in deletes its device in the same step, and the
 // name the client gave for it (ENDED). For this one there is no request to hang it on, so the backend's timer calls
 // here each minute. It takes the names of sign-ins that ended before ENDED cleared them, too.
 async sweep(){
  await x(this.db,'UPDATE rssd_account_sessions SET "deviceName"=NULL WHERE "deviceName" IS NOT NULL AND ("revokedAt" IS NOT NULL OR expires<=$1)',this.services.now());
  const gone=await q(this.db,`DELETE FROM rssd_account_devices d WHERE NOT EXISTS (SELECT 1 FROM rssd_account_sessions s WHERE s.id=d."sessionId" AND ${LIVE}$1) RETURNING d."accountId"`,this.services.now());
  for(const accountId of new Set(gone.map(row=>row.accountId)))this.changed(accountId);
  return gone.length;
 }
}
module.exports={SiteDevices,record,relayAddress,deviceIdOf,forget,live,unpadded,sizeOf,DEVICE_ID,PLATFORMS,ENDED};
