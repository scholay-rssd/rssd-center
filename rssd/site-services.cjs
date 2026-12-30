'use strict';
// What every site service shares: the site's proxy credential, its visitor
// cookie, and counters for limits. A service (site-ai.cjs is the first) keeps
// its own settings in one rssd_site_services row per site. The services are the
// AI relay (site-ai.cjs), accounts (site-accounts.cjs, with site-devices.cjs and
// site-events.cjs), the device relay (site-relay.cjs) and storage (site-storage.cjs).
// How long what they record is kept is one setting for all of them (site-records.cjs), and what the AI relay records
// for a site that keeps compliance records is in site-compliance.cjs.
// The guestbook predates this file and keeps its own tables and credential.
const {createHmac,randomBytes,timingSafeEqual}=require('node:crypto');
const {isIP}=require('node:net');
const p=require('./protocol.cjs'),{admin}=require('./store.cjs'),{CredentialCipher}=require('./publisher.cjs');

const SERVICES=['ai','account','storage','relay'],DAY=86400000;
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
// A site ID is part of a cookie name, so it is narrower than a protocol ID.
function siteId(value){if(typeof value!=='string'||!/^[a-z][a-z0-9-]{1,48}$/.test(value))p.fail('Invalid site',400,'invalid_site');return value;}
function service(value){if(!SERVICES.includes(value))p.fail('Unknown site service',400,'invalid_service');return value;}
function home(value){
 let url;try{url=new URL(value);}catch{p.fail('Invalid site home',400,'invalid_site');}
 if(url.protocol!=='https:'||url.origin!==value)p.fail('A site home is an HTTPS origin',400,'invalid_site');
 return value;
}
function timezone(value){try{new Intl.DateTimeFormat('en',{timeZone:value});}catch{p.fail('Invalid site timezone',400,'invalid_site');}return value;}
// Reads the calendar day (YYYY-MM-DD) an instant falls on in a timezone.
function dayIn(zone){const format=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'});return at=>format.format(new Date(at));}

class SiteServices{
 constructor(store,{secret,now=Date.now}={}){this.store=store;this.db=store.db;this.cipher=new CredentialCipher(secret);this.now=now;this.turns=new Map();}

 // The owner registers a site once. The proxy credential is returned only
 // when it is created or replaced; the Center keeps its hash.
 async saveAccess(ctx,id,input){
  admin(ctx);siteId(id);p.object(input,'site access');
  const previous=await one(this.db,'SELECT * FROM rssd_site_access WHERE "siteId"=$1',id);
  if(previous&&previous.orgId!==ctx.orgId)p.fail('Site belongs to another organization',409,'site_conflict');
  const site={home:home(input.home??previous?.home),timezone:timezone(input.timezone??previous?.timezone)};
  const replace=!previous||input.rotate===true,token=replace?'rssd_site_'+randomBytes(36).toString('base64url'):null;
  // Replacing the credential keeps the cookie secret, so visitors stay who they were.
  const sealed=previous?.sealedSecret||this.cipher.seal(randomBytes(32).toString('hex'),'site-access:'+ctx.orgId+':'+id);
  await x(this.db,`INSERT INTO rssd_site_access ("siteId","orgId",home,timezone,"proxyTokenHash","sealedSecret") VALUES ($1,$2,$3,$4,$5,$6)
   ON CONFLICT ("siteId") DO UPDATE SET home=EXCLUDED.home,timezone=EXCLUDED.timezone,"proxyTokenHash"=EXCLUDED."proxyTokenHash","updatedAt"=CURRENT_TIMESTAMP`,
   id,ctx.orgId,site.home,site.timezone,token?p.hash(token):previous.proxyTokenHash,sealed);
  return {siteId:id,...site,...(token?{token}:{})};
 }

 // `db` is a transaction of the caller's, where the save is one part of a change that holds or falls as a whole.
 async save(ctx,id,name,{workspaceId,enabled,config},db=this.db){
  admin(ctx);siteId(id);service(name);p.id(workspaceId,'workspace');
  if(typeof enabled!=='boolean')p.fail('enabled must be true or false',400,'invalid_request');
  await this.store.workspace(db,ctx,workspaceId);
  const access=await one(db,'SELECT "orgId" FROM rssd_site_access WHERE "siteId"=$1',id);
  if(!access||access.orgId!==ctx.orgId)p.fail('Register the site before its services',409,'site_access_required');
  await x(db,`INSERT INTO rssd_site_services ("siteId",service,"orgId","workspaceId",config,enabled) VALUES ($1,$2,$3,$4,$5::jsonb,$6)
   ON CONFLICT ("siteId",service) DO UPDATE SET "workspaceId"=EXCLUDED."workspaceId",config=EXCLUDED.config,enabled=EXCLUDED.enabled,"updatedAt"=CURRENT_TIMESTAMP`,
   id,name,ctx.orgId,workspaceId,JSON.stringify(config),enabled);
  return {siteId:id,service:name,workspaceId,enabled};
 }
 async row(ctx,id,name){admin(ctx);return one(this.db,'SELECT * FROM rssd_site_services WHERE "siteId"=$1 AND service=$2 AND "orgId"=$3',siteId(id),service(name),ctx.orgId);}
 async list(ctx){
  admin(ctx);
  const sites=await q(this.db,'SELECT "siteId",home,timezone,compliance,"updatedAt" FROM rssd_site_access WHERE "orgId"=$1 ORDER BY "siteId"',ctx.orgId);
  const services=await q(this.db,'SELECT "siteId",service,"workspaceId",config,enabled,"updatedAt" FROM rssd_site_services WHERE "orgId"=$1 ORDER BY "siteId",service',ctx.orgId);
  return {sites,services};
 }

 // A site's own hash of a value: what is stored about a visitor or an account is stored under it.
 hashOf(orgId,id,sealedSecret){
  const secret=this.cipher.open(sealedSecret,'site-access:'+orgId+':'+id);
  return value=>createHmac('sha256',secret).update(id+':'+value).digest('hex');
 }
 // The same hash for the owner.
 async hasher(ctx,id){
  admin(ctx);const row=await one(this.db,'SELECT "sealedSecret" FROM rssd_site_access WHERE "siteId"=$1 AND "orgId"=$2',siteId(id),ctx.orgId);
  if(!row)p.fail('Site not found',404,'not_found');
  return this.hashOf(ctx.orgId,id,row.sealedSecret);
 }
 // And for every site whose accounts live in one pool: an account that goes, goes from all of them.
 async poolHashers(orgId,pool){
  const rows=await q(this.db,`SELECT a."siteId",a."sealedSecret" FROM rssd_site_access a JOIN rssd_site_services s ON s."siteId"=a."siteId" AND s.service='account'
   WHERE a."orgId"=$1 AND s.config->>'pool'=$2 ORDER BY a."siteId"`,orgId,pool);
  return rows.map(row=>({siteId:row.siteId,hash:this.hashOf(orgId,row.siteId,row.sealedSecret)}));
 }
 // A public request: only the site's reverse proxy holds the credential and
 // may state the visitor's address, and the port it came from where the proxy is set up to say it.
 async authorized(id,name,headers){
  const row=await one(this.db,`SELECT a."orgId",a.home,a.timezone,a.compliance,a."proxyTokenHash",a."sealedSecret",s.config,s.enabled,s."workspaceId"
   FROM rssd_site_access a LEFT JOIN rssd_site_services s ON s."siteId"=a."siteId" AND s.service=$2 WHERE a."siteId"=$1`,siteId(id),service(name));
  if(!row||!row.enabled||!equal(row.proxyTokenHash,p.hash(String(headers['x-rssd-site-token']||''))))p.fail('Service unavailable',403,'service_unavailable');
  const clientIp=headers['x-rssd-client-ip'];if(typeof clientIp!=='string'||!isIP(clientIp))p.fail('Trusted site proxy required',403,'service_unavailable');
  const hash=this.hashOf(row.orgId,id,row.sealedSecret),port=headers['x-rssd-client-port'],clientPort=/^[1-9]\d{0,4}$/.test(port||'')&&Number(port)<65536?Number(port):null;
  return {siteId:id,orgId:row.orgId,workspaceId:row.workspaceId,home:row.home,timezone:row.timezone,config:row.config,hash,cookieName:'__Host-rssd-visitor-'+id,day:dayIn(row.timezone)(this.now()),clientIp,clientPort,
   // Whether this site keeps compliance records (site-compliance.cjs).
   compliance:row.compliance===true};
 }
 // When the site's day of a request ends: the first instant of its next day. It is looked for, not
 // worked out, because a day is not 24 hours long where the clocks change.
 dayEnds(context){
  const day=dayIn(context.timezone);let low=this.now(),high=low+2*DAY;
  while(high-low>1){const middle=low+Math.floor((high-low)/2);if(day(middle)<=context.day)low=middle;else high=middle;}
  return high;
 }
 // And when a day (YYYY-MM-DD) begins in a timezone.
 dayStarts(timezone,date){
  const day=dayIn(timezone),noon=Date.parse(date+'T12:00:00Z');let low=noon-2*DAY,high=noon+2*DAY;
  while(high-low>1){const middle=low+Math.floor((high-low)/2);if(day(middle)<date)low=middle;else high=middle;}
  return high;
 }
 visitor(context,cookies){const [v,sig]=String(cookies?.[context.cookieName]||'').split('.');return /^[a-f0-9]{48}$/.test(v||'')&&equal(sig,context.hash('cookie:'+v))?v:null;}
 issueVisitor(context){const v=randomBytes(24).toString('hex');return {visitor:v,cookie:{name:context.cookieName,value:v+'.'+context.hash('cookie:'+v)}};}
 csrf(context,visitor){return context.hash('csrf:'+visitor);}
 // Browser requests must come from the site's own pages with the visitor's token.
 sameSite(context,headers,visitor){return headers.origin===context.home&&Boolean(visitor)&&equal(headers['x-rssd-csrf'],this.csrf(context,visitor));}

 // One at a time for a key: work that would only wait in the database for the same row. Here it waits without a
 // connection. Sixty requests of one account at once would otherwise each hold one, and leave none to anybody else.
 async inTurn(key,work){
  const before=this.turns.get(key),mine=(async()=>{await before?.catch(()=>{});return work();})();
  this.turns.set(key,mine);
  try{return await mine;}finally{if(this.turns.get(key)===mine)this.turns.delete(key);}
 }

 // Counters. Keys are stored hashed; a counter starts again once its window has passed.
 async take(context,key,max,windowMs,failure){
  const now=this.now(),row=await one(this.db,`INSERT INTO rssd_service_guard VALUES ($1,$2,1,$3) ON CONFLICT ("siteId",key) DO UPDATE
   SET count=CASE WHEN rssd_service_guard.expires<=$4 THEN 1 ELSE rssd_service_guard.count+1 END,
   expires=CASE WHEN rssd_service_guard.expires<=$4 THEN $3 ELSE rssd_service_guard.expires END RETURNING count`,context.siteId,context.hash(key),now+windowMs,now);
  if(row.count>max){
   // A refused attempt does not count, so the counter never runs past its limit.
   await this.giveBack(context,key);
   p.fail(failure.message,failure.status||429,failure.code);
  }
  return row.count;
 }
 async giveBack(context,key){await x(this.db,'UPDATE rssd_service_guard SET count=GREATEST(count-1,0) WHERE "siteId"=$1 AND key=$2 AND expires>$3',context.siteId,context.hash(key),this.now());}
 // A counter as it stands: how many are counted in its window and when that window ends. Nothing is counted once the window has passed.
 async read(context,key){const row=await one(this.db,'SELECT count,expires FROM rssd_service_guard WHERE "siteId"=$1 AND key=$2 AND expires>$3',context.siteId,context.hash(key),this.now());return row?{count:row.count,expires:Number(row.expires)}:{count:0,expires:null};}
 async count(context,key){return (await this.read(context,key)).count;}
}
module.exports={SiteServices,SERVICES,equal};
