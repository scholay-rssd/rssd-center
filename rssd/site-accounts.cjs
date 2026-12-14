'use strict';
// Accounts for a site's own visitors ("通行证"). An account belongs to a pool,
// a pool to an organization; sites that name the same pool share its accounts.
// These are not Center users: they never enter the Postiz user table and open
// nothing under /rssd.
// The first version signs in with an email address and a password and sends no
// mail: an address is not verified, and a forgotten password is reset with a
// one-time code the owner hands over. The Center stores a password's scrypt
// hash and only hashes of session tokens and codes.
const {randomBytes,randomUUID,scrypt,timingSafeEqual}=require('node:crypto');
const p=require('./protocol.cjs'),{admin}=require('./store.cjs');

const MINUTE=60000,HOUR=3600000,DAY=86400000;
const SESSION_MS=60*DAY,RESET_CODE_MS=DAY,MAX_SESSIONS=20;
const SCRYPT={N:16384,r:8,p:1,length:32};
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
const fail=(message,status,code)=>p.fail(message,status,code);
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
function settings(input,previous={}){
 p.object(input,'account settings');
 if(Object.keys(input).some(key=>!['pool','registration'].includes(key)))fail('Unknown account setting',400,'invalid_request');
 const value={pool:poolId(input.pool??previous.pool),registration:input.registration??previous.registration??true};
 if(typeof value.registration!=='boolean')fail('registration must be true or false',400,'invalid_request');
 return value;
}
function fields(body,names){
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!names.includes(key)))fail('请求格式不正确',400,'account_invalid_request');
 return body;
}
const shown=account=>({email:account.email});
const cookieName=siteId=>'__Host-rssd-account-'+siteId;

class SiteAccounts{
 constructor(store,services){this.store=store;this.db=store.db;this.services=services;}
 audit(orgId,actor,action,payload){return x(this.db,'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',orgId,randomUUID(),actor,action,JSON.stringify(payload));}

 // Owner settings: which pool a site's accounts live in, and whether visitors may register.
 async save(ctx,siteId,input){
  admin(ctx);p.object(input,'account service');
  const previous=await this.services.row(ctx,siteId,'account'),config=settings(input.settings??{},previous?.config);
  // Moving a site to another pool would strand its accounts' sessions and usage.
  if(previous?.config?.pool&&previous.config.pool!==config.pool)fail('A site keeps the account pool it started with',409,'account_pool_fixed');
  const saved=await this.services.save(ctx,siteId,'account',{workspaceId:input.workspaceId??previous?.workspaceId,enabled:input.enabled??previous?.enabled??false,config});
  await x(this.db,'INSERT INTO rssd_account_pools ("orgId",id) VALUES ($1,$2) ON CONFLICT DO NOTHING',ctx.orgId,config.pool);
  return {...saved,settings:config};
 }
 async overview(ctx){
  admin(ctx);
  const {sites,services}=await this.services.list(ctx);
  const pools=await q(this.db,`SELECT o.id,count(a.id)::integer AS accounts,count(a.id) FILTER (WHERE a.status='disabled')::integer AS disabled
   FROM rssd_account_pools o LEFT JOIN rssd_accounts a ON a."orgId"=o."orgId" AND a."poolId"=o.id WHERE o."orgId"=$1 GROUP BY o.id ORDER BY o.id`,ctx.orgId);
  const recent=await q(this.db,'SELECT id,"poolId",email,status,"createdSiteId","createdAt" FROM rssd_accounts WHERE "orgId"=$1 ORDER BY "createdAt" DESC,id LIMIT 20',ctx.orgId);
  return {pools:pools.map(pool=>({...pool,sites:services.filter(row=>row.service==='account'&&row.config.pool===pool.id).map(row=>row.siteId)})),recent,
   sites:sites.map(site=>{const row=services.find(item=>item.siteId===site.siteId&&item.service==='account');return {siteId:site.siteId,account:row?{workspaceId:row.workspaceId,enabled:row.enabled,settings:row.config}:null};})};
 }
 async find(ctx,query){
  admin(ctx);let address;try{address=email(query?.email);}catch{fail('Invalid email',400,'invalid_request');}
  return {accounts:await q(this.db,`SELECT a.id,a."poolId",a.email,a.status,a."createdSiteId",a."createdAt",a."lastSignInAt",
   (SELECT count(*)::integer FROM rssd_account_sessions s WHERE s."accountId"=a.id AND s."revokedAt" IS NULL AND s.expires>$3) AS sessions
   FROM rssd_accounts a WHERE a."orgId"=$1 AND a.email=$2 ORDER BY a."poolId"`,ctx.orgId,address,this.services.now())};
 }
 async owned(ctx,id){
  admin(ctx);p.id(id,'account');
  return await one(this.db,'SELECT id,"poolId",email,status FROM rssd_accounts WHERE id=$1 AND "orgId"=$2',id,ctx.orgId)||fail('Account not found',404,'not_found');
 }
 revokeAll(accountId){return x(this.db,'UPDATE rssd_account_sessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE "accountId"=$1 AND "revokedAt" IS NULL',accountId);}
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
  // A new code replaces every earlier one; used and expired codes are not kept.
  await x(this.db,'DELETE FROM rssd_account_codes WHERE "accountId"=$1 AND kind=$2',id,'reset');
  await x(this.db,'INSERT INTO rssd_account_codes (id,"accountId",kind,"codeHash",expires) VALUES ($1,$2,$3,$4,$5)',randomUUID(),id,'reset',p.hash(code),expires);
  await this.audit(ctx.orgId,ctx.userId||'owner','account.reset-code',{accountId:id,poolId:account.poolId});
  return {id,email:account.email,code,expiresAt:new Date(expires).toISOString()};
 }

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
  const now=this.services.now(),row=await one(this.db,`SELECT s.id AS "sessionId",s."lastSeenAt",a.id,a.email FROM rssd_account_sessions s JOIN rssd_accounts a ON a.id=s."accountId"
   WHERE s."tokenHash"=$1 AND s."siteId"=$2 AND s.kind='web' AND s."revokedAt" IS NULL AND s.expires>$3 AND a."orgId"=$4 AND a."poolId"=$5 AND a.status='active'`,p.hash(token),c.siteId,now,c.orgId,pool);
  if(row&&now-new Date(row.lastSeenAt).getTime()>HOUR)await x(this.db,'UPDATE rssd_account_sessions SET "lastSeenAt"=$2::timestamptz WHERE id=$1',row.sessionId,new Date(now).toISOString());
  return row;
 }
 // Starts a session for the account as it was just checked: `passwordHash` is the hash the caller verified or wrote.
 // If the password was changed or the account disabled in between, no session starts, so nothing outlives revokeAll.
 async open(c,account,passwordHash){
  const token='rssd_acct_'+randomBytes(32).toString('base64url'),now=this.services.now(),at=new Date(now).toISOString();
  const made=await x(this.db,`INSERT INTO rssd_account_sessions (id,"accountId","siteId",kind,"tokenHash",expires,"createdAt","lastSeenAt")
   SELECT $1,a.id,$3,'web',$4,$5,$6::timestamptz,$6::timestamptz FROM rssd_accounts a WHERE a.id=$2 AND a."passwordHash"=$7 AND a.status='active'`,
   randomUUID(),account.id,c.siteId,p.hash(token),now+SESSION_MS,at,passwordHash);
  if(!made)fail('请重新登录',401,'account_sign_in_failed');
  // Sessions that have ended are not kept, and an account holds at most MAX_SESSIONS: the oldest make way.
  await x(this.db,'DELETE FROM rssd_account_sessions WHERE "accountId"=$1 AND ("revokedAt" IS NOT NULL OR expires<=$2)',account.id,now);
  await x(this.db,`DELETE FROM rssd_account_sessions WHERE id IN (SELECT id FROM rssd_account_sessions WHERE "accountId"=$1 ORDER BY "createdAt" DESC,id OFFSET $2)`,account.id,MAX_SESSIONS);
  await x(this.db,'UPDATE rssd_accounts SET "lastSignInAt"=$2::timestamptz WHERE id=$1',account.id,at);
  return {name:cookieName(c.siteId),value:token,maxAge:SESSION_MS};
 }
 // Every change must come from the site's own pages, with the visitor's token.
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
  return {cookie,body:{csrf:this.services.csrf(c,visitor),signedIn:Boolean(account),account:account?shown(account):null,registration:c.config.registration}};
 }
 async register(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  if(!c.config.registration)fail('本站暂未开放注册',403,'account_registration_closed');
  const input=fields(body,['email','password']),address=email(input.email),secret=password(input.password);
  // An address is not confirmed, so an account is cheap to make and each one has its own AI allowance:
  // one network address makes few of them.
  await this.limit(c,'account:register:'+c.clientIp,3,HOUR);await this.limit(c,'account:register-day:'+c.day+':'+c.clientIp,5,2*DAY);
  const id=randomUUID(),hash=await hashPassword(secret),made=await x(this.db,`INSERT INTO rssd_accounts (id,"orgId","poolId",email,"passwordHash","createdSiteId") VALUES ($1,$2,$3,$4,$5,$6)
   ON CONFLICT ("orgId","poolId",email) DO NOTHING`,id,c.orgId,c.config.pool,address,hash,siteId);
  if(!made)fail('这个邮箱已经注册，请直接登录',409,'account_email_taken');
  await this.audit(c.orgId,'account:'+id,'account.register',{accountId:id,poolId:c.config.pool,siteId});
  return {sessionCookie:await this.open(c,{id},hash),body:{signedIn:true,account:{email:address}}};
 }
 async signIn(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  const input=fields(body,['email','password']),address=email(input.email);
  if(typeof input.password!=='string'||input.password.length>200)fail('邮箱或密码不正确',401,'account_sign_in_failed');
  // Every attempt from one address counts, right or wrong: checking a password is costly.
  await this.limit(c,'account:sign-in:address:'+c.clientIp,30,15*MINUTE);
  // Failures for one email are counted for the pool, and a success gives its attempt back. Ten from one address
  // stop that address; it takes a hundred in an hour, from anywhere, to make the right password wait too.
  const pool=this.pool(c),keys=['account:sign-in:email:'+address+':'+c.clientIp,'account:sign-in:email:'+address];
  await this.limit(pool,keys[0],10,15*MINUTE);await this.limit(pool,keys[1],100,HOUR);
  const account=await one(this.db,'SELECT id,email,"passwordHash",status FROM rssd_accounts WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3',c.orgId,c.config.pool,address);
  const matches=await verifyPassword(input.password,account?account.passwordHash:await NOBODY);
  // An unknown address, a wrong password and a disabled account are told apart nowhere.
  if(!account||!matches||account.status!=='active')fail('邮箱或密码不正确',401,'account_sign_in_failed');
  await Promise.all(keys.map(key=>this.services.giveBack(pool,key)));
  const sessionCookie=await this.open(c,account,account.passwordHash);
  await this.audit(c.orgId,'account:'+account.id,'account.sign-in',{accountId:account.id,poolId:c.config.pool,siteId});
  return {sessionCookie,body:{signedIn:true,account:shown(account)}};
 }
 async signOut(siteId,headers,cookies){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  const account=await this.signedIn(c,c.config.pool,cookies);
  if(account)await x(this.db,'UPDATE rssd_account_sessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE id=$1',account.sessionId);
  return {clearCookie:cookieName(siteId),body:{signedIn:false,account:null}};
 }
 async setPassword(c,accountId,secret,action,siteId){
  const hash=await hashPassword(secret);
  await x(this.db,'UPDATE rssd_accounts SET "passwordHash"=$2 WHERE id=$1',accountId,hash);
  // Whoever held a session or a token before the change loses it.
  await this.revokeAll(accountId);
  await this.audit(c.orgId,'account:'+accountId,action,{accountId,poolId:c.config.pool,siteId});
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
  if(typeof input.current!=='string'||input.current.length>200||!await verifyPassword(input.current,stored.passwordHash))fail('当前密码不正确',403,'account_wrong_password');
  const hash=await this.setPassword(c,account.id,secret,'account.password-change',siteId);
  return {sessionCookie:await this.open(c,account,hash),body:{signedIn:true,account:shown(account)}};
 }
 async resetPassword(siteId,headers,cookies,body){
  const c=await this.context(siteId,headers);this.page(c,headers,cookies);
  const input=fields(body,['code','password']),secret=password(input.password);
  await this.limit(c,'account:reset:'+c.clientIp,10,HOUR);
  const refuse=()=>fail('重置码无效或已过期',403,'account_reset_code_invalid');
  if(typeof input.code!=='string'||!/^rssd_reset_[-_A-Za-z0-9]{32}$/.test(input.code))refuse();
  // Used at most once, even by two requests at the same moment.
  const code=await one(this.db,`UPDATE rssd_account_codes k SET "usedAt"=CURRENT_TIMESTAMP FROM rssd_accounts a
   WHERE k."codeHash"=$1 AND k.kind='reset' AND k."usedAt" IS NULL AND k.expires>$2 AND a.id=k."accountId" AND a."orgId"=$3 AND a."poolId"=$4 AND a.status='active' RETURNING a.id`,
   p.hash(input.code),this.services.now(),c.orgId,c.config.pool);
  if(!code)refuse();
  await this.setPassword(c,code.id,secret,'account.password-reset',siteId);
  return {clearCookie:cookieName(siteId),body:{signedIn:false,account:null}};
 }

 // For other services of the same site (the AI relay): who the request's session cookie names.
 // `c` is that service's own context. Nobody is signed in where the account service is off.
 async identify(c,headers,cookies){
  if(typeof cookies?.[cookieName(c.siteId)]!=='string')return null;
  const row=await one(this.db,'SELECT config FROM rssd_site_services WHERE "siteId"=$1 AND service=$2 AND "orgId"=$3 AND enabled',c.siteId,'account',c.orgId);
  if(typeof row?.config?.pool!=='string')return null;
  const account=await this.signedIn(c,row.config.pool,cookies);
  return account?{id:account.id,client:false}:null;
 }
}
module.exports={SiteAccounts,settings,hashPassword,verifyPassword,email,password,cookieName};
