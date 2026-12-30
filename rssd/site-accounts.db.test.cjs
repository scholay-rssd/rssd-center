'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Pool}=require('pg');
const {RssdStore}=require('./store.cjs'),{SiteServices}=require('./site-services.cjs'),{SiteAi}=require('./site-ai.cjs');
const {SiteAccounts,hashPassword,verifyPassword,email,cookieName,redirectUri,challengeOf,oauthCookieName,returnPath,expiry,settings:accountSettings}=require('./site-accounts.cjs');
const protocol=require('./protocol.cjs'),{MEMBERSHIP,hasPaymentSecrets}=require('./site-payments.cjs');
const SECRET='test encryption key '.repeat(3),NOW=Date.parse('2026-12-14T04:00:00Z'),HOME='https://site.example',PASSWORD='correct horse battery';
const HOUR=3600000,DAY=24*HOUR;
// How long a request to refresh may be late: two minutes (site-accounts.cjs).
const LATE=120000;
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
async function setup({registration=true,mailer=null,connects}={}){
 const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null};
 let now=NOW;
 await store.saveWorkspace(owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
 const services=new SiteServices(store,{secret:SECRET,now:()=>now}),accounts=new SiteAccounts(store,services,{mailer,...(connects?{connects}:{})});
 const site=async(pool='readers',settings={},more={})=>{
  const siteId=newSite(),access=await services.saveAccess(owner,siteId,{home:HOME,timezone:'Asia/Shanghai'});
  await accounts.save(owner,siteId,{workspaceId:'research',enabled:true,settings:{pool,registration,...settings},...more});
  const proxy=(ip='203.0.113.7')=>({'x-rssd-site-token':access.token,'x-rssd-client-ip':ip});
  // A browser keeps its cookies between calls, as a real one does.
  const browser=async(ip)=>{
   const opened=await accounts.session(siteId,proxy(ip),{}),cookies={[opened.cookie.name]:opened.cookie.value};
   const headers=(extra={})=>({...proxy(ip),origin:HOME,'x-rssd-csrf':opened.body.csrf,...extra});
   const keep=result=>{if(result.sessionCookie)cookies[result.sessionCookie.name]=result.sessionCookie.value;if(result.clearCookie)delete cookies[result.clearCookie];
    if(result.oauthCookie)cookies[result.oauthCookie.name]=result.oauthCookie.value;if(result.clearOauth)delete cookies[result.clearOauth];return result;};
   return {cookies,headers,csrf:opened.body.csrf,
    session:()=>accounts.session(siteId,proxy(ip),cookies),
    register:async(body,extra)=>keep(await accounts.register(siteId,headers(extra),cookies,body)),
    signIn:async(body,extra)=>keep(await accounts.signIn(siteId,headers(extra),cookies,body)),
    signOut:async()=>keep(await accounts.signOut(siteId,headers(),cookies)),
    changePassword:async body=>keep(await accounts.changePassword(siteId,headers(),cookies,body)),
    resetPassword:async body=>keep(await accounts.resetPassword(siteId,headers(),cookies,body)),
    deleteAccount:async(body,extra)=>keep(await accounts.deleteAccount(siteId,headers(extra),cookies,body)),
    emailCode:body=>accounts.emailCode(siteId,headers(),cookies,body),
    // The two addresses of a platform sign-in are opened by the browser itself: no page, no CSRF value.
    oauthStart:async(query={},platform='linuxdo')=>keep(await accounts.oauthStart(siteId,platform,proxy(ip),cookies,query)),
    oauthCallback:async(query,platform='linuxdo')=>keep(await accounts.oauthCallback(siteId,platform,proxy(ip),cookies,query)),
    credentials:body=>accounts.credentials(siteId,headers(),cookies,body),
    authorizeCheck:body=>accounts.authorizeCheck(siteId,headers(),cookies,body),
    authorize:(body,extra)=>accounts.authorize(siteId,headers(extra),cookies,body)};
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
 assert.deepEqual((await browser.session()).body,{csrf:browser.csrf,signedIn:false,account:null,registration:true,emailCodes:false,providers:[],notice:true});
 const made=await browser.register({email:' '+mail.toUpperCase()+' ',password:PASSWORD});
 assert.deepEqual(made.body,{signedIn:true,account:{email:mail}});
 assert.equal(made.sessionCookie.name,cookieName(site.siteId));assert.match(made.sessionCookie.value,/^rssd_acct_[-_A-Za-z0-9]{43}$/);assert.equal(made.sessionCookie.maxAge,60*86400000);
 assert.deepEqual((await browser.session()).body.account,{email:mail,identities:[],membership:null,improve:true});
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
 assert.deepEqual(overview.sites.find(site=>site.siteId===one.siteId).account,{workspaceId:'research',enabled:true,settings:{clients:[],pool:'readers',registration:true,emailCodes:false,mailName:null,identities:{},membership:MEMBERSHIP},hasIdentitySecret:{},hasPaymentSecret:hasPaymentSecrets()});
 await refused(f.accounts.save(f.owner,one.siteId,{settings:{pool:'others'}}),'account_pool_fixed',409);
 await refused(f.accounts.save(f.owner,one.siteId,{settings:{anything:1}}),'invalid_request',400);
 // Changing one setting keeps the other.
 assert.deepEqual((await f.accounts.save(f.owner,one.siteId,{settings:{registration:false}})).settings,{pool:'readers',registration:false,clients:[],emailCodes:false,mailName:null,identities:{},membership:MEMBERSHIP});
 await refused(f.accounts.find(f.owner,{email:'not an address'}),'invalid_request',400);
 // Another organization sees and reaches none of it.
 const stranger={orgId:randomUUID(),userId:'other',admin:true,workspaceIds:null},id=await accountId(f,mail);
 assert.deepEqual((await f.accounts.find(stranger,{email:mail})).accounts,[]);
 assert.deepEqual((await f.accounts.overview(stranger)).pools,[]);
 // One at a time: a rejection nobody is waiting for yet would fail the test on its own.
 for(const call of [()=>f.accounts.setStatus(stranger,id,{status:'disabled'}),()=>f.accounts.revoke(stranger,id),()=>f.accounts.resetCode(stranger,id)])await refused(call(),'not_found',404);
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

// --- clients ---------------------------------------------------------------

const CLIENT={id:'ime',name:'输入法',redirectUris:['xsime://sign-in','http://127.0.0.1:53682/callback']};
const VERIFIER='v'.repeat(43);
const ask=(extra={})=>({clientId:'ime',redirectUri:'xsime://sign-in',codeChallenge:challengeOf(VERIFIER),codeChallengeMethod:'S256',state:'state-0123456789',...extra});
// A site with one client, a signed-in browser, and the client's own calls (no cookie, no Origin).
async function clientSetup(){
 const f=await setup(),site=await f.site('readers',{clients:[CLIENT]}),browser=await site.browser(),mail=address();
 await browser.register({email:mail,password:PASSWORD});
 const code=async(extra)=>new URL((await browser.authorize(ask(extra))).body.callback).searchParams.get('code');
 const token=(body,ip='198.51.100.77')=>f.accounts.token(site.siteId,site.proxy(ip),body);
 const signIn=async()=>(await token({grantType:'authorization_code',code:await code(),codeVerifier:VERIFIER,clientId:'ime',redirectUri:'xsime://sign-in'})).body;
 const me=access=>f.accounts.me(site.siteId,{...site.proxy('198.51.100.77'),authorization:'Bearer '+access});
 return {f,site,browser,mail,code,token,signIn,me};
}

test('a client is sent back only to its own scheme or to the device itself',()=>{
 for(const good of ['xsime://sign-in','com.example.app:/callback','http://127.0.0.1:53682/callback','http://localhost/cb','http://[::1]:8000/'])assert.equal(redirectUri(good),good);
 for(const bad of ['https://evil.example/cb','http://evil.example/cb','http://user@127.0.0.1/cb','javascript:alert(1)','data:text/html,x','file:///etc/passwd','xsime://sign-in#frag','x://short','no scheme',5,'a'.repeat(301),
  'googlechromes://evil.example/x','microsoft-edge:https://evil.example/','x-safari-https://evil.example/','intent://evil.example/x','view-source:https://evil.example/','xsime://user:pw@host/x'])
  assert.throws(()=>redirectUri(bad),{code:'invalid_request'},String(bad));
});

test('the owner lists a site\'s clients, and the list is checked',async()=>{
 const f=await setup(),site=await f.site();
 const saved=await f.accounts.save(f.owner,site.siteId,{settings:{clients:[CLIENT]}});
 assert.deepEqual(saved.settings,{pool:'readers',registration:true,clients:[CLIENT],emailCodes:false,mailName:null,identities:{},membership:MEMBERSHIP});
 // Other settings keep the list.
 assert.deepEqual((await f.accounts.save(f.owner,site.siteId,{settings:{registration:false}})).settings.clients,[CLIENT]);
 for(const bad of [[{...CLIENT,redirectUris:['https://evil.example/cb']}],[{...CLIENT,redirectUris:[]}],[{...CLIENT,id:'Bad Id'}],[CLIENT,CLIENT],[{...CLIENT,secret:'x'}],[{...CLIENT,name:'a | b'}],'ime'])
  await refused(f.accounts.save(f.owner,site.siteId,{settings:{clients:bad}}),'invalid_request',400);
});

test('a client signs its user in through the site and gets tokens it can use',async()=>{
 const {f,site,browser,mail,token,me}=await clientSetup();
 assert.deepEqual((await browser.authorizeCheck(ask())).body,{client:{id:'ime',name:'输入法'},signedIn:true,account:{email:mail}});
 const callback=new URL((await browser.authorize(ask())).body.callback),code=callback.searchParams.get('code');
 assert.equal(callback.protocol+'//'+callback.host,'xsime://sign-in');assert.equal(callback.searchParams.get('state'),'state-0123456789');assert.match(code,/^rssd_code_[-_A-Za-z0-9]{43}$/);
 const tokens=(await token({grantType:'authorization_code',code,codeVerifier:VERIFIER,clientId:'ime',redirectUri:'xsime://sign-in',deviceName:'书房的电脑'})).body;
 assert.deepEqual(Object.keys(tokens).sort(),['accessToken','account','expiresIn','refreshToken','tokenType']);
 assert.match(tokens.accessToken,/^rssd_at_[-_A-Za-z0-9]{43}$/);assert.match(tokens.refreshToken,/^rssd_rt_[-_A-Za-z0-9]{43}$/);
 assert.equal(tokens.expiresIn,3600);assert.equal(tokens.tokenType,'Bearer');assert.deepEqual(tokens.account,{email:mail,identities:[],membership:null,improve:true});
 assert.deepEqual((await me(tokens.accessToken)).body,{account:{email:mail,identities:[],membership:null,improve:true},client:{id:'ime'}});
 // Neither token nor the code is stored as it is.
 const rows=await db.$queryRawUnsafe('SELECT s."tokenHash",s."accessHash",k."codeHash" FROM rssd_account_sessions s JOIN rssd_account_codes k ON k."accountId"=s."accountId" WHERE s.kind=$1 AND s."accountId"=$2','client',await accountId(f,mail));
 const stored=JSON.stringify(rows);assert.equal(rows.length,1);
 assert(!stored.includes(tokens.accessToken)&&!stored.includes(tokens.refreshToken)&&!stored.includes(code));
 // The access token ends after an hour, on this site only.
 const other=await f.site('readers',{clients:[CLIENT]});
 await refused(f.accounts.me(other.siteId,{...other.proxy(),authorization:'Bearer '+tokens.accessToken}),'account_token_invalid',401);
 f.advance(3600000+1);
 await refused(me(tokens.accessToken),'account_token_invalid',401);
 await refused(me('rssd_at_'+'x'.repeat(43)),'account_token_invalid',401);
 await refused(f.accounts.me(site.siteId,site.proxy()),'account_token_invalid',401);
 const actions=(await db.$queryRawUnsafe('SELECT action FROM rssd_audit WHERE "orgId"=$1 AND action LIKE $2',f.owner.orgId,'account.client%')).map(row=>row.action).sort();
 assert.deepEqual(actions,['account.client-authorize','account.client-sign-in']);
});

test('asking for a sign-in is refused for an unknown client, another address, or without PKCE',async()=>{
 const {f,site,browser}=await clientSetup();
 await refused(browser.authorize(ask({clientId:'other'})),'account_client_unknown',400);
 await refused(browser.authorize(ask({redirectUri:'xsime://elsewhere'})),'account_client_unknown',400);
 await refused(browser.authorizeCheck(ask({redirectUri:'https://evil.example/cb'})),'account_client_unknown',400);
 await refused(browser.authorize(ask({codeChallengeMethod:'plain'})),'account_invalid_request',400);
 await refused(browser.authorize(ask({codeChallenge:'short'})),'account_invalid_request',400);
 await refused(browser.authorize(ask({state:'x'})),'account_invalid_request',400);
 await refused(browser.authorize({...ask(),scope:'all'}),'account_invalid_request',400);
 // Only the site's own page, with a signed-in visitor, can agree.
 await refused(browser.authorize(ask(),{origin:'https://evil.example'}),'account_session_required',403);
 await refused(browser.authorize(ask(),{'x-rssd-csrf':'wrong'}),'account_session_required',403);
 const stranger=await site.browser('203.0.113.99');
 assert.deepEqual((await stranger.authorizeCheck(ask())).body,{client:{id:'ime',name:'输入法'},signedIn:false,account:null});
 await refused(stranger.authorize(ask()),'account_sign_in_required',401);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_account_codes k JOIN rssd_accounts a ON a.id=k."accountId" WHERE a."orgId"=$1',f.owner.orgId))[0].n,0);
});

test('no code is made from a session that has just been ended, and none made earlier outlives it',async()=>{
 const {f,site,browser,mail,code,token}=await clientSetup(),id=await accountId(f,mail);
 const pending=await code();
 // "Sign out everywhere" lands between the page's check and the code being written: the stale session makes none.
 const c=await f.accounts.context(site.siteId,site.proxy()),stale=await f.accounts.signedIn(c,'readers',browser.cookies);
 await f.accounts.revoke(f.owner,id);
 assert.equal(await f.accounts.locked(id,tx=>tx.$executeRawUnsafe(`INSERT INTO rssd_account_codes (id,"accountId",kind,"codeHash",expires,details)
  SELECT $1,s."accountId",'client',$3,$4,$5::jsonb FROM rssd_account_sessions s WHERE s.id=$2 AND s."revokedAt" IS NULL`,randomUUID(),stale.sessionId,'h'+randomUUID(),NOW+60000,'{}')),0);
 await refused(browser.authorize(ask()),'account_sign_in_required',401);
 await refused(token({grantType:'authorization_code',code:pending,codeVerifier:VERIFIER,clientId:'ime',redirectUri:'xsime://sign-in'}),'account_grant_invalid',400);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_account_sessions WHERE "accountId"=$1 AND "revokedAt" IS NULL',id))[0].n,0);
});

test('a code works once, only with its verifier, its client and its address, and only for five minutes',async()=>{
 const {f,site,code,token}=await clientSetup();
 const trade=(value,extra={})=>token({grantType:'authorization_code',code:value,codeVerifier:VERIFIER,clientId:'ime',redirectUri:'xsime://sign-in',...extra});
 // A wrong verifier spends the code: whoever intercepted it cannot try again, and neither can the client.
 const first=await code();
 await refused(trade(first,{codeVerifier:'w'.repeat(43)}),'account_grant_invalid',400);
 await refused(trade(first),'account_grant_invalid',400);
 await refused(trade(await code(),{redirectUri:'http://127.0.0.1:53682/callback'}),'account_grant_invalid',400);
 await refused(trade(await code(),{clientId:'other'}),'account_grant_invalid',400);
 await refused(trade('rssd_code_'+'x'.repeat(43)),'account_grant_invalid',400);
 await refused(trade(await code(),{codeVerifier:'short'}),'account_grant_invalid',400);
 // On another site of the pool the code is nothing.
 const other=await f.site('readers',{clients:[CLIENT]}),elsewhere=await code();
 await refused(f.accounts.token(other.siteId,other.proxy(),{grantType:'authorization_code',code:elsewhere,codeVerifier:VERIFIER,clientId:'ime',redirectUri:'xsime://sign-in'}),'account_grant_invalid',400);
 const late=await code();f.advance(5*60000+1);
 await refused(trade(late),'account_grant_invalid',400);
 const good=await code();
 assert.equal((await trade(good)).body.tokenType,'Bearer');
 await refused(trade(good),'account_grant_invalid',400);
 await refused(token({grantType:'password',email:'a@b.example',password:PASSWORD}),'account_invalid_request',400);
 await refused(f.accounts.token(site.siteId,{'x-rssd-site-token':'wrong','x-rssd-client-ip':'198.51.100.77'},{grantType:'authorization_code'}),'service_unavailable',403);
});

test('a refresh token is replaced at each use, and replaying an old one ends that client\'s sign-in',async()=>{
 const {f,mail,token,signIn,me}=await clientSetup();
 const first=await signIn(),refresh=(value,clientId='ime')=>token({grantType:'refresh_token',refreshToken:value,clientId});
 const second=(await refresh(first.refreshToken)).body;
 assert.notEqual(second.refreshToken,first.refreshToken);assert.notEqual(second.accessToken,first.accessToken);assert.deepEqual(second.account,{email:mail,identities:[],membership:null,improve:true});
 // The access token it replaced stops at once.
 await refused(me(first.accessToken),'account_token_invalid',401);
 assert.equal((await me(second.accessToken)).body.account.email,mail);
 await refused(refresh(second.refreshToken,'other'),'account_grant_invalid',400);
 const third=(await refresh(second.refreshToken)).body;
 assert.equal((await me(third.accessToken)).body.account.email,mail);
 // Someone presents a token that was used up two minutes ago, or any time before: this client is signed out, tokens and all.
 f.advance(LATE);await refused(refresh(first.refreshToken),'account_grant_invalid',400);
 await refused(refresh(third.refreshToken),'account_grant_invalid',400);
 await refused(me(third.accessToken),'account_token_invalid',401);
 assert.deepEqual((await db.$queryRawUnsafe('SELECT action FROM rssd_audit WHERE "orgId"=$1 AND action=$2',f.owner.orgId,'account.client-token-replayed')).length,1);
 // A refresh token lasts ninety days.
 const again=await signIn();f.advance(89*86400000);
 const kept=(await refresh(again.refreshToken)).body;f.advance(90*86400000+1);
 await refused(refresh(kept.refreshToken),'account_grant_invalid',400);
 await refused(refresh('rssd_rt_'+'x'.repeat(43)),'account_grant_invalid',400);
});

test('a client that lost the answer to a refresh asks again with the token it has, until the new pair is used',async()=>{
 const {f,site,mail,token,signIn,me}=await clientSetup(),id=await accountId(f,mail);
 const refresh=async value=>(await token({grantType:'refresh_token',refreshToken:value,clientId:'ime'})).body;
 const replays=async()=>(await db.$queryRawUnsafe('SELECT payload FROM rssd_audit WHERE "orgId"=$1 AND action=$2',f.owner.orgId,'account.client-token-replayed')).length;
 const live=async()=>(await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_account_sessions WHERE "accountId"=$1 AND kind=$2 AND "revokedAt" IS NULL',id,'client'))[0].n;
 // The answer was lost, twice in a row. The client still has the token it asked with, and the third answer arrives.
 const first=await signIn(),lost=[await refresh(first.refreshToken),await refresh(first.refreshToken)],second=await refresh(first.refreshToken);
 assert.equal(new Set([first,...lost,second].map(pair=>pair.refreshToken)).size,4);
 assert.equal((await me(second.accessToken)).body.account.email,mail);assert.equal(await live(),1);
 // One access token was good at any time: what was lost opens nothing, and trying it changed nothing.
 for(const pair of [first,...lost])await refused(me(pair.accessToken),'account_token_invalid',401);
 assert.equal((await me(second.accessToken)).body.account.email,mail);
 // The new access token was used, so the answer had arrived. The token before it is used up now, and two minutes later ends the sign-in when it is shown.
 f.advance(LATE);assert.equal(await replays(),0);await refused(refresh(first.refreshToken),'account_grant_invalid',400);
 await refused(me(second.accessToken),'account_token_invalid',401);await refused(refresh(second.refreshToken),'account_grant_invalid',400);
 assert.equal(await replays(),1);assert.equal(await live(),0);
 // Using the new refresh token says the same as using the new access token.
 const third=await signIn(),fourth=await refresh(third.refreshToken),fifth=await refresh(fourth.refreshToken);
 f.advance(LATE);await refused(refresh(third.refreshToken),'account_grant_invalid',400);
 await refused(me(fifth.accessToken),'account_token_invalid',401);assert.equal(await replays(),2);assert.equal(await live(),0);
 // Any service a client calls with its access token counts as its first use, the AI relay's look at the caller too.
 const seventh=await signIn(),eighth=await refresh(seventh.refreshToken),headers={...site.proxy('198.51.100.77'),authorization:'Bearer '+eighth.accessToken};
 assert.equal((await f.accounts.identify(await f.accounts.context(site.siteId,headers),headers,{})).id,id);
 f.advance(LATE);await refused(refresh(seventh.refreshToken),'account_grant_invalid',400);assert.equal(await replays(),3);
 // A client may sign out with whichever refresh token it has: the one before a pair it never saw, the one of a pair
 // that another replaced, one that is used up.
 const over=async(held,...others)=>{
  await f.accounts.tokenRevoke(site.siteId,site.proxy(),{refreshToken:held.refreshToken});
  for(const pair of [held,...others]){await refused(refresh(pair.refreshToken),'account_grant_invalid',400);await refused(me(pair.accessToken),'account_token_invalid',401);}
  assert.equal(await live(),0);assert.equal(await replays(),3);
 };
 const ninth=await signIn();await over(ninth,await refresh(ninth.refreshToken));
 f.advance(HOUR);const tenth=await signIn(),older=await refresh(tenth.refreshToken);await over(older,await refresh(tenth.refreshToken),tenth);
 const last=await signIn(),newer=await refresh(last.refreshToken);await me(newer.accessToken);await over(last,newer);
});

test('a request to refresh that comes late, or crosses the next one, costs nobody the sign-in',async()=>{
 const {f,mail,token,signIn,me}=await clientSetup(),id=await accountId(f,mail);
 const refresh=async value=>(await token({grantType:'refresh_token',refreshToken:value,clientId:'ime'})).body,works=async pair=>assert.equal((await me(pair.accessToken)).body.account.email,mail);
 const replays=async()=>(await db.$queryRawUnsafe('SELECT payload FROM rssd_audit WHERE "orgId"=$1 AND action=$2',f.owner.orgId,'account.client-token-replayed')).length;
 // The client gave up waiting, asked again and uses the answer. Now its first request arrives: it is told to come back later, and that is all.
 const first=await signIn(),second=await refresh(first.refreshToken);await works(second);
 f.advance(LATE-1);await refused(refresh(first.refreshToken),'account_rate_limited',429);
 await works(second);const third=await refresh(second.refreshToken);await works(third);
 // It arrives before the client has used the answer: the pair the client holds is not the newest any more. Its access
 // token is no good, and its refresh token still is.
 const mine=await refresh(third.refreshToken),lost=await refresh(third.refreshToken),unseen=await refresh(third.refreshToken);
 await refused(me(mine.accessToken),'account_token_invalid',401);
 f.advance(DAY);const next=await refresh(mine.refreshToken);
 // From there on that is the pair in use: the others given for the same token, and that token, are used up. For two minutes they are only refused.
 for(const pair of [third,lost,unseen])await refused(refresh(pair.refreshToken),'account_rate_limited',429);
 await works(next);await refused(me(unseen.accessToken),'account_token_invalid',401);
 await refused(refresh(mine.refreshToken),'account_rate_limited',429);
 await works(next);assert.equal(await replays(),0);
 // Two of the client's processes ask at the same moment and each keeps its own answer. Either goes on, and the one that comes second finds what the first left.
 const [one,two]=await Promise.all([refresh(next.refreshToken),refresh(next.refreshToken)]);
 const open=async pair=>me(pair.accessToken).then(()=>true,()=>false),newest=await open(one)?one:two,other=newest===one?two:one;
 await works(newest);await refused(refresh(other.refreshToken),'account_rate_limited',429);await works(newest);
 // After the two minutes a token that is used up is taken for a copy, one that nobody was seen to use as well.
 f.advance(LATE);await refused(refresh(other.refreshToken),'account_grant_invalid',400);await refused(me(newest.accessToken),'account_token_invalid',401);
 assert.equal(await replays(),1);
 // With another client's name it is refused, and the sign-in stays.
 const fifth=await signIn();await refused(token({grantType:'refresh_token',refreshToken:fifth.refreshToken,clientId:'other'}),'account_grant_invalid',400);await works(fifth);
 // A pair that nobody used is good for its ninety days, like any other, and no longer.
 const sixth=await signIn(),stray=await refresh(sixth.refreshToken);await refresh(sixth.refreshToken);
 f.advance(90*DAY);await refused(refresh(stray.refreshToken),'account_grant_invalid',400);assert.equal(await replays(),1);
 // No pair is left that is good beside one in use.
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_account_spent_tokens t JOIN rssd_account_sessions s ON s.id=t."sessionId" WHERE s."accountId"=$1 AND t.offered AND s."previousHash" IS NULL',id))[0].n,0);
});

test('the token kept for a lost answer keeps its own end, and what ends a sign-in ends it at once',async()=>{
 const {f,site,browser,mail,token,signIn,me}=await clientSetup(),id=await accountId(f,mail);
 const refresh=async value=>(await token({grantType:'refresh_token',refreshToken:value,clientId:'ime'})).body;
 const first=await signIn();
 f.advance(89*DAY);await refresh(first.refreshToken);
 // Asking again does not make it last longer. Past its ninety days it is no good, and showing it ends nothing.
 f.advance(DAY/2);const newest=await refresh(first.refreshToken);
 f.advance(DAY/2+1);await refused(refresh(first.refreshToken),'account_grant_invalid',400);
 // The newest pair has ninety days of its own.
 f.advance(80*DAY);const next=await refresh(newest.refreshToken);assert.equal((await me(next.accessToken)).body.account.email,mail);
 // Disabling the account, a password change and taking the client off the list reach the kept token as they reach the newest.
 const lose=async()=>{const pair=await signIn(),unseen=await refresh(pair.refreshToken);return {over:async()=>{
  await refused(refresh(pair.refreshToken),'account_grant_invalid',400);await refused(refresh(unseen.refreshToken),'account_grant_invalid',400);await refused(me(unseen.accessToken),'account_token_invalid',401);}};};
 await browser.signIn({email:mail,password:PASSWORD});
 let held=await lose();await f.accounts.setStatus(f.owner,id,{status:'disabled'});await held.over();
 await f.accounts.setStatus(f.owner,id,{status:'active'});await browser.signIn({email:mail,password:PASSWORD});
 held=await lose();await browser.changePassword({current:PASSWORD,password:'a new password'});await held.over();
 held=await lose();await f.accounts.save(f.owner,site.siteId,{settings:{clients:[]}});await held.over();
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_account_sessions WHERE "accountId"=$1 AND kind=$2 AND "revokedAt" IS NULL',id,'client'))[0].n,0);
});

test('two calls at the same moment leave one good pair, or none, and never two',async()=>{
 const {f,mail,token,signIn,me}=await clientSetup(),id=await accountId(f,mail);
 const refresh=async value=>(await token({grantType:'refresh_token',refreshToken:value,clientId:'ime'})).body,settled=async calls=>(await Promise.allSettled(calls)).map(result=>result.value||null);
 const opens=async pair=>me(pair.accessToken).then(()=>true,()=>false);
 for(let round=0;round<3;round++){
  // The client gave up on its first call and asks again while the Center still answers it.
  const pair=await signIn(),pairs=await settled([refresh(pair.refreshToken),refresh(pair.refreshToken)]);
  assert(pairs.every(Boolean));
  const good=[];for(const item of pairs)if(await opens(item))good.push(item);
  assert.equal(good.length,1);
  // The sign-in goes on with that one.
  assert.equal((await me((await refresh(good[0].refreshToken)).accessToken)).body.account.email,mail);
  // Two requests with a new access token that nobody has used yet: both are served, and the sign-in goes on.
  const again=await signIn(),fresh=await refresh(again.refreshToken);
  assert((await settled([me(fresh.accessToken),me(fresh.accessToken),me(fresh.accessToken)])).every(Boolean));
  assert.equal((await me((await refresh(fresh.refreshToken)).accessToken)).body.account.email,mail);
  // The new access token is used while the old refresh token is shown: one of the two comes first, and the other is refused.
  const last=await signIn(),newer=await refresh(last.refreshToken),[used,replaced]=await settled([me(newer.accessToken),refresh(last.refreshToken)]);
  assert.equal([used,replaced].filter(Boolean).length,1);
  if(replaced)assert.equal(await opens(replaced),true);
  f.advance(3600000);
 }
 // Every hash a sign-in has had is in one place only.
 assert.deepEqual(await db.$queryRawUnsafe(`SELECT s.id FROM rssd_account_sessions s JOIN rssd_account_spent_tokens t ON t.hash IN (s."tokenHash",s."previousHash") WHERE s."accountId"=$1`,id),[]);
});

test('a client\'s sign-in ends when it signs out, when the password changes, and when the owner says so',async()=>{
 const {f,site,browser,mail,code,token,signIn,me}=await clientSetup(),id=await accountId(f,mail);
 const refresh=value=>token({grantType:'refresh_token',refreshToken:value,clientId:'ime'});
 // The client signs out: only its own tokens end.
 const one=await signIn(),two=await signIn();
 assert.deepEqual((await f.accounts.tokenRevoke(site.siteId,site.proxy(),{refreshToken:one.refreshToken})).body,{signedIn:false});
 await refused(me(one.accessToken),'account_token_invalid',401);await refused(refresh(one.refreshToken),'account_grant_invalid',400);
 assert.equal((await me(two.accessToken)).body.account.email,mail);
 assert.equal((await browser.session()).body.signedIn,true);
 // A password change ends the tokens and any code not yet used.
 const pending=await code();
 await browser.changePassword({current:PASSWORD,password:'a new password'});
 await refused(me(two.accessToken),'account_token_invalid',401);await refused(refresh(two.refreshToken),'account_grant_invalid',400);
 await refused(token({grantType:'authorization_code',code:pending,codeVerifier:VERIFIER,clientId:'ime',redirectUri:'xsime://sign-in'}),'account_grant_invalid',400);
 // The owner: sign out everywhere, disable, and removing the client from the site's list.
 const three=await signIn();await f.accounts.revoke(f.owner,id);
 await refused(me(three.accessToken),'account_token_invalid',401);
 await browser.signIn({email:mail,password:'a new password'});
 const four=await signIn();await f.accounts.setStatus(f.owner,id,{status:'disabled'});
 await refused(me(four.accessToken),'account_token_invalid',401);
 await f.accounts.setStatus(f.owner,id,{status:'active'});await browser.signIn({email:mail,password:'a new password'});
 const five=await signIn();await f.accounts.save(f.owner,site.siteId,{settings:{clients:[]}});
 await refused(refresh(five.refreshToken),'account_grant_invalid',400);
 // With the account service off nothing answers.
 await f.accounts.save(f.owner,site.siteId,{enabled:false});
 await refused(me(five.accessToken),'service_unavailable',403);
});

test('the AI relay serves a client by its token, without a page, and refuses a token that is not good',async()=>{
 const {f,site,signIn}=await clientSetup();
 const answer=()=>new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 const ai=new SiteAi(store,f.services,{fetchImpl:async()=>answer(),identify:(c,headers,cookies)=>f.accounts.identify(c,headers,cookies)});
 await ai.saveUpstream(f.owner,{baseUrl:'http://aggregator.internal:3000/v1'});
 await ai.save(f.owner,site.siteId,{workspaceId:'research',enabled:true,upstreamToken:'sk-site-upstream-token',settings:{models:['fast'],defaultModel:'fast',dailyAnonymous:1,dailySignedIn:2}});
 const tokens=await signIn(),headers=access=>({...site.proxy('198.51.100.77'),authorization:'Bearer '+access});
 const chat=async access=>{const reply=await ai.chat(site.siteId,headers(access),{},{messages:[{role:'user',content:'问'}],stream:true});for await(const chunk of reply.stream)void chunk;};
 // No cookie is issued to a client and it gets no CSRF value.
 const session=await ai.session(site.siteId,headers(tokens.accessToken),{});
 assert.equal(session.cookie,undefined);assert.equal(session.body.csrf,null);assert.equal(session.body.signedIn,true);assert.equal(session.body.limit,2);
 await chat(tokens.accessToken);await chat(tokens.accessToken);
 await refused(chat(tokens.accessToken),'ai_daily_limit',429);
 // A bad or expired token is told so; it is not served as an anonymous visitor.
 await refused(chat('rssd_at_'+'x'.repeat(43)),'account_token_invalid',401);
 await refused(ai.session(site.siteId,headers('rssd_at_'+'x'.repeat(43)),{}),'account_token_invalid',401);
 // Anything shown as a token is judged as one: a cut-off or foreign token is not an anonymous visitor either.
 await refused(ai.session(site.siteId,headers(tokens.accessToken.slice(0,30)),{}),'account_token_invalid',401);
 await refused(ai.session(site.siteId,headers('sk-something-else'),{}),'account_token_invalid',401);
 f.advance(3600000+1);
 await refused(chat(tokens.accessToken),'account_token_invalid',401);
 // Without a token and without a page there is still nothing.
 await refused(ai.chat(site.siteId,site.proxy('198.51.100.77'),{},{messages:[{role:'user',content:'问'}]}),'ai_session_required',403);
});

test('a visitor deletes their account from the page, with the password, for every site of the pool',async()=>{
 const {f,site,browser,mail,signIn,me}=await clientSetup(),id=await accountId(f,mail);
 const tokens=await signIn();
 // The same account signed in on a second site of the pool.
 const sister=await f.site('readers'),there=await sister.browser();await there.signIn({email:mail,password:PASSWORD});
 // Conversations the AI relay kept: this account's here, kept by the relay itself, its own on the second site, and somebody else's.
 const ai=new SiteAi(store,f.services,{fetchImpl:async()=>new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}}),identify:(c,headers,cookies)=>f.accounts.identify(c,headers,cookies)});
 await ai.saveUpstream(f.owner,{baseUrl:'http://aggregator.internal:3000/v1'});
 await ai.save(f.owner,site.siteId,{workspaceId:'research',enabled:true,upstreamToken:'sk-site-upstream-token',settings:{models:['fast'],defaultModel:'fast',keepSignedIn:true}});
 const reply=await ai.chat(site.siteId,{...site.proxy('198.51.100.77'),authorization:'Bearer '+tokens.accessToken},{},{messages:[{role:'user',content:'在本站问的'}],stream:true});for await(const chunk of reply.stream)void chunk;
 const sisterHash=await f.services.hasher(f.owner,sister.siteId);
 for(const [who,question] of [[id,'在另一个站问的'],[randomUUID(),'别人问的']])await db.$executeRawUnsafe('INSERT INTO rssd_ai_conversations ("siteId",subject,"callerKind",model,"noticeVersion",question,answer) VALUES ($1,$2,$3,$4,$5,$6,$7)',sister.siteId,sisterHash('usage:account:'+who),'account','fast','sign-in',question,'答');
 const kept=async()=>(await db.$queryRawUnsafe('SELECT question FROM rssd_ai_conversations WHERE "siteId" IN ($1,$2) ORDER BY id',site.siteId,sister.siteId)).map(row=>row.question);
 assert.deepEqual(await kept(),['在本站问的','在另一个站问的','别人问的']);
 // Only from the site's page, signed in, and with the right password.
 const stranger=await site.browser('203.0.113.50');
 await refused(stranger.deleteAccount({password:PASSWORD}),'account_sign_in_required',401);
 await refused(f.accounts.deleteAccount(site.siteId,site.proxy(),browser.cookies,{password:PASSWORD}),'account_session_required',403);
 await refused(browser.deleteAccount({password:'not the password'}),'account_wrong_password',403);
 await refused(browser.deleteAccount({password:PASSWORD,really:true}),'account_invalid_request',400);
 const done=await browser.deleteAccount({password:PASSWORD});
 assert.deepEqual(done.body,{deleted:true,signedIn:false,account:null});assert.equal(done.clearCookie,cookieName(site.siteId));
 // Nothing of it is left, and nobody is signed in with it anywhere.
 for(const table of ['rssd_accounts','rssd_account_sessions','rssd_account_codes'])
  assert.equal((await db.$queryRawUnsafe(`SELECT count(*)::integer AS n FROM ${table} WHERE ${table==='rssd_accounts'?'id':'"accountId"'}=$1`,id))[0].n,0,table);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_account_email_codes WHERE email=$1',mail))[0].n,0);
 assert.deepEqual(await kept(),['别人问的']);
 assert.equal((await there.session()).body.signedIn,false);
 await refused(me(tokens.accessToken),'account_token_invalid',401);
 await refused(there.signIn({email:mail,password:PASSWORD}),'account_sign_in_failed',401);
 assert.deepEqual((await f.accounts.find(f.owner,{email:mail})).accounts,[]);
 const [audit]=await db.$queryRawUnsafe('SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action=$2',f.owner.orgId,'account.delete');
 assert.equal(audit.actor,'account:'+id);assert.deepEqual(audit.payload,{accountId:id,poolId:'readers',siteId:site.siteId});
 // The address is free to register again, as a new account.
 const again=await site.browser('203.0.113.51');await again.register({email:mail,password:PASSWORD});
 assert.notEqual(await accountId(f,mail),id);
});

test('a client deletes its user\'s account with its access token and the password',async()=>{
 const {f,site,browser,mail,signIn,me}=await clientSetup(),id=await accountId(f,mail);
 const tokens=await signIn(),other=await signIn();
 const remove=(access,body)=>f.accounts.deleteAccount(site.siteId,{...site.proxy('198.51.100.77'),authorization:'Bearer '+access},{},body);
 await refused(remove('rssd_at_'+'x'.repeat(43),{password:PASSWORD}),'account_token_invalid',401);
 await refused(remove(tokens.accessToken,{password:'not the password'}),'account_wrong_password',403);
 // No page, no cookie, no CSRF value: the token is what names the account.
 const done=await remove(tokens.accessToken,{password:PASSWORD});
 assert.deepEqual(done.body,{deleted:true,signedIn:false,account:null});assert.equal(done.clearCookie,undefined);
 await refused(me(other.accessToken),'account_token_invalid',401);
 assert.equal((await browser.session()).body.signedIn,false);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_account_spent_tokens t JOIN rssd_account_sessions s ON s.id=t."sessionId" WHERE s."accountId"=$1',id))[0].n,0);
 const [audit]=await db.$queryRawUnsafe('SELECT payload FROM rssd_audit WHERE "orgId"=$1 AND action=$2',f.owner.orgId,'account.delete');
 assert.equal(audit.payload.clientId,'ime');
});

test('guessing the password to delete an account is limited with password changes',async()=>{
 const {browser}=await clientSetup();
 for(let i=0;i<10;i++)await refused(browser.deleteAccount({password:'wrong '+i+' password'}),'account_wrong_password',403);
 await refused(browser.deleteAccount({password:PASSWORD}),'account_rate_limited',429);
 await refused(browser.changePassword({current:PASSWORD,password:'a new password'}),'account_rate_limited',429);
});

test('token calls from one address are limited',async()=>{
 const {token}=await clientSetup();
 for(let i=0;i<60;i++)await refused(token({grantType:'refresh_token',refreshToken:'rssd_rt_'+'x'.repeat(43),clientId:'ime'},'198.51.100.200'),'account_grant_invalid',400);
 await refused(token({grantType:'refresh_token',refreshToken:'rssd_rt_'+'x'.repeat(43),clientId:'ime'},'198.51.100.200'),'account_rate_limited',429);
});

// --- codes by mail ---

// A mailer that keeps what it is asked to send; `broken` makes it fail as a mail server that cannot be reached.
function outbox(){
 const sent=[];
 return {sent,broken:false,from:{address:'noreply@mail.example',name:'Center'},
  async send(mail){if(this.broken)throw Error('connection refused');sent.push(mail);return {accepted:1};},
  codeFor(to){const mail=[...sent].reverse().find(item=>item.to===to);return mail&&/(\d{6})/.exec(mail.subject)[1];}};
}
const mailing=async(settings={emailCodes:true,mailName:'书院'})=>{const mailer=outbox(),f=await setup({mailer});return {f,mailer,site:await f.site('readers',settings)};};

test('with codes on, an address is registered only with the code mailed to it',async()=>{
 const {f,mailer,site}=await mailing(),browser=await site.browser(),mail=address();
 assert.equal((await browser.session()).body.emailCodes,true);
 await refused(browser.register({email:mail,password:PASSWORD}),'account_email_code_invalid',403);
 assert.deepEqual((await browser.emailCode({email:mail.toUpperCase(),purpose:'register'})).body,{sent:true,expiresIn:900});
 assert.equal(mailer.sent.length,1);const letter=mailer.sent[0],code=mailer.codeFor(mail);
 assert.equal(letter.to,mail);assert.equal(letter.name,'书院');assert.match(letter.subject,/^【书院】注册账号验证码 \d{6}$/);
 assert(letter.text.includes(code)&&letter.html.includes(code)&&letter.text.includes(HOME));
 // The code itself is never stored.
 assert(!JSON.stringify(await db.$queryRawUnsafe('SELECT * FROM rssd_account_email_codes WHERE email=$1',mail)).includes(code));
 await refused(browser.register({email:mail,password:PASSWORD,code:code==='000000'?'111111':'000000'}),'account_email_code_invalid',403);
 assert.deepEqual((await browser.register({email:mail,password:PASSWORD,code})).body,{signedIn:true,account:{email:mail}});
 const [row]=await db.$queryRawUnsafe('SELECT "emailVerifiedAt" FROM rssd_accounts WHERE email=$1',mail);assert(row.emailVerifiedAt);
 // A code is spent once, and a registered address gets no new one.
 const other=await site.browser('203.0.113.8');
 await refused(other.register({email:mail,password:PASSWORD,code}),'account_email_code_invalid',403);
 f.advance(61000);
 await refused(other.emailCode({email:mail,purpose:'register'}),'account_email_taken',409);
 assert.equal(mailer.sent.length,1);
 await refused(browser.emailCode({email:mail,purpose:'other'}),'account_invalid_request',400);
});

test('a mailed code dies after five wrong tries, at its expiry, and when a new one replaces it',async()=>{
 const {f,mailer,site}=await mailing(),browser=await site.browser(),mail=address();
 await browser.emailCode({email:mail,purpose:'register'});const first=mailer.codeFor(mail);
 // One code a minute for an address.
 await refused(browser.emailCode({email:mail,purpose:'register'}),'account_rate_limited',429);
 f.advance(61000);await browser.emailCode({email:mail,purpose:'register'});const second=mailer.codeFor(mail);
 if(first!==second)await refused(browser.register({email:mail,password:PASSWORD,code:first}),'account_email_code_invalid',403);
 const wrong=second==='999999'?'888888':'999999';
 for(let i=0;i<5;i++)await refused(browser.register({email:mail,password:PASSWORD,code:wrong}),'account_email_code_invalid',403);
 f.advance(61000);const other=await site.browser('203.0.113.9');
 await refused(other.register({email:mail,password:PASSWORD,code:second}),'account_email_code_invalid',403);
 await other.emailCode({email:mail,purpose:'register'});const third=mailer.codeFor(mail);
 f.advance(15*60000+1);
 await refused(other.register({email:mail,password:PASSWORD,code:third}),'account_email_code_invalid',403);
});

test('a forgotten password is reset with a mailed code, and an unknown address learns nothing',async()=>{
 const {f,mailer,site}=await mailing(),browser=await site.browser(),mail=address();
 await browser.emailCode({email:mail,purpose:'register'});
 await browser.register({email:mail,password:PASSWORD,code:mailer.codeFor(mail)});
 const before=mailer.sent.length,stranger=address();
 assert.deepEqual((await browser.emailCode({email:stranger,purpose:'reset'})).body,{sent:true,expiresIn:900});
 assert.equal(mailer.sent.length,before);
 await refused(browser.resetPassword({email:stranger,code:'123456',password:'a new password'}),'account_email_code_invalid',403);
 const elsewhere=await site.browser('203.0.113.10');
 await elsewhere.emailCode({email:mail,purpose:'reset'});
 const letter=mailer.sent.at(-1);assert.match(letter.subject,/^【书院】重设密码验证码 \d{6}$/);
 assert.deepEqual((await elsewhere.resetPassword({email:mail,code:mailer.codeFor(mail),password:'a new password'})).body,{signedIn:false,account:null});
 // Every session ended, the new password works and the old one does not.
 assert.equal((await browser.session()).body.signedIn,false);
 await refused(browser.signIn({email:mail,password:PASSWORD}),'account_sign_in_failed',401);
 assert.equal((await browser.signIn({email:mail,password:'a new password'})).body.signedIn,true);
 // The owner's reset code still works beside it.
 const id=await accountId(f,mail),{code}=await f.accounts.resetCode(f.owner,id);
 assert.deepEqual((await elsewhere.resetPassword({code,password:'third password'})).body,{signedIn:false,account:null});
 const actions=(await db.$queryRawUnsafe('SELECT action FROM rssd_audit WHERE "orgId"=$1 AND action LIKE $2',f.owner.orgId,'account.%')).map(row=>row.action);
 assert(actions.includes('account.email-code')&&actions.includes('account.password-reset-mail')&&actions.includes('account.password-reset'));
});

test('without a mailer, or with the setting off, nothing is mailed and registration works as before',async()=>{
 const f=await setup(),site=await f.site('readers',{emailCodes:true}),browser=await site.browser(),mail=address();
 assert.equal((await browser.session()).body.emailCodes,false);
 await refused(browser.emailCode({email:mail,purpose:'register'}),'account_email_codes_off',403);
 await refused(browser.resetPassword({email:mail,code:'123456',password:PASSWORD}),'account_email_code_invalid',403);
 assert.equal((await browser.register({email:mail,password:PASSWORD})).body.signedIn,true);
 const off=await mailing({emailCodes:false}),plain=await off.site.browser();
 assert.equal((await plain.session()).body.emailCodes,false);
 await refused(plain.emailCode({email:address(),purpose:'register'}),'account_email_codes_off',403);
 // With codes off a code field is not part of registration.
 await refused(plain.register({email:address(),password:PASSWORD,code:'123456'}),'account_invalid_request',400);
});

test('a mail that does not go out leaves no code and costs the address nothing',async()=>{
 const {mailer,site}=await mailing(),browser=await site.browser(),mail=address();
 mailer.broken=true;
 await refused(browser.emailCode({email:mail,purpose:'register'}),'account_mail_failed',502);
 assert.equal((await db.$queryRawUnsafe('SELECT 1 FROM rssd_account_email_codes WHERE email=$1',mail)).length,0);
 mailer.broken=false;
 assert.equal((await browser.emailCode({email:mail,purpose:'register'})).body.sent,true);
});

test('the sender name is checked, kept and cleared',async()=>{
 const {f,site}=await mailing();
 for(const mailName of ['a<b>','x'.repeat(41),'名字\nBcc: x','a@b'])await refused(f.accounts.save(f.owner,site.siteId,{settings:{mailName}}),'invalid_request',400);
 await refused(f.accounts.save(f.owner,site.siteId,{settings:{emailCodes:'yes'}}),'invalid_request',400);
 assert.equal((await f.accounts.save(f.owner,site.siteId,{settings:{registration:false}})).settings.mailName,'书院');
 assert.equal((await f.accounts.save(f.owner,site.siteId,{settings:{mailName:''}})).settings.mailName,null);
 const overview=await f.accounts.overview(f.owner);assert.equal(overview.mail,true);
 assert.equal(overview.sites.find(row=>row.siteId===site.siteId).account.settings.emailCodes,true);
});

// --- sign-in with an outside platform ---------------------------------
// A platform that knows the people it was told about, by the code it would hand each of them.
function platform(){
 const people=new Map(),calls=[];
 return {name:'LINUX DO',calls,grant(who){const code='code-'+randomUUID();people.set(code,who);return code;},
  authorizeUrl:({clientId,redirectUri,state})=>'https://forum.example/authorize?'+new URLSearchParams({client_id:clientId,redirect_uri:redirectUri,state}),
  profile:async input=>{calls.push(input);const who=people.get(input.code);people.delete(input.code);if(!who)protocol.fail('LINUX DO 登录没有完成，请再试一次',502,'account_identity_failed');return {active:true,...who};}};
}
const LINUXDO={identities:{linuxdo:{enabled:true,clientId:'client-fixture'}}},SECRET_OF={identitySecrets:{linuxdo:'connect-secret-fixture'}};
async function forumSite(options={},settings={}){
 const forum=platform(),f=await setup({connects:{linuxdo:forum},...options}),site=await f.site('readers',{...LINUXDO,...settings},SECRET_OF);
 // A whole sign-in: to the platform, agreed there as `who`, and back.
 const through=async(browser,who,query={})=>{
  const started=await browser.oauthStart(query),state=new URL(started.redirect).searchParams.get('state');
  return browser.oauthCallback({code:forum.grant(who),state});
 };
 return {f,forum,site,through};
}
const errorOf=result=>new URL(result.redirect).searchParams.get('account_error');
const identityRows=accountId=>db.$queryRawUnsafe('SELECT platform,subject,label FROM rssd_account_identities WHERE "accountId"=$1',accountId);

test('a site offers a platform only with its client id and secret, and the secret is never read back',async()=>{
 const f=await setup({connects:{linuxdo:platform()}}),site=await f.site();
 assert.deepEqual((await (await site.browser()).session()).body.providers,[]);
 // Checked like every other setting.
 for(const bad of [{forum:{enabled:true}},{linuxdo:{enabled:'yes'}},{linuxdo:{enabled:true}},{linuxdo:{clientId:'has space'}},{linuxdo:{create:1}},{linuxdo:{secret:'x'}},[]])
  await refused(f.accounts.save(f.owner,site.siteId,{settings:{identities:bad}}),'invalid_request',400);
 await refused(f.accounts.save(f.owner,site.siteId,{settings:LINUXDO}),'account_identity_secret_required',409);
 for(const bad of [{linuxdo:'short'},{forum:'connect-secret-fixture'},{linuxdo:'has a space in it'},'x'])await refused(f.accounts.save(f.owner,site.siteId,{identitySecrets:bad}),'invalid_request',400);
 // The secret may be given first and the switch thrown later.
 assert.deepEqual((await f.accounts.save(f.owner,site.siteId,SECRET_OF)).hasIdentitySecret,{linuxdo:true});
 const saved=await f.accounts.save(f.owner,site.siteId,{settings:LINUXDO});
 assert.deepEqual(saved.settings.identities,{linuxdo:{enabled:true,clientId:'client-fixture',create:true}});assert.deepEqual(saved.hasIdentitySecret,{linuxdo:true});
 assert(!JSON.stringify(saved).includes('connect-secret-fixture'));
 const shown=(await f.accounts.overview(f.owner)).sites.find(item=>item.siteId===site.siteId).account;
 assert.deepEqual(shown.hasIdentitySecret,{linuxdo:true});assert.deepEqual(shown.settings.identities,saved.settings.identities);assert(!JSON.stringify(shown).includes('ealed'));
 const [stored]=await db.$queryRawUnsafe('SELECT config FROM rssd_site_services WHERE "siteId"=$1 AND service=$2',site.siteId,'account');
 assert(!JSON.stringify(stored).includes('connect-secret-fixture'));assert.equal(typeof stored.config.sealedIdentitySecrets.linuxdo,'string');
 // Other settings keep both, and a setting names only what it changes.
 const later=await f.accounts.save(f.owner,site.siteId,{settings:{registration:false,identities:{linuxdo:{create:false}}}});
 assert.deepEqual(later.settings.identities,{linuxdo:{enabled:true,clientId:'client-fixture',create:false}});assert.deepEqual(later.hasIdentitySecret,{linuxdo:true});
 assert.deepEqual((await (await site.browser()).session()).body.providers,['linuxdo']);
 // Off, the two addresses are not there at all.
 await f.accounts.save(f.owner,site.siteId,{settings:{identities:{linuxdo:{enabled:false}}}});
 const b=await site.browser();assert.deepEqual((await b.session()).body.providers,[]);
 await refused(b.oauthStart(),'service_unavailable',403);await refused(b.oauthCallback({code:'x',state:'y'}),'service_unavailable',403);
 await refused(b.oauthStart({},'forum'),'service_unavailable',403);
 assert.deepEqual(accountSettings({pool:'readers'}).identities,{});
});

test('a first sign-in with the platform makes an account with no address and no password, and the next one finds it',async()=>{
 const {f,forum,site,through}=await forumSite(),b=await site.browser();
 const started=await b.oauthStart(),sent=new URL(started.redirect);
 assert.equal(sent.origin+sent.pathname,'https://forum.example/authorize');assert.equal(sent.searchParams.get('client_id'),'client-fixture');
 // The callback is the site's own address, whatever host the request claimed.
 assert.equal(sent.searchParams.get('redirect_uri'),HOME+'/api/account/oauth/linuxdo/callback');assert.match(sent.searchParams.get('state'),/^[-_A-Za-z0-9]{32}$/);
 assert.equal(started.oauthCookie.name,oauthCookieName(site.siteId));assert.equal(started.oauthCookie.maxAge,600000);
 const done=await b.oauthCallback({code:forum.grant({subject:'4321',label:'neo'}),state:sent.searchParams.get('state')});
 assert.equal(done.redirect,HOME+'/account/');assert.equal(done.clearOauth,oauthCookieName(site.siteId));assert.match(done.sessionCookie.value,/^rssd_acct_/);
 assert.deepEqual(forum.calls,[{clientId:'client-fixture',clientSecret:'connect-secret-fixture',code:forum.calls[0].code,redirectUri:HOME+'/api/account/oauth/linuxdo/callback'}]);
 const session=(await b.session()).body;
 assert.equal(session.signedIn,true);assert.deepEqual(session.account,{email:null,identities:[{platform:'linuxdo',label:'neo'}],membership:null,improve:true});
 const [account]=await db.$queryRawUnsafe('SELECT a.id,a.email,a."passwordHash",a."emailVerifiedAt",a."createdSiteId" FROM rssd_accounts a JOIN rssd_account_identities i ON i."accountId"=a.id WHERE i."orgId"=$1 AND i.subject=$2',f.owner.orgId,'4321');
 assert.deepEqual({...account,id:null},{id:null,email:null,passwordHash:null,emailVerifiedAt:null,createdSiteId:site.siteId});
 // Another browser, the same person under a new name there: the same account, and the newer name.
 const again=await site.browser('203.0.113.60');await through(again,{subject:'4321',label:'the-one'});
 assert.deepEqual((await again.session()).body.account,{email:null,identities:[{platform:'linuxdo',label:'the-one'}],membership:null,improve:true});
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_accounts WHERE "orgId"=$1',f.owner.orgId))[0].n,1);
 // Someone else there is someone else here.
 const other=await site.browser('203.0.113.61');await through(other,{subject:'99',label:'smith'});
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_accounts WHERE "orgId"=$1',f.owner.orgId))[0].n,2);
 // The audit trail names the platform, never the person's name or number there.
 const audit=await db.$queryRawUnsafe('SELECT action,actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action LIKE $2 ORDER BY action,actor',f.owner.orgId,'account.identity-%');
 assert.deepEqual(audit.map(row=>row.action).sort(),['account.identity-register','account.identity-register','account.identity-sign-in']);
 for(const row of audit){assert.deepEqual(Object.keys(row.payload).sort(),['accountId','platform','poolId','siteId']);assert(!/neo|the-one|smith|4321/.test(JSON.stringify(row)));}
 // The owner sees who signs in how, and finds such an account by its name or number there.
 const recent=(await f.accounts.overview(f.owner)).recent.find(row=>row.id===account.id);assert.equal(recent.email,null);assert.deepEqual(recent.identities,[{platform:'linuxdo',label:'the-one'}]);
 for(const name of ['the-one','THE-ONE','4321'])assert.deepEqual((await f.accounts.find(f.owner,{platform:'linuxdo',name})).accounts.map(row=>row.id),[account.id]);
 assert.deepEqual((await f.accounts.find(f.owner,{platform:'linuxdo',name:'neo'})).accounts,[]);
 await refused(f.accounts.find(f.owner,{platform:'forum',name:'neo'}),'invalid_request',400);
 await refused(f.accounts.resetCode(f.owner,account.id),'account_no_email',409);
});

test('an answer from the platform counts only in the browser that asked, once, within ten minutes',async()=>{
 const {f,forum,site}=await forumSite(),who={subject:'4321',label:'neo'};
 const begin=async(browser,query)=>new URL((await browser.oauthStart(query)).redirect).searchParams.get('state');
 const none=async(result,code,back='/account/')=>{
  const url=new URL(result.redirect);assert.equal(url.origin+url.pathname,HOME+back);assert.equal(errorOf(result),code);assert.equal(result.sessionCookie,undefined);assert.equal(result.clearOauth,oauthCookieName(site.siteId));
 };
 // A code handed to a browser that started nothing, or that started something else.
 const victim=await site.browser('203.0.113.70');await none(await victim.oauthCallback({code:forum.grant(who),state:'x'.repeat(32)}),'account_identity_state');
 const a=await site.browser('203.0.113.71'),b=await site.browser('203.0.113.72'),stateA=await begin(a);await begin(b);
 await none(await b.oauthCallback({code:forum.grant(who),state:stateA}),'account_identity_state');
 assert.equal(forum.calls.length,0,'the platform is not asked for a sign-in that is not this browser\'s');
 // The cookie is the site's own: one made for another site, or altered, is nothing.
 const sister=await f.site('readers',LINUXDO,SECRET_OF),there=await sister.browser('203.0.113.73'),stateThere=await begin(there);
 const forged=await site.browser('203.0.113.74');forged.cookies[oauthCookieName(site.siteId)]=there.cookies[oauthCookieName(sister.siteId)];
 await none(await forged.oauthCallback({code:forum.grant(who),state:stateThere}),'account_identity_state');
 const altered=await site.browser('203.0.113.75'),stateAltered=await begin(altered),name=oauthCookieName(site.siteId),parts=altered.cookies[name].split('.');
 altered.cookies[name]=[parts[0],Buffer.from('/elsewhere/').toString('base64url'),parts[2],parts[3]].join('.');
 await none(await altered.oauthCallback({code:forum.grant(who),state:stateAltered}),'account_identity_state');
 // Too late.
 const slow=await site.browser('203.0.113.76'),stateSlow=await begin(slow);f.advance(10*60000+1);
 await none(await slow.oauthCallback({code:forum.grant(who),state:stateSlow}),'account_identity_state');
 // The visitor said no there, or the platform does not know the code, or says the account is not active.
 const c=await site.browser('203.0.113.77');
 await none(await c.oauthCallback({error:'access_denied',state:await begin(c)}),'account_identity_denied');
 await none(await c.oauthCallback({code:'never-issued',state:await begin(c)}),'account_identity_failed');
 await none(await c.oauthCallback({code:forum.grant({...who,active:false}),state:await begin(c)}),'account_identity_inactive');
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_accounts WHERE "orgId"=$1',f.owner.orgId))[0].n,0);
 // A good answer works once: the cookie is gone with it.
 const good=await c.oauthCallback({code:forum.grant(who),state:await begin(c)});assert.equal(errorOf(good),null);assert.equal(c.cookies[name],undefined);
});

test('a sign-in returns to the path it started from, on this site only, and says there what went wrong',async()=>{
 const {forum,site}=await forumSite({registration:false}),b=await site.browser(),back='/account/authorize/?clientId=ime&state=abcdefgh';
 const run=async query=>{const state=new URL((await b.oauthStart(query)).redirect).searchParams.get('state');return b.oauthCallback({code:forum.grant({subject:'7',label:'trinity'}),state});};
 // Registration is closed here, so the sign-in fails; the page it came from is told.
 const failed=new URL((await run({return:back})).redirect);
 assert.equal(failed.origin+failed.pathname,HOME+'/account/authorize/');assert.deepEqual(Object.fromEntries(failed.searchParams),{clientId:'ime',state:'abcdefgh',account_error:'account_registration_closed'});
 for(const away of ['https://evil.example/','//evil.example/','/\\evil.example','javascript:alert(1)','account/','/a b',['/one','/two'],'/'+'x'.repeat(500)])
  assert.equal(new URL((await run({return:away})).redirect).pathname,'/account/',String(away));
 assert.equal(returnPath(HOME,'/apps/divination/?tab=me#top'),'/apps/divination/?tab=me');
});

test('where registration is closed or making accounts is off, only someone already linked signs in with the platform',async()=>{
 const {f,site,through}=await forumSite(),first=await site.browser();
 assert.equal(errorOf(await through(first,{subject:'4321',label:'neo'})),null);
 await f.accounts.save(f.owner,site.siteId,{settings:{identities:{linuxdo:{create:false}}}});
 const stranger=await site.browser('203.0.113.80');assert.equal(errorOf(await through(stranger,{subject:'99',label:'smith'})),'account_identity_unknown');
 await f.accounts.save(f.owner,site.siteId,{settings:{registration:false,identities:{linuxdo:{create:true}}}});
 assert.equal(errorOf(await through(stranger,{subject:'99',label:'smith'})),'account_registration_closed');
 assert.equal((await stranger.session()).body.signedIn,false);
 const back=await site.browser('203.0.113.81');assert.equal(errorOf(await through(back,{subject:'4321',label:'neo'})),null);assert.equal((await back.session()).body.signedIn,true);
 // A disabled account stays out this way too, and its sessions are gone.
 const id=(await f.accounts.find(f.owner,{platform:'linuxdo',name:'neo'})).accounts[0].id;await f.accounts.setStatus(f.owner,id,{status:'disabled'});
 const out=await site.browser('203.0.113.82');assert.equal(errorOf(await through(out,{subject:'4321',label:'neo'})),'account_sign_in_failed');assert.equal((await back.session()).body.signedIn,false);
});

test('accounts made through the platform count as registrations: three an hour from one address',async()=>{
 const {f,site,through}=await forumSite();
 for(const subject of ['1','2','3']){const b=await site.browser();assert.equal(errorOf(await through(b,{subject,label:'user'+subject})),null);}
 const fourth=await site.browser();assert.equal(errorOf(await through(fourth,{subject:'4',label:'user4'})),'account_rate_limited');
 // Someone already known is not a registration.
 assert.equal(errorOf(await through(fourth,{subject:'1',label:'user1'})),null);
 // And an ordinary registration from that address waits with them.
 const reader=await site.browser();await refused(reader.register({email:address(),password:PASSWORD}),'account_rate_limited',429);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_accounts WHERE "orgId"=$1',f.owner.orgId))[0].n,3);
});

test('a signed-in account links the platform to itself, and two accounts are never merged',async()=>{
 const {f,forum,site,through}=await forumSite(),mail=address(),b=await site.browser();
 await b.register({email:mail,password:PASSWORD});const id=await accountId(f,mail),session=b.cookies[cookieName(site.siteId)];
 const linked=await through(b,{subject:'4321',label:'neo'},{return:'/account/'});
 assert.equal(errorOf(linked),null);assert.equal(linked.sessionCookie,undefined);assert.equal(b.cookies[cookieName(site.siteId)],session,'linking keeps the session');
 assert.deepEqual((await b.session()).body.account,{email:mail,identities:[{platform:'linuxdo',label:'neo'}],membership:null,improve:true});assert.deepEqual(await identityRows(id),[{platform:'linuxdo',subject:'4321',label:'neo'}]);
 // From now on either way reaches the one account.
 const phone=await site.browser('203.0.113.90');assert.equal(errorOf(await through(phone,{subject:'4321',label:'neo'})),null);assert.equal((await phone.session()).body.account.email,mail);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_accounts WHERE "orgId"=$1',f.owner.orgId))[0].n,1);
 // A second identity of the same platform on this account, or this identity on a second account: neither.
 assert.equal(errorOf(await through(b,{subject:'5555',label:'other'})),'account_identity_exists');
 const second=await site.browser('203.0.113.91'),mail2=address();await second.register({email:mail2,password:PASSWORD});
 assert.equal(errorOf(await through(second,{subject:'4321',label:'neo'})),'account_identity_taken');
 assert.deepEqual((await second.session()).body.account,{email:mail2,identities:[],membership:null,improve:true});assert.deepEqual(await identityRows(id),[{platform:'linuxdo',subject:'4321',label:'neo'}]);
 const [audit]=await db.$queryRawUnsafe('SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action=$2',f.owner.orgId,'account.identity-link');
 assert.equal(audit.actor,'account:'+id);assert.deepEqual(audit.payload,{accountId:id,poolId:'readers',siteId:site.siteId,platform:'linuxdo'});
 // The password still works, and still guards what it guarded.
 await refused(b.deleteAccount({}),'account_wrong_password',403);
 // A pool's sites share the link; another pool knows nothing of it.
 const sister=await f.site('readers',LINUXDO,SECRET_OF),there=await sister.browser('203.0.113.92');
 const state=new URL((await there.oauthStart()).redirect).searchParams.get('state');await there.oauthCallback({code:forum.grant({subject:'4321',label:'neo'}),state});
 assert.equal((await there.session()).body.account.email,mail);
 const apart=await f.site('members',LINUXDO,SECRET_OF),far=await apart.browser('203.0.113.93');
 const farState=new URL((await far.oauthStart()).redirect).searchParams.get('state');await far.oauthCallback({code:forum.grant({subject:'4321',label:'neo'}),state:farState});
 assert.deepEqual((await far.session()).body.account,{email:null,identities:[{platform:'linuxdo',label:'neo'}],membership:null,improve:true});
});

test('an account without an address adds one with a password, once, and then signs in either way',async()=>{
 const {f,site,through}=await forumSite(),b=await site.browser(),mail=address();
 await through(b,{subject:'4321',label:'neo'});
 // Until then there is no password to check, change or guess.
 await refused(b.changePassword({current:'',password:PASSWORD}),'account_no_password',409);
 const taken=address(),holder=await site.browser('203.0.113.100');await holder.register({email:taken,password:PASSWORD});
 await refused(b.credentials({email:taken,password:PASSWORD}),'account_email_taken',409);
 await refused(b.credentials({email:mail,password:'short'}),'account_invalid_password',400);
 await refused((await site.browser('203.0.113.101')).credentials({email:mail,password:PASSWORD}),'account_sign_in_required',401);
 await refused(f.accounts.credentials(site.siteId,site.proxy(),b.cookies,{email:mail,password:PASSWORD}),'account_session_required',403);
 const done=await b.credentials({email:mail.toUpperCase(),password:PASSWORD});
 assert.deepEqual(done.body,{signedIn:true,account:{email:mail,identities:[{platform:'linuxdo',label:'neo'}]}});
 assert.equal((await b.session()).body.account.email,mail,'the session stays');
 await refused(b.credentials({email:address(),password:PASSWORD}),'account_credentials_set',409);
 await refused(holder.credentials({email:address(),password:PASSWORD}),'account_credentials_set',409);
 const other=await site.browser('203.0.113.102');await other.signIn({email:mail,password:PASSWORD});assert.equal((await other.session()).body.signedIn,true);
 const third=await site.browser('203.0.113.103');await through(third,{subject:'4321',label:'neo'});assert.equal((await third.session()).body.account.email,mail);
 const [audit]=await db.$queryRawUnsafe('SELECT payload FROM rssd_audit WHERE "orgId"=$1 AND action=$2',f.owner.orgId,'account.credentials');assert.equal(audit.payload.confirmed,false);
 // With a password it is an ordinary account: the owner can hand it a reset code.
 assert.match((await f.accounts.resetCode(f.owner,await accountId(f,mail))).code,/^rssd_reset_/);
});

test('with codes on, the address an account adds is proved by the code mailed to it, also where registration is closed',async()=>{
 const sent=[],mailer={send:async message=>{sent.push(message);}};
 const {f,site,through}=await forumSite({mailer},{emailCodes:true}),b=await site.browser(),mail=address();
 await through(b,{subject:'4321',label:'neo'});
 await f.accounts.save(f.owner,site.siteId,{settings:{registration:false}});
 // Closed to newcomers, who cannot ask for a code; open to the account that is adding its address.
 await refused((await site.browser('203.0.113.110')).emailCode({email:address(),purpose:'register'}),'account_registration_closed',403);
 await b.emailCode({email:mail,purpose:'register'});const code=sent.at(-1).text.match(/\n(\d{6})\n/)[1];
 await refused(b.credentials({email:mail,password:PASSWORD}),'account_email_code_invalid',403);
 await refused(b.credentials({email:mail,password:PASSWORD,code:code==='000000'?'111111':'000000'}),'account_email_code_invalid',403);
 await b.credentials({email:mail,password:PASSWORD,code});
 const [row]=await db.$queryRawUnsafe('SELECT "emailVerifiedAt" FROM rssd_accounts WHERE id=$1',await accountId(f,mail));assert(row.emailVerifiedAt);
 // Having an address now, it is a newcomer no more and no less than anyone.
 await refused(b.emailCode({email:address(),purpose:'register'}),'account_registration_closed',403);
});

test('an account without a password is deleted only just after a sign-in with its platform, and comes back as a new one',async()=>{
 const {f,forum,site,through}=await forumSite({},{clients:[CLIENT]}),b=await site.browser();
 await through(b,{subject:'4321',label:'neo'});
 const id=(await f.accounts.find(f.owner,{platform:'linuxdo',name:'4321'})).accounts[0].id;
 // A client of this account has no password to send and no fresh sign-in to show.
 const verifier='v'.repeat(43),ask={clientId:CLIENT.id,redirectUri:CLIENT.redirectUris[0],codeChallenge:challengeOf(verifier),codeChallengeMethod:'S256',state:'state-12345'};
 const code=new URL((await b.authorize(ask)).body.callback).searchParams.get('code');
 const tokens=(await f.accounts.token(site.siteId,site.proxy(),{grantType:'authorization_code',code,codeVerifier:verifier,clientId:CLIENT.id,redirectUri:ask.redirectUri})).body;
 await refused(f.accounts.deleteAccount(site.siteId,{...site.proxy(),authorization:'Bearer '+tokens.accessToken},{},{}),'account_reauth_required',403);
 f.advance(10*60000+1);
 await refused(b.deleteAccount({}),'account_reauth_required',403);await refused(b.deleteAccount({password:PASSWORD}),'account_reauth_required',403);
 // Signing in with the platform again, while signed in, starts a fresh session in place of the old one.
 const old=b.cookies[cookieName(site.siteId)],again=await through(b,{subject:'4321',label:'neo'});
 assert.equal(errorOf(again),null);assert.notEqual(b.cookies[cookieName(site.siteId)],old);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_account_sessions WHERE "accountId"=$1 AND kind=$2 AND "revokedAt" IS NULL',id,'web'))[0].n,1);
 // Only from the site's page.
 await refused(f.accounts.deleteAccount(site.siteId,site.proxy(),b.cookies,{}),'account_session_required',403);
 assert.deepEqual((await b.deleteAccount({})).body,{deleted:true,signedIn:false,account:null});
 assert.deepEqual(await identityRows(id),[]);assert.equal((await db.$queryRawUnsafe('SELECT count(*)::integer AS n FROM rssd_accounts WHERE id=$1',id))[0].n,0);
 await refused(f.accounts.me(site.siteId,{...site.proxy(),authorization:'Bearer '+tokens.accessToken}),'account_token_invalid',401);
 const back=await site.browser('203.0.113.120');await through(back,{subject:'4321',label:'neo'});
 assert.notEqual((await f.accounts.find(f.owner,{platform:'linuxdo',name:'4321'})).accounts[0].id,id);
 // An account that set a password is asked for it, however fresh its platform sign-in.
 const mail=address();await back.credentials({email:mail,password:PASSWORD});
 await refused(back.deleteAccount({}),'account_wrong_password',403);
 assert.equal((await back.deleteAccount({password:PASSWORD})).body.deleted,true);
 assert.equal(forum.calls.length,3);
});

test('a session started with a password is not a fresh platform sign-in, and a password is never matched against nothing',async()=>{
 const {f,site,through}=await forumSite(),b=await site.browser();
 await through(b,{subject:'4321',label:'neo'});
 // No address to sign in by, and an empty password matches no account.
 const guess=await site.browser('203.0.113.130');
 for(const password of ['','null','undefined'])await refused(guess.signIn({email:address(),password}),'account_sign_in_failed',401);
 const [row]=await db.$queryRawUnsafe('SELECT via FROM rssd_account_sessions WHERE "accountId"=$1',(await f.accounts.find(f.owner,{platform:'linuxdo',name:'neo'})).accounts[0].id);assert.equal(row.via,'linuxdo');
 const reader=await site.browser('203.0.113.131'),mail=address();await reader.register({email:mail,password:PASSWORD});
 const [plain]=await db.$queryRawUnsafe('SELECT via FROM rssd_account_sessions WHERE "accountId"=$1',await accountId(f,mail));assert.equal(plain.via,null);
});

// --- membership ------------------------------------------------------------

const at=ms=>new Date(ms).toISOString(),memberOf=until=>({plan:'member',until,entitlements:['ai'],sources:[{source:'grant',until}],trial:false});
const memberships=id=>db.$queryRawUnsafe('SELECT "siteId" FROM rssd_account_memberships WHERE "accountId"=$1',id);
const membershipAudit=f=>db.$queryRawUnsafe('SELECT action,actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action LIKE $2',f.owner.orgId,'account.membership-%');

test('the owner grants a membership on one site, and that site\'s pages and clients read it',async()=>{
 const {f,site,browser,mail,signIn,me,token}=await clientSetup(),id=await accountId(f,mail),until='2027-06-30T15:59:59.999Z';
 // Nobody is a member until the owner says so, and every answer that tells a caller who it is says that too.
 const before=await signIn();
 assert.deepEqual((await browser.session()).body.account,{email:mail,identities:[],membership:null,improve:true});
 assert.deepEqual(before.account,{email:mail,identities:[],membership:null,improve:true});assert.deepEqual((await me(before.accessToken)).body,{account:{email:mail,identities:[],membership:null,improve:true},client:{id:'ime'}});
 // The time is given with its zone and kept as one instant.
 const granted=await f.accounts.setMembership(f.owner,id,{siteId:site.siteId,until:'2027-06-30T23:59:59.999+08:00',note:'内测用户'});
 assert.deepEqual(granted,{id,siteId:site.siteId,plan:'member',until,note:'内测用户',grantedAt:at(NOW),updatedAt:at(NOW),live:true});
 const session=(await browser.session()).body;
 assert.deepEqual(session.account,{email:mail,identities:[],membership:memberOf(until),improve:true});
 // A client that was signed in already learns of it from `me` and at its next refresh; a new sign-in is told at once.
 const told=(await me(before.accessToken)).body;assert.deepEqual(told,{account:{email:mail,identities:[],membership:memberOf(until),improve:true},client:{id:'ime'}});
 const refreshed=(await token({grantType:'refresh_token',refreshToken:before.refreshToken,clientId:'ime'})).body,fresh=await signIn();
 assert.deepEqual(refreshed.account,{email:mail,identities:[],membership:memberOf(until),improve:true});assert.deepEqual(fresh.account,{email:mail,identities:[],membership:memberOf(until),improve:true});
 // Nothing else in those answers changed, and the other answers that name the account say nothing of it.
 assert.deepEqual(Object.keys(session).sort(),['account','csrf','emailCodes','notice','providers','registration','signedIn']);
 assert.deepEqual(Object.keys(refreshed).sort(),['accessToken','account','expiresIn','refreshToken','tokenType']);
 assert.deepEqual((await browser.authorizeCheck(ask())).body.account,{email:mail});
 const phone=await site.browser('203.0.113.9');assert.deepEqual((await phone.signIn({email:mail,password:PASSWORD})).body,{signedIn:true,account:{email:mail}});
 // The owner's note is the owner's: no page and no client is given it.
 assert(!JSON.stringify([session,told,refreshed,fresh]).includes('内测'));
 // The owner sees it on the account and in the list of members.
 const record={siteId:site.siteId,plan:'member',until,note:'内测用户',grantedAt:at(NOW),updatedAt:at(NOW),live:true};
 assert.deepEqual((await f.accounts.find(f.owner,{email:mail})).accounts[0].memberships,[record]);
 assert.deepEqual((await f.accounts.overview(f.owner)).memberships,[{...record,accountId:id,poolId:'readers',email:mail,status:'active',identities:[]}]);
 const audit=await membershipAudit(f);
 assert.deepEqual(audit,[{action:'account.membership-grant',actor:'owner',payload:{accountId:id,poolId:'readers',siteId:site.siteId,plan:'member',until}}]);
});

test('a membership is one site\'s: the pool\'s other sites share the account and not the membership',async()=>{
 const {f,site,browser,mail}=await clientSetup(),id=await accountId(f,mail),sister=await f.site('readers',{clients:[CLIENT]}),apart=await f.site('others');
 const there=await sister.browser();await there.signIn({email:mail,password:PASSWORD});
 await f.accounts.setMembership(f.owner,id,{siteId:site.siteId,until:null});
 assert.deepEqual((await browser.session()).body.account.membership,memberOf(null));
 // The same account on the pool's second site, in a page and in a client: known there, and not a member.
 assert.deepEqual((await there.session()).body.account,{email:mail,identities:[],membership:null,improve:true});
 const code=new URL((await there.authorize(ask())).body.callback).searchParams.get('code'),client=sister.proxy('198.51.100.77');
 const tokens=(await f.accounts.token(sister.siteId,client,{grantType:'authorization_code',code,codeVerifier:VERIFIER,clientId:'ime',redirectUri:'xsime://sign-in'})).body;
 assert.deepEqual(tokens.account,{email:mail,identities:[],membership:null,improve:true});
 assert.deepEqual((await f.accounts.me(sister.siteId,{...client,authorization:'Bearer '+tokens.accessToken})).body.account,{email:mail,identities:[],membership:null,improve:true});
 // Each site's is granted and ended by itself.
 const month=at(NOW+30*DAY);
 await f.accounts.setMembership(f.owner,id,{siteId:sister.siteId,until:month});
 assert.deepEqual((await there.session()).body.account.membership,memberOf(month));assert.deepEqual((await browser.session()).body.account.membership,memberOf(null));
 assert.deepEqual((await f.accounts.find(f.owner,{email:mail})).accounts[0].memberships.map(item=>[item.siteId,item.until]).sort(),[[site.siteId,null],[sister.siteId,month]].sort());
 assert.deepEqual((await f.accounts.overview(f.owner)).memberships.map(item=>[item.siteId,item.accountId]).sort(),[[site.siteId,id],[sister.siteId,id]].sort());
 assert.deepEqual(await f.accounts.endMembership(f.owner,id,{siteId:site.siteId}),{id,siteId:site.siteId,ended:true});
 assert.equal((await browser.session()).body.account.membership,null);assert.deepEqual((await there.session()).body.account.membership,memberOf(month));
 // The owner names a site of the account's own pool: one of another pool, or one nobody registered, is refused.
 await refused(f.accounts.setMembership(f.owner,id,{siteId:apart.siteId,until:null}),'account_membership_site',409);
 await refused(f.accounts.setMembership(f.owner,id,{siteId:newSite(),until:null}),'account_membership_site',409);
 await refused(f.accounts.endMembership(f.owner,id,{siteId:apart.siteId}),'account_membership_site',409);
 assert.deepEqual((await memberships(id)).map(row=>row.siteId),[sister.siteId]);
 // Nor is a site of another organization, even one whose pool has the same name.
 const elsewhere=await setup(),theirs=await elsewhere.site('readers');
 await refused(f.accounts.setMembership(f.owner,id,{siteId:theirs.siteId,until:null}),'account_membership_site',409);
 await refused(f.accounts.endMembership(f.owner,id,{siteId:theirs.siteId}),'account_membership_site',409);
 // A site whose account service is switched off is still one of the pool's: what is granted meanwhile is read once it is on again.
 await f.accounts.save(f.owner,site.siteId,{enabled:false});
 await f.accounts.setMembership(f.owner,id,{siteId:site.siteId,until:month});await refused(browser.session(),'service_unavailable',403);
 await f.accounts.save(f.owner,site.siteId,{enabled:true});
 assert.deepEqual((await browser.session()).body.account.membership,memberOf(month));
});

test('the owner changes when a membership runs out, and one that has run out gives nothing until it is granted anew',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser(),mail=address();await browser.register({email:mail,password:PASSWORD});
 const id=await accountId(f,mail),set=input=>f.accounts.setMembership(f.owner,id,{siteId:site.siteId,...input}),held=async()=>(await browser.session()).body.account.membership;
 const first=at(NOW+10*DAY),later=at(NOW+20*DAY),again=at(NOW+40*DAY);
 await set({until:first,note:'试用'});
 // Extended a day later: the same membership, with the time it was first granted, the note it had and a new end.
 f.advance(DAY);
 assert.deepEqual(await set({until:later}),{id,siteId:site.siteId,plan:'member',until:later,note:'试用',grantedAt:at(NOW),updatedAt:at(NOW+DAY),live:true});
 assert.deepEqual(await held(),memberOf(later));
 // A change says only what changes: the note alone, then no note, then no end.
 assert.equal((await set({note:' 延期一次 '})).until,later);assert.equal((await f.accounts.find(f.owner,{email:mail})).accounts[0].memberships[0].note,'延期一次');
 assert.equal((await set({note:null})).note,null);assert.equal((await set({until:null})).until,null);assert.deepEqual(await held(),memberOf(null));
 await set({until:later,note:'延期一次'});
 // It holds up to the moment it runs out, and not at that moment. Nothing has to run for that.
 f.advance(19*DAY-1);assert.deepEqual(await held(),memberOf(later));
 f.advance(1);assert.equal(await held(),null);
 // The owner still sees the record, marked as over.
 const [gone]=(await f.accounts.find(f.owner,{email:mail})).accounts[0].memberships;assert.equal(gone.live,false);assert.equal(gone.until,later);assert.equal(gone.note,'延期一次');
 assert.equal((await f.accounts.overview(f.owner)).memberships[0].live,false);
 // What is written now is a new grant: it must say when it runs out, and it does not inherit the old note.
 await refused(set({note:'再来'}),'invalid_request',400);assert.equal(await held(),null);
 assert.deepEqual(await set({until:again}),{id,siteId:site.siteId,plan:'member',until:again,note:null,grantedAt:at(NOW+20*DAY),updatedAt:at(NOW+20*DAY),live:true});
 assert.deepEqual(await held(),memberOf(again));
 const audit=await membershipAudit(f),of=action=>audit.filter(row=>row.action===action).map(row=>row.payload);
 assert.equal(of('account.membership-grant').length,2);assert.equal(of('account.membership-change').length,5);assert.equal(audit.length,7);
 assert.deepEqual(of('account.membership-grant').map(payload=>payload.until).sort(),[first,again].sort());assert(of('account.membership-grant').every(payload=>!('from' in payload)));
 // A change records what it replaced.
 assert(of('account.membership-change').some(payload=>payload.until===later&&payload.from.until===first&&payload.from.plan==='member'));
 assert(audit.every(row=>row.actor==='owner'&&row.payload.accountId===id&&row.payload.siteId===site.siteId&&row.payload.poolId==='readers'&&row.payload.plan==='member'));
 // The trail has the times and never the owner's note.
 assert(!/试用|延期|note/.test(JSON.stringify(audit)));
});

test('ending a membership stops it at once, and only the owner of the account\'s organization grants or ends one',async()=>{
 const f=await setup(),site=await f.site(),browser=await site.browser(),mail=address();await browser.register({email:mail,password:PASSWORD});
 const id=await accountId(f,mail),siteId=site.siteId;
 for(const bad of [{until:null},{siteId:5,until:null},{siteId},{siteId,until:'2027-06-30'},{siteId,until:'2027-06-30T00:00:00'},{siteId,until:'2027-02-30T00:00:00Z'},{siteId,until:'next year'},{siteId,until:1814400000000},{siteId,until:''},
  {siteId,until:at(NOW)},{siteId,until:at(NOW-DAY)},{siteId,until:'9999-12-31T23:59:59-14:00'},{siteId,until:null,plan:'gold'},{siteId,until:null,plan:null},{siteId,until:null,plan:['member']},{siteId,until:null,note:'x'.repeat(201)},{siteId,until:null,note:'two\nlines'},{siteId,until:null,note:5},
  {siteId,until:null,price:5},{siteId,until:null,entitlements:['ai','sync']},null,'member',[]])
  await refused(f.accounts.setMembership(f.owner,id,bad),'invalid_request',400);
 await refused(f.accounts.setMembership(f.owner,id,{siteId:'Not A Site',until:null}),'invalid_site',400);
 // Another organization's owner reaches none of it, and somebody who is not an owner nothing at all.
 const stranger={orgId:randomUUID(),userId:'other',admin:true,workspaceIds:null},member={orgId:f.owner.orgId,userId:'member',admin:false};
 for(const call of [()=>f.accounts.setMembership(stranger,id,{siteId,until:null}),()=>f.accounts.endMembership(stranger,id,{siteId})])await refused(call(),'not_found',404);
 for(const call of [()=>f.accounts.setMembership(member,id,{siteId,until:null}),()=>f.accounts.endMembership(member,id,{siteId})])await refused(call(),'forbidden',403);
 // No route of the site's takes a word about membership: a visitor cannot give themselves one.
 const visitor=await site.browser('203.0.113.40');
 await refused(visitor.register({email:address(),password:PASSWORD,membership:{plan:'member'}}),'account_invalid_request',400);
 await refused(visitor.signIn({email:mail,password:PASSWORD,plan:'member'}),'account_invalid_request',400);
 assert.deepEqual(await memberships(id),[]);assert.deepEqual(await membershipAudit(f),[]);
 // Ending one that is not there says so and records nothing.
 assert.deepEqual(await f.accounts.endMembership(f.owner,id,{siteId}),{id,siteId,ended:false});assert.deepEqual(await membershipAudit(f),[]);
 for(const bad of [{},{siteId,until:null},null])await refused(f.accounts.endMembership(f.owner,id,bad),'invalid_request',400);
 // Granted and ended: gone for the site at once, with what it was kept in the trail.
 const until=at(NOW+30*DAY);
 await f.accounts.setMembership(f.owner,id,{siteId,until,note:'到期前结束'});assert.deepEqual((await browser.session()).body.account.membership,memberOf(until));
 assert.deepEqual(await f.accounts.endMembership(f.owner,id,{siteId}),{id,siteId,ended:true});
 assert.equal((await browser.session()).body.account.membership,null);assert.deepEqual(await memberships(id),[]);assert.deepEqual((await f.accounts.find(f.owner,{email:mail})).accounts[0].memberships,[]);
 const ended=(await membershipAudit(f)).filter(row=>row.action==='account.membership-end');
 assert.deepEqual(ended,[{action:'account.membership-end',actor:'owner',payload:{accountId:id,poolId:'readers',siteId,plan:'member',until}}]);
 // A disabled account keeps the membership it has; it cannot sign in to use it.
 await f.accounts.setMembership(f.owner,id,{siteId,until:null});await f.accounts.setStatus(f.owner,id,{status:'disabled'});
 assert.equal((await browser.session()).body.signedIn,false);assert.equal((await memberships(id)).length,1);
});

test('deleting an account deletes its memberships, and the same address registered again is not a member',async()=>{
 const {f,site,browser,mail}=await clientSetup(),id=await accountId(f,mail),sister=await f.site('readers');
 await f.accounts.setMembership(f.owner,id,{siteId:site.siteId,until:null,note:'长期'});await f.accounts.setMembership(f.owner,id,{siteId:sister.siteId,until:at(NOW+30*DAY)});
 assert.equal((await memberships(id)).length,2);
 await browser.deleteAccount({password:PASSWORD});
 assert.deepEqual(await memberships(id),[]);assert.deepEqual((await f.accounts.overview(f.owner)).memberships,[]);
 // The owner can no longer name it.
 await refused(f.accounts.setMembership(f.owner,id,{siteId:site.siteId,until:null}),'not_found',404);
 const again=await site.browser('203.0.113.51');await again.register({email:mail,password:PASSWORD});
 assert.deepEqual((await again.session()).body.account,{email:mail,identities:[],membership:null,improve:true});
 assert.deepEqual((await f.accounts.find(f.owner,{email:mail})).accounts[0].memberships,[]);
});

test('when a membership runs out is a time with its zone, still ahead and in a year of four digits, or null',()=>{
 assert.equal(expiry(null,NOW),null);
 for(const [given,read] of [['2027-06-30T15:59:59.999Z','2027-06-30T15:59:59.999Z'],['2027-06-30T23:59:59+08:00','2027-06-30T15:59:59.000Z'],['2027-06-30T23:59+08:00','2027-06-30T15:59:00.000Z'],
  ['2027-06-30T10:00:00.5-05:30','2027-06-30T15:30:00.500Z'],['9999-12-31T23:59:59.999Z','9999-12-31T23:59:59.999Z'],[at(NOW+1),at(NOW+1)]])assert.equal(expiry(given,NOW),read);
 for(const bad of ['2027-06-30','2027-06-30T00:00:00','2027-06-30 00:00:00Z','2027-02-30T00:00:00Z','2027-13-01T00:00:00Z','2027-06-30T25:00:00Z','9999-12-31T23:59:59-14:00','10000-01-01T00:00:00Z','+010000-01-01T00:00:00Z',
  'next year','',5,1814400000000,undefined,{},['2027-06-30T00:00:00Z'],at(NOW),at(NOW-1),'2020-01-01T00:00:00Z'])assert.throws(()=>expiry(bad,NOW),{code:'invalid_request',status:400},String(bad));
});

test('an end or an account\'s deletion comes wholly before or after a grant or change made at the same moment',async()=>{
 const f=await setup(),site=await f.site(),siteId=site.siteId;
 const people=await Promise.all(Array.from({length:6},async(_,n)=>{const browser=await site.browser('203.0.113.'+(100+n)),mail=address();await browser.register({email:mail,password:PASSWORD});return {browser,id:await accountId(f,mail)};}));
 // A change held between reading the membership and writing it: an end asked for meanwhile waits for it, where one
 // that did not wait would be undone by the write.
 const [{id}]=people,locked=f.accounts.locked.bind(f.accounts);let reached,release;const reading=new Promise(done=>{reached=done;}),gate=new Promise(done=>{release=done;});
 await f.accounts.setMembership(f.owner,id,{siteId,until:null});
 f.accounts.locked=(account,work)=>locked(account,db=>work({$queryRawUnsafe:(...args)=>db.$queryRawUnsafe(...args),
  $executeRawUnsafe:async(sql,...args)=>{if(sql.startsWith('INSERT INTO rssd_account_memberships')){reached();await gate;}return db.$executeRawUnsafe(sql,...args);}}));
 const change=f.accounts.setMembership(f.owner,id,{siteId,note:'同时改备注'});await Promise.race([reading,change]);delete f.accounts.locked;
 const end=f.accounts.endMembership(f.owner,id,{siteId});await new Promise(done=>setTimeout(done,150));release();
 assert.equal((await change).note,'同时改备注');assert.deepEqual(await end,{id,siteId,ended:true});assert.deepEqual(await memberships(id),[]);
 // The same at the same moment, many times over: whichever comes second, nobody is left a member.
 for(const {id} of people)await f.accounts.setMembership(f.owner,id,{siteId,until:null});
 await Promise.all(people.flatMap(({id})=>[f.accounts.setMembership(f.owner,id,{siteId,note:'同时改备注'}).catch(error=>assert.equal(error.code,'invalid_request')),f.accounts.endMembership(f.owner,id,{siteId})]));
 for(const {id} of people)assert.deepEqual(await memberships(id),[]);
 // The deletion against a grant: no membership is left for an account that is gone.
 await Promise.all(people.flatMap(({browser,id})=>[f.accounts.setMembership(f.owner,id,{siteId,until:null}).catch(error=>assert.equal(error.code,'not_found')),browser.deleteAccount({password:PASSWORD})]));
 for(const {id} of people)assert.deepEqual(await memberships(id),[]);
 const seen=await f.accounts.overview(f.owner);assert.deepEqual(seen.memberships,[]);assert.equal(seen.membershipCount,0);
});

test('a refresh whose account cannot be read replaces nothing, and the client asks again with the token it holds',async()=>{
 const {f,token,signIn,me}=await clientSetup(),first=await signIn(),again=()=>token({grantType:'refresh_token',refreshToken:first.refreshToken,clientId:'ime'});
 f.accounts.membership=async()=>{throw Error('database away');};
 await assert.rejects(again(),/database away/);
 delete f.accounts.membership;
 // Neither token was replaced, and showing the refresh token once more is not a replay.
 assert.equal((await me(first.accessToken)).body.client.id,'ime');
 const second=(await again()).body;
 assert.notEqual(second.refreshToken,first.refreshToken);assert.equal((await me(second.accessToken)).body.client.id,'ime');
 await refused(me(first.accessToken),'account_token_invalid',401);
});

// --- the notice a visitor agrees to ------------------------------------
const noticeRows=accountId=>db.$queryRawUnsafe('SELECT "siteId",version FROM rssd_account_notices WHERE "accountId"=$1 ORDER BY "lastAt" DESC,version',accountId);

test('the version of the notice a visitor ticked is on record with the account, with the first and the latest time',async()=>{
 const f=await setup(),site=await f.site(),sister=await f.site(),mail=address(),at=days=>new Date(NOW+days*DAY).toISOString();
 const notices=async()=>(await f.accounts.find(f.owner,{email:mail})).accounts[0].notices,b=await site.browser();
 await b.register({email:mail,password:PASSWORD,notice:'1'});
 assert.deepEqual(await notices(),[{siteId:site.siteId,version:'1',firstAt:at(0),lastAt:at(0)}]);
 // Ticked again at the next sign-in, and then for a new version. The old one stays on record.
 f.advance(DAY);await b.signIn({email:mail,password:PASSWORD,notice:'1'});
 f.advance(DAY);await b.signIn({email:mail,password:PASSWORD,notice:'2026-12-16'});
 const two=[{siteId:site.siteId,version:'2026-12-16',firstAt:at(2),lastAt:at(2)},{siteId:site.siteId,version:'1',firstAt:at(0),lastAt:at(1)}];
 assert.deepEqual(await notices(),two);
 // A page that names no version signs its visitors in as before. So nothing is recorded, nor for a sign-in that is refused.
 f.advance(DAY);assert.equal((await b.signIn({email:mail,password:PASSWORD})).body.signedIn,true);
 await refused(b.signIn({email:mail,password:'not the password',notice:'3'}),'account_sign_in_failed',401);
 assert.deepEqual(await notices(),two);
 for(const notice of ['','a b','第二版','x'.repeat(65),2,null,['1'],{version:'1'}]){
  await refused(b.signIn({email:mail,password:PASSWORD,notice}),'account_invalid_request',400);
  await refused(b.register({email:address(),password:PASSWORD,notice}),'account_invalid_request',400);
 }
 // Another site of the pool has a notice of its own.
 const there=await sister.browser();await there.signIn({email:mail,password:PASSWORD,notice:'7'});
 assert.deepEqual((await notices()).filter(row=>row.siteId===sister.siteId),[{siteId:sister.siteId,version:'7',firstAt:at(3),lastAt:at(3)}]);
 // What a page sends is bounded: the newest twenty of a site are kept.
 for(let n=0;n<21;n++){f.advance(3600000);await b.signIn({email:mail,password:PASSWORD,notice:'v'+n});}
 assert.deepEqual((await notices()).filter(row=>row.siteId===site.siteId).map(row=>row.version),Array.from({length:20},(_,n)=>'v'+(20-n)));
 assert.equal((await notices()).filter(row=>row.siteId===sister.siteId).length,1);
 // They go with the account.
 const id=await accountId(f,mail);await b.deleteAccount({password:PASSWORD});assert.deepEqual(await noticeRows(id),[]);
});

test('a sign-in with a platform carries the version of the notice there and back',async()=>{
 const {f,site,through}=await forumSite(),b=await site.browser(),name=oauthCookieName(site.siteId),who={subject:'4321',label:'neo'};
 const account=async()=>(await f.accounts.find(f.owner,{platform:'linuxdo',name:'neo'})).accounts[0];
 // The first sign-in makes the account, the next one finds it, and one in a browser that is signed in renews it.
 await through(b,who,{notice:'1',return:'/account/authorize/'});assert.deepEqual((await account()).notices.map(row=>row.version),['1']);
 f.advance(1000);await through(await site.browser('203.0.113.60'),who,{notice:'2'});assert.deepEqual((await account()).notices.map(row=>row.version),['2','1']);
 f.advance(1000);await through(b,who,{notice:'3'});assert.deepEqual((await account()).notices.map(row=>row.version),['3','2','1']);
 f.advance(1000);await through(b,who);assert.deepEqual((await account()).notices.map(row=>row.version),['3','2','1']);
 // Without one the cookie is what it always was, so a sign-in under way while the Center is replaced still comes back.
 const plain=await site.browser('203.0.113.61');await plain.oauthStart();assert.equal(plain.cookies[name].split('.').length,4);
 // The version is under the cookie's signature like the rest of it.
 const altered=await site.browser('203.0.113.62'),state=new URL((await altered.oauthStart({notice:'4'})).redirect).searchParams.get('state'),parts=altered.cookies[name].split('.');
 assert.equal(parts.length,5);altered.cookies[name]=[...parts.slice(0,3),Buffer.from('5').toString('base64url'),parts[4]].join('.');
 assert.equal(errorOf(await altered.oauthCallback({code:'any',state})),'account_identity_state');
 altered.cookies[name]=[...parts.slice(0,3),parts[4]].join('.');assert.equal(errorOf(await altered.oauthCallback({code:'any',state})),'account_identity_state');
 // One that is no version sends the browser back before it goes anywhere.
 for(const notice of ['','a b',['1','2']]){const back=await altered.oauthStart({notice,return:'/account/authorize/'});assert.equal(new URL(back.redirect).origin,HOME);assert.equal(errorOf(back),'account_invalid_request');}
 // Linking a platform to an account that is signed in is no sign-in: the page shows no notice there.
 const mail=address(),linking=await site.browser('203.0.113.63');await linking.register({email:mail,password:PASSWORD});await through(linking,{subject:'99',label:'smith'},{notice:'9'});
 const [linked]=(await f.accounts.find(f.owner,{email:mail})).accounts;assert.equal(linked.identities.length,1);assert.deepEqual(linked.notices,[]);
});

test('no version of a notice is left on record for an account deleted at the same moment',async()=>{
 const f=await setup(),site=await f.site(),mail=address(),b=await site.browser();await b.register({email:mail,password:PASSWORD});
 const id=await accountId(f,mail),locked=f.accounts.locked.bind(f.accounts);let reached,release;const deleting=new Promise(done=>{reached=done;}),gate=new Promise(done=>{release=done;});
 // The deletion is held with the account's row still there for everyone else to see.
 f.accounts.locked=(account,work)=>locked(account,async db=>{const result=await work(db);reached();await gate;return result;});
 const gone=b.deleteAccount({password:PASSWORD});await Promise.race([deleting,gone]);delete f.accounts.locked;
 const late=f.accounts.agreed(site.siteId,id,'2',new Date(NOW).toISOString());await new Promise(done=>setTimeout(done,150));release();
 assert.equal((await gone).body.deleted,true);await late;assert.deepEqual(await noticeRows(id),[]);
});

test('the owner\'s list of members says how many there are when it is cut short',async()=>{
 const f=await setup(),site=await f.site();
 // 501 members, written straight to the tables.
 await db.$executeRawUnsafe(`INSERT INTO rssd_accounts (id,"orgId","poolId",email,"passwordHash","createdSiteId") SELECT 'cap-'||$1||'-'||n,$1,'readers','cap-'||n||'@mail.example','x',$2 FROM generate_series(1,501) n`,f.owner.orgId,site.siteId);
 await db.$executeRawUnsafe(`INSERT INTO rssd_account_memberships ("siteId","accountId",plan) SELECT $2,'cap-'||$1||'-'||n,'member' FROM generate_series(1,501) n`,f.owner.orgId,site.siteId);
 const seen=await f.accounts.overview(f.owner);
 assert.equal(seen.memberships.length,500);assert.equal(seen.membershipCount,501);
});

test('an account with no address is found by its name on the platform and can be a member',async()=>{
 const {f,site,through}=await forumSite(),b=await site.browser();await through(b,{subject:'4321',label:'neo'});
 const [found]=(await f.accounts.find(f.owner,{platform:'linuxdo',name:'neo'})).accounts;
 assert.equal(found.email,null);assert.deepEqual(found.memberships,[]);
 await f.accounts.setMembership(f.owner,found.id,{siteId:site.siteId,until:null});
 assert.deepEqual((await b.session()).body.account,{email:null,identities:[{platform:'linuxdo',label:'neo'}],membership:memberOf(null),improve:true});
 // Found by its number there as well, with what it holds, and listed among the members by who it is there.
 assert.deepEqual((await f.accounts.find(f.owner,{platform:'linuxdo',name:'4321'})).accounts[0].memberships.map(item=>[item.siteId,item.until,item.live]),[[site.siteId,null,true]]);
 const [listed]=(await f.accounts.overview(f.owner)).memberships;
 assert.equal(listed.accountId,found.id);assert.equal(listed.email,null);assert.deepEqual(listed.identities,[{platform:'linuxdo',label:'neo'}]);
 // The trail names the account, never the person's name or number there.
 assert(!/neo|4321/.test(JSON.stringify(await membershipAudit(f))));
});

test('a client is told of the account as the site\'s page is: one with no address is named by its platforms, a member or not',async()=>{
 const {f,site,through}=await forumSite({},{clients:[CLIENT]}),b=await site.browser();await through(b,{subject:'4321',label:'neo'});
 const who={email:null,identities:[{platform:'linuxdo',label:'neo'}],membership:null,improve:true};
 assert.deepEqual((await b.session()).body.account,who);
 // The client trades its code, asks who it is and refreshes: each answer names the account as the page does.
 const client=site.proxy('198.51.100.77'),token=body=>f.accounts.token(site.siteId,client,body),me=access=>f.accounts.me(site.siteId,{...client,authorization:'Bearer '+access});
 const code=new URL((await b.authorize(ask())).body.callback).searchParams.get('code');
 const first=(await token({grantType:'authorization_code',code,codeVerifier:VERIFIER,clientId:'ime',redirectUri:'xsime://sign-in'})).body;
 assert.deepEqual(first.account,who);assert.deepEqual((await me(first.accessToken)).body,{account:who,client:{id:'ime'}});
 const second=(await token({grantType:'refresh_token',refreshToken:first.refreshToken,clientId:'ime'})).body;
 assert.deepEqual(second.account,who);
 // A member with no address is told so, in every one of them.
 const [found]=(await f.accounts.find(f.owner,{platform:'linuxdo',name:'neo'})).accounts;
 await f.accounts.setMembership(f.owner,found.id,{siteId:site.siteId,until:null});
 const member={...who,membership:memberOf(null)};
 assert.deepEqual((await me(second.accessToken)).body.account,member);
 const third=(await token({grantType:'refresh_token',refreshToken:second.refreshToken,clientId:'ime'})).body;
 assert.deepEqual(third.account,member);
 const again=(await token({grantType:'authorization_code',code:new URL((await b.authorize(ask())).body.callback).searchParams.get('code'),codeVerifier:VERIFIER,clientId:'ime',redirectUri:'xsime://sign-in'})).body;
 assert.deepEqual(again.account,member);
 // The name is the one the platform gave last, as on the page.
 await through(await site.browser('203.0.113.62'),{subject:'4321',label:'the-one'});
 assert.deepEqual((await me(third.accessToken)).body.account,{...member,identities:[{platform:'linuxdo',label:'the-one'}]});
 // Nothing but these three fields is told. A platform is given by its name and the label the page shows: here the
 // person's name there, and not their number.
 assert.deepEqual(Object.keys(third.account),['email','identities','membership','improve']);assert(!JSON.stringify([first,second,third,again].map(answer=>answer.account)).includes('4321'));
});

test('the AI relay gives a member the member allowance on that site alone, and the ordinary one again once the membership is over',async()=>{
 const {f,site,browser,mail,signIn}=await clientSetup(),id=await accountId(f,mail),sister=await f.site('readers');
 const answer=()=>new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 const ai=new SiteAi(store,f.services,{fetchImpl:async()=>answer(),identify:(c,headers,cookies)=>f.accounts.identify(c,headers,cookies)});
 await ai.saveUpstream(f.owner,{baseUrl:'http://aggregator.internal:3000/v1'});
 for(const item of [site,sister])await ai.save(f.owner,item.siteId,{workspaceId:'research',enabled:true,upstreamToken:'sk-site-upstream-token',settings:{models:['fast'],defaultModel:'fast',dailyAnonymous:1,dailySignedIn:2,dailyMember:5,perMinute:60}});
 const there=await sister.browser();await there.signIn({email:mail,password:PASSWORD});
 const seen=async(item,from)=>{const {signedIn,limit,remaining}=(await ai.session(item.siteId,item.proxy(),from.cookies)).body;return {signedIn,limit,remaining};};
 const chat=async(item,from)=>{const reply=await ai.chat(item.siteId,from.headers(),from.cookies,{messages:[{role:'user',content:'问'}],stream:true});for await(const chunk of reply.stream)void chunk;};
 // Signed in and not a member: the ordinary allowance.
 assert.deepEqual(await seen(site,browser),{signedIn:true,limit:2,remaining:2});
 await chat(site,browser);await chat(site,browser);await refused(chat(site,browser),'ai_daily_limit',429);
 // Granted in the middle of a day: the limit is the member's, and what was used stays used.
 await f.accounts.setMembership(f.owner,id,{siteId:site.siteId,until:at(NOW+30*3600000)});
 assert.deepEqual(await seen(site,browser),{signedIn:true,limit:5,remaining:3});
 await chat(site,browser);await chat(site,browser);await chat(site,browser);await refused(chat(site,browser),'ai_daily_limit',429);
 // The same person on the pool's other site is not a member there.
 assert.deepEqual(await seen(sister,there),{signedIn:true,limit:2,remaining:2});
 await chat(sister,there);await chat(sister,there);await refused(chat(sister,there),'ai_daily_limit',429);
 // A client is counted under the same account, against the same allowance.
 const tokens=await signIn(),client=(await ai.session(site.siteId,{...site.proxy('198.51.100.77'),authorization:'Bearer '+tokens.accessToken},{})).body;
 assert.equal(client.limit,5);assert.equal(client.remaining,0);
 // What is counted is what was counted before: requests by account, with nothing about a membership.
 assert.deepEqual((await ai.usage(f.owner,site.siteId)).usage.map(row=>[row.callerKind,row.signedIn,row.requests,row.callers]),[['account',true,5,1]]);
 const [counted]=await db.$queryRawUnsafe('SELECT * FROM rssd_ai_usage WHERE "siteId"=$1',site.siteId);assert(!/member/i.test(Object.keys(counted).join(' ')));
 // The next day starts a new count, still the member's.
 f.advance(24*3600000);
 assert.deepEqual(await seen(site,browser),{signedIn:true,limit:5,remaining:5});
 await chat(site,browser);await chat(site,browser);await chat(site,browser);
 // Six hours on it runs out: the ordinary limit again, at once, and three used are more than two.
 f.advance(6*3600000);
 assert.deepEqual(await seen(site,browser),{signedIn:true,limit:2,remaining:0});await refused(chat(site,browser),'ai_daily_limit',429);
 // Granted anew, then ended by the owner: the same, at once.
 await f.accounts.setMembership(f.owner,id,{siteId:site.siteId,until:null});assert.deepEqual(await seen(site,browser),{signedIn:true,limit:5,remaining:2});
 await f.accounts.endMembership(f.owner,id,{siteId:site.siteId});assert.deepEqual(await seen(site,browser),{signedIn:true,limit:2,remaining:0});
});
