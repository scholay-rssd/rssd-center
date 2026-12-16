'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Pool}=require('pg');
const {RssdStore}=require('./store.cjs'),{SiteServices}=require('./site-services.cjs'),{SiteAi}=require('./site-ai.cjs');
const {SiteAccounts,hashPassword,verifyPassword,email,cookieName,redirectUri,challengeOf}=require('./site-accounts.cjs');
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
async function setup({registration=true,mailer=null}={}){
 const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null};
 let now=NOW;
 await store.saveWorkspace(owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
 const services=new SiteServices(store,{secret:SECRET,now:()=>now}),accounts=new SiteAccounts(store,services,{mailer});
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
    resetPassword:async body=>keep(await accounts.resetPassword(siteId,headers(),cookies,body)),
    deleteAccount:async(body,extra)=>keep(await accounts.deleteAccount(siteId,headers(extra),cookies,body)),
    emailCode:body=>accounts.emailCode(siteId,headers(),cookies,body),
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
 assert.deepEqual((await browser.session()).body,{csrf:browser.csrf,signedIn:false,account:null,registration:true,emailCodes:false});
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
 assert.deepEqual(overview.sites.find(site=>site.siteId===one.siteId).account,{workspaceId:'research',enabled:true,settings:{clients:[],pool:'readers',registration:true,emailCodes:false,mailName:null}});
 await refused(f.accounts.save(f.owner,one.siteId,{settings:{pool:'others'}}),'account_pool_fixed',409);
 await refused(f.accounts.save(f.owner,one.siteId,{settings:{anything:1}}),'invalid_request',400);
 // Changing one setting keeps the other.
 assert.deepEqual((await f.accounts.save(f.owner,one.siteId,{settings:{registration:false}})).settings,{pool:'readers',registration:false,clients:[],emailCodes:false,mailName:null});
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
 assert.deepEqual(saved.settings,{pool:'readers',registration:true,clients:[CLIENT],emailCodes:false,mailName:null});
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
 assert.equal(tokens.expiresIn,3600);assert.equal(tokens.tokenType,'Bearer');assert.deepEqual(tokens.account,{email:mail});
 assert.deepEqual((await me(tokens.accessToken)).body,{account:{email:mail},client:{id:'ime'}});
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
 assert.notEqual(second.refreshToken,first.refreshToken);assert.notEqual(second.accessToken,first.accessToken);assert.deepEqual(second.account,{email:mail});
 // The access token it replaced stops at once.
 await refused(me(first.accessToken),'account_token_invalid',401);
 assert.equal((await me(second.accessToken)).body.account.email,mail);
 await refused(refresh(second.refreshToken,'other'),'account_grant_invalid',400);
 const third=(await refresh(second.refreshToken)).body;
 assert.equal((await me(third.accessToken)).body.account.email,mail);
 // Someone presents a token that was replaced, however long ago: this client is signed out, tokens and all.
 await refused(refresh(first.refreshToken),'account_grant_invalid',400);
 await refused(refresh(third.refreshToken),'account_grant_invalid',400);
 await refused(me(third.accessToken),'account_token_invalid',401);
 assert.deepEqual((await db.$queryRawUnsafe('SELECT action FROM rssd_audit WHERE "orgId"=$1 AND action=$2',f.owner.orgId,'account.client-token-replayed')).length,1);
 // A refresh token lasts ninety days from its last use.
 const again=await signIn();f.advance(89*86400000);
 const kept=(await refresh(again.refreshToken)).body;f.advance(90*86400000+1);
 await refused(refresh(kept.refreshToken),'account_grant_invalid',400);
 await refused(refresh('rssd_rt_'+'x'.repeat(43)),'account_grant_invalid',400);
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
