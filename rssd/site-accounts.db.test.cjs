'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Pool}=require('pg');
const {RssdStore}=require('./store.cjs'),{SiteServices}=require('./site-services.cjs'),{SiteAi}=require('./site-ai.cjs');
const {SiteAccounts,hashPassword,verifyPassword,email,cookieName}=require('./site-accounts.cjs');
const SECRET='test encryption key '.repeat(3),NOW=Date.parse('2026-12-14T04:00:00Z'),HOME='https://site.example',PASSWORD='correct horse battery';
let pool,db,store;
before(async()=>{
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('Tests require a dedicated rssd_*test database');
 pool=new Pool({...config,max:8});
 db={$queryRawUnsafe:async(sql,...values)=>(await pool.query(sql,values)).rows,$executeRawUnsafe:async(sql,...values)=>(await pool.query(sql,values)).rowCount,
  $transaction:async fn=>{const client=await pool.connect();try{await client.query('BEGIN');const result=await fn({$queryRawUnsafe:async(sql,...values)=>(await client.query(sql,values)).rows,$executeRawUnsafe:async(sql,...values)=>(await client.query(sql,values)).rowCount});await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}}};
 store=new RssdStore(db);
 for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await db.$executeRawUnsafe(sql);
});
after(async()=>{if(pool)await pool.end();});

const refused=(promise,code,status)=>assert.rejects(promise,error=>{assert.equal(error.code,code);if(status)assert.equal(error.status,status);return true;});
const newSite=()=>'s'+randomUUID().replace(/-/g,'').slice(0,20);
const address=()=>'reader-'+randomUUID().slice(0,8)+'@mail.example';

// One organization with one site whose account service is on, and browsers that have opened a session.
async function setup({registration=true}={}){
 const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null};
 let now=NOW;
 await store.saveWorkspace(owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
 const services=new SiteServices(store,{secret:SECRET,now:()=>now}),accounts=new SiteAccounts(store,services);
 const site=async(pool='readers',settings={})=>{
  const siteId=newSite(),access=await services.saveAccess(owner,siteId,{home:HOME,timezone:'Asia/Shanghai'});
  await accounts.save(owner,siteId,{workspaceId:'research',enabled:true,settings:{pool,registration,...settings}});
  const proxy=(ip='203.0.113.7')=>({'x-rssd-site-token':access.token,'x-rssd-client-ip':ip});
  // A browser keeps its cookies between calls, as a real one does.
  const browser=async(ip)=>{
   const opened=await accounts.session(siteId,proxy(ip),{}),cookies={[opened.cookie.name]:opened.cookie.value};
   const headers=(extra={})=>({...proxy(ip),origin:HOME,'x-rssd-csrf':opened.body.csrf,...extra});
   const keep=result=>{if(result.sessionCookie)cookies[result.sessionCookie.name]=result.sessionCookie.value;if(result.clearCookie)delete cookies[result.clearCookie];return result;};
   return {cookies,headers,csrf:opened.body.csrf,
    session:()=>accounts.session(siteId,proxy(ip),cookies),
    register:async(body,extra)=>keep(await accounts.register(siteId,headers(extra),cookies,body)),
    signIn:async(body,extra)=>keep(await accounts.signIn(siteId,headers(extra),cookies,body)),
    signOut:async()=>keep(await accounts.signOut(siteId,headers(),cookies)),
    changePassword:async body=>keep(await accounts.changePassword(siteId,headers(),cookies,body)),
    resetPassword:async body=>keep(await accounts.resetPassword(siteId,headers(),cookies,body))};
  };
  return {siteId,access,proxy,browser};
 };
 return {owner,services,accounts,site,advance:ms=>{now+=ms;}};
}
const accountId=async(f,mail)=>(await f.accounts.find(f.owner,{email:mail})).accounts[0].id;

test('a password is stored as a salted hash and checked against it',async()=>{
 const stored=await hashPassword(PASSWORD);
 assert.match(stored,/^scrypt\$16384\$8\$1\$[-_A-Za-z0-9]{22}\$[-_A-Za-z0-9]{43}$/);assert(!stored.includes(PASSWORD));
 assert.notEqual(stored,await hashPassword(PASSWORD));
 assert.equal(await verifyPassword(PASSWORD,stored),true);assert.equal(await verifyPassword(PASSWORD+'!',stored),false);
 assert.equal(await verifyPassword(PASSWORD,'plain'),false);
 assert.equal(email('  Reader@Mail.Example '),'reader@mail.example');
 for(const bad of ['','reader','reader@','@mail.example','reader@mail','a b@mail.example','reader@mail..example','x'.repeat(250)+'@mail.example',5])assert.throws(()=>email(bad),{code:'account_invalid_email'});
});

test('a visitor registers, is signed in at once, and signs out and in again',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser(),mail=address();
 assert.deepEqual((await browser.session()).body,{csrf:browser.csrf,signedIn:false,account:null,registration:true});
 const made=await browser.register({email:' '+mail.toUpperCase()+' ',password:PASSWORD});
 assert.deepEqual(made.body,{signedIn:true,account:{email:mail}});
 assert.equal(made.sessionCookie.name,cookieName(site.siteId));assert.match(made.sessionCookie.value,/^rssd_acct_[-_A-Za-z0-9]{43}$/);assert.equal(made.sessionCookie.maxAge,60*86400000);
 assert.deepEqual((await browser.session()).body.account,{email:mail});
 // Nothing that signs a visitor in is stored as it is.
 const stored=JSON.stringify(await db.$queryRawUnsafe('SELECT * FROM rssd_accounts a JOIN rssd_account_sessions s ON s."accountId"=a.id WHERE a.email=$1',mail));
 assert(!stored.includes(PASSWORD)&&!stored.includes(made.sessionCookie.value));
 assert.equal((await browser.signOut()).clearCookie,cookieName(site.siteId));
 assert.equal((await browser.session()).body.signedIn,false);
 // The cookie that was signed out stays dead even if a copy is presented again.
 assert.equal((await f.accounts.session(site.siteId,site.proxy(),{...browser.cookies,[made.sessionCookie.name]:made.sessionCookie.value})).body.signedIn,false);
 assert.deepEqual((await browser.signIn({email:mail,password:PASSWORD})).body,{signedIn:true,account:{email:mail}});
 const actions=(await db.$queryRawUnsafe('SELECT action,actor FROM rssd_audit WHERE "orgId"=$1 AND action LIKE $2 ORDER BY "createdAt",action',f.owner.orgId,'account.%')).map(row=>row.action);
 assert.deepEqual(actions.sort(),['account.register','account.sign-in']);
});

test('registration refuses a taken address, a weak password and a closed site',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser(),mail=address();
 await browser.register({email:mail,password:PASSWORD});
 const other=await site.browser('203.0.113.8');
 await refused(other.register({email:mail,password:'another password'}),'account_email_taken',409);
 await refused(other.register({email:address(),password:'short'}),'account_invalid_password',400);
 await refused(other.register({email:'not an address',password:PASSWORD}),'account_invalid_email',400);
 await refused(other.register({email:address(),password:PASSWORD,role:'admin'}),'account_invalid_request',400);
 assert.equal((await other.session()).body.signedIn,false);
 const closed=await (await setup({registration:false})).site();
 assert.equal((await (await closed.browser()).session()).body.registration,false);
 await refused((await closed.browser()).register({email:address(),password:PASSWORD}),'account_registration_closed',403);
});

test('only the site\'s proxy reaches the service, and only the site\'s pages may change anything',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser(),mail=address(),body={email:mail,password:PASSWORD};
 await refused(f.accounts.session(site.siteId,{'x-rssd-site-token':'rssd_site_wrong','x-rssd-client-ip':'203.0.113.7'},{}),'service_unavailable',403);
 await refused(f.accounts.session(site.siteId,{'x-rssd-site-token':site.access.token},{}),'service_unavailable',403);
 await refused(browser.register(body,{origin:'https://elsewhere.example'}),'account_session_required',403);
 await refused(browser.register(body,{'x-rssd-csrf':'0'.repeat(64)}),'account_session_required',403);
 await refused(f.accounts.register(site.siteId,browser.headers(),{},body),'account_session_required',403);
 await browser.register(body);
 await refused(browser.signIn(body,{origin:'https://elsewhere.example'}),'account_session_required',403);
 // A site whose account service is off answers nothing.
 await f.accounts.save(f.owner,site.siteId,{enabled:false});
 await refused(browser.session(),'service_unavailable',403);
 await f.accounts.save(f.owner,site.siteId,{enabled:true});
 assert.equal((await browser.session()).body.signedIn,true);
});

test('a failed sign-in says the same thing whatever was wrong, and repeated failures are stopped',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser(),mail=address();
 await browser.register({email:mail,password:PASSWORD});await browser.signOut();
 const message=async body=>{try{await browser.signIn(body);}catch(error){return [error.code,error.status,error.message].join('|');}};
 const wrong=await message({email:mail,password:'wrong password'});
 assert.equal(wrong,'account_sign_in_failed|401|邮箱或密码不正确');
 assert.equal(await message({email:address(),password:PASSWORD}),wrong);
 await f.accounts.setStatus(f.owner,await accountId(f,mail),{status:'disabled'});
 assert.equal(await message({email:mail,password:PASSWORD}),wrong);
 await f.accounts.setStatus(f.owner,await accountId(f,mail),{status:'active'});
 // Two failures so far for this address; a success does not add to them.
 await browser.signIn({email:mail,password:PASSWORD});await browser.signOut();
 for(let i=0;i<8;i++)await refused(browser.signIn({email:mail,password:'wrong password'}),'account_sign_in_failed',401);
 // Ten failures from this address: here even the right password waits. The account's owner, elsewhere, is not shut out.
 await refused(browser.signIn({email:mail,password:PASSWORD}),'account_rate_limited',429);
 const elsewhere=await site.browser('198.51.100.9');
 assert.equal((await elsewhere.signIn({email:mail,password:PASSWORD})).body.signedIn,true);
 f.advance(15*60000+1);
 assert.equal((await browser.signIn({email:mail,password:PASSWORD})).body.signedIn,true);
});

test('one address makes few accounts: three an hour and five a day',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser('203.0.113.50');
 for(let i=0;i<3;i++)await browser.register({email:address(),password:PASSWORD});
 await refused(browser.register({email:address(),password:PASSWORD}),'account_rate_limited',429);
 f.advance(3600000+1);
 for(let i=0;i<2;i++)await browser.register({email:address(),password:PASSWORD});
 f.advance(3600000+1);
 await refused(browser.register({email:address(),password:PASSWORD}),'account_rate_limited',429);
 assert.equal((await (await site.browser('203.0.113.51')).register({email:address(),password:PASSWORD})).body.signedIn,true);
});

test('failures for one email add up across the pool\'s sites, and every attempt from one address counts',async()=>{
 const f=await setup(),one=await f.site('readers'),two=await f.site('readers'),mail=address();
 await (await one.browser()).register({email:mail,password:PASSWORD});
 const here=await one.browser('203.0.113.60'),there=await two.browser('203.0.113.60');
 for(let i=0;i<5;i++)await refused(here.signIn({email:mail,password:'wrong password'}),'account_sign_in_failed',401);
 for(let i=0;i<5;i++)await refused(there.signIn({email:mail,password:'wrong password'}),'account_sign_in_failed',401);
 await refused(there.signIn({email:mail,password:PASSWORD}),'account_rate_limited',429);
 await refused(here.signIn({email:mail,password:PASSWORD}),'account_rate_limited',429);
 // Signing in over and over with the right password is stopped as well: each check costs the Center.
 const busy=await one.browser('203.0.113.61');
 for(let i=0;i<30;i++)await busy.signIn({email:mail,password:PASSWORD});
 await refused(busy.signIn({email:mail,password:PASSWORD}),'account_rate_limited',429);
 // An account keeps its twenty newest sessions.
 assert.equal((await f.accounts.find(f.owner,{email:mail})).accounts[0].sessions,20);
});

test('no session starts for a password that has just been replaced or an account that has just been disabled',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser(),mail=address();
 await browser.register({email:mail,password:PASSWORD});
 const id=await accountId(f,mail),c=await f.accounts.context(site.siteId,site.proxy());
 const [{passwordHash:checked}]=await db.$queryRawUnsafe('SELECT "passwordHash" FROM rssd_accounts WHERE id=$1',id);
 // A sign-in checked the old password; before its session is written, the password is changed elsewhere.
 await browser.changePassword({current:PASSWORD,password:'a new password'});
 await refused(f.accounts.open(c,{id},checked),'account_sign_in_failed',401);
 const [{passwordHash:current}]=await db.$queryRawUnsafe('SELECT "passwordHash" FROM rssd_accounts WHERE id=$1',id);
 await f.accounts.setStatus(f.owner,id,{status:'disabled'});
 await refused(f.accounts.open(c,{id},current),'account_sign_in_failed',401);
 assert.equal((await f.accounts.find(f.owner,{email:mail})).accounts[0].sessions,0);
});

test('changing the password needs the current one and ends every other session',async()=>{
 const f=await setup(),site=await f.site(),laptop=await site.browser(),phone=await site.browser('203.0.113.9'),mail=address();
 await laptop.register({email:mail,password:PASSWORD});await phone.signIn({email:mail,password:PASSWORD});
 await refused((await site.browser()).changePassword({current:PASSWORD,password:'a new password'}),'account_sign_in_required',401);
 await refused(laptop.changePassword({current:'wrong password',password:'a new password'}),'account_wrong_password',403);
 await refused(laptop.changePassword({current:PASSWORD,password:'short'}),'account_invalid_password',400);
 assert.equal((await phone.session()).body.signedIn,true);
 const changed=await laptop.changePassword({current:PASSWORD,password:'a new password'});
 assert.equal(changed.body.signedIn,true);assert.equal((await laptop.session()).body.signedIn,true);
 assert.equal((await phone.session()).body.signedIn,false);
 await refused(phone.signIn({email:mail,password:PASSWORD}),'account_sign_in_failed',401);
 assert.equal((await phone.signIn({email:mail,password:'a new password'})).body.signedIn,true);
});

test('the owner hands over a reset code that works once and ends every session',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser(),mail=address();
 await browser.register({email:mail,password:PASSWORD});
 const id=await accountId(f,mail),first=await f.accounts.resetCode(f.owner,id),issued=await f.accounts.resetCode(f.owner,id);
 assert.match(issued.code,/^rssd_reset_[-_A-Za-z0-9]{32}$/);assert.equal(issued.email,mail);assert.equal(issued.expiresAt,new Date(NOW+86400000).toISOString());
 assert(!JSON.stringify(await db.$queryRawUnsafe('SELECT * FROM rssd_account_codes WHERE "accountId"=$1',id)).includes(issued.code));
 const visitor=await site.browser('203.0.113.9');
 // A newer code replaces an older one.
 await refused(visitor.resetPassword({code:first.code,password:'a new password'}),'account_reset_code_invalid',403);
 await refused(visitor.resetPassword({code:'rssd_reset_'+'a'.repeat(32),password:'a new password'}),'account_reset_code_invalid',403);
 await refused(visitor.resetPassword({code:issued.code,password:'short'}),'account_invalid_password',400);
 const done=await visitor.resetPassword({code:issued.code,password:'a new password'});
 assert.deepEqual(done.body,{signedIn:false,account:null});
 assert.equal((await browser.session()).body.signedIn,false);
 await refused(visitor.resetPassword({code:issued.code,password:'yet another one'}),'account_reset_code_invalid',403);
 assert.equal((await visitor.signIn({email:mail,password:'a new password'})).body.signedIn,true);
 // A code that has run out is refused.
 const late=await f.accounts.resetCode(f.owner,id);f.advance(86400000+1);
 await refused(visitor.resetPassword({code:late.code,password:'yet another one'}),'account_reset_code_invalid',403);
 // A code from one pool opens nothing in another.
 const g=await setup(),here=await g.site('readers'),there=await g.site('others'),reader=await here.browser(),theirs=address();
 await reader.register({email:theirs,password:PASSWORD});
 const code=await g.accounts.resetCode(g.owner,await accountId(g,theirs));
 await refused((await there.browser()).resetPassword({code:code.code,password:'a new password'}),'account_reset_code_invalid',403);
});

test('sites in one pool share accounts but not sessions, and pools are apart',async()=>{
 const f=await setup(),one=await f.site('readers'),two=await f.site('readers'),apart=await f.site('others'),mail=address();
 const first=await one.browser();await first.register({email:mail,password:PASSWORD});
 // The same person on the pool's second site: known, but signs in there separately.
 const second=await two.browser();
 assert.equal((await f.accounts.session(two.siteId,two.proxy(),{...second.cookies,[cookieName(two.siteId)]:first.cookies[cookieName(one.siteId)]})).body.signedIn,false);
 await refused(second.register({email:mail,password:PASSWORD}),'account_email_taken',409);
 assert.equal((await second.signIn({email:mail,password:PASSWORD})).body.signedIn,true);
 // Another pool has never heard of the address.
 const third=await apart.browser();
 await refused(third.signIn({email:mail,password:PASSWORD}),'account_sign_in_failed',401);
 assert.equal((await third.register({email:mail,password:'a different password'})).body.signedIn,true);
 const overview=await f.accounts.overview(f.owner);
 assert.deepEqual(overview.pools.map(pool=>[pool.id,pool.accounts,pool.sites.sort()]),[['others',1,[apart.siteId]],['readers',1,[one.siteId,two.siteId].sort()]]);
 assert.deepEqual(overview.recent.map(row=>row.email),[mail,mail]);
 assert(!JSON.stringify(overview).includes('scrypt'));
 assert.deepEqual(overview.sites.find(site=>site.siteId===one.siteId).account,{workspaceId:'research',enabled:true,settings:{pool:'readers',registration:true}});
 await refused(f.accounts.save(f.owner,one.siteId,{settings:{pool:'others'}}),'account_pool_fixed',409);
 await refused(f.accounts.save(f.owner,one.siteId,{settings:{anything:1}}),'invalid_request',400);
 // Changing one setting keeps the other.
 assert.deepEqual((await f.accounts.save(f.owner,one.siteId,{settings:{registration:false}})).settings,{pool:'readers',registration:false});
 await refused(f.accounts.find(f.owner,{email:'not an address'}),'invalid_request',400);
 // Another organization sees and reaches none of it.
 const stranger={orgId:randomUUID(),userId:'other',admin:true,workspaceIds:null},id=await accountId(f,mail);
 assert.deepEqual((await f.accounts.find(stranger,{email:mail})).accounts,[]);
 assert.deepEqual((await f.accounts.overview(stranger)).pools,[]);
 for(const call of [f.accounts.setStatus(stranger,id,{status:'disabled'}),f.accounts.revoke(stranger,id),f.accounts.resetCode(stranger,id)])await refused(call,'not_found',404);
 await refused(f.accounts.overview({orgId:f.owner.orgId,admin:false}),'forbidden',403);
});

test('the owner finds an account, ends its sessions, and disables it',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser(),phone=await site.browser('203.0.113.9'),mail=address();
 await browser.register({email:mail,password:PASSWORD});await phone.signIn({email:mail,password:PASSWORD});
 const [found]=(await f.accounts.find(f.owner,{email:mail.toUpperCase()})).accounts;
 assert.equal(found.email,mail);assert.equal(found.status,'active');assert.equal(found.sessions,2);assert.equal(found.poolId,'readers');assert.equal(found.passwordHash,undefined);
 assert.deepEqual(await f.accounts.revoke(f.owner,found.id),{id:found.id,revoked:2});
 assert.equal((await browser.session()).body.signedIn,false);
 await browser.signIn({email:mail,password:PASSWORD});
 assert.deepEqual(await f.accounts.setStatus(f.owner,found.id,{status:'disabled'}),{id:found.id,status:'disabled'});
 assert.equal((await browser.session()).body.signedIn,false);
 await refused(f.accounts.setStatus(f.owner,found.id,{status:'gone'}),'invalid_request',400);
 const audit=(await db.$queryRawUnsafe('SELECT action,actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action IN ($2,$3)',f.owner.orgId,'account.revoke','account.disable'));
 assert.deepEqual(audit.map(row=>row.action).sort(),['account.disable','account.revoke']);assert(audit.every(row=>row.actor==='owner'&&row.payload.accountId===found.id));
});

test('a session ends on its own after sixty days',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser();
 await browser.register({email:address(),password:PASSWORD});
 f.advance(59*86400000);assert.equal((await browser.session()).body.signedIn,true);
 f.advance(86400000+1);assert.equal((await browser.session()).body.signedIn,false);
});

test('the AI relay counts a signed-in visitor against the signed-in allowance',async()=>{
 const f=await setup(),site=await f.site(),mail=address();
 const answer=()=>new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 const ai=new SiteAi(store,f.services,{fetchImpl:async()=>answer(),identify:(c,headers,cookies)=>f.accounts.identify(c,headers,cookies)});
 await ai.saveUpstream(f.owner,{baseUrl:'http://aggregator.internal:3000/v1'});
 await ai.save(f.owner,site.siteId,{workspaceId:'research',enabled:true,upstreamToken:'sk-site-upstream-token',settings:{models:['fast'],defaultModel:'fast',dailyAnonymous:1,dailySignedIn:3}});
 const browser=await site.browser(),ask=async()=>{const reply=await ai.chat(site.siteId,browser.headers(),browser.cookies,{messages:[{role:'user',content:'问'}],stream:true});for await(const chunk of reply.stream)void chunk;};
 // The visitor cookie and its token are the same for both services.
 const anonymous=(await ai.session(site.siteId,site.proxy(),browser.cookies)).body;
 assert.equal(anonymous.csrf,browser.csrf);assert.equal(anonymous.signedIn,false);assert.equal(anonymous.limit,1);
 await ask();await refused(ask(),'ai_daily_limit',429);
 await browser.register({email:mail,password:PASSWORD});
 const signedIn=(await ai.session(site.siteId,site.proxy(),browser.cookies)).body;
 assert.equal(signedIn.signedIn,true);assert.equal(signedIn.limit,3);assert.equal(signedIn.remaining,3);
 await ask();await ask();await ask();await refused(ask(),'ai_daily_limit',429);
 // The allowance follows the account to another browser.
 const phone=await site.browser('198.51.100.20');await phone.signIn({email:mail,password:PASSWORD});
 assert.equal((await ai.session(site.siteId,site.proxy('198.51.100.20'),phone.cookies)).body.remaining,0);
 // Signed out, or with the account service off, the caller is a visitor again.
 await f.accounts.save(f.owner,site.siteId,{enabled:false});
 assert.equal((await ai.session(site.siteId,site.proxy(),browser.cookies)).body.signedIn,false);
 const usage=await ai.usage(f.owner,site.siteId);
 assert.deepEqual(usage.usage.map(row=>[row.signedIn,row.requests]).sort(),[[false,1],[true,3]]);
});
