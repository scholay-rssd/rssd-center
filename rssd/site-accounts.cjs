'use strict';
// Accounts for a site's own visitors ("通行证"). An account belongs to a pool,
// a pool to an organization; sites that name the same pool share its accounts.
// These are not Center users: they never enter the Postiz user table and open
// nothing under /rssd.
// A visitor signs in with an email address and a password. Where the site's
// `emailCodes` setting is on and the Center has a mailer, a visitor registers and
// resets a forgotten password with a six-digit code sent to the address, which
// confirms it. Without mail an address is not confirmed, and a forgotten password
// is reset with a one-time code the owner hands over (that way stays open either way).
// The Center stores a password's scrypt hash and only hashes of session tokens and codes.
//
// A client that is not a page of the site (an input method, a phone
// application) signs its user in through the site's own pages: the
// authorization-code flow with PKCE, approved by the signed-in visitor. It
// then holds a short-lived access token and a refresh token that is replaced
// each time it is used. The owner lists a site's clients in its settings.
//
// A visitor may also sign in with an identity an outside platform vouches for
// ("用 LINUX DO 登录"): the site sends the browser to the platform, the platform
// sends it back with a code, and the Center asks the platform who that is.
// rssd_account_identities maps (platform, user id there) to one account of the
// pool. A first sign-in makes an account with no email and no password; its
// owner may add both later. Design: docs/app-platform-callers.md in the rssd repository.
//
// An account may hold a membership on one site: what it entitles to there, and
// the time it runs out, which that site's pages and clients read. It has
// sources that stand side by side: the owner's grant, by hand
// (rssd_account_memberships); a trial, started once when the account first uses
// a member's service; and what the account bought (site-payments.cjs). The
// last two are rows of rssd_account_membership_periods. The account is a member
// while any source has not run out, until the latest of them does. Sites that
// share a pool do not share it.
const {randomBytes,randomInt,randomUUID,scrypt,timingSafeEqual,createHash}=require('node:crypto');
const p=require('./protocol.cjs'),{admin}=require('./store.cjs'),{LinuxdoConnect}=require('./platform-linuxdo.cjs'),{forget:forgetDevices,ENDED}=require('./site-devices.cjs');
const {MEMBERSHIP,membershipSettings,sealPaymentSecrets,hasPaymentSecrets,resettle}=require('./site-payments.cjs');

const MINUTE=60000,HOUR=3600000,DAY=86400000;
const SESSION_MS=60*DAY,RESET_CODE_MS=DAY,MAX_SESSIONS=20,NOTICES_KEPT=20;
const CLIENT_CODE_MS=5*MINUTE,ACCESS_MS=HOUR,REFRESH_MS=90*DAY;
// How long after a refresh token was used up it may still be shown by a request that was late on its way.
const LATE_MS=2*MINUTE;
const EMAIL_CODE_MS=15*MINUTE,EMAIL_CODE_TRIES=5,PURPOSES=['register','reset'];
// Platforms a site may let its visitors sign in with. Each has a client in `connects` (see the constructor).
const IDENTITY_PLATFORMS=['linuxdo'];
// How long a sign-in at the platform may take, and how fresh one must be to delete an account that has no password.
const OAUTH_MS=10*MINUTE,REAUTH_MS=10*MINUTE;
// What a membership plan entitles its holder to on the site. A plan's list may grow without anyone being granted again.
const PLANS={member:['ai','relay','sync']};
// What a plan gives beyond `ai` is a service of the site's own, and is given only where the site has it switched on.
const OFFERED={relay:'relay',sync:'storage'};
// Where a membership comes from, in the order they are told. A source other than the grant gives what the plan `member` gives.
const SOURCES=['grant','trial','waffo','apple'];
const SCRYPT={N:16384,r:8,p:1,length:32};
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
// `detail` is told to the caller beside the code and the message.
const fail=(message,status,code,detail)=>{throw Object.assign(new p.ProtocolError(message,status,code),detail?{detail}:{});};
const derive=(password,salt,{N,r,p:parallel,length})=>new Promise((resolve,reject)=>scrypt(password.normalize('NFKC'),salt,length,{N,r,p:parallel},(error,key)=>error?reject(error):resolve(key)));

async function hashPassword(password){
 const salt=randomBytes(16),key=await derive(password,salt,SCRYPT);
 return ['scrypt',SCRYPT.N,SCRYPT.r,SCRYPT.p,salt.toString('base64url'),key.toString('base64url')].join('$');
}
async function verifyPassword(password,stored){
 const [scheme,N,r,parallel,salt,key]=String(stored).split('$');
 if(scheme!=='scrypt'||!key)return false;
 const expected=Buffer.from(key,'base64url'),actual=await derive(password,Buffer.from(salt,'base64url'),{N:Number(N),r:Number(r),p:Number(parallel),length:expected.length});
 return timingSafeEqual(actual,expected);
}
// Checked when no account matches, so an unknown address takes as long as a wrong password.
const NOBODY=hashPassword(randomBytes(24).toString('hex'));

function email(value){
 if(typeof value!=='string')fail('请填写邮箱',400,'account_invalid_email');
 const address=value.trim().toLowerCase();
 if(address.length>254||!/^[^\s@<>"',;:\\]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(address))fail('邮箱格式不正确',400,'account_invalid_email');
 return address;
}
function password(value){
 if(typeof value!=='string'||value.length<8||value.length>200||/[\x00-\x1f\x7f]/.test(value))fail('密码需要 8 到 200 个字符',400,'account_invalid_password');
 return value;
}
function poolId(value){if(typeof value!=='string'||!/^[a-z][a-z0-9-]{1,48}$/.test(value))fail('Invalid account pool',400,'invalid_request');return value;}
// Where a client is sent back to with its code: its own URL scheme, or a port on the device itself.
// Never a web address, which would hand the code to whoever serves it.
function redirectUri(value){
 if(typeof value!=='string'||value.length>300||/[\s#]/.test(value))fail('Invalid redirect URI',400,'invalid_request');
 let url;try{url=new URL(value);}catch{fail('Invalid redirect URI',400,'invalid_request');}
 const scheme=url.protocol.slice(0,-1),refuse=()=>fail('A redirect URI is the client\'s own scheme or a loopback address',400,'invalid_request');
 if(url.username||url.password)refuse();
 if(scheme==='http'){if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname))refuse();}
 // Not a scheme a browser or the system answers to: some of those open a web address, which would carry the code away.
 else if(!/^[a-z][a-z0-9+.-]{2,39}$/.test(scheme)||scheme.includes('http')||OTHERS_SCHEMES.has(scheme))refuse();
 return value;
}
const OTHERS_SCHEMES=new Set(['javascript','data','file','blob','about','mailto','tel','sms','ftp','ws','wss','vbscript','intent','view-source','jar','chrome','googlechrome','googlechromes',
 'microsoft-edge','edge','firefox','opera','brave','safari','itms','itms-apps','itms-services','market','android-app','ms-settings','content','filesystem','resource']);
function clients(input){
 if(!Array.isArray(input)||input.length>10)fail('clients is a list of at most 10',400,'invalid_request');
 const list=input.map(item=>{
  p.object(item,'client');
  if(Object.keys(item).some(key=>!['id','name','redirectUris'].includes(key)))fail('Unknown client setting',400,'invalid_request');
  if(typeof item.id!=='string'||!/^[a-z][a-z0-9-]{1,48}$/.test(item.id))fail('Invalid client id',400,'invalid_request');
  if(!Array.isArray(item.redirectUris)||!item.redirectUris.length||item.redirectUris.length>5)fail('A client has one to five redirect URIs',400,'invalid_request');
  const name=p.text(item.name,'client name',100);if(/[|\r\n]/.test(name))fail('A client name has no | and no line break',400,'invalid_request');
  return {id:item.id,name,redirectUris:[...new Set(item.redirectUris.map(redirectUri))]};
 });
 if(new Set(list.map(item=>item.id)).size!==list.length)fail('Client ids must differ',400,'invalid_request');
 return list;
}
// Sign-in with an outside platform, per platform: {enabled, clientId, create}. The platform's client secret is
// not a setting: it is given apart and kept sealed (see save).
function identities(input,previous={}){
 p.object(input,'identities');
 if(Object.keys(input).some(key=>!IDENTITY_PLATFORMS.includes(key)))fail('Unknown identity platform',400,'invalid_request');
 const value={};
 for(const [platform,item] of Object.entries(input)){
  p.object(item,'identity platform');
  if(Object.keys(item).some(key=>!['enabled','clientId','create'].includes(key)))fail('Unknown identity setting',400,'invalid_request');
  const old=previous?.[platform]||{},one={enabled:item.enabled??old.enabled??false,clientId:item.clientId??old.clientId??'',create:item.create??old.create??true};
  if(typeof one.enabled!=='boolean')fail('enabled must be true or false',400,'invalid_request');
  // Off: only someone whose platform identity is already linked to an account signs in this way.
  if(typeof one.create!=='boolean')fail('create must be true or false',400,'invalid_request');
  if(typeof one.clientId!=='string'||!/^[\x21-\x7e]{0,200}$/.test(one.clientId))fail('Invalid client id',400,'invalid_request');
  if(one.enabled&&!one.clientId)fail('A platform needs its client id before it is switched on',400,'invalid_request');
  value[platform]=one;
 }
 return value;
}
function settings(input,previous={}){
 p.object(input,'account settings');
 if(Object.keys(input).some(key=>!['pool','registration','clients','emailCodes','mailName','identities','membership'].includes(key)))fail('Unknown account setting',400,'invalid_request');
 const value={pool:poolId(input.pool??previous.pool),registration:input.registration??previous.registration??true,clients:clients(input.clients??previous.clients??[]),
  emailCodes:input.emailCodes??previous.emailCodes??false,mailName:input.mailName===undefined?previous.mailName??null:input.mailName,
  identities:identities(input.identities??previous.identities??{},previous.identities),membership:membershipSettings(input.membership,previous.membership)};
 if(typeof value.registration!=='boolean')fail('registration must be true or false',400,'invalid_request');
 if(typeof value.emailCodes!=='boolean')fail('emailCodes must be true or false',400,'invalid_request');
 // The sender name of the site's mail, such as the site's own name; the address is the Center's.
 if(value.mailName===''||value.mailName===null)value.mailName=null;
 else{value.mailName=p.text(value.mailName,'mail sender name',40).trim();if(/[<>"\r\n@]/.test(value.mailName))fail('A mail sender name has no < > " @ and no line break',400,'invalid_request');}
 return value;
}
// When a membership runs out: a time with its zone, still ahead, or null for one that does not run out.
function expiry(value,now){
 if(value===null)return null;
 const refuse=()=>fail('until is an ISO 8601 time with its zone, or null',400,'invalid_request');
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value))refuse();
 // A day the calendar does not have is refused, not moved into the next month.
 const [year,month,day]=value.slice(0,10).split('-').map(Number),date=new Date(Date.UTC(year,month-1,day)),time=Date.parse(value);
 // Nor is a time past the year 9999, which the form a client reads (four digits of year) cannot say.
 if(!Number.isFinite(time)||time>Date.UTC(9999,11,31,23,59,59,999)||date.getUTCMonth()!==month-1||date.getUTCDate()!==day)refuse();
 if(time<=now)fail('until is a time still ahead: to stop a membership now, end it',400,'invalid_request');
 return new Date(time).toISOString();
}
// The owner's own remark on a membership: one line, never given to the site.
function ownerNote(value){
 if(value===null||value==='')return null;
 if(typeof value!=='string'||value.length>200||/[\x00-\x1f\x7f]/.test(value))fail('A note is one line of at most 200 characters',400,'invalid_request');
 return value.trim()||null;
}
const iso=value=>value?new Date(value).toISOString():null;
const sixDigits=()=>String(randomInt(0,1000000)).padStart(6,'0');
const challengeOf=verifier=>createHash('sha256').update(verifier).digest('base64url');
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const opaque=prefix=>prefix+randomBytes(32).toString('base64url');
// The client sign-in a refresh token is of, whichever of the tokens it has had that is.
const signInOf=async(db,hash)=>(await one(db,`SELECT id FROM rssd_account_sessions WHERE "tokenHash"=$1 OR "previousHash"=$1
 UNION ALL SELECT "sessionId" FROM rssd_account_spent_tokens WHERE hash=$1 LIMIT 1`,hash))?.id;
const GRANT=['请重新登录',400,'account_grant_invalid'];
function fields(body,names){
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!names.includes(key)))fail('请求格式不正确',400,'account_invalid_request');
 return body;
}
// The site's own name for a version of its notice, such as '2' or '2026-12-23', as its page sends it.
function noticeVersion(value){if(value!==undefined&&(typeof value!=='string'||!/^[A-Za-z0-9._-]{1,64}$/.test(value)))fail('请求格式不正确',400,'account_invalid_request');return value;}
const shown=account=>({email:account.email});
const cookieName=siteId=>'__Host-rssd-account-'+siteId;
// Holds a sign-in at a platform together while the browser is away: the `state` and where to return to.
const oauthCookieName=siteId=>'__Host-rssd-oauth-'+siteId;
const ACCOUNT_PAGE='/account/';
// Where a sign-in returns to: a path of this site and nothing else, so that it never leads off the site.
function returnPath(home,value){
 if(typeof value!=='string'||value.length>500||!/^\/(?![\/\\])[\x21-\x7e]*$/.test(value)||value.includes('\\'))return ACCOUNT_PAGE;
 let url;try{url=new URL(value,home);}catch{return ACCOUNT_PAGE;}
 return url.origin===home?url.pathname+url.search:ACCOUNT_PAGE;
}
const IDENTITIES=`COALESCE((SELECT json_agg(json_build_object('platform',i.platform,'label',i.label) ORDER BY i.platform) FROM rssd_account_identities i WHERE i."accountId"=a.id),'[]'::json) AS identities`;
// An account's memberships, one per site, those that have run out included: the owner sees them all.
const MEMBERSHIPS=`COALESCE((SELECT json_agg(json_build_object('siteId',m."siteId",'plan',m.plan,'until',m.until,'note',m.note,'grantedAt',m."grantedAt",'updatedAt',m."updatedAt") ORDER BY m."siteId") FROM rssd_account_memberships m WHERE m."accountId"=a.id),'[]'::json) AS memberships`;
// The versions of each site's notice the account agreed to, the latest first within a site.
const NOTICES=`COALESCE((SELECT json_agg(json_build_object('siteId',n."siteId",'version',n.version,'firstAt',n."firstAt",'lastAt',n."lastAt") ORDER BY n."siteId",n."lastAt" DESC,n."firstAt" DESC) FROM rssd_account_notices n WHERE n."accountId"=a.id),'[]'::json) AS notices`;
const noticeRow=row=>({...row,firstAt:iso(row.firstAt),lastAt:iso(row.lastAt)});
// What a payment platform reported of an account's purchases, on each site, the latest 20.
const PAYMENTS=`COALESCE((SELECT json_agg(json_build_object('siteId',y."siteId",'provider',y.provider,'mode',y.mode,'paymentId',y."paymentId",'plan',y.plan,'period',y.period,'status',y.status,'currency',y.currency,'amount',y.amount,'paidAt',y."paidAt",'updatedAt',y."updatedAt") ORDER BY y."paidAt" DESC NULLS LAST,y."paymentId")
 FROM (SELECT * FROM rssd_membership_payments WHERE "accountId"=a.id ORDER BY "paidAt" DESC NULLS LAST,"paymentId" LIMIT 20) y),'[]'::json) AS payments`;
const paymentRow=row=>({...row,paidAt:iso(row.paidAt),updatedAt:iso(row.updatedAt)});
// What an account holds from the other sources, on each site, those that have run out included.
const PERIODS=`COALESCE((SELECT json_agg(json_build_object('siteId',t."siteId",'source',t.source,'until',t.until,'startedAt',t."startedAt",'updatedAt',t."updatedAt") ORDER BY t."siteId",t.source) FROM rssd_account_membership_periods t WHERE t."accountId"=a.id),'[]'::json) AS periods`;
const periodRow=(row,now)=>({...row,until:iso(row.until),startedAt:iso(row.startedAt),updatedAt:iso(row.updatedAt),live:!row.until||new Date(row.until).getTime()>now});
// Whether account ${account} is to be served as a member of site ${site} at the time ${at}: it holds a grant of one
// of the plans in ${plans} (a JSON list), or another source that has not run out, or the site asks no membership
// of anyone. For a service that has to tell in a query (site-storage.cjs).
const servedAsMember=(site,account,at,plans)=>`(EXISTS (SELECT 1 FROM rssd_account_memberships g WHERE g."siteId"=${site} AND g."accountId"=${account} AND (g.until IS NULL OR g.until>${at}::timestamptz) AND g.plan IN (SELECT jsonb_array_elements_text(${plans}::jsonb)))
 OR EXISTS (SELECT 1 FROM rssd_account_membership_periods t WHERE t."siteId"=${site} AND t."accountId"=${account} AND (t.until IS NULL OR t.until>${at}::timestamptz))
 OR EXISTS (SELECT 1 FROM rssd_site_services v WHERE v."siteId"=${site} AND v.service='account' AND v.config->'membership'->>'gate'='false'))`;
// A membership as the owner reads it. `live`: it has not run out, by the Center's clock.
const membershipRow=(row,now)=>({...row,until:iso(row.until),grantedAt:iso(row.grantedAt),updatedAt:iso(row.updatedAt),live:!row.until||new Date(row.until).getTime()>now});
const sealContext=(orgId,siteId,platform)=>'site-account-identity:'+orgId+':'+siteId+':'+platform;
const escapeHtml=value=>String(value).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
// The mail that carries a code: plain text and HTML, the site's name and address, nothing else to click.
function codeMail(c,purpose,code){
 const site=c.config.mailName||new URL(c.home).hostname,home=c.home,minutes=EMAIL_CODE_MS/MINUTE;
 const what=purpose==='register'?'注册账号':'重设密码';
 const subject=`【${site}】${what}验证码 ${code}`;
 const text=[`你正在 ${site} ${what}，验证码是：`,'',code,'',`${minutes} 分钟内有效，只能用一次。`,'如果这不是你本人的操作，请忽略这封邮件，你的账号不会有任何变化。','',`${site}　${home}`,'这封邮件由系统自动发出，请不要回复。'].join('\n');
 const html=`<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#222;line-height:1.7">
<p style="margin:0 0 12px">你正在 <strong>${escapeHtml(site)}</strong> ${what}，验证码是：</p>
<p style="font-size:30px;letter-spacing:8px;font-weight:600;margin:8px 0 16px">${code}</p>
<p style="margin:0 0 4px">${minutes} 分钟内有效，只能用一次。</p>
<p style="margin:0 0 20px;color:#666">如果这不是你本人的操作，请忽略这封邮件，你的账号不会有任何变化。</p>
<p style="margin:0;color:#999;font-size:13px">${escapeHtml(site)}　<a href="${escapeHtml(home)}" style="color:#999">${escapeHtml(home)}</a><br>这封邮件由系统自动发出，请不要回复。</p>
</div>`;
 return {subject,text,html};
}

class SiteAccounts{
 // `mailer` (rssd/mail.cjs) sends the codes; without one, `emailCodes` stays off whatever the setting says.
 // `connects` are the platforms a visitor may sign in with, by platform id: each answers authorizeUrl() and profile().
 // `changed(accountId)` is told when a client's sign-in of the account has ended, so that its open streams hear of it (site-events.cjs).
 constructor(store,services,{mailer=null,connects={linuxdo:new LinuxdoConnect()},changed=()=>{}}={}){this.store=store;this.db=store.db;this.services=services;this.mailer=mailer;this.connects=connects;this.changed=changed;this.resettle=resettle;}
 audit(orgId,actor,action,payload){return x(this.db,'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',orgId,randomUUID(),actor,action,JSON.stringify(payload));}
 // A row for what a user did, not the owner. For a site that keeps compliance records (site-compliance.cjs) it says from
 // which address and port as well.
 trail(c,actor,action,payload){return this.audit(c.orgId,actor,action,c.compliance?{...payload,ip:c.clientIp,port:c.clientPort}:payload);}

 // Owner settings: which pool a site's accounts live in, and whether visitors may register.
 async save(ctx,siteId,input){
  admin(ctx);p.object(input,'account service');
  const previous=await this.services.row(ctx,siteId,'account'),{sealedIdentitySecrets:stored={},sealedPaymentSecrets:kept,...old}=previous?.config||{},config=settings(input.settings??{},old);
  // Moving a site to another pool would strand its accounts' sessions and usage.
  if(previous?.config?.pool&&previous.config.pool!==config.pool)fail('A site keeps the account pool it started with',409,'account_pool_fixed');
  // A platform's client secret is written here and never read back: only whether there is one.
  const sealed={...stored};
  if(input.identitySecrets!==undefined){
   p.object(input.identitySecrets,'identity secrets');
   for(const [platform,secret] of Object.entries(input.identitySecrets)){
    if(!IDENTITY_PLATFORMS.includes(platform)||typeof secret!=='string'||!/^[\x21-\x7e]{8,512}$/.test(secret))fail('Invalid client secret',400,'invalid_request');
    sealed[platform]=this.services.cipher.seal(secret,sealContext(ctx.orgId,siteId,platform));
   }
  }
  for(const [platform,item] of Object.entries(config.identities))if(item.enabled&&!sealed[platform])fail('Give the platform\'s client secret before switching it on',409,'account_identity_secret_required');
  // The payment platform's keys, in the same way.
  const payment=sealPaymentSecrets(this.services.cipher,ctx.orgId,siteId,input.paymentSecrets,kept),hasPaymentSecret=hasPaymentSecrets(payment),selling=config.membership.waffo;
  if(selling.enabled&&!(hasPaymentSecret.waffo[selling.mode].apiKey&&hasPaymentSecret.waffo[selling.mode].webhookKey))fail('Give the platform\'s API key and webhook key for this environment before selling',409,'membership_purchase_key_required');
  const next={workspaceId:input.workspaceId??previous?.workspaceId,enabled:input.enabled??previous?.enabled??false,
   config:{...config,...(Object.keys(sealed).length?{sealedIdentitySecrets:sealed}:{}),...(hasPaymentSecret.waffo.test.apiKey||hasPaymentSecret.waffo.test.webhookKey||hasPaymentSecret.waffo.live.apiKey||hasPaymentSecret.waffo.live.webhookKey?{sealedPaymentSecrets:payment}:{})}};
  let saved;
  if((old.membership?.waffo?.mode??MEMBERSHIP.waffo.mode)===selling.mode)saved=await this.services.save(ctx,siteId,'account',next);
  // What was paid in the platform's test environment is no membership once the site sells for real, and the other
  // way round. The new environment and what every account's purchases come to under it are one change: both are
  // there or neither is. The site's row is written first and the accounts' rows are taken after it, which is the
  // order a webhook takes them in (site-payments.cjs), so a payment that is being settled is over before this
  // begins, and one that comes during it waits and then reads the new environment.
  else saved=await this.store.transaction(async db=>{
   const saved=await this.services.save(ctx,siteId,'account',next,db);
   await this.resettle(db,siteId,selling.mode,new Date(this.services.now()).toISOString());
   await x(db,'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',ctx.orgId,randomUUID(),ctx.userId||'owner','account.membership-mode',JSON.stringify({siteId,mode:selling.mode}));
   return saved;
  });
  await x(this.db,'INSERT INTO rssd_account_pools ("orgId",id) VALUES ($1,$2) ON CONFLICT DO NOTHING',ctx.orgId,config.pool);
  return {...saved,settings:config,hasIdentitySecret:Object.fromEntries(Object.keys(sealed).map(platform=>[platform,true])),hasPaymentSecret};
 }
 async overview(ctx){
  admin(ctx);
  const {sites,services}=await this.services.list(ctx);
  const pools=await q(this.db,`SELECT o.id,count(a.id)::integer AS accounts,count(a.id) FILTER (WHERE a.status='disabled')::integer AS disabled
   FROM rssd_account_pools o LEFT JOIN rssd_accounts a ON a."orgId"=o."orgId" AND a."poolId"=o.id WHERE o."orgId"=$1 GROUP BY o.id ORDER BY o.id`,ctx.orgId);
  const recent=await q(this.db,`SELECT a.id,a."poolId",a.email,a.status,a."createdSiteId",a."createdAt",${IDENTITIES} FROM rssd_accounts a WHERE a."orgId"=$1 ORDER BY a."createdAt" DESC,a.id LIMIT 20`,ctx.orgId);
  // Who holds a membership where, the soonest to run out first within a site. At most 500 are listed, and
  // `membershipCount` says how many there are.
  const members=await q(this.db,`SELECT m."siteId",m."accountId",m.plan,m.until,m.note,m."grantedAt",m."updatedAt",a."poolId",a.email,a.status,${IDENTITIES}
   FROM rssd_account_memberships m JOIN rssd_accounts a ON a.id=m."accountId" WHERE a."orgId"=$1 ORDER BY m."siteId",m.until NULLS LAST,a.id LIMIT 500`,ctx.orgId);
  const [{n:membershipCount}]=await q(this.db,'SELECT count(*)::integer AS n FROM rssd_account_memberships m JOIN rssd_accounts a ON a.id=m."accountId" WHERE a."orgId"=$1',ctx.orgId);
  const now=this.services.now();
  // How many accounts each source makes a member right now, by site.
  const memberSources=await q(this.db,`SELECT m."siteId",m.source,count(*)::integer AS count FROM (SELECT "siteId","accountId",'grant' AS source,until FROM rssd_account_memberships UNION ALL SELECT "siteId","accountId",source,until FROM rssd_account_membership_periods) m
   JOIN rssd_accounts a ON a.id=m."accountId" WHERE a."orgId"=$1 AND (m.until IS NULL OR m.until>$2::timestamptz) GROUP BY m."siteId",m.source ORDER BY m."siteId",m.source`,ctx.orgId,new Date(now).toISOString());
  return {mail:Boolean(this.mailer),memberships:members.map(row=>membershipRow(row,now)),membershipCount,memberSources,pools:pools.map(pool=>({...pool,sites:services.filter(row=>row.service==='account'&&row.config.pool===pool.id).map(row=>row.siteId)})),recent,
   sites:sites.map(site=>{const row=services.find(item=>item.siteId===site.siteId&&item.service==='account');if(!row)return {siteId:site.siteId,home:site.home,account:null};
    const {sealedIdentitySecrets:sealed={},sealedPaymentSecrets:payment,...config}=row.config;
    return {siteId:site.siteId,home:site.home,account:{workspaceId:row.workspaceId,enabled:row.enabled,settings:{clients:[],emailCodes:false,mailName:null,identities:{},...config,membership:membershipSettings(undefined,config.membership)},
     hasIdentitySecret:Object.fromEntries(Object.keys(sealed).map(platform=>[platform,true])),hasPaymentSecret:hasPaymentSecrets(payment)}};})};
 }
 async find(ctx,query){
  admin(ctx);
  const select=`SELECT a.id,a."poolId",a.email,a.status,a."createdSiteId",a."createdAt",a."lastSignInAt",${IDENTITIES},${MEMBERSHIPS},${PERIODS},${PAYMENTS},${NOTICES},
   (SELECT count(*)::integer FROM rssd_account_sessions s WHERE s."accountId"=a.id AND s."revokedAt" IS NULL AND s.expires>$3) AS sessions
   FROM rssd_accounts a WHERE a."orgId"=$1 AND `;
  const now=this.services.now(),found=rows=>rows.map(row=>({...row,memberships:row.memberships.map(item=>membershipRow(item,now)),periods:row.periods.map(item=>periodRow(item,now)),payments:row.payments.map(paymentRow),notices:row.notices.map(noticeRow)}));
  // By its id, from a record that names it so (site-compliance.cjs). None, once the account was deleted.
  if(query?.id!==undefined)return {accounts:found(await q(this.db,select+'a.id=$2',ctx.orgId,p.id(query.id,'account'),now))};
  // An account that signs in with a platform may have no address: it is found by its name or its number there.
  if(query?.platform!==undefined){
   if(!IDENTITY_PLATFORMS.includes(query.platform)||typeof query.name!=='string'||!query.name.trim()||query.name.length>100)fail('Invalid identity',400,'invalid_request');
   return {accounts:found(await q(this.db,select+`a.id IN (SELECT i."accountId" FROM rssd_account_identities i WHERE i."orgId"=$1 AND i.platform=$4 AND (i.subject=$2 OR lower(i.label)=lower($2))) ORDER BY a."poolId",a.id`,
    ctx.orgId,query.name.trim(),now,query.platform))};
  }
  let address;try{address=email(query?.email);}catch{fail('Invalid email',400,'invalid_request');}
  return {accounts:found(await q(this.db,select+'a.email=$2 ORDER BY a."poolId"',ctx.orgId,address,now))};
 }
 async owned(ctx,id){
  admin(ctx);p.id(id,'account');
  return await one(this.db,'SELECT id,"poolId",email,status FROM rssd_accounts WHERE id=$1 AND "orgId"=$2',id,ctx.orgId)||fail('Account not found',404,'not_found');
 }
 // Ends every web session and every client's tokens, and drops client codes that were not exchanged yet.
 // It holds the account's row while it does, as does everything that starts a client's sign-in (authorize, tradeCode),
 // so none of those can slip a code or a session in around it.
 // The devices those sign-ins had registered go with them, and what waited for them at the device relay.
 async revokeAll(accountId){
  const revoked=await this.locked(accountId,async db=>{
   const revoked=await x(db,`UPDATE rssd_account_sessions SET ${ENDED} WHERE "accountId"=$1 AND "revokedAt" IS NULL`,accountId);
   await x(db,'DELETE FROM rssd_account_codes WHERE "accountId"=$1 AND kind=$2',accountId,'client');
   await forgetDevices(db,accountId,this.services.now());
   return revoked;
  });
  this.changed(accountId);
  return revoked;
 }
 // A client's sign-in of the account has ended: its device, if it had registered one, goes with it.
 async ended(accountId){await forgetDevices(this.db,accountId,this.services.now());this.changed(accountId);}
 locked(accountId,work){return this.store.transaction(async db=>{await q(db,'SELECT id FROM rssd_accounts WHERE id=$1 FOR UPDATE',accountId);return work(db);});}
 async setStatus(ctx,id,input){
  const account=await this.owned(ctx,id),status=input?.status;
  if(!['active','disabled'].includes(status))fail('status is active or disabled',400,'invalid_request');
  await x(this.db,'UPDATE rssd_accounts SET status=$2 WHERE id=$1',id,status);
  if(status==='disabled')await this.revokeAll(id);
  await this.audit(ctx.orgId,ctx.userId||'owner','account.'+(status==='disabled'?'disable':'enable'),{accountId:id,poolId:account.poolId});
  return {id,status};
 }
 async revoke(ctx,id){
  const account=await this.owned(ctx,id),revoked=await this.revokeAll(id);
  await this.audit(ctx.orgId,ctx.userId||'owner','account.revoke',{accountId:id,poolId:account.poolId,sessions:revoked});
  return {id,revoked};
 }
 // The owner's stand-in for a recovery mail: a code, shown once, that lets its holder set a new password.
 async resetCode(ctx,id){
  const account=await this.owned(ctx,id),code='rssd_reset_'+randomBytes(24).toString('base64url'),expires=this.services.now()+RESET_CODE_MS;
  // A password is of use only with an address to sign in by; such an account gets back in through its platform.
  if(!account.email)fail('This account has no email address: it signs in with its platform',409,'account_no_email');
  // A new code replaces every earlier one; used and expired codes are not kept.
  await x(this.db,'DELETE FROM rssd_account_codes WHERE "accountId"=$1 AND kind=$2',id,'reset');
  await x(this.db,'INSERT INTO rssd_account_codes (id,"accountId",kind,"codeHash",expires) VALUES ($1,$2,$3,$4,$5)',randomUUID(),id,'reset',p.hash(code),expires);
  await this.audit(ctx.orgId,ctx.userId||'owner','account.reset-code',{accountId:id,poolId:account.poolId});
  return {id,email:account.email,code,expiresAt:new Date(expires).toISOString()};
 }
 // A membership is one site's, so the owner names the site: one of the organization's that draws on the account's pool.
 async memberSite(ctx,account,value){
  if(typeof value!=='string')fail('Name the site the membership is for',400,'invalid_request');
  const row=await this.services.row(ctx,value,'account');
  if(row?.config?.pool!==account.poolId)fail('This account is not one of that site\'s',409,'account_membership_site');
  return value;
 }
 // The owner grants a membership, or changes the one the account holds on that site: when it runs out, and the note.
 // A field left out stays as it is, and a grant must say when it runs out, with null for never. It is written while
 // holding the account's row, as the account's deletion is, so none is left behind for an account that is going.
 async setMembership(ctx,id,input){
  const account=await this.owned(ctx,id);p.object(input,'membership');
  if(Object.keys(input).some(key=>!['siteId','plan','until','note'].includes(key)))fail('Unknown membership field',400,'invalid_request');
  const siteId=await this.memberSite(ctx,account,input.siteId),now=this.services.now(),at=new Date(now).toISOString();
  if(input.plan!==undefined&&(typeof input.plan!=='string'||!Object.hasOwn(PLANS,input.plan)))fail('Unknown plan',400,'invalid_request');
  const given={until:input.until===undefined?undefined:expiry(input.until,now),note:input.note===undefined?undefined:ownerNote(input.note)};
  const {next,old}=await this.locked(id,async db=>{
   const held=await one(db,'SELECT plan,until,note,"grantedAt" FROM rssd_account_memberships WHERE "siteId"=$1 AND "accountId"=$2',siteId,id);
   // One that has run out is over: what is written now is a new grant, not a change to it.
   const old=held&&(!held.until||new Date(held.until).getTime()>now)?held:null;
   if(!old&&given.until===undefined)fail('Say when the membership runs out: until is a time, or null for never',400,'invalid_request');
   const next={plan:input.plan??old?.plan??'member',until:given.until===undefined?iso(old.until):given.until,note:given.note===undefined?old?.note??null:given.note,grantedAt:old?iso(old.grantedAt):at,updatedAt:at};
   const made=await x(db,`INSERT INTO rssd_account_memberships ("siteId","accountId",plan,until,note,"grantedAt","updatedAt")
    SELECT $1,a.id,$3,$4::timestamptz,$5::text,$6::timestamptz,$7::timestamptz FROM rssd_accounts a WHERE a.id=$2
    ON CONFLICT ("siteId","accountId") DO UPDATE SET plan=EXCLUDED.plan,until=EXCLUDED.until,note=EXCLUDED.note,"grantedAt"=EXCLUDED."grantedAt","updatedAt"=EXCLUDED."updatedAt"`,
    siteId,id,next.plan,next.until,next.note,next.grantedAt,next.updatedAt);
   if(!made)fail('Account not found',404,'not_found');
   return {next,old};
  });
  // The note is the owner's own words and stays out of the trail.
  await this.audit(ctx.orgId,ctx.userId||'owner','account.membership-'+(old?'change':'grant'),{accountId:id,poolId:account.poolId,siteId,plan:next.plan,until:next.until,...(old?{from:{plan:old.plan,until:iso(old.until)}}:{})});
  return {id,siteId,...next,live:true};
 }
 // The owner ends the account's membership on that site, whether or not it had run out. The record goes, and the
 // audit trail keeps what it was.
 async endMembership(ctx,id,input){
  const account=await this.owned(ctx,id);p.object(input,'membership');
  if(Object.keys(input).some(key=>key!=='siteId'))fail('Unknown membership field',400,'invalid_request');
  const siteId=await this.memberSite(ctx,account,input.siteId);
  // Under the account's lock, as a change is: one made at the same moment comes wholly before the end, or is refused after it.
  const old=await this.locked(id,db=>one(db,'DELETE FROM rssd_account_memberships WHERE "siteId"=$1 AND "accountId"=$2 RETURNING plan,until',siteId,id));
  if(old)await this.audit(ctx.orgId,ctx.userId||'owner','account.membership-end',{accountId:id,poolId:account.poolId,siteId,plan:old.plan,until:iso(old.until)});
  return {id,siteId,ended:Boolean(old)};
 }
 // What the account's membership on a site gives right now, as that site's pages and clients read it: null, or its
 // plan, when it runs out (null: it does not) and what it entitles to. It is all its sources that have not run out,
 // taken together: `until` is the latest of theirs, and `sources` names each with its own. `trial`: nothing but the
 // trial makes the account a member.
 async membership(siteId,accountId,db=this.db){
  const rows=await q(db,`SELECT 'grant' AS source,plan,until FROM rssd_account_memberships WHERE "siteId"=$1 AND "accountId"=$2 AND (until IS NULL OR until>$3::timestamptz)
   UNION ALL SELECT source,'member' AS plan,until FROM rssd_account_membership_periods WHERE "siteId"=$1 AND "accountId"=$2 AND (until IS NULL OR until>$3::timestamptz)`,siteId,accountId,new Date(this.services.now()).toISOString());
  if(!rows.length)return null;
  rows.sort((a,b)=>SOURCES.indexOf(a.source)-SOURCES.indexOf(b.source));
  const on=new Set((await q(db,`SELECT service FROM rssd_site_services WHERE "siteId"=$1 AND enabled AND service IN ('relay','storage')`,siteId)).map(item=>item.service));
  const given=new Set(rows.flatMap(row=>PLANS[row.plan]||[])),ends=rows.map(row=>row.until===null?Infinity:new Date(row.until).getTime()),last=Math.max(...ends);
  return {plan:rows[0].plan,until:last===Infinity?null:iso(last),entitlements:PLANS.member.filter(name=>given.has(name)&&(!OFFERED[name]||on.has(OFFERED[name]))),
   sources:rows.map(row=>({source:row.source,until:iso(row.until)})),trial:rows.every(row=>row.source==='trial')};
 }
 // Whether the caller, as `identify` named them, may use a member's service of the site now: `relay` (sending
 // between devices) or `sync` (writing settings). A member may. So may anyone on a site that asks no membership
 // (`membership.gate` off). On a site that gives a trial, an account that never had one starts it here, at its
 // first use, and may from then until it runs out.
 async entitled(c,who,name){
  const standing=await this.standing(c,who,name);
  // Refused as the caller was read: a request of the same moment may just have started its trial, so it is read anew.
  if(!standing)return Boolean((await this.membership(c.siteId,who.id))?.entitlements.includes(name));
  if(standing!=='trial')return true;
  const trialDays=membershipSettings(undefined,(await this.ofSite(c))?.membership).trialDays;
  // Under the account's lock, as every membership is written. The row stays when the trial is over: there is no second one.
  const now=this.services.now(),until=new Date(now+trialDays*DAY).toISOString();
  const made=await this.locked(who.id,db=>x(db,`INSERT INTO rssd_account_membership_periods ("siteId","accountId",source,until,"startedAt","updatedAt") SELECT $1,a.id,'trial',$3::timestamptz,$4::timestamptz,$4::timestamptz FROM rssd_accounts a WHERE a.id=$2
   ON CONFLICT DO NOTHING`,c.siteId,who.id,until,new Date(now).toISOString()));
  // None was made: the account had its trial, which another request of this moment may just have started.
  if(!made)return Boolean((await this.membership(c.siteId,who.id))?.entitlements.includes(name));
  await this.trail(c,'account:'+who.id,'account.membership-trial',{accountId:who.id,siteId:c.siteId,days:trialDays,until,...(who.clientId?{clientId:who.clientId}:{})});
  this.changed(who.id);
  return true;
 }
 // How the caller stands to such a service, without starting anything: 'member'; 'open', on a site that asks no
 // membership; 'trial', where the first use would start one; or null, where a membership is needed and there is none.
 async standing(c,who,name){
  if(who.entitlements.includes(name))return 'member';
  const {gate,trialDays}=membershipSettings(undefined,(await this.ofSite(c))?.membership);
  if(!gate)return 'open';
  if(trialDays<1)return null;
  return await one(this.db,`SELECT 1 AS used FROM rssd_account_membership_periods WHERE "siteId"=$1 AND "accountId"=$2 AND source='trial'`,c.siteId,who.id)?null:'trial';
 }
 // The site's account settings, for a service of the site that is not the account service.
 async ofSite(c){return (await one(this.db,'SELECT config FROM rssd_site_services WHERE "siteId"=$1 AND service=$2 AND "orgId"=$3 AND enabled',c.siteId,'account',c.orgId))?.config;}

 // Public routes. `headers` come through the site's proxy; see site-services.cjs.
 async context(siteId,headers){
  const c=await this.services.authorized(siteId,'account',headers);
  if(typeof c.config?.pool!=='string')fail('Service unavailable',403,'service_unavailable');
  return c;
 }
 // A pool's sites share its accounts, so what is counted per email or per account is counted for the pool:
 // a second site of the pool is not a second set of attempts.
 pool(c){const scope=c.orgId+':'+c.config.pool;return {siteId:'pool:'+scope,hash:value=>p.hash('account-pool:'+scope+':'+value)};}
 // The account a session cookie names, on this site and in this pool.
 async signedIn(c,pool,cookies){
  const token=cookies?.[cookieName(c.siteId)];
  if(typeof token!=='string'||!/^rssd_acct_[-_A-Za-z0-9]{43}$/.test(token))return null;
  const now=this.services.now(),row=await one(this.db,`SELECT s.id AS "sessionId",s."lastSeenAt",s."createdAt" AS "sessionAt",s.via,a.id,a.email FROM rssd_account_sessions s JOIN rssd_accounts a ON a.id=s."accountId"
   WHERE s."tokenHash"=$1 AND s."siteId"=$2 AND s.kind='web' AND s."revokedAt" IS NULL AND s.expires>$3 AND a."orgId"=$4 AND a."poolId"=$5 AND a.status='active'`,p.hash(token),c.siteId,now,c.orgId,pool);
  if(row&&now-new Date(row.lastSeenAt).getTime()>HOUR)await x(this.db,'UPDATE rssd_account_sessions SET "lastSeenAt"=$2::timestamptz WHERE id=$1',row.sessionId,new Date(now).toISOString());
  return row;
 }
 // Starts a session for the account as it was just checked: `passwordHash` is the hash the caller verified or wrote.
 // If the password was changed or the account disabled in between, no session starts, so nothing outlives revokeAll.
 // `via` names the platform whose sign-in started the session; an account without a password has a null hash.
 async open(c,account,passwordHash,{via=null,notice}={}){
  const token='rssd_acct_'+randomBytes(32).toString('base64url'),now=this.services.now(),at=new Date(now).toISOString();
  const made=await x(this.db,`INSERT INTO rssd_account_sessions (id,"accountId","siteId",kind,"tokenHash",expires,"createdAt","lastSeenAt",via)
   SELECT $1,a.id,$3,'web',$4,$5,$6::timestamptz,$6::timestamptz,$8::text FROM rssd_accounts a WHERE a.id=$2 AND a."passwordHash" IS NOT DISTINCT FROM $7::text AND a.status='active'`,
   randomUUID(),account.id,c.siteId,p.hash(token),now+SESSION_MS,at,passwordHash??null,via);
  if(!made)fail('请重新登录',401,'account_sign_in_failed');
  await this.prune(account.id,now);
  await x(this.db,'UPDATE rssd_accounts SET "lastSignInAt"=$2::timestamptz WHERE id=$1',account.id,at);
  if(notice!==undefined)await this.agreed(c.siteId,account.id,notice,at);
  return {name:cookieName(c.siteId),value:token,maxAge:SESSION_MS};
 }
 // The visitor ticked that they agree to this version of the site's notice. Earlier versions stay on record, so that
 // it can be told what somebody agreed to and when.
 async agreed(siteId,accountId,version,at){
  // FOR KEY SHARE waits for a deletion of the account that is under way, and after it finds no account to write for.
  await x(this.db,`INSERT INTO rssd_account_notices ("siteId","accountId",version,"firstAt","lastAt") SELECT $1,a.id,$3::text,$4::timestamptz,$4::timestamptz FROM rssd_accounts a WHERE a.id=$2 FOR KEY SHARE
   ON CONFLICT ("siteId","accountId",version) DO UPDATE SET "lastAt"=EXCLUDED."lastAt"`,siteId,accountId,version,at);
  await x(this.db,`DELETE FROM rssd_account_notices WHERE "siteId"=$1 AND "accountId"=$2 AND version IN
   (SELECT version FROM rssd_account_notices WHERE "siteId"=$1 AND "accountId"=$2 ORDER BY "lastAt" DESC,"firstAt" DESC,version OFFSET $3)`,siteId,accountId,NOTICES_KEPT);
 }
 // Every change must come from the site's own pages, with the visitor's token.
 // Sessions that have ended are not kept, but for the sign-in of a removed device, which can be told so until its
 // refresh token would have run out. An account holds at most MAX_SESSIONS, web and client together: the oldest make way.
 async prune(accountId,now){
  await x(this.db,'DELETE FROM rssd_account_sessions WHERE "accountId"=$1 AND ("revokedAt" IS NOT NULL AND "endReason" IS NULL OR expires<=$2)',accountId,now);
  // Least recently used first: a client that refreshes every day is not the one to go.
  await x(this.db,`DELETE FROM rssd_account_sessions WHERE id IN (SELECT id FROM rssd_account_sessions WHERE "accountId"=$1 AND "revokedAt" IS NULL ORDER BY "lastSeenAt" DESC,"createdAt" DESC,id OFFSET $2)`,accountId,MAX_SESSIONS);
  await x(this.db,'DELETE FROM rssd_account_spent_tokens WHERE expires<=$1 OR "sessionId" NOT IN (SELECT id FROM rssd_account_sessions)',now);
  // A sign-in that made way takes its device with it.
  if(await forgetDevices(this.db,accountId,now))this.changed(accountId);
 }
 page(c,headers,cookies){
  const visitor=this.services.visitor(c,cookies);
  if(!this.services.sameSite(c,headers,visitor))fail('请刷新页面后重试',403,'account_session_required');
 }
 limit(c,key,max,windowMs){return this.services.take(c,key,max,windowMs,{message:'操作过于频繁，请稍后再试',code:'account_rate_limited'});}

 async session(siteId,headers,cookies){
  const c=await this.context(siteId,headers);let visitor=this.services.visitor(c,cookies),cookie;
  if(!visitor){
   await this.services.take(c,'identity:'+c.clientIp,30,MINUTE,{message:'请求过于频繁，请稍后重试',code:'account_rate_limited'});
   const issued=this.services.issueVisitor(c);cookie=issued.cookie;visitor=issued.visitor;
  }
  const account=await this.signedIn(c,c.config.pool,cookies);
  // `providers`: the platforms this site's visitors may sign in with. `notice`: a page may send the version of the
  // site's notice. An earlier Center refuses that field, and the sign-in with it, so a page goes by this.
  return {cookie,body:{csrf:this.services.csrf(c,visitor),signedIn:Boolean(account),account:account?await this.told(siteId,account):null,
   registration:c.config.registration,emailCodes:this.codesOn(c),providers:IDENTITY_PLATFORMS.filter(platform=>this.identityOn(c,platform)),notice:true}};
 }
 identitiesOf(accountId,db=this.db){return q(db,'SELECT platform,label FROM rssd_account_identities WHERE "accountId"=$1 ORDER BY platform',accountId);}
 // The account as its own page and its clients are told of it: the same in `session`, in both answers of `token`
 // and in `me`. `identities`: the platforms it is linked to. An account made by a platform sign-in has no address
 // until its owner adds one: `email` is then null, and `identities` is what names it. `membership`: what the
 // account holds on this site, or null. `improve`: whether this site may keep its conversations to improve the site's
 // AI (see improve). Another site of the pool has its own answer to both.
 async told(siteId,account,db=this.db){return {...shown(account),identities:await this.identitiesOf(account.id,db),membership:await this.membership(siteId,account.id,db),improve:await this.improving(siteId,account.id,db)};}
 async improving(siteId,accountId,db=this.db){return !await one(db,'SELECT 1 AS off FROM rssd_account_improve_off WHERE "siteId"=$1 AND "accountId"=$2',siteId,accountId);}
 // The account behind a request that a page of the site and a client may both make: the page signed in and with its
 // token, the client with its access token.
 async either(c,headers,cookies){
  if(typeof headers?.authorization==='string'&&/^Bearer /i.test(headers.authorization))return {fromClient:true,account:await this.bearer(c,c.config.pool,headers)||fail('登录已过期',401,'account_token_invalid')};
  this.page(c,headers,cookies);
  return {fromClient:false,account:await this.signedIn(c,c.config.pool,cookies)||fail('请先登录',401,'account_sign_in_required')};
 }
 // Whether the site may keep the account's conversations to improve its AI. It may until the account says no, as the
 // site's notice tells, and only the "no" is on record (rssd_account_improve_off). Saying no deletes what was kept.
 // `notice` is the version of the notice the switch was shown beside; it goes to the audit trail. Copies for security
 // review are not among it (site-compliance.cjs).
 async improve(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers),{fromClient,account}=await this.either(c,headers,cookies);
  const input=fields(body,['agree','notice']),notice=noticeVersion(input.notice),agree=input.agree;
  if(typeof agree!=='boolean')fail('请求格式不正确',400,'account_invalid_request');
  await this.limit(this.pool(c),'account:improve:'+account.id,30,HOUR);
  // Under the account's lock, which an answer that is just being kept waits for or holds (site-ai.cjs, `keep`).
  const {changed,deleted}=await this.locked(account.id,async db=>{
   if(agree)return {changed:await x(db,'DELETE FROM rssd_account_improve_off WHERE "siteId"=$1 AND "accountId"=$2',siteId,account.id)};
   const deleted=Number(await x(db,'DELETE FROM rssd_ai_conversations WHERE "siteId"=$1 AND subject=$2',siteId,c.hash('usage:account:'+account.id)));
   return {deleted,changed:await x(db,`INSERT INTO rssd_account_improve_off ("siteId","accountId",at) SELECT $1,a.id,$3::timestamptz FROM rssd_accounts a WHERE a.id=$2 ON CONFLICT DO NOTHING`,siteId,account.id,new Date(this.services.now()).toISOString())};
  });
  if(changed)await this.trail(c,'account:'+account.id,'account.improve',{accountId:account.id,poolId:c.config.pool,siteId,agree,...(agree?{}:{deleted}),...(notice===undefined?{}:{notice}),...(fromClient?{clientId:account.clientId}:{})});
  return {body:{improve:agree}};
 }

 // --- codes by mail ---------------------------------------------------

 codesOn(c){return Boolean(this.mailer&&c.config.emailCodes);}
 // Sends a six-digit code to an address, for registering it or for setting a new password.
 // A new code replaces the one before. For `reset` the answer is the same whether or not the
 // address has an account, and a mail goes out only when it has.
 async emailCode(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  if(!this.codesOn(c))fail('本站暂不发送邮件验证码',403,'account_email_codes_off');
  const input=fields(body,['email','purpose']),address=email(input.email),purpose=input.purpose;
  if(!PURPOSES.includes(purpose))fail('请求格式不正确',400,'account_invalid_request');
  // Where registration is closed, an account that has no address yet may still confirm the one it is adding (see credentials).
  if(purpose==='register'&&!c.config.registration){
   const adding=await this.signedIn(c,c.config.pool,cookies);
   if(!adding||adding.email)fail('本站暂未开放注册',403,'account_registration_closed');
  }
  // Counted before anything is looked up, so the answer does not show whether an address has an account.
  const pool=this.pool(c);
  await this.limit(c,'account:mail:'+c.clientIp,10,HOUR);await this.limit(c,'account:mail-day:'+c.day+':'+c.clientIp,30,2*DAY);
  await this.services.take(pool,'account:mail:wait:'+purpose+':'+address,1,MINUTE,{message:'验证码刚刚发出，请一分钟后再试',code:'account_rate_limited'});
  await this.limit(pool,'account:mail:email:'+address,6,HOUR);
  const account=await one(this.db,'SELECT id,status FROM rssd_accounts WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3',c.orgId,c.config.pool,address);
  if(purpose==='register'&&account)fail('这个邮箱已经注册，请直接登录',409,'account_email_taken');
  const sent={body:{sent:true,expiresIn:EMAIL_CODE_MS/1000}};
  if(purpose==='reset'&&(!account||account.status!=='active'))return sent;
  const code=sixDigits(),now=this.services.now();
  // Expired codes are not kept.
  await x(this.db,'DELETE FROM rssd_account_email_codes WHERE expires<=$1',now);
  await x(this.db,`INSERT INTO rssd_account_email_codes ("orgId","poolId",email,purpose,"codeHash",expires,attempts,"createdAt") VALUES ($1,$2,$3,$4,$5,$6,0,CURRENT_TIMESTAMP)
   ON CONFLICT ("orgId","poolId",email,purpose) DO UPDATE SET "codeHash"=EXCLUDED."codeHash",expires=EXCLUDED.expires,attempts=0,"createdAt"=CURRENT_TIMESTAMP`,
   c.orgId,c.config.pool,address,purpose,this.codeHash(c,address,purpose,code),now+EMAIL_CODE_MS);
  try{await this.mailer.send({to:address,name:c.config.mailName||undefined,...codeMail(c,purpose,code)});}
  catch{
   // Nothing went out: the code is no use to anyone, and the address keeps its attempt.
   await x(this.db,'DELETE FROM rssd_account_email_codes WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3 AND purpose=$4',c.orgId,c.config.pool,address,purpose);
   await this.services.giveBack(pool,'account:mail:wait:'+purpose+':'+address);await this.services.giveBack(pool,'account:mail:email:'+address);
   fail('邮件没有发出，请稍后再试',502,'account_mail_failed');
  }
  await this.trail(c,account?'account:'+account.id:'visitor','account.email-code',{poolId:c.config.pool,siteId,purpose,...(account?{accountId:account.id}:{})});
  return sent;
 }
 codeHash(c,address,purpose,code){return p.hash('account-email-code:'+c.orgId+':'+c.config.pool+':'+address+':'+purpose+':'+code);}
 // Spends the address's code if `code` is it. A wrong guess uses up one of its tries; after the fifth the code is dead.
 async spendCode(c,address,purpose,code){
  if(typeof code!=='string'||!/^\d{6}$/.test(code))return false;
  const key=[c.orgId,c.config.pool,address,purpose],now=this.services.now();
  const spent=await one(this.db,`DELETE FROM rssd_account_email_codes WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3 AND purpose=$4 AND "codeHash"=$5 AND expires>$6 AND attempts<$7 RETURNING 1 AS ok`,
   ...key,this.codeHash(c,address,purpose,code),now,EMAIL_CODE_TRIES);
  if(spent)return true;
  await x(this.db,'UPDATE rssd_account_email_codes SET attempts=attempts+1 WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3 AND purpose=$4',...key);
  return false;
 }
 async register(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  if(!c.config.registration)fail('本站暂未开放注册',403,'account_registration_closed');
  const codes=this.codesOn(c),input=fields(body,['email','password','notice',...(codes?['code']:[])]),address=email(input.email),secret=password(input.password),notice=noticeVersion(input.notice);
  // Each account has its own AI allowance, so one network address makes few of them, confirmed or not.
  const keys=['account:register:'+c.clientIp,'account:register-day:'+c.day+':'+c.clientIp];
  await this.limit(c,keys[0],3,HOUR);await this.limit(c,keys[1],5,2*DAY);
  // With codes on, the address is proved by the code sent to it; the code is spent before the account is made.
  // A wrong code makes no account, so it gives the attempt back; the code's own five tries bound the guessing.
  if(codes&&!await this.spendCode(c,address,'register',input.code)){
   await Promise.all(keys.map(key=>this.services.giveBack(c,key)));
   fail('验证码不正确或已过期',403,'account_email_code_invalid');
  }
  const id=randomUUID(),hash=await hashPassword(secret),made=await x(this.db,`INSERT INTO rssd_accounts (id,"orgId","poolId",email,"passwordHash","createdSiteId","emailVerifiedAt") VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)
   ON CONFLICT ("orgId","poolId",email) DO NOTHING`,id,c.orgId,c.config.pool,address,hash,siteId,codes?new Date(this.services.now()).toISOString():null);
  if(!made)fail('这个邮箱已经注册，请直接登录',409,'account_email_taken');
  await this.trail(c,'account:'+id,'account.register',{accountId:id,poolId:c.config.pool,siteId,confirmed:codes});
  return {sessionCookie:await this.open(c,{id},hash,{notice}),body:{signedIn:true,account:{email:address}}};
 }
 async signIn(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  const input=fields(body,['email','password','notice']),address=email(input.email),notice=noticeVersion(input.notice);
  if(typeof input.password!=='string'||input.password.length>200)fail('邮箱或密码不正确',401,'account_sign_in_failed');
  // Every attempt from one address counts, right or wrong: checking a password is costly.
  await this.limit(c,'account:sign-in:address:'+c.clientIp,30,15*MINUTE);
  // Failures for one email are counted for the pool, and a success gives its attempt back. Ten from one address
  // stop that address; it takes a hundred in an hour, from anywhere, to make the right password wait too.
  const pool=this.pool(c),keys=['account:sign-in:email:'+address+':'+c.clientIp,'account:sign-in:email:'+address];
  await this.limit(pool,keys[0],10,15*MINUTE);await this.limit(pool,keys[1],100,HOUR);
  const account=await one(this.db,'SELECT id,email,"passwordHash",status FROM rssd_accounts WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3',c.orgId,c.config.pool,address);
  const matches=await verifyPassword(input.password,account?.passwordHash||await NOBODY);
  // An unknown address, a wrong password and a disabled account are told apart nowhere.
  if(!account||!matches||account.status!=='active')fail('邮箱或密码不正确',401,'account_sign_in_failed');
  await Promise.all(keys.map(key=>this.services.giveBack(pool,key)));
  const sessionCookie=await this.open(c,account,account.passwordHash,{notice});
  await this.trail(c,'account:'+account.id,'account.sign-in',{accountId:account.id,poolId:c.config.pool,siteId});
  return {sessionCookie,body:{signedIn:true,account:shown(account)}};
 }
 async signOut(siteId,headers,cookies){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  const account=await this.signedIn(c,c.config.pool,cookies);
  if(account)await x(this.db,`UPDATE rssd_account_sessions SET ${ENDED} WHERE id=$1`,account.sessionId);
  return {clearCookie:cookieName(siteId),body:{signedIn:false,account:null}};
 }
 async setPassword(c,accountId,secret,action,siteId){
  const hash=await hashPassword(secret);
  await x(this.db,'UPDATE rssd_accounts SET "passwordHash"=$2 WHERE id=$1',accountId,hash);
  // Whoever held a session or a token before the change loses it.
  await this.revokeAll(accountId);
  await this.trail(c,'account:'+accountId,action,{accountId,poolId:c.config.pool,siteId});
  return hash;
 }
 async changePassword(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  const account=await this.signedIn(c,c.config.pool,cookies);
  if(!account)fail('请先登录',401,'account_sign_in_required');
  const input=fields(body,['current','password']),secret=password(input.password);
  // Every attempt counts, right or wrong, wherever in the pool it is made.
  await this.limit(this.pool(c),'account:password:'+account.id,10,15*MINUTE);
  const stored=await one(this.db,'SELECT "passwordHash" FROM rssd_accounts WHERE id=$1',account.id);
  // An account made by a platform sign-in has none to change: it sets one together with its address (credentials).
  if(!stored?.passwordHash)fail('这个账号还没有设置密码',409,'account_no_password');
  if(typeof input.current!=='string'||input.current.length>200||!await verifyPassword(input.current,stored.passwordHash))fail('当前密码不正确',403,'account_wrong_password');
  const hash=await this.setPassword(c,account.id,secret,'account.password-change',siteId);
  return {sessionCookie:await this.open(c,account,hash),body:{signedIn:true,account:shown(account)}};
 }
 async resetPassword(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  // Two kinds of code: the owner's (`rssd_reset_…`) alone, or a mailed six-digit code with its address.
  const byMail=body&&typeof body==='object'&&'email' in body;
  const input=fields(body,byMail?['email','code','password']:['code','password']),secret=password(input.password);
  await this.limit(c,'account:reset:'+c.clientIp,10,HOUR);
  const refuse=()=>fail('重置码无效或已过期',403,'account_reset_code_invalid');
  if(byMail){
   const address=email(input.email);
   if(!this.codesOn(c)||!await this.spendCode(c,address,'reset',input.code))fail('验证码不正确或已过期',403,'account_email_code_invalid');
   const account=await one(this.db,'SELECT id FROM rssd_accounts WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3 AND status=$4',c.orgId,c.config.pool,address,'active');
   if(!account)fail('验证码不正确或已过期',403,'account_email_code_invalid');
   // The code reached the address, so the address is confirmed too.
   await x(this.db,'UPDATE rssd_accounts SET "emailVerifiedAt"=COALESCE("emailVerifiedAt",CURRENT_TIMESTAMP) WHERE id=$1',account.id);
   await this.setPassword(c,account.id,secret,'account.password-reset-mail',siteId);
   return {clearCookie:cookieName(siteId),body:{signedIn:false,account:null}};
  }
  if(typeof input.code!=='string'||!/^rssd_reset_[-_A-Za-z0-9]{32}$/.test(input.code))refuse();
  // Used at most once, even by two requests at the same moment.
  const code=await one(this.db,`UPDATE rssd_account_codes k SET "usedAt"=CURRENT_TIMESTAMP FROM rssd_accounts a
   WHERE k."codeHash"=$1 AND k.kind='reset' AND k."usedAt" IS NULL AND k.expires>$2 AND a.id=k."accountId" AND a."orgId"=$3 AND a."poolId"=$4 AND a.status='active' RETURNING a.id`,
   p.hash(input.code),this.services.now(),c.orgId,c.config.pool);
  if(!code)refuse();
  await this.setPassword(c,code.id,secret,'account.password-reset',siteId);
  return {clearCookie:cookieName(siteId),body:{signedIn:false,account:null}};
 }

 // An account that signed in with a platform and never set an address adds one, with a password, from the
 // site's page. From then on it signs in either way. With codes on, the address is proved as in registration.
 async credentials(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  const account=await this.signedIn(c,c.config.pool,cookies);
  if(!account)fail('请先登录',401,'account_sign_in_required');
  const codes=this.codesOn(c),input=fields(body,codes?['email','password','code']:['email','password']),address=email(input.email),secret=password(input.password);
  if(account.email)fail('这个账号已经有邮箱和密码',409,'account_credentials_set');
  await this.limit(this.pool(c),'account:password:'+account.id,10,15*MINUTE);
  if(codes&&!await this.spendCode(c,address,'register',input.code))fail('验证码不正确或已过期',403,'account_email_code_invalid');
  const hash=await hashPassword(secret),taken=()=>one(this.db,'SELECT id FROM rssd_accounts WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3',c.orgId,c.config.pool,address);
  // Two accounts are never merged: an address another account of the pool holds is refused.
  let made=0;
  try{
   made=await x(this.db,`UPDATE rssd_accounts a SET email=$2,"passwordHash"=$3,"emailVerifiedAt"=$4::timestamptz WHERE a.id=$1 AND a.email IS NULL
    AND NOT EXISTS (SELECT 1 FROM rssd_accounts b WHERE b."orgId"=a."orgId" AND b."poolId"=a."poolId" AND b.email=$2)`,account.id,address,hash,codes?new Date(this.services.now()).toISOString():null);
  }catch(error){if(!await taken())throw error;}
  if(!made)fail('这个邮箱已经注册',409,'account_email_taken');
  await this.trail(c,'account:'+account.id,'account.credentials',{accountId:account.id,poolId:c.config.pool,siteId,confirmed:codes});
  return {body:{signedIn:true,account:{email:address,identities:await this.identitiesOf(account.id)}}};
 }

 // The visitor deletes their own account, from the site's page (signed in, with the page's token) or from a
 // client (its access token). Either way the password is asked again; an account that has none must have signed
 // in with its platform within the last ten minutes, on the site's page. The account is gone for every site of
 // its pool: its row, its sessions and client sign-ins, its platform identities, its memberships, its codes and the codes mailed to its address, and what
 // the AI relay kept of its conversations, for whichever reason. What the relay counted stays, under the account's id, which now names nobody. So do the
 // audit trail and, from a site that keeps compliance records, the refused requests and the calls: they go when their period is over (site-records.cjs).
 async deleteAccount(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers),{fromClient,account}=await this.either(c,headers,cookies),input=fields(body,['password']);
  // Counted with password changes: both check the password of a signed-in account.
  await this.limit(this.pool(c),'account:password:'+account.id,10,15*MINUTE);
  const stored=await one(this.db,'SELECT "passwordHash",email FROM rssd_accounts WHERE id=$1',account.id);
  if(stored&&!stored.passwordHash){
   if(fromClient||!account.via||this.services.now()-new Date(account.sessionAt).getTime()>REAUTH_MS)fail('请先重新登录一次，再注销账号',403,'account_reauth_required');
  }else if(typeof input.password!=='string'||input.password.length>200||!stored||!await verifyPassword(input.password,stored.passwordHash))fail('密码不正确',403,'account_wrong_password');
  const sites=await this.services.poolHashers(c.orgId,c.config.pool);
  // Under the account's lock, as revokeAll: no code or sign-in being made at the same moment outlives it.
  await this.locked(account.id,async db=>{
   // The relay names an account this way (site-ai.cjs, `subject`), hashed by each site for itself.
   for(const site of sites)await x(db,'DELETE FROM rssd_ai_conversations WHERE "siteId"=$1 AND subject=$2',site.siteId,site.hash('usage:account:'+account.id));
   // The sign-ins before the tokens they used up, as a refresh takes them: neither then holds what the other waits for.
   const signIns=await q(db,'DELETE FROM rssd_account_sessions WHERE "accountId"=$1 RETURNING id',account.id);
   await x(db,'DELETE FROM rssd_account_spent_tokens WHERE "sessionId" IN (SELECT jsonb_array_elements_text($1::jsonb))',JSON.stringify(signIns.map(row=>row.id)));
   await x(db,'DELETE FROM rssd_account_codes WHERE "accountId"=$1',account.id);
   // The same person signing in with the platform afterwards starts a new account.
   await x(db,'DELETE FROM rssd_account_identities WHERE "accountId"=$1',account.id);
   // A membership is not carried over to an account made afterwards, even one with the same address.
   await x(db,'DELETE FROM rssd_account_memberships WHERE "accountId"=$1',account.id);
   await x(db,'DELETE FROM rssd_account_email_codes WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3',c.orgId,c.config.pool,stored.email);
   // With its row go the versions of the notice it agreed to, whether it had turned improving off, the copies for security
   // review, its devices on every site of the pool, those it removed, the envelopes that wait for them or were sent by
   // them, and what storage holds for it (ON DELETE CASCADE, schema.sql).
   await x(db,'DELETE FROM rssd_accounts WHERE id=$1',account.id);
  });
  this.changed(account.id);
  await this.trail(c,'account:'+account.id,'account.delete',{accountId:account.id,poolId:c.config.pool,siteId,...(fromClient?{clientId:account.clientId}:{})});
  return {...(fromClient?{}:{clearCookie:cookieName(siteId)}),body:{deleted:true,signedIn:false,account:null}};
 }

 // --- sign-in with an outside platform ----------------------------------

 // The platform's setting on this site, or null where it is not offered: off, or without its client id or secret.
 identityOn(c,platform){
  const setting=c.config.identities?.[platform];
  return this.connects[platform]&&setting?.enabled&&setting.clientId&&c.config.sealedIdentitySecrets?.[platform]?setting:null;
 }
 identity(c,platform){
  const setting=IDENTITY_PLATFORMS.includes(platform)?this.identityOn(c,platform):null;
  if(!setting)fail('Service unavailable',403,'service_unavailable');
  // The address registered with the platform for this site: the site's home and a fixed path, never a header.
  return {setting,connect:this.connects[platform],redirectUri:c.home+'/api/account/oauth/'+platform+'/callback',
   secret:()=>this.services.cipher.open(c.config.sealedIdentitySecrets[platform],sealContext(c.orgId,c.siteId,platform))};
 }
 // These two routes are opened by the browser's address bar, not by a page's script: what goes wrong is told by
 // sending the browser back to the site with the error's code, not by a JSON answer nobody would read.
 oauthFailed(c,back,error){
  if(!(error instanceof p.ProtocolError))throw error;
  const url=new URL(back,c.home);url.searchParams.set('account_error',error.code||'account_error');
  return {redirect:url.toString(),clearOauth:oauthCookieName(c.siteId)};
 }
 // What the cookie set at the start says, if it is this site's own and still fresh.
 oauthKept(c,platform,value){
  // The version of the notice comes last, and only where the page named one.
  const parts=String(value||'').split('.'),signature=parts.pop(),[state,back,expires,notice,...rest]=parts;
  if(rest.length||!/^[-_A-Za-z0-9]{32}$/.test(state||'')||!/^\d{13}$/.test(expires||'')||!same(signature,c.hash('oauth:'+platform+':'+parts.join('.'))))return null;
  if(Number(expires)<=this.services.now())return null;
  const text=part=>Buffer.from(part,'base64url').toString('utf8');
  return {state,back:returnPath(c.home,text(back)),notice:notice===undefined?undefined:text(notice)};
 }
 // Sends the browser to the platform. Nothing is stored: the `state` that ties the answer to this browser, the path
 // to return to and the version of the notice the visitor agreed to travel in a signed cookie that lasts ten minutes.
 async oauthStart(siteId,platform,headers,cookies,query){
  const c=await this.context(siteId,headers),{setting,connect,redirectUri}=this.identity(c,platform),back=returnPath(c.home,query?.return);
  let notice;try{notice=noticeVersion(query?.notice);await this.limit(c,'account:oauth:start:'+c.clientIp,30,15*MINUTE);}catch(error){return this.oauthFailed(c,back,error);}
  const part=text=>Buffer.from(text).toString('base64url'),state=randomBytes(24).toString('base64url');
  const body=[state,part(back),this.services.now()+OAUTH_MS,...(notice===undefined?[]:[part(notice)])].join('.');
  return {redirect:connect.authorizeUrl({clientId:setting.clientId,redirectUri,state}),
   oauthCookie:{name:oauthCookieName(siteId),value:body+'.'+c.hash('oauth:'+platform+':'+body),maxAge:OAUTH_MS}};
 }
 // The platform sends the browser back with a code. Who that is comes only from what the platform answers to the
 // Center's own call, never from anything in the address.
 async oauthCallback(siteId,platform,headers,cookies,query){
  const c=await this.context(siteId,headers),id=this.identity(c,platform),kept=this.oauthKept(c,platform,cookies?.[oauthCookieName(siteId)]),back=kept?.back||ACCOUNT_PAGE;
  try{
   await this.limit(c,'account:oauth:callback:'+c.clientIp,30,15*MINUTE);
   // The answer must belong to a sign-in this browser started: otherwise someone could hand a visitor their own code.
   if(!kept||typeof query?.state!=='string'||!same(query.state,kept.state))fail('登录请求已过期，请重新开始',403,'account_identity_state');
   if(typeof query.code!=='string'||!/^[\x21-\x7e]{1,2000}$/.test(query.code))fail(`${id.connect.name} 登录没有完成`,403,'account_identity_denied');
   const profile=await id.connect.profile({clientId:id.setting.clientId,clientSecret:id.secret(),code:query.code,redirectUri:id.redirectUri});
   if(!profile.active)fail(`这个 ${id.connect.name} 账号还没有激活`,403,'account_identity_inactive');
   const result=await this.identitySignIn(c,siteId,platform,id,profile,cookies,kept.notice);
   return {redirect:c.home+back,clearOauth:oauthCookieName(siteId),...result};
  }catch(error){return this.oauthFailed(c,back,error);}
 }
 // Signs the platform's user in, links them to the account already signed in on this browser, or makes their account.
 async identitySignIn(c,siteId,platform,{setting,connect},profile,cookies,notice){
  const pool=c.config.pool,key=[c.orgId,pool,platform,profile.subject],at=new Date(this.services.now()).toISOString(),told={poolId:pool,siteId,platform};
  const find=()=>one(this.db,`SELECT i."accountId",a.status,a."passwordHash" FROM rssd_account_identities i JOIN rssd_accounts a ON a.id=i."accountId"
   WHERE i."orgId"=$1 AND i."poolId"=$2 AND i.platform=$3 AND i.subject=$4`,...key);
  const link=(db,accountId)=>x(db,`INSERT INTO rssd_account_identities ("orgId","poolId",platform,subject,"accountId",label,"createdAt","lastSeenAt") VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$7::timestamptz)
   ON CONFLICT DO NOTHING`,...key,accountId,profile.label,at);
  // The name is the one the platform gave this time; it is only shown, never matched.
  const seen=()=>x(this.db,'UPDATE rssd_account_identities SET label=$5,"lastSeenAt"=$6::timestamptz WHERE "orgId"=$1 AND "poolId"=$2 AND platform=$3 AND subject=$4',...key,profile.label,at);
  const mapped=await find(),me=await this.signedIn(c,pool,cookies);
  if(me){
   // Two accounts are never merged.
   if(mapped&&mapped.accountId!==me.id)fail(`这个 ${connect.name} 账号已经绑定了本站的另一个账号`,409,'account_identity_taken');
   if(!mapped){
    await this.limit(this.pool(c),'account:identity-link:'+me.id,10,HOUR);
    if(!await link(this.db,me.id)){
     // Someone else took the identity in the meantime, or this account already has another one of this platform.
     if(await find())fail(`这个 ${connect.name} 账号已经绑定了本站的另一个账号`,409,'account_identity_taken');
     fail(`这个账号已经绑定了另一个 ${connect.name} 账号`,409,'account_identity_exists');
    }
    await this.trail(c,'account:'+me.id,'account.identity-link',{accountId:me.id,...told});
    return {};
   }
   // The same person, again: a new session in place of the old, which shows a sign-in with the platform just now.
   await seen();
   const sessionCookie=await this.open(c,{id:me.id},mapped.passwordHash,{via:platform,notice});
   await x(this.db,`UPDATE rssd_account_sessions SET ${ENDED} WHERE id=$1`,me.sessionId);
   await this.trail(c,'account:'+me.id,'account.identity-sign-in',{accountId:me.id,...told});
   return {sessionCookie};
  }
  if(mapped){
   if(mapped.status!=='active')fail('这个账号无法登录',403,'account_sign_in_failed');
   await seen();
   const sessionCookie=await this.open(c,{id:mapped.accountId},mapped.passwordHash,{via:platform,notice});
   await this.trail(c,'account:'+mapped.accountId,'account.identity-sign-in',{accountId:mapped.accountId,...told});
   return {sessionCookie};
  }
  // Nobody yet: an account with no address and no password, which gets back in the same way it came.
  if(!c.config.registration)fail('本站暂未开放注册',403,'account_registration_closed');
  if(!setting.create)fail(`这个 ${connect.name} 账号还没有绑定本站的账号，请先用邮箱登录，再到账号页绑定`,403,'account_identity_unknown');
  // Counted with registrations: each account has its own AI allowance.
  const keys=['account:register:'+c.clientIp,'account:register-day:'+c.day+':'+c.clientIp];
  await this.limit(c,keys[0],3,HOUR);await this.limit(c,keys[1],5,2*DAY);
  const id=randomUUID(),made=await this.store.transaction(async db=>{
   // The identity first: of two sign-ins at the same moment, one makes the account and the other makes nothing.
   if(!await link(db,id))return false;
   await x(db,'INSERT INTO rssd_accounts (id,"orgId","poolId",email,"passwordHash","createdSiteId") VALUES ($1,$2,$3,NULL,NULL,$4)',id,c.orgId,pool,siteId);
   return true;
  });
  if(!made){await Promise.all(keys.map(item=>this.services.giveBack(c,item)));fail(`${connect.name} 登录没有完成，请再试一次`,409,'account_identity_failed');}
  await this.trail(c,'account:'+id,'account.identity-register',{accountId:id,...told});
  return {sessionCookie:await this.open(c,{id},null,{via:platform,notice})};
 }

 // --- clients ---------------------------------------------------------

 // What a client asks for when it sends its user to the site: checked against the site's list of clients.
 asked(c,body){
  const input=fields(body,['clientId','redirectUri','codeChallenge','codeChallengeMethod','state']);
  const client=(c.config.clients||[]).find(item=>item.id===input.clientId);
  if(!client||!client.redirectUris.includes(input.redirectUri))fail('这个应用没有在本站登记',400,'account_client_unknown');
  if(input.codeChallengeMethod!=='S256'||typeof input.codeChallenge!=='string'||!/^[-_A-Za-z0-9]{43}$/.test(input.codeChallenge)
   ||typeof input.state!=='string'||!/^[-._~A-Za-z0-9]{8,200}$/.test(input.state))fail('登录请求不完整，请回到应用重新开始',400,'account_invalid_request');
  return {client,input};
 }
 // The site's page shows which client is asking before the visitor agrees.
 async authorizeCheck(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  const {client}=this.asked(c,body),account=await this.signedIn(c,c.config.pool,cookies);
  return {body:{client:{id:client.id,name:client.name},signedIn:Boolean(account),account:account?shown(account):null}};
 }
 // The signed-in visitor agrees. The answer is the address that takes the code back to the client.
 async authorize(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  const {client,input}=this.asked(c,body),account=await this.signedIn(c,c.config.pool,cookies);
  if(!account)fail('请先登录',401,'account_sign_in_required');
  await this.limit(this.pool(c),'account:authorize:'+account.id,20,HOUR);
  const code=opaque('rssd_code_'),now=this.services.now();
  await x(this.db,'DELETE FROM rssd_account_codes WHERE "accountId"=$1 AND kind=$2 AND (expires<=$3 OR "usedAt" IS NOT NULL)',account.id,'client',now);
  // Only while the session that agreed is still good: a password change or "sign out everywhere" that got in first leaves no code behind.
  const made=await this.locked(account.id,db=>x(db,`INSERT INTO rssd_account_codes (id,"accountId",kind,"codeHash",expires,details)
   SELECT $1,s."accountId",'client',$3,$4,$5::jsonb FROM rssd_account_sessions s WHERE s.id=$2 AND s."revokedAt" IS NULL`,randomUUID(),account.sessionId,p.hash(code),now+CLIENT_CODE_MS,
   JSON.stringify({siteId,clientId:client.id,redirectUri:input.redirectUri,challenge:input.codeChallenge})));
  if(!made)fail('请先登录',401,'account_sign_in_required');
  await this.trail(c,'account:'+account.id,'account.client-authorize',{accountId:account.id,poolId:c.config.pool,siteId,clientId:client.id});
  const callback=new URL(input.redirectUri);callback.searchParams.set('code',code);callback.searchParams.set('state',input.state);
  return {body:{callback:callback.toString()}};
 }
 // The client's own call: no cookie, no page. It trades the code, or its refresh token, for tokens.
 async token(siteId,headers,body){
  const c=await this.context(siteId,headers);
  await this.limit(c,'account:token:'+c.clientIp,60,15*MINUTE);
  if(body?.grantType==='authorization_code')return this.tradeCode(c,siteId,fields(body,['grantType','code','codeVerifier','clientId','redirectUri','deviceName']));
  if(body?.grantType==='refresh_token')return this.refresh(c,siteId,fields(body,['grantType','refreshToken','clientId']));
  fail('请求格式不正确',400,'account_invalid_request');
 }
 async tradeCode(c,siteId,input){
  if(typeof input.code!=='string'||!/^rssd_code_[-_A-Za-z0-9]{43}$/.test(input.code))fail(...GRANT);
  if(input.deviceName!==undefined&&(typeof input.deviceName!=='string'||!input.deviceName.trim()||input.deviceName.length>100||/[\x00-\x1f\x7f]/.test(input.deviceName)))fail('请求格式不正确',400,'account_invalid_request');
  const hash=p.hash(input.code),now=this.services.now(),at=new Date(now).toISOString();
  const owner=await one(this.db,'SELECT "accountId" FROM rssd_account_codes WHERE "codeHash"=$1 AND kind=$2',hash,'client');
  if(!owner)fail(...GRANT);
  const access=opaque('rssd_at_'),refresh=opaque('rssd_rt_');
  // Under the account's lock, so that revokeAll comes wholly before (the code is gone) or wholly after (the session is ended).
  const account=await this.locked(owner.accountId,async db=>{
   // A code that reaches this site is spent by the first attempt to trade it, right or wrong.
   const row=await one(db,`UPDATE rssd_account_codes k SET "usedAt"=CURRENT_TIMESTAMP FROM rssd_accounts a
    WHERE k."codeHash"=$1 AND k.kind='client' AND k."usedAt" IS NULL AND k.expires>$2 AND a.id=k."accountId" AND a."orgId"=$3 AND a."poolId"=$4 AND a.status='active'
    RETURNING a.id,a.email,k.details`,hash,now,c.orgId,c.config.pool);
   const d=row?.details;
   if(!d||d.siteId!==siteId||d.clientId!==input.clientId||d.redirectUri!==input.redirectUri||typeof input.codeVerifier!=='string'||!/^[-._~A-Za-z0-9]{43,128}$/.test(input.codeVerifier)
    ||!same(challengeOf(input.codeVerifier),d.challenge)||!(c.config.clients||[]).some(item=>item.id===d.clientId))return null;
   await x(db,`INSERT INTO rssd_account_sessions (id,"accountId","siteId",kind,"tokenHash",expires,"createdAt","lastSeenAt","clientId","accessHash","accessExpires","deviceName")
    VALUES ($1,$2,$3,'client',$4,$5,$6::timestamptz,$6::timestamptz,$7,$8,$9,$10::text)`,randomUUID(),row.id,siteId,p.hash(refresh),now+REFRESH_MS,at,d.clientId,p.hash(access),now+ACCESS_MS,input.deviceName?.trim()??null);
   await x(db,'UPDATE rssd_accounts SET "lastSignInAt"=$2::timestamptz WHERE id=$1',row.id,at);
   return {...row,clientId:d.clientId};
  });
  // Outside the transaction, so that a wrong attempt still leaves the code spent.
  if(!account)fail(...GRANT);
  await this.prune(account.id,now);
  await this.trail(c,'account:'+account.id,'account.client-sign-in',{accountId:account.id,poolId:c.config.pool,siteId,clientId:account.clientId});
  return {body:{tokenType:'Bearer',accessToken:access,expiresIn:ACCESS_MS/1000,refreshToken:refresh,account:await this.told(siteId,account)}};
 }
 // A refresh replaces both tokens. Its answer may never reach the client, or the request may be late and come after
 // the client's next one. So the refresh token it used is kept (`previousHash`), and asked again with it the Center
 // gives another pair, until one of the pairs given for it is first used, either token of it (`settle`, and below).
 // Of those pairs the newest is the good one. The refresh token of each of the others is good too (`offered`): a
 // client goes on with whichever answer it has. From that first use on there is one pair, and every other refresh
 // token the sign-in has had is used up and remembered. One of those shown again has been copied or replayed, so
 // that client's sign-in ends and the user signs in again. For its first two minutes (LATE_MS) it may be a late
 // request: it is told to come back, and nothing ends.
 async refresh(c,siteId,input){
  if(typeof input.refreshToken!=='string'||!/^rssd_rt_[-_A-Za-z0-9]{43}$/.test(input.refreshToken)||typeof input.clientId!=='string')fail(...GRANT);
  const shown=p.hash(input.refreshToken),access=opaque('rssd_at_'),refresh=opaque('rssd_rt_'),now=this.services.now(),longest=now+REFRESH_MS;
  // The tokens are replaced and the account read in one transaction: if the read fails nothing was replaced, and
  // the client asks again with the token it holds.
  const done=await this.store.transaction(async db=>{
   // The sign-in is held before the token is judged: of two calls at the same moment one waits for the other here.
   const id=await signInOf(db,shown),held=id&&await one(db,`SELECT s.id AS "sessionId",s."clientId",s."tokenHash",s.expires,s."previousHash",s."previousExpires",s."revokedAt",s."endReason",a.id,a.email,a.status
    FROM rssd_account_sessions s JOIN rssd_accounts a ON a.id=s."accountId" WHERE s.id=$1 AND s.kind='client' AND s."siteId"=$2 AND a."orgId"=$3 AND a."poolId"=$4 FOR UPDATE OF s`,id,siteId,c.orgId,c.config.pool);
   if(!held)return {};
   if(held.revokedAt)return {removed:held.endReason==='device_removed'&&Number(held.expires)>now};
   const newest=held.tokenHash===shown,kept=held.previousHash===shown,other=newest||kept?null:await one(db,'SELECT offered,expires FROM rssd_account_spent_tokens WHERE hash=$1',shown);
   if(other&&!other.offered){
    if(Number(other.expires)>longest-LATE_MS)return {late:true};
    await x(db,`UPDATE rssd_account_sessions SET ${ENDED} WHERE id=$1`,id);return {replayed:held};
   }
   const until=Number(newest?held.expires:kept?held.previousExpires:other?.expires??0);
   if(until<=now||held.clientId!==input.clientId||held.status!=='active')return {};
   const spend=(hash,expires,offered)=>x(db,'INSERT INTO rssd_account_spent_tokens (hash,"sessionId",expires,offered) VALUES ($1,$2,$3,$4)',hash,id,expires,offered);
   // Nobody used the newest pair, as far as the Center knows: its refresh token stays good beside the next one.
   if(kept)await spend(held.tokenHash,Number(held.expires),true);
   else{
    // The pair of the token that was shown is in use from here on. Whatever was given before it or beside it is used up.
    if(other)await x(db,'DELETE FROM rssd_account_spent_tokens WHERE hash=$1',shown);
    await x(db,'UPDATE rssd_account_spent_tokens SET offered=false,expires=$2 WHERE "sessionId"=$1 AND offered',id,longest);
    if(held.previousHash)await spend(held.previousHash,longest,false);
    if(other)await spend(held.tokenHash,longest,false);
   }
   // The token that was shown is the one kept now, to its own end: asking again does not make it last longer.
   await x(db,`UPDATE rssd_account_sessions SET "previousHash"=$2,"previousExpires"=$3,"tokenHash"=$4,expires=$5,"accessHash"=$6,"accessExpires"=$7,"lastSeenAt"=$8::timestamptz WHERE id=$1`,
    id,shown,until,p.hash(refresh),longest,p.hash(access),now+ACCESS_MS,new Date(now).toISOString());
   return {row:{...held,account:await this.told(siteId,held,db)}};
  });
  if(done.replayed){
   const {id,clientId}=done.replayed;
   await this.ended(id);
   await this.trail(c,'account:'+id,'account.client-token-replayed',{accountId:id,poolId:c.config.pool,siteId,clientId});
  }
  if(done.late)fail('登录刚刚刷新过，请稍后再试',429,'account_rate_limited');
  // The sign-in of a device that was removed is told so, whichever of its refresh tokens it shows.
  if(done.removed)fail('这台设备已经从账号里移除',GRANT[1],GRANT[2],{reason:'device_removed'});
  const row=done.row;
  if(!row)fail(...GRANT);
  if(!(c.config.clients||[]).some(item=>item.id===input.clientId)){await x(this.db,`UPDATE rssd_account_sessions SET ${ENDED} WHERE id=$1`,row.sessionId);await this.ended(row.id);fail(...GRANT);}
  return {body:{tokenType:'Bearer',accessToken:access,expiresIn:ACCESS_MS/1000,refreshToken:refresh,account:row.account}};
 }
 // The first request with a new access token shows that the answer to its refresh arrived: the refresh token before
 // it is used up, and so are those given beside it. Nothing is written when the pair was replaced or the sign-in
 // ended in the meantime, or another request was first.
 settle(sessionId,accessHash){
  return x(this.db,`WITH was AS (SELECT id,"previousHash" FROM rssd_account_sessions WHERE id=$1 AND "accessHash"=$2 AND "previousHash" IS NOT NULL AND "revokedAt" IS NULL FOR UPDATE),
    kept AS (INSERT INTO rssd_account_spent_tokens (hash,"sessionId",expires) SELECT "previousHash",id,$3 FROM was),
    beside AS (UPDATE rssd_account_spent_tokens t SET offered=false,expires=$3 FROM was WHERE t."sessionId"=was.id AND t.offered)
   UPDATE rssd_account_sessions s SET "previousHash"=NULL,"previousExpires"=NULL FROM was WHERE s.id=was.id`,sessionId,accessHash,this.services.now()+REFRESH_MS);
 }
 // The client signs out: its own tokens end, nothing else. Whichever refresh token of its sign-in it holds will do:
 // the answer to its last refresh may have been lost.
 async tokenRevoke(siteId,headers,body){
  const c=await this.context(siteId,headers),input=fields(body,['refreshToken']);
  await this.limit(c,'account:token:'+c.clientIp,60,15*MINUTE);
  if(typeof input.refreshToken==='string'&&/^rssd_rt_[-_A-Za-z0-9]{43}$/.test(input.refreshToken)){
   const id=await signInOf(this.db,p.hash(input.refreshToken));
   const ended=id&&await one(this.db,`UPDATE rssd_account_sessions SET ${ENDED} WHERE id=$1 AND kind='client' AND "siteId"=$2 AND "revokedAt" IS NULL RETURNING "accountId"`,id,siteId);
   if(ended)await this.ended(ended.accountId);
  }
  return {body:{signedIn:false}};
 }
 // The account an access token names. undefined: the request carries no such token. null: it carries one that is not good.
 async bearer(c,pool,headers){
  const value=headers?.authorization;
  if(typeof value!=='string'||!/^Bearer /i.test(value))return undefined;
  const token=value.slice(7);
  if(!/^rssd_at_[-_A-Za-z0-9]{43}$/.test(token))return null;
  const hash=p.hash(token),find=()=>one(this.db,`SELECT a.id,a.email,s."clientId",s.id AS "sessionId",s."lastSeenAt",s."previousHash" IS NOT NULL AS unsettled FROM rssd_account_sessions s JOIN rssd_accounts a ON a.id=s."accountId"
   WHERE s."accessHash"=$1 AND s."siteId"=$2 AND s.kind='client' AND s."revokedAt" IS NULL AND s."accessExpires">$3 AND a."orgId"=$4 AND a."poolId"=$5 AND a.status='active'`,
   hash,c.siteId,this.services.now(),c.orgId,pool);
  const row=await find();
  if(!row?.unsettled||await this.settle(row.sessionId,hash))return row;
  // Someone else changed the sign-in just now. If its pair was replaced or it has ended, this token is no good any more
  // and nothing was done with it.
  return find();
 }
 // Notes that a client's sign-in is in use, to within five minutes: what the account's other devices are shown as
 // "last seen", and what decides which sign-in makes way when an account has too many.
 async seen(account){
  const now=this.services.now();
  if(now-new Date(account.lastSeenAt).getTime()>5*MINUTE)await x(this.db,'UPDATE rssd_account_sessions SET "lastSeenAt"=$2::timestamptz WHERE id=$1 AND "revokedAt" IS NULL',account.sessionId,new Date(now).toISOString());
 }
 // Who the client's access token names.
 async me(siteId,headers){
  const c=await this.context(siteId,headers),account=await this.bearer(c,c.config.pool,headers);
  if(!account)fail('登录已过期',401,'account_token_invalid');
  return {body:{account:await this.told(siteId,account),client:{id:account.clientId}}};
 }

 // For other services of the same site (the AI relay, the device relay, storage): who the request's access token
 // or session cookie names, and what their membership on this site entitles them to (`entitlements`: nothing
 // without one). A client is named with its sign-in too (`sessionId`, `clientId`, `lastSeenAt`).
 // `c` is that service's own context. Nobody is signed in where the account service is off.
 // A request that shows an access token which is not good is refused, so the client knows to refresh it;
 // it is never served as an anonymous visitor.
 async identify(c,headers,cookies){
  const token=typeof headers?.authorization==='string'&&/^Bearer /i.test(headers.authorization);
  if(!token&&typeof cookies?.[cookieName(c.siteId)]!=='string')return null;
  const row=await one(this.db,'SELECT config FROM rssd_site_services WHERE "siteId"=$1 AND service=$2 AND "orgId"=$3 AND enabled',c.siteId,'account',c.orgId);
  const pool=typeof row?.config?.pool==='string'?row.config.pool:null;
  if(token){
   const account=pool?await this.bearer(c,pool,headers):null;
   if(!account)fail('登录已过期',401,'account_token_invalid');
   return {id:account.id,client:true,entitlements:await this.entitlements(c.siteId,account.id),sessionId:account.sessionId,clientId:account.clientId,lastSeenAt:account.lastSeenAt};
  }
  if(!pool)return null;
  const account=await this.signedIn(c,pool,cookies);
  return account?{id:account.id,client:false,entitlements:await this.entitlements(c.siteId,account.id)}:null;
 }
 // What the account's membership on the site entitles it to right now: nothing without one.
 async entitlements(siteId,accountId){return (await this.membership(siteId,accountId))?.entitlements||[];}
}
// The plans that entitle to something, by name: for a service that has to tell them apart in a query.
const plansWith=entitlement=>Object.keys(PLANS).filter(plan=>PLANS[plan].includes(entitlement));
module.exports={SiteAccounts,plansWith,servedAsMember,SOURCES,settings,redirectUri,challengeOf,hashPassword,verifyPassword,email,password,cookieName,codeMail,oauthCookieName,returnPath,expiry,IDENTITY_PLATFORMS};
