'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID,generateKeyPairSync,sign,randomBytes}=require('node:crypto');
const {Pool}=require('pg');
const {RssdStore}=require('./store.cjs'),{SiteServices}=require('./site-services.cjs'),{SiteAi}=require('./site-ai.cjs'),{LinuxdoPlatform,keyId,TOKEN_TYPE}=require('./platform-linuxdo.cjs');
const SECRET='test encryption key '.repeat(3),NOW=Date.parse('2026-12-14T04:00:00Z'),HOME='https://site.example';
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

const sse=(text,usage)=>'data: '+JSON.stringify({choices:[{delta:{content:text}}]})+'\n\n'+(usage?'data: '+JSON.stringify({choices:[],usage})+'\n\n':'')+'data: [DONE]\n\n';
// An upstream that records what it was asked and answers with `reply(request)`.
function upstream(reply=()=>new Response(sse('好',{prompt_tokens:10,completion_tokens:20}),{headers:{'content-type':'text/event-stream'}})){
 const calls=[];
 return {calls,fetchImpl:async(url,init)=>{const call={url,authorization:init.headers.authorization,body:JSON.parse(init.body),redirect:init.redirect,signal:init.signal};calls.push(call);return reply(call);}};
}
async function read(answer){let text='';for await(const chunk of answer.stream)text+=Buffer.from(chunk).toString('utf8');return text;}
const refused=(promise,code,status)=>assert.rejects(promise,error=>{assert.equal(error.code,code);if(status)assert.equal(error.status,status);return true;});

// One site with the AI service on, and a browser that has opened a session.
async function setup({settings={},model=upstream(),identify,options={}}={}){
 const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null},siteId='s'+randomUUID().replace(/-/g,'').slice(0,20);
 let now=NOW;
 await store.saveWorkspace(owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
 const services=new SiteServices(store,{secret:SECRET,now:()=>now}),ai=new SiteAi(store,services,{fetchImpl:model.fetchImpl,identify,...options});
 const access=await services.saveAccess(owner,siteId,{home:HOME,timezone:'Asia/Shanghai'});
 await ai.saveUpstream(owner,{baseUrl:'http://aggregator.internal:3000/v1/',ownKeyEndpoints:['https://models.example/v1']});
 await ai.save(owner,siteId,{workspaceId:'research',enabled:true,upstreamToken:'sk-site-upstream-token',settings:{models:['fast','deep'],defaultModel:'fast',...settings}});
 const proxy=(ip='203.0.113.7')=>({'x-rssd-site-token':access.token,'x-rssd-client-ip':ip});
 const browser=async(ip)=>{
  const session=await ai.session(siteId,proxy(ip),{}),cookies={[session.cookie.name]:session.cookie.value};
  return {session,cookies,headers:{...proxy(ip),origin:HOME,'x-rssd-csrf':session.body.csrf},ask:(body={},extra={})=>ai.chat(siteId,{...proxy(ip),origin:HOME,'x-rssd-csrf':session.body.csrf,...extra},cookies,{messages:[{role:'user',content:'问'}],stream:true,...body})};
 };
 return {owner,siteId,services,ai,access,proxy,browser,model,advance:ms=>{now+=ms;}};
}

test('the owner registers a site, and the credential and upstream token are shown once or never',async()=>{
 const f=await setup();
 assert.match(f.access.token,/^rssd_site_[-_A-Za-z0-9]{48}$/);
 const again=await f.services.saveAccess(f.owner,f.siteId,{timezone:'UTC'});assert.equal(again.token,undefined);assert.equal(again.home,HOME);
 const overview=await f.ai.overview(f.owner),site=overview.sites.find(item=>item.siteId===f.siteId);
 assert.equal(overview.upstream.baseUrl,'http://aggregator.internal:3000/v1');assert.deepEqual(overview.upstream.ownKeyEndpoints,['https://models.example/v1']);
 assert.equal(site.ai.enabled,true);assert.equal(site.ai.hasUpstreamToken,true);assert.equal(site.ai.settings.dailyAnonymous,3);
 const stored=JSON.stringify(await db.$queryRawUnsafe('SELECT * FROM rssd_site_access a JOIN rssd_site_services s USING ("siteId") WHERE a."siteId"=$1',f.siteId));
 assert(!JSON.stringify(overview).includes('sk-site-upstream-token')&&!stored.includes('sk-site-upstream-token')&&!stored.includes(f.access.token));
 // Changing one setting keeps the rest and the stored token.
 const saved=await f.ai.save(f.owner,f.siteId,{settings:{dailyAnonymous:1}});assert.equal(saved.settings.dailyAnonymous,1);assert.deepEqual(saved.settings.models,['fast','deep']);assert.equal(saved.hasUpstreamToken,true);assert.equal(saved.enabled,true);
 const other={orgId:randomUUID(),userId:'other',admin:true};
 await refused(f.services.saveAccess(other,f.siteId,{home:HOME,timezone:'UTC'}),'site_conflict',409);
 await refused(f.ai.overview({orgId:f.owner.orgId,admin:false}),'forbidden',403);
 assert.deepEqual((await f.ai.overview(other)).sites,[]);
});

test('a service is switched on only once it can work',async()=>{
 const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null},siteId='s'+randomUUID().replace(/-/g,'').slice(0,20);
 await store.saveWorkspace(owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
 const services=new SiteServices(store,{secret:SECRET}),ai=new SiteAi(store,services,{fetchImpl:upstream().fetchImpl}),input={workspaceId:'research',enabled:true,settings:{models:['fast'],defaultModel:'fast'}};
 await refused(ai.save(owner,siteId,{...input,upstreamToken:'sk-site-upstream-token'}),'ai_upstream_required',409);
 await ai.saveUpstream(owner,{baseUrl:'https://aggregator.example/v1'});
 await refused(ai.save(owner,siteId,input),'ai_upstream_token_required',409);
 await refused(ai.save(owner,siteId,{...input,upstreamToken:'sk-site-upstream-token'}),'site_access_required',409);
 for(const access of [{home:'http://site.example',timezone:'UTC'},{home:HOME+'/path',timezone:'UTC'},{home:HOME,timezone:'Nowhere/None'}])await assert.rejects(services.saveAccess(owner,siteId,access));
 const access=await services.saveAccess(owner,siteId,{home:HOME,timezone:'UTC'});
 await refused(ai.save(owner,siteId,{...input,workspaceId:'missing',upstreamToken:'sk-site-upstream-token'}),'not_found',404);
 await ai.save(owner,siteId,{...input,enabled:false,upstreamToken:'sk-site-upstream-token'});
 await refused(ai.session(siteId,{'x-rssd-site-token':access.token,'x-rssd-client-ip':'203.0.113.7'},{}),'service_unavailable',403);
 await ai.save(owner,siteId,{enabled:true});
 assert.equal((await ai.session(siteId,{'x-rssd-site-token':access.token,'x-rssd-client-ip':'203.0.113.7'},{})).body.remaining,3);
 // Replacing the credential shuts the old one out and keeps visitors' cookies valid.
 const session=await ai.session(siteId,{'x-rssd-site-token':access.token,'x-rssd-client-ip':'203.0.113.7'},{}),cookies={[session.cookie.name]:session.cookie.value};
 const replaced=await services.saveAccess(owner,siteId,{rotate:true});assert.notEqual(replaced.token,access.token);
 await refused(ai.session(siteId,{'x-rssd-site-token':access.token,'x-rssd-client-ip':'203.0.113.7'},cookies),'service_unavailable',403);
 const kept=await ai.session(siteId,{'x-rssd-site-token':replaced.token,'x-rssd-client-ip':'203.0.113.7'},cookies);assert.equal(kept.cookie,undefined);assert.equal(kept.body.csrf,session.body.csrf);
});

test('only the site\'s proxy reaches the service, and only the site\'s pages may ask',async()=>{
 const f=await setup(),b=await f.browser();
 assert.equal(b.session.cookie.name,'__Host-rssd-visitor-'+f.siteId);
 assert.deepEqual({...b.session.body,csrf:undefined},{csrf:undefined,signedIn:false,day:'2026-12-14',limit:3,remaining:3,windows:[{period:'day',limit:3,remaining:3,resetsAt:null}],ownKey:false,disclosure:{model:null,filing:null}});
 // The site's models are not named to its visitors.
 assert(!JSON.stringify(b.session.body).includes('fast')&&!JSON.stringify(b.session.body).includes('deep'));
 await refused(f.ai.session(f.siteId,{'x-rssd-site-token':'wrong','x-rssd-client-ip':'203.0.113.7'},{}),'service_unavailable',403);
 await refused(f.ai.session(f.siteId,{'x-rssd-site-token':f.access.token},{}),'service_unavailable',403);
 await refused(f.ai.session(f.siteId,{'x-rssd-site-token':f.access.token,'x-rssd-client-ip':'not an address'},{}),'service_unavailable',403);
 await refused(f.ai.session('unknown-site',f.proxy(),{}),'service_unavailable',403);
 const body={messages:[{role:'user',content:'问'}]};
 await refused(f.ai.chat(f.siteId,{...b.headers,origin:'https://elsewhere.example'},b.cookies,body),'ai_session_required',403);
 await refused(f.ai.chat(f.siteId,{...b.headers,'x-rssd-csrf':'0'.repeat(64)},b.cookies,body),'ai_session_required',403);
 await refused(f.ai.chat(f.siteId,b.headers,{},body),'ai_session_required',403);
 await refused(f.ai.chat(f.siteId,b.headers,{[b.session.cookie.name]:b.session.cookie.value.replace(/.$/,last=>last==='0'?'1':'0')},body),'ai_session_required',403);
 assert.equal(f.model.calls.length,0);
});

test('an anonymous visitor gets the site\'s model, a streamed answer and three requests a day',async()=>{
 const f=await setup(),b=await f.browser();
 const answer=await b.ask({model:'someone-elses',max_tokens:999999,api_key:undefined});
 assert.equal(answer.status,200);assert.equal(answer.contentType,'text/event-stream');
 assert.equal(await read(answer),sse('好',{prompt_tokens:10,completion_tokens:20}));
 const call=f.model.calls[0];
 assert.equal(call.url,'http://aggregator.internal:3000/v1/chat/completions');assert.equal(call.authorization,'Bearer sk-site-upstream-token');assert.equal(call.redirect,'error');
 assert.equal(call.body.model,'fast');assert.equal(call.body.max_tokens,8192);assert.deepEqual(call.body.stream_options,{include_usage:true});
 await read(await b.ask({model:'deep'}));await read(await b.ask());
 await refused(b.ask(),'ai_daily_limit',429);await refused(b.ask(),'ai_daily_limit',429);
 assert.equal(f.model.calls.length,3);
 assert.equal((await f.ai.session(f.siteId,b.headers,b.cookies)).body.remaining,0);
 // The session lists the one allowance a visitor has, and when the site's day ends: midnight in Shanghai.
 assert.deepEqual((await f.ai.session(f.siteId,b.headers,b.cookies)).body.windows,[{period:'day',limit:3,remaining:0,resetsAt:'2026-12-14T16:00:00.000Z'}]);
 const usage=(await f.ai.usage(f.owner,f.siteId)).usage;
 assert.deepEqual(usage,[{day:'2026-12-14',model:'deep',callerKind:'visitor',signedIn:false,ownKey:false,requests:1,callers:1,inputTokens:10,outputTokens:20},{day:'2026-12-14',model:'fast',callerKind:'visitor',signedIn:false,ownKey:false,requests:2,callers:1,inputTokens:20,outputTokens:40}]);
 // Counts only: neither the question nor the answer nor the visitor is stored.
 const rows=JSON.stringify(await db.$queryRawUnsafe('SELECT * FROM rssd_ai_usage WHERE "siteId"=$1',f.siteId));assert(!rows.includes('问')&&!rows.includes('好')&&!rows.includes(b.session.cookie.value.split('.')[0]));
 // The allowance follows the site's day.
 f.advance(16*3600000);
 assert.equal((await f.ai.session(f.siteId,b.headers,b.cookies)).body.day,'2026-12-15');
 await read(await b.ask());assert.equal(f.model.calls.length,4);
});

test('a request that gets no answer does not use up the allowance',async()=>{
 let reply=()=>{throw Error('connection refused');};
 const f=await setup({settings:{dailyAnonymous:1,perMinute:100},model:upstream(call=>reply(call))}),b=await f.browser();
 await refused(b.ask(),'ai_upstream_unreachable',502);
 reply=()=>new Response('{"error":{"message":"server on fire"}}',{status:500});await refused(b.ask(),'ai_upstream_error',502);
 reply=()=>new Response('{"error":{"message":"bad key"}}',{status:401});await refused(b.ask(),'ai_upstream_rejected',502);
 reply=()=>new Response('{"error":{"message":"messages too long for this model","code":"context_length_exceeded"}}',{status:400});
 await assert.rejects(b.ask(),error=>error.code==='ai_request_rejected'&&error.status===400&&error.message==='内容太长，请缩短后再试');
 // Other refusals are passed on in plain words: an upstream's own may name its model.
 reply=()=>new Response('{"error":{"message":"Model fast-v9 does not support tools"}}',{status:400});
 await assert.rejects(b.ask(),error=>error.code==='ai_request_rejected'&&error.message==='模型服务拒绝了这次请求');
 // The site's upstream token has run out of budget.
 for(const response of [()=>new Response('{}',{status:429}),()=>new Response('{}',{status:402}),()=>new Response('{"error":{"message":"该令牌额度已用尽","type":"new_api_error"}}',{status:403}),()=>new Response('{"error":{"code":"insufficient_user_quota","message":"x"}}',{status:403})]){
  reply=response;await refused(b.ask(),'ai_site_budget',429);
 }
 assert.equal((await f.ai.session(f.siteId,b.headers,b.cookies)).body.remaining,1);
 reply=()=>new Response(sse('好'),{headers:{'content-type':'text/event-stream'}});
 assert.equal(await read(await b.ask()),sse('好'));
 await refused(b.ask(),'ai_daily_limit',429);
 // An answer without a usage block is still counted as a request.
 assert.deepEqual((await f.ai.usage(f.owner,f.siteId)).usage.map(row=>[row.requests,row.inputTokens,row.outputTokens]),[[1,0,0]]);
 assert.equal(f.ai.active,0);assert.equal(f.ai.bySite.size,0);
});

test('the connector log hears how the Center\'s upstream answered, and nothing about a request it turned down for its content',async()=>{
 const notes=[],log={success:async(org,id)=>{notes.push([id,'ok']);},failure:async(org,id,reason)=>{notes.push([id,reason]);}};
 let reply=()=>{throw Error('connect refused 192.0.2.7:443');};
 const f=await setup({settings:{dailyAnonymous:20,perMinute:100},model:upstream(call=>reply(call)),options:{log}}),b=await f.browser();
 await refused(b.ask(),'ai_upstream_unreachable',502);
 reply=()=>new Response('{"error":{"message":"server on fire"}}',{status:500});await refused(b.ask(),'ai_upstream_error',502);
 reply=()=>new Response('{"error":{"message":"bad key sk-upstream"}}',{status:401});await refused(b.ask(),'ai_upstream_rejected',502);
 reply=()=>new Response('{"error":{"message":"messages too long","code":"context_length_exceeded"}}',{status:400});await assert.rejects(b.ask(),{code:'ai_request_rejected'});
 reply=()=>new Response(sse('好',{prompt_tokens:1,completion_tokens:1}),{headers:{'content-type':'text/event-stream'}});await read(await b.ask());
 assert.deepEqual(notes,[['site-ai','模型上游连不上'],['site-ai','模型上游返回 HTTP 500'],['site-ai','模型上游返回 HTTP 401'],['site-ai','ok'],['site-ai','ok']]);
 // A spent budget is named as that, whatever status the upstream gives it; a rate limit is the upstream working.
 notes.length=0;
 for(const response of [()=>new Response('{"error":{"message":"Not enough quota to pre-consume for this request"}}',{status:403}),()=>new Response('{}',{status:402}),()=>new Response('{"error":{"code":"insufficient_user_quota","message":"x"}}',{status:429})]){
  reply=response;await refused(b.ask(),'ai_site_budget',429);
 }
 reply=()=>new Response('{"error":{"message":"slow down"}}',{status:429});await refused(b.ask(),'ai_site_budget',429);
 assert.deepEqual(notes,[['site-ai','模型上游的额度已用尽'],['site-ai','模型上游的额度已用尽'],['site-ai','模型上游的额度已用尽'],['site-ai','ok']]);
});
test('a site is not switched on with a model the upstream has no price for',async()=>{
 const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null},siteId='s'+randomUUID().replace(/-/g,'').slice(0,20);
 await store.saveWorkspace(owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
 const asked=[];let list=()=>new Response(JSON.stringify({success:true,data:[{model_name:'fast',quota_type:0,model_ratio:0.1},{model_name:'bare',quota_type:0,model_ratio:37.5},{model_name:'flat',quota_type:1,model_ratio:37.5,model_price:0.02}]}));
 const services=new SiteServices(store,{secret:SECRET}),ai=new SiteAi(store,services,{fetchImpl:async(url,init)=>{asked.push([url,init.method,init.redirect,init.headers.authorization]);return list();}});
 await services.saveAccess(owner,siteId,{home:HOME,timezone:'UTC'});
 await ai.saveUpstream(owner,{baseUrl:'http://aggregator.internal:3000/v1'});
 const input={workspaceId:'research',enabled:true,upstreamToken:'sk-site-upstream-token',settings:{models:['fast','bare'],defaultModel:'fast'}};
 await assert.rejects(ai.save(owner,siteId,input),error=>error.code==='ai_model_unpriced'&&error.status===409&&error.message.includes('bare')&&!error.message.includes('fast'));
 // The price list is public: it is read from the upstream's own origin, without the site's token.
 assert.deepEqual(asked,[['http://aggregator.internal:3000/api/pricing','GET','error',undefined]]);
 // Switched off, the same settings are kept: nothing is spent while the service is off.
 assert.equal((await ai.save(owner,siteId,{...input,enabled:false})).enabled,false);
 // A model billed by the request, and one the list does not name, are let through.
 assert.equal((await ai.save(owner,siteId,{...input,settings:{models:['fast','flat','unlisted'],defaultModel:'fast'}})).enabled,true);
 // A later save of anything else is refused too while an unpriced model is in the list.
 await ai.save(owner,siteId,{enabled:false,settings:{models:['fast','bare'],defaultModel:'fast'}});
 await assert.rejects(ai.save(owner,siteId,{enabled:true}),{code:'ai_model_unpriced'});
 // An upstream with no such list, or one that does not answer, is not held up.
 for(const answer of [()=>new Response('not found',{status:404}),()=>new Response('<html>'),()=>new Response('{"data":"x"}'),()=>{throw Error('connect refused');}]){
  list=answer;assert.equal((await ai.save(owner,siteId,{enabled:true})).enabled,true);
 }
});
test('anonymous use can be closed, is capped by address and slowed by the minute',async()=>{
 const closed=await setup({settings:{dailyAnonymous:0}}),visitor=await closed.browser();
 assert.equal(visitor.session.body.limit,0);await refused(visitor.ask(),'ai_sign_in_required',403);assert.equal(closed.model.calls.length,0);

 // New cookies from one address share that address's cap.
 const f=await setup({settings:{dailyAnonymous:2,dailyAnonymousPerAddress:3}}),first=await f.browser(),second=await f.browser(),elsewhere=await f.browser('198.51.100.9');
 await read(await first.ask());await read(await first.ask());await refused(first.ask(),'ai_daily_limit',429);
 await read(await second.ask());await refused(second.ask(),'ai_daily_limit',429);
 // The refusal was by address: this visitor's own allowance is untouched.
 assert.equal((await f.ai.session(f.siteId,second.headers,second.cookies)).body.remaining,1);
 await read(await elsewhere.ask());

 const fast=await setup({settings:{perMinute:2,dailyAnonymous:50}}),b=await fast.browser();
 await read(await b.ask());await read(await b.ask());await refused(b.ask(),'ai_rate_limited',429);
 fast.advance(61000);await read(await b.ask());
});

test('a visitor\'s own key goes to a listed endpoint and leaves the allowance alone',async()=>{
 const off=await setup(),nobody=await off.browser();
 await refused(nobody.ask({api_key:'sk-own',base_url:'https://models.example/v1',model:'theirs'}),'ai_own_key_disabled',403);
 const f=await setup({settings:{ownKey:true,dailyAnonymous:0}}),b=await f.browser();
 assert.equal(b.session.body.ownKey,true);
 await refused(b.ask({api_key:'sk-own',base_url:'https://elsewhere.example/v1',model:'theirs'}),'ai_own_key_endpoint',403);
 await read(await b.ask({api_key:'sk-own',base_url:'https://models.example/v1',model:'theirs',max_tokens:999999}));
 const call=f.model.calls[0];
 assert.equal(call.url,'https://models.example/v1/chat/completions');assert.equal(call.authorization,'Bearer sk-own');assert.equal(call.body.model,'theirs');assert.equal(call.body.max_tokens,999999);
 assert(!('api_key' in call.body)&&!('base_url' in call.body));
 const usage=(await f.ai.usage(f.owner,f.siteId)).usage;assert.equal(usage.length,1);assert.equal(usage[0].ownKey,true);assert.equal(usage[0].model,'theirs');
 assert(!JSON.stringify(await db.$queryRawUnsafe('SELECT * FROM rssd_ai_usage WHERE "siteId"=$1',f.siteId)).includes('sk-own'));
 // Their provider's own words come back, with a code the page can act on.
 const rejecting=await setup({settings:{ownKey:true},model:upstream(()=>new Response('{"error":{"message":"Incorrect API key"}}',{status:401}))}),c=await rejecting.browser();
 await assert.rejects(c.ask({api_key:'sk-own',base_url:'https://models.example/v1',model:'theirs'}),error=>error.code==='ai_own_key_rejected'&&error.status===401&&error.message==='Incorrect API key');
});

test('a signed-in caller has its own allowance, and a client needs no page session',async()=>{
 const identify=async(context,headers)=>headers.authorization==='Bearer user-token'?{id:'account-1',client:true}:headers['x-test-account']?{id:headers['x-test-account']}:null;
 const f=await setup({settings:{dailySignedIn:2,dailyAnonymous:0},identify});
 const client={...f.proxy(),authorization:'Bearer user-token'},body={messages:[{role:'user',content:'问'}]};
 const session=await f.ai.session(f.siteId,client,{});assert.equal(session.body.signedIn,true);assert.equal(session.body.limit,2);
 const whole=()=>new Response(JSON.stringify({model:'fast',choices:[{message:{content:'好'}}],usage:{prompt_tokens:1,completion_tokens:2}}),{headers:{'content-type':'application/json'}});
 const ai=new SiteAi(store,f.services,{identify,fetchImpl:async()=>whole()});
 const answer=await ai.chat(f.siteId,client,{},{...body,model:'xsime-ai'});assert.equal(answer.contentType,'application/json');
 const text=JSON.parse(await read(answer));assert.equal(text.usage.completion_tokens,2);
 // The answer names the model the client asked for, not the site's.
 assert.equal(text.model,'xsime-ai');
 await read(await ai.chat(f.siteId,client,{},body));await refused(ai.chat(f.siteId,client,{},body),'ai_daily_limit',429);
 // A signed-in browser still has to come from the site's pages.
 const b=await f.browser();
 await refused(ai.chat(f.siteId,{...f.proxy(),'x-test-account':'account-2'},b.cookies,body),'ai_session_required',403);
 await read(await ai.chat(f.siteId,{...b.headers,'x-test-account':'account-2'},b.cookies,body));
 const usage=(await ai.usage(f.owner,f.siteId)).usage;assert.deepEqual(usage.map(row=>[row.signedIn,row.callerKind,row.requests,row.callers,row.inputTokens,row.outputTokens]),[[true,'account',3,2,3,6]]);
 // Counts from before callers had a kind read as a visitor's or an account's.
 await db.$executeRawUnsafe('UPDATE rssd_ai_usage SET "callerKind"=NULL WHERE "siteId"=$1',f.siteId);
 assert.deepEqual((await ai.usage(f.owner,f.siteId)).usage.map(row=>[row.callerKind,row.requests]),[['account',3]]);
});

// A forum that signs mini app tokens, and a site that lets its application in.
const APP='0195f3a0-0000-7000-8000-000000000001',ROUTE='/api/ai/platform/linuxdo/chat';
async function forumSetup({platform={},settings={},bound}={}){
 const {publicKey,privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),kid=keyId(publicKey),b64=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
 const jwks=[],linuxdo=new LinuxdoPlatform({fetchImpl:async url=>{jwks.push(url);return new Response(JSON.stringify({keys:[publicKey.export({format:'jwk'})]}));},now:()=>NOW});
 const f=await setup({settings:{...settings,platforms:{linuxdo:{enabled:true,appId:APP,...platform}}},options:{platforms:{linuxdo},bound}});
 const token=(claims={})=>{
  const at=Math.floor(NOW/1000),head=b64({alg:'ES256',typ:TOKEN_TYPE,kid});
  const body=b64({iss:'https://linux.do',aud:HOME,sub:'12345',trust_level:1,app_id:APP,version:'1.0.0',channel:'production',scopes:['network.request'],iat:at-5,nbf:at-5,exp:at+600,jti:randomBytes(16).toString('hex'),htm:'POST',htu:HOME+ROUTE,query_keys:[],...claims});
  return 'Bearer '+head+'.'+body+'.'+sign('sha256',Buffer.from(head+'.'+body),{key:privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
 };
 const ask=(authorization=token(),{body={},ip,extra={},options={}}={})=>f.ai.platformChat(f.siteId,'linuxdo',{...f.proxy(ip),...(authorization===null?{}:{authorization}),...extra},{messages:[{role:'user',content:'问'}],stream:true,...body},{path:ROUTE,...options});
 return {...f,token,ask,jwks};
}

test('a platform user is known by the platform\'s signed identity alone and has an allowance of their own',async()=>{
 const f=await forumSetup({platform:{daily:2},settings:{dailyAnonymous:0,dailyAnonymousPerAddress:1}});
 // No visitor cookie, CSRF value or site Origin: the forum's pages call from the forum's origin.
 const answer=await f.ask(f.token({sub:'31415926535897'}),{extra:{origin:'https://linux.do'},body:{model:'whatever'}});
 assert.match(await read(answer),/好/);
 assert.equal(f.model.calls[0].body.model,'fast');assert.equal(f.model.calls[0].authorization,'Bearer sk-site-upstream-token');
 // The same token serves again until it expires: one question is several requests.
 const token=f.token({sub:'31415926535897'});await read(await f.ask(token));
 await refused(f.ask(token),'ai_daily_limit',429);
 // Another forum user, from the same address, has their own count; the cap on anonymous visitors by address is not theirs.
 await read(await f.ask(f.token({sub:'27182818284590'})));await read(await f.ask(f.token({sub:'27182818284590'}),{ip:'198.51.100.9'}));
 await refused(f.ask(f.token({sub:'27182818284590'})),'ai_daily_limit',429);
 const usage=(await f.ai.usage(f.owner,f.siteId)).usage;
 assert.deepEqual(usage.map(row=>[row.callerKind,row.signedIn,row.requests,row.callers]),[['platform:linuxdo',false,4,2]]);
 // Nothing stored names the forum user. The numbers are long so that a hash or a time cannot hold one by chance.
 const stored=JSON.stringify([await db.$queryRawUnsafe('SELECT * FROM rssd_ai_usage WHERE "siteId"=$1',f.siteId),await db.$queryRawUnsafe('SELECT * FROM rssd_service_guard WHERE "siteId"=$1',f.siteId)]);
 assert(!stored.includes('31415926535897')&&!stored.includes('27182818284590'));
 assert.deepEqual(f.jwks,['https://linux.do/mini-app-api/jwks']);
});

test('a platform request without a good token is refused, never served as a visitor',async()=>{
 const f=await forumSetup(),b=await f.browser();
 for(const authorization of [null,'Bearer rssd_at_not-a-forum-token',f.token({aud:'https://other.example'}),f.token({app_id:'0195f3a0-0000-7000-8000-000000000002'}),
  f.token({htu:HOME+'/api/ai/chat'}),f.token({channel:'sandbox'}),f.token({exp:Math.floor(NOW/1000)-1})])await refused(f.ask(authorization),'platform_auth_failed',401);
 // A page session of the site does not stand in for the token, and a query is not part of the reviewed address.
 await refused(f.ai.platformChat(f.siteId,'linuxdo',b.headers,{messages:[{role:'user',content:'问'}]},{path:ROUTE}),'platform_auth_failed',401);
 await refused(f.ask(f.token(),{options:{query:true}}),'platform_auth_failed',401);
 await refused(f.ask(f.token(),{options:{path:'/api/ai/platform/linuxdo/other'}}),'platform_auth_failed',401);
 // The forum's token opens nothing on the routes of the site's own pages and clients.
 await refused(f.ai.chat(f.siteId,{...f.proxy(),authorization:f.token()},{},{messages:[{role:'user',content:'问'}]}),'ai_session_required',403);
 // Only the site's proxy reaches the route, and only for a platform the site lets in.
 await refused(f.ai.platformChat(f.siteId,'linuxdo',{authorization:f.token(),'x-rssd-client-ip':'203.0.113.7'},{messages:[]},{path:ROUTE}),'service_unavailable',403);
 await refused(f.ai.platformChat(f.siteId,'wechat',{...f.proxy(),authorization:f.token()},{messages:[]},{path:ROUTE}),'service_unavailable',403);
 await refused(f.ai.platformChat(f.siteId,'__proto__',{...f.proxy(),authorization:f.token()},{messages:[]},{path:ROUTE}),'service_unavailable',403);
 assert.equal(f.model.calls.length,0);
 await f.ai.save(f.owner,f.siteId,{settings:{platforms:{linuxdo:{enabled:false}}}});
 await refused(f.ask(),'service_unavailable',403);
 const plain=await setup();
 await refused(plain.ai.platformChat(plain.siteId,'linuxdo',{...plain.proxy(),authorization:f.token()},{messages:[]},{path:ROUTE}),'service_unavailable',403);
});

test('the sandbox channel, a closed allowance, the minute limit and bad tokens from one address',async()=>{
 const sandbox=await forumSetup({platform:{sandbox:true}});
 await read(await sandbox.ask(sandbox.token({channel:'sandbox'})));await read(await sandbox.ask());
 // Sandbox and production tokens of one forum user share one count.
 assert.deepEqual((await sandbox.ai.usage(sandbox.owner,sandbox.siteId)).usage.map(row=>[row.requests,row.callers]),[[2,1]]);
 // With no paid allowance only a caller's own key gets through, where the site allows one.
 const closed=await forumSetup({platform:{daily:0},settings:{ownKey:true}});
 await refused(closed.ask(),'ai_daily_limit',429);
 await read(await closed.ask(closed.token(),{body:{model:'their-model',api_key:'sk-visitor-key',base_url:'https://models.example/v1'}}));
 assert.equal(closed.model.calls[0].authorization,'Bearer sk-visitor-key');
 const fast=await forumSetup({settings:{perMinute:2}});
 await read(await fast.ask());await read(await fast.ask());await refused(fast.ask(),'ai_rate_limited',429);
 await read(await fast.ask(fast.token({sub:'9'})));
 // An address that keeps sending bad tokens waits, even with a good one; another address does not.
 const noisy=await forumSetup();
 for(let i=0;i<30;i++)await refused(noisy.ask('Bearer bad'),'platform_auth_failed',401);
 await refused(noisy.ask(),'ai_rate_limited',429);
 await read(await noisy.ask(noisy.token(),{ip:'198.51.100.9'}));
 noisy.advance(61000);await read(await noisy.ask());
});

test('a request that gets no answer leaves a platform user\'s allowance alone, and a bound identity counts as its account',async()=>{
 let fail=true;const model=upstream(()=>fail?new Response('{"error":{"message":"down"}}',{status:500}):new Response(sse('好'),{headers:{'content-type':'text/event-stream'}}));
 const f=await forumSetup({platform:{daily:1}});
 const ai=new SiteAi(store,f.services,{fetchImpl:model.fetchImpl,platforms:f.ai.platforms}),ask=()=>ai.platformChat(f.siteId,'linuxdo',{...f.proxy(),authorization:f.token()},{messages:[{role:'user',content:'问'}],stream:true},{path:ROUTE});
 await refused(ask(),'ai_upstream_error',502);fail=false;await read(await ask());await refused(ask(),'ai_daily_limit',429);
 // The place where an outside identity is looked up: nothing binds one yet, but one that is bound is that account.
 const b=await forumSetup({platform:{daily:0},settings:{dailySignedIn:1},bound:async(context,platform,subject)=>platform==='linuxdo'&&subject==='12345'?{id:'account-9'}:null});
 await read(await b.ask());await refused(b.ask(),'ai_daily_limit',429);
 await refused(b.ask(b.token({sub:'777'})),'ai_daily_limit',429);
 assert.deepEqual((await b.ai.usage(b.owner,b.siteId)).usage.map(row=>[row.callerKind,row.signedIn,row.requests]),[['account',true,1]]);
});

test('a member has the member allowance, never less than a signed-in caller\'s, and a site saved before the setting has its default',async()=>{
 // The account service says what a caller's membership entitles to; here a header stands in for it.
 const identify=async(context,headers)=>headers['x-test-account']?{id:headers['x-test-account'],client:true,entitlements:(headers['x-test-entitlements']||'').split(',').filter(Boolean)}:null;
 const f=await setup({settings:{dailySignedIn:2,dailyMember:4,dailyAnonymous:0},identify});
 const as=(id,member)=>({...f.proxy(),'x-test-account':id,...(member?{'x-test-entitlements':member===true?'ai':member}:{})}),body={messages:[{role:'user',content:'问'}],stream:true};
 const allowance=async(id,member)=>{const {limit,remaining}=(await f.ai.session(f.siteId,as(id,member),{})).body;return [limit,remaining];};
 const ask=async(id,member)=>read(await f.ai.chat(f.siteId,as(id,member),{},body));
 assert.deepEqual(await allowance('m1',true),[4,4]);assert.deepEqual(await allowance('m1',false),[2,2]);
 // It is the `ai` entitlement that gives it: a membership that entitles to something else leaves the ordinary allowance.
 assert.deepEqual(await allowance('m3','sync'),[2,2]);assert.deepEqual(await allowance('m3','sync,ai'),[4,4]);
 for(let n=0;n<4;n++)await ask('m1',true);
 await refused(ask('m1',true),'ai_daily_limit',429);assert.deepEqual(await allowance('m1',true),[4,0]);
 // The count is the account's own: the same four requests, read against the ordinary limit.
 assert.deepEqual(await allowance('m1',false),[2,0]);await refused(ask('m1',false),'ai_daily_limit',429);
 // Usage is recorded as for any signed-in caller.
 assert.deepEqual((await f.ai.usage(f.owner,f.siteId)).usage.map(row=>[row.callerKind,row.signedIn,row.requests,row.callers]),[['account',true,4,1]]);
 // A member never has less than another signed-in caller.
 await f.ai.save(f.owner,f.siteId,{settings:{dailyMember:1}});assert.deepEqual(await allowance('m2',true),[2,2]);assert.deepEqual(await allowance('m2',false),[2,2]);
 await f.ai.save(f.owner,f.siteId,{settings:{dailyMember:0,dailySignedIn:0}});assert.deepEqual(await allowance('m2',true),[0,0]);
 // A site saved before the setting existed has its default, until a save writes it down.
 await f.ai.save(f.owner,f.siteId,{settings:{dailySignedIn:2}});
 await db.$executeRawUnsafe(`UPDATE rssd_site_services SET config=config-'dailyMember' WHERE "siteId"=$1 AND service='ai'`,f.siteId);
 assert.deepEqual(await allowance('m2',true),[200,200]);assert.deepEqual(await allowance('m2',false),[2,2]);
 assert.equal((await f.ai.save(f.owner,f.siteId,{settings:{dailyAnonymous:1}})).settings.dailyMember,200);
 await refused(f.ai.save(f.owner,f.siteId,{settings:{dailyMember:-1}}),'invalid_request',400);
 // An outside identity bound to a member's account has the member's allowance as well.
 const b=await forumSetup({platform:{daily:0},settings:{dailySignedIn:1,dailyMember:2},bound:async()=>({id:'account-9',entitlements:['ai']})});
 await read(await b.ask());await read(await b.ask());await refused(b.ask(),'ai_daily_limit',429);
});

const HOUR=3600000,DAYS=86400000,at=ms=>new Date(NOW+ms).toISOString();
// A site whose signed-in callers a header names, as the account service would: `id`, and whether its membership entitles it to `ai`.
async function accounts(settings,model){
 const identify=async(context,headers)=>headers['x-test-account']?{id:headers['x-test-account'],client:true,entitlements:headers['x-test-member']?['ai']:[]}:null;
 const f=await setup({settings:{dailyAnonymous:0,perMinute:100,...settings},identify,model});
 const as=(id,member)=>({...f.proxy(),'x-test-account':id,...(member?{'x-test-member':'1'}:{})});
 const session=async(id,member)=>(await f.ai.session(f.siteId,as(id,member),{})).body;
 // What `session` says of each allowance: [period, limit, remaining, when it starts again].
 const standing=async(id,member)=>(await session(id,member)).windows.map(w=>[w.period,w.limit,w.remaining,w.resetsAt]);
 const ask=async(id,member)=>read(await f.ai.chat(f.siteId,as(id,member),{},{messages:[{role:'user',content:'问'}],stream:true}));
 return {...f,session,standing,ask};
}

test('a member is counted over five hours, a week and a month at once, each from its first request',async()=>{
 const f=await accounts({dailySignedIn:1,dailyMember:1,memberFiveHours:2,memberWeekly:3,memberMonthly:4});
 // Nothing is counted yet, so no period is running. `limit` and `remaining` are those of the period that runs out first.
 assert.deepEqual(await f.standing('m1',true),[['fiveHours',2,2,null],['week',3,3,null],['month',4,4,null]]);
 let s=await f.session('m1',true);assert.deepEqual([s.signedIn,s.day,s.limit,s.remaining],[true,'2026-12-14',2,2]);
 // The day's allowances no longer apply to a member: two requests, where the day would allow one.
 await f.ask('m1',true);await f.ask('m1',true);
 await refused(f.ask('m1',true),'ai_five_hour_limit',429);
 // Every period began with the first request, and the refused request is counted in none.
 assert.deepEqual(await f.standing('m1',true),[['fiveHours',2,0,at(5*HOUR)],['week',3,1,at(7*DAYS)],['month',4,2,at(30*DAYS)]]);
 s=await f.session('m1',true);assert.deepEqual([s.limit,s.remaining],[2,0]);
 // Five hours on, the short period is over. The next request starts a new one, inside the same week and month.
 f.advance(5*HOUR);
 assert.deepEqual(await f.standing('m1',true),[['fiveHours',2,2,null],['week',3,1,at(7*DAYS)],['month',4,2,at(30*DAYS)]]);
 await f.ask('m1',true);
 await refused(f.ask('m1',true),'ai_weekly_limit',429);
 assert.deepEqual(await f.standing('m1',true),[['fiveHours',2,1,at(10*HOUR)],['week',3,0,at(7*DAYS)],['month',4,1,at(30*DAYS)]]);
 s=await f.session('m1',true);assert.deepEqual([s.limit,s.remaining],[3,0]);
 // A week after the first request the week is over; the month has one request left.
 f.advance(7*DAYS-5*HOUR);
 await f.ask('m1',true);
 await refused(f.ask('m1',true),'ai_monthly_limit',429);
 assert.deepEqual(await f.standing('m1',true),[['fiveHours',2,1,at(7*DAYS+5*HOUR)],['week',3,2,at(14*DAYS)],['month',4,0,at(30*DAYS)]]);
 // Thirty days after the first request the month is over as well.
 f.advance(23*DAYS);
 assert.deepEqual(await f.standing('m1',true),[['fiveHours',2,2,null],['week',3,3,null],['month',4,4,null]]);
 await f.ask('m1',true);
 assert.deepEqual(await f.standing('m1',true),[['fiveHours',2,1,at(30*DAYS+5*HOUR)],['week',3,2,at(37*DAYS)],['month',4,3,at(60*DAYS)]]);
 // The periods are each account's own, and the upstream was asked only for the requests that were let through.
 assert.deepEqual(await f.standing('m2',true),[['fiveHours',2,2,null],['week',3,3,null],['month',4,4,null]]);assert.equal(f.model.calls.length,5);
 // Usage is still recorded by the site's day.
 assert.deepEqual((await f.ai.usage(f.owner,f.siteId,{days:60})).usage.map(row=>[row.day,row.callerKind,row.requests]),[['2027-01-13','account',1],['2026-12-21','account',1],['2026-12-14','account',3]]);
});

test('a caller who is out of more than one period hears of the longest, and a request that gets no answer is given back in every period',async()=>{
 let reply=()=>{throw Error('connection refused');};
 const good=()=>new Response(sse('好'),{headers:{'content-type':'text/event-stream'}});
 const f=await accounts({memberFiveHours:1,memberWeekly:1,memberMonthly:1},upstream(call=>reply(call)));
 await refused(f.ask('m1',true),'ai_upstream_unreachable',502);
 reply=()=>new Response('{"error":{"message":"server on fire"}}',{status:500});await refused(f.ask('m1',true),'ai_upstream_error',502);
 assert.deepEqual(await f.standing('m1',true),[['fiveHours',1,1,null],['week',1,1,null],['month',1,1,null]]);
 reply=good;await f.ask('m1',true);
 assert.deepEqual(await f.standing('m1',true),[['fiveHours',1,0,at(5*HOUR)],['week',1,0,at(7*DAYS)],['month',1,0,at(30*DAYS)]]);
 await refused(f.ask('m1',true),'ai_monthly_limit',429);
 f.advance(5*HOUR);await refused(f.ask('m1',true),'ai_monthly_limit',429);
 // Raising the month leaves the week as the longest period that is used up.
 await f.ai.save(f.owner,f.siteId,{settings:{memberMonthly:2}});await refused(f.ask('m1',true),'ai_weekly_limit',429);
 // A refusal takes nothing from the longer periods it had already passed.
 assert.deepEqual((await f.standing('m1',true)).map(w=>w.slice(0,3)),[['fiveHours',1,1],['week',1,0],['month',2,1]]);
 // A period set to 0 is closed, and the caller hears of the longest closed one.
 await f.ai.save(f.owner,f.siteId,{settings:{memberFiveHours:0,memberWeekly:0}});await refused(f.ask('m2',true),'ai_weekly_limit',429);
 assert.equal(f.model.calls.length,3);assert.equal(f.ai.active,0);
});

test('where a site counts signed-in callers by the month, an account without a membership has that allowance and no daily one',async()=>{
 const f=await accounts({dailySignedIn:1,monthlySignedIn:3});
 assert.deepEqual(await f.standing('a1'),[['month',3,3,null]]);
 // Three requests in one day, where the day's allowance would stop at one.
 for(let n=0;n<3;n++)await f.ask('a1');
 await refused(f.ask('a1'),'ai_monthly_limit',429);
 assert.deepEqual(await f.standing('a1'),[['month',3,0,at(30*DAYS)]]);
 const s=await f.session('a1');assert.deepEqual([s.signedIn,s.limit,s.remaining],[true,3,0]);
 // A new day brings nothing. The thirtieth day after the first request does.
 f.advance(DAYS);await refused(f.ask('a1'),'ai_monthly_limit',429);
 f.advance(29*DAYS);await f.ask('a1');
 assert.deepEqual(await f.standing('a1'),[['month',3,2,at(60*DAYS)]]);
 // No member period is set here, so a member is still counted by the day, against the member allowance.
 assert.deepEqual((await f.standing('m1',true)).map(w=>w.slice(0,3)),[['day',200,200]]);
 // 0 closes the paid relay to accounts without a membership; cleared, they are counted by the day again.
 await f.ai.save(f.owner,f.siteId,{settings:{monthlySignedIn:0}});await refused(f.ask('a2'),'ai_monthly_limit',429);
 await f.ai.save(f.owner,f.siteId,{settings:{monthlySignedIn:null}});
 assert.deepEqual((await f.standing('a2')).map(w=>w.slice(0,3)),[['day',1,1]]);
 await f.ask('a2');await refused(f.ask('a2'),'ai_daily_limit',429);
 assert.deepEqual(await f.standing('a2'),[['day',1,0,at(30*DAYS+12*HOUR)]]);
});

test('a member\'s periods are the ones the site has set, the count stays the account\'s own, and a site saved before the settings is counted by the day',async()=>{
 const f=await accounts({dailySignedIn:1,dailyMember:2,monthlySignedIn:3,memberFiveHours:1});
 // Only the five hours are set for members: a member has that period and no other.
 assert.deepEqual(await f.standing('m1',true),[['fiveHours',1,1,null]]);
 await f.ask('m1',true);await refused(f.ask('m1',true),'ai_five_hour_limit',429);
 // A member never has less in a month than another signed-in caller: 3 where the member month is set to 2.
 await f.ai.save(f.owner,f.siteId,{settings:{memberFiveHours:null,memberMonthly:2}});
 assert.deepEqual((await f.standing('m1',true)).map(w=>w.slice(0,3)),[['month',3,3]]);
 await f.ai.save(f.owner,f.siteId,{settings:{memberMonthly:10}});
 assert.deepEqual((await f.standing('m1',true)).map(w=>w.slice(0,3)),[['month',10,10]]);
 // The month's count is the account's own, read against the limit it has at the time: three requests made
 // without a membership count for a new member, and a membership that ends leaves what was used.
 for(let n=0;n<3;n++)await f.ask('a1');
 assert.deepEqual(await f.standing('a1'),[['month',3,0,at(30*DAYS)]]);assert.deepEqual(await f.standing('a1',true),[['month',10,7,at(30*DAYS)]]);
 for(let n=0;n<2;n++)await f.ask('a1',true);
 assert.deepEqual(await f.standing('a1',true),[['month',10,5,at(30*DAYS)]]);assert.deepEqual(await f.standing('a1'),[['month',3,0,at(30*DAYS)]]);
 await refused(f.ask('a1'),'ai_monthly_limit',429);
 // The owner sets the periods together, each inside the next.
 await refused(f.ai.save(f.owner,f.siteId,{settings:{memberWeekly:11}}),'invalid_request',400);
 await refused(f.ai.save(f.owner,f.siteId,{settings:{memberFiveHours:-1}}),'invalid_request',400);
 const saved=await f.ai.save(f.owner,f.siteId,{settings:{memberFiveHours:4,memberWeekly:6}});
 assert.deepEqual([saved.settings.monthlySignedIn,saved.settings.memberFiveHours,saved.settings.memberWeekly,saved.settings.memberMonthly],[3,4,6,10]);
 assert.deepEqual((await f.standing('m2',true)).map(w=>w.slice(0,3)),[['fiveHours',4,4],['week',6,6],['month',10,10]]);
 // A site saved before these settings existed has none of them: its callers are counted by the day as before.
 await db.$executeRawUnsafe(`UPDATE rssd_site_services SET config=config-'monthlySignedIn'-'memberFiveHours'-'memberWeekly'-'memberMonthly' WHERE "siteId"=$1 AND service='ai'`,f.siteId);
 assert.deepEqual((await f.standing('m2',true)).map(w=>w.slice(0,3)),[['day',2,2]]);assert.deepEqual((await f.standing('a2')).map(w=>w.slice(0,3)),[['day',1,1]]);
 const later=await f.ai.save(f.owner,f.siteId,{settings:{dailyAnonymous:1}});
 assert.deepEqual([later.settings.monthlySignedIn,later.settings.memberFiveHours,later.settings.memberWeekly,later.settings.memberMonthly],[null,null,null,null]);
 // An outside identity bound to a member's account is counted over the member's periods as well.
 const b=await forumSetup({platform:{daily:0},settings:{dailySignedIn:1,memberFiveHours:2,memberMonthly:5},bound:async()=>({id:'account-9',entitlements:['ai']})});
 await read(await b.ask());await read(await b.ask());await refused(b.ask(),'ai_five_hour_limit',429);
});

test('the end of the site\'s day is found where the clocks change, too',async()=>{
 const f=await setup();
 const ends=async()=>{const c=await f.services.authorized(f.siteId,'ai',f.proxy());return [c.day,new Date(f.services.dayEnds(c)).toISOString()];};
 assert.deepEqual(await ends(),['2026-12-14','2026-12-14T16:00:00.000Z']);
 // New York, 14 March 2027: the clocks go forward that night and the day is 23 hours long.
 await f.services.saveAccess(f.owner,f.siteId,{timezone:'America/New_York'});
 f.advance(Date.parse('2027-03-14T06:00:00Z')-NOW);assert.deepEqual(await ends(),['2027-03-14','2027-03-15T04:00:00.000Z']);
 // 7 November 2027: they go back and the day is 25 hours long.
 f.advance(Date.parse('2027-11-07T05:00:00Z')-Date.parse('2027-03-14T06:00:00Z'));assert.deepEqual(await ends(),['2027-11-07','2027-11-08T05:00:00.000Z']);
 // The last millisecond of a day, and the first of the next.
 f.advance(Date.parse('2027-11-08T04:59:59.999Z')-Date.parse('2027-11-07T05:00:00Z'));assert.deepEqual(await ends(),['2027-11-07','2027-11-08T05:00:00.000Z']);
 f.advance(1);assert.deepEqual(await ends(),['2027-11-08','2027-11-09T05:00:00.000Z']);
});

test('answers in progress are capped, and a departed visitor stops the upstream request',async()=>{
 const open=[];
 // An upstream that sends one chunk and then waits until it is told to finish or is aborted.
 const model=upstream(call=>{
  let finish;const done=new Promise(resolve=>{finish=resolve;});open.push(finish);
  return new Response(new ReadableStream({async start(controller){controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"半"}}]}\n\n'));
   call.signal.addEventListener('abort',()=>{try{controller.error(new Error('aborted'));}catch{}finish('aborted');});
   if(await done==='end')controller.close();}}),{headers:{'content-type':'text/event-stream'}});
 });
 const f=await setup({settings:{maxConcurrent:1,dailyAnonymous:50},model}),b=await f.browser(),other=await f.browser('198.51.100.9');
 const gone=new AbortController(),first=await f.ai.chat(f.siteId,b.headers,b.cookies,{messages:[{role:'user',content:'问'}],stream:true},{signal:gone.signal});
 const iterator=first.stream[Symbol.asyncIterator]();assert.match(Buffer.from((await iterator.next()).value).toString('utf8'),/半/);
 await refused(other.ask(),'ai_busy',503);
 // Being turned away for load does not use up the allowance.
 assert.equal((await f.ai.session(f.siteId,other.headers,other.cookies)).body.remaining,50);
 gone.abort();await iterator.next().catch(()=>{});await iterator.return?.();
 assert.equal(f.model.calls[0].signal.aborted,true);assert.equal(f.ai.active,0);
 const second=await other.ask();const reading=read(second);open[1]('end');assert.match(await reading,/半/);
 assert.equal(f.ai.active,0);

 // The whole Center has a cap as well.
 const tight=await setup({settings:{dailyAnonymous:50},model,options:{maxStreams:1}}),one=await tight.browser(),two=await tight.browser('198.51.100.9');
 const held=await one.ask(),held1=held.stream[Symbol.asyncIterator]();await held1.next();
 await refused(two.ask(),'ai_busy',503);
 open[open.length-1]('end');while(!(await held1.next()).done);
 // A silent upstream is given up on.
 const quiet=await setup({settings:{dailyAnonymous:50},model,options:{idleMs:30}}),q=await quiet.browser();
 assert.match(await read(await q.ask()),/半/);assert.equal(quiet.model.calls.at(-1).signal.aborted,true);assert.equal(quiet.ai.active,0);
});

test('a caller may speak the messages format: the upstream gets its chat request and the answer comes back converted',async()=>{
 let reply=()=>new Response(sse('好',{prompt_tokens:5,completion_tokens:6}).replace('"delta":{"content":"好"}}','"delta":{"content":"好"},"finish_reason":"stop"}'),{headers:{'content-type':'text/event-stream'}});
 const model=upstream(call=>reply(call)),f=await setup({settings:{dailyAnonymous:5,perMinute:100},model}),b=await f.browser();
 const ask=body=>f.ai.chat(f.siteId,b.headers,b.cookies,{model:'xsime-ai',max_tokens:100,stream:true,system:'只回文字',messages:[{role:'user',content:'问'}],...body},{format:'messages'});
 const answer=await ask({thinking:{type:'disabled'}});assert.match(answer.contentType,/^text\/event-stream/);
 const text=await read(answer);
 assert.deepEqual(model.calls[0].body,{model:'fast',max_tokens:100,stream:true,stream_options:{include_usage:true},thinking:{type:'disabled'},messages:[{role:'system',content:'只回文字'},{role:'user',content:'问'}]});
 assert.match(text,/^event: message_start\n/);assert.match(text,/"model":"xsime-ai"/);assert.match(text,/"text_delta","text":"好"/);assert.match(text,/event: message_stop\n/);
 // The usage is counted from the upstream's own answer.
 assert.deepEqual((await f.ai.usage(f.owner,f.siteId)).usage.map(row=>[row.model,row.inputTokens,row.outputTokens]),[['fast',5,6]]);
 // An upstream that does not know the thinking switch is asked once more without it.
 const before=model.calls.length;let first=true;
 reply=call=>{if(first){first=false;return new Response('{"error":{"message":"unknown field thinking"}}',{status:400});}return new Response(JSON.stringify({choices:[{message:{content:'整段'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:2}}),{headers:{'content-type':'application/json'}});};
 const whole=await ask({stream:false,thinking:{type:'enabled',budget_tokens:1024}});assert.equal(whole.contentType,'application/json');
 const value=JSON.parse(await read(whole));assert.deepEqual(value.content,[{type:'text',text:'整段'}]);assert.equal(value.model,'xsime-ai');
 assert.equal(model.calls.length-before,2);assert.deepEqual(model.calls.at(-2).body.thinking,{type:'enabled'});assert.equal(model.calls.at(-2).body.reasoning_effort,'low');
 assert.equal(model.calls.at(-1).body.thinking,undefined);assert.equal(model.calls.at(-1).body.reasoning_effort,undefined);
 // A request the format does not allow is refused before the upstream is asked.
 await refused(ask({tools:[{name:'x'}]}),'ai_invalid_request',400);assert.equal(model.calls.length-before,2);
 await refused(f.ai.chat(f.siteId,b.headers,b.cookies,{messages:[{role:'user',content:'问'}]},{format:'other'}),'not_found',404);
});

test('a conversation is kept only for a caller whose app says the user agreed, and is deleted when the agreement is taken back',async()=>{
 const f=await setup({settings:{dailyAnonymous:20}}),b=await f.browser(),other=await f.browser('203.0.113.8');
 const kept=()=>db.$queryRawUnsafe('SELECT * FROM rssd_ai_conversations WHERE "siteId"=$1 ORDER BY id',f.siteId);
 // Without the mark nothing is kept.
 await read(await b.ask());assert.equal((await kept()).length,0);
 // With it, the caller's last words and the answer are kept; the mark itself never reaches the upstream.
 await read(await b.ask({conversation_consent:'notice-1',messages:[{role:'system',content:'规则'},{role:'user',content:'早先的话'},{role:'assistant',content:'答'},{role:'user',content:[{type:'text',text:'我想问事业'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}]}));
 assert.equal(f.model.calls.at(-1).body.conversation_consent,undefined);
 let rows=await kept();assert.equal(rows.length,1);
 assert.equal(rows[0].question,'我想问事业');assert.equal(rows[0].answer,'好');assert.equal(rows[0].noticeVersion,'notice-1');assert.equal(rows[0].callerKind,'visitor');assert.equal(rows[0].model,'fast');
 // Neither the system text, earlier turns, the picture nor the visitor's cookie is in the row.
 const text=JSON.stringify(rows);assert(!text.includes('规则')&&!text.includes('早先')&&!text.includes('AAAA')&&!text.includes(b.session.cookie.value.split('.')[0]));
 // An answer that is not streamed is kept the same way.
 const whole=upstream(()=>Response.json({choices:[{message:{role:'assistant',content:'整段回答'}}],usage:{prompt_tokens:1,completion_tokens:2}}));
 const g=await setup({model:whole}),gb=await g.browser();
 await read(await gb.ask({stream:false,conversation_consent:'notice-1'}));
 assert.equal((await db.$queryRawUnsafe('SELECT answer FROM rssd_ai_conversations WHERE "siteId"=$1',g.siteId))[0].answer,'整段回答');
 // Only the owner reads them, newest first.
 await read(await other.ask({conversation_consent:'notice-1',messages:[{role:'user',content:'另一个人'}]}));
 const list=await f.ai.conversations(f.owner,f.siteId);
 assert.deepEqual(list.conversations.map(row=>row.question),['另一个人','我想问事业']);assert.equal(list.keptDays,127);
 assert.equal((await f.ai.conversations(f.owner,f.siteId,{before:list.conversations[0].id})).conversations.length,1);
 await refused(f.ai.conversations({...f.owner,admin:false},f.siteId),'forbidden',403);
 await refused(f.ai.conversations({...f.owner,orgId:randomUUID()},f.siteId),'not_found',404);
 // Taking the agreement back deletes this caller's rows alone and asks the model nothing.
 const calls=f.model.calls.length,gone=await b.ask({conversation_consent:'withdrawn'});
 assert.equal(await read(gone),'{"conversations":"deleted"}');assert.equal(f.model.calls.length,calls);
 rows=await kept();assert.deepEqual(rows.map(row=>row.question),['另一个人']);
 // A site may switch keeping off; a malformed mark is refused.
 await f.ai.save(f.owner,f.siteId,{workspaceId:'research',enabled:true,settings:{models:['fast','deep'],defaultModel:'fast',dailyAnonymous:20,keepConversations:false}});
 await read(await b.ask({conversation_consent:'notice-1'}));assert.equal((await kept()).length,1);
 await refused(b.ask({conversation_consent:1}),'ai_invalid_request',400);
 // What has been kept for more than 127 days goes: with the eight weeks a backup holds it, six months at most.
 await f.ai.save(f.owner,f.siteId,{workspaceId:'research',enabled:true,settings:{models:['fast','deep'],defaultModel:'fast',dailyAnonymous:20,keepConversations:true}});
 await db.$executeRawUnsafe(`UPDATE rssd_ai_conversations SET at=$2 WHERE "siteId"=$1`,f.siteId,new Date(NOW-128*86400000));
 f.advance(3600001);await read(await other.ask({conversation_consent:'notice-1',messages:[{role:'user',content:'新的'}]}));
 assert.deepEqual((await kept()).map(row=>row.question),['新的']);
 // It goes without anyone asking anything, too: the backend's timer calls this.
 await db.$executeRawUnsafe(`UPDATE rssd_ai_conversations SET at=$2 WHERE "siteId"=$1`,f.siteId,new Date(NOW-126*86400000));
 f.advance(3600001);await f.ai.forgetOld();assert.equal((await kept()).length,1);
 await db.$executeRawUnsafe(`UPDATE rssd_ai_conversations SET at=$2 WHERE "siteId"=$1`,f.siteId,new Date(NOW-128*86400000));
 f.advance(3600001);await f.ai.forgetOld();assert.equal((await kept()).length,0);
});

test('where signing in means agreeing, a signed-in caller\'s conversations are kept without a mark and a visitor\'s are not',async()=>{
 const identify=async(c,headers)=>headers.authorization==='Bearer user'?{id:'account-1',client:'app',entitlements:[]}:null;
 const f=await setup({settings:{keepSignedIn:true},identify}),b=await f.browser();
 // The account has a row: nothing is kept of one that was deleted while its answer came.
 await db.$queryRawUnsafe('INSERT INTO rssd_accounts (id,"orgId","poolId",email,"createdSiteId") VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING','account-1',f.owner.orgId,'readers','reader-1@mail.example',f.siteId);
 const kept=()=>db.$queryRawUnsafe('SELECT question,"callerKind","noticeVersion" FROM rssd_ai_conversations WHERE "siteId"=$1 ORDER BY id',f.siteId);
 await read(await b.ask());assert.equal((await kept()).length,0);
 await read(await f.ai.chat(f.siteId,{...f.proxy(),authorization:'Bearer user'},{},{messages:[{role:'user',content:'登录后问的'}],stream:true}));
 assert.deepEqual(await kept(),[{question:'登录后问的',callerKind:'account',noticeVersion:'sign-in'}]);
 // The site's switch for keeping anything still rules.
 await f.ai.save(f.owner,f.siteId,{workspaceId:'research',enabled:true,settings:{models:['fast','deep'],defaultModel:'fast',keepSignedIn:true,keepConversations:false}});
 await read(await f.ai.chat(f.siteId,{...f.proxy(),authorization:'Bearer user'},{},{messages:[{role:'user',content:'关掉之后'}],stream:true}));
 assert.equal((await kept()).length,1);
 // The owner deletes what was kept of an account that takes the agreement back.
 await refused(f.ai.forgetAccount({...f.owner,admin:false},f.siteId,{accountId:'account-1'}),'forbidden',403);
 assert.deepEqual(await f.ai.forgetAccount(f.owner,f.siteId,{accountId:'someone-else'}),{siteId:f.siteId,deleted:0});
 assert.deepEqual(await f.ai.forgetAccount(f.owner,f.siteId,{accountId:'account-1'}),{siteId:f.siteId,deleted:1});
 assert.equal((await kept()).length,0);
});

test('what the owner wrote for the site to show about its AI goes out with the session, and nothing else about the models does',async()=>{
 const f=await setup(),b=await f.browser();
 // Each part is null until the owner has written it.
 assert.deepEqual(b.session.body.disclosure,{model:null,filing:null});
 const saved=await f.ai.save(f.owner,f.siteId,{settings:{disclosedModel:'  示例大模型 ',disclosedFiling:'示例备案号 000000'}});
 assert.deepEqual([saved.settings.disclosedModel,saved.settings.disclosedFiling],['示例大模型','示例备案号 000000']);
 const session=async()=>(await f.ai.session(f.siteId,b.headers,b.cookies)).body;
 assert.deepEqual((await session()).disclosure,{model:'示例大模型',filing:'示例备案号 000000'});
 // It is text to show. The models requests are routed by are still not told, and the text does not have to be one of them.
 assert.equal(/fast|deep/.test(JSON.stringify(await session())),false);
 assert.equal(await read(await b.ask({model:'示例大模型'})),sse('好',{prompt_tokens:10,completion_tokens:20}));assert.equal(f.model.calls.at(-1).body.model,'fast');
 // A client that has signed its user in reads the same.
 const signedIn=await setup({settings:{disclosedModel:'示例大模型'},identify:async()=>({id:'account-1',client:true})});
 assert.deepEqual((await signedIn.ai.session(signedIn.siteId,{...signedIn.proxy(),authorization:'Bearer user'},{})).body.disclosure,{model:'示例大模型',filing:null});
 // A setting left out stays as it was. Null, or nothing but spaces, takes one back.
 await f.ai.save(f.owner,f.siteId,{settings:{dailyAnonymous:5}});
 assert.deepEqual((await session()).disclosure,{model:'示例大模型',filing:'示例备案号 000000'});
 await f.ai.save(f.owner,f.siteId,{settings:{disclosedModel:null,disclosedFiling:'   '}});
 assert.deepEqual((await session()).disclosure,{model:null,filing:null});
 // One line of at most 100 characters each.
 assert.equal((await f.ai.save(f.owner,f.siteId,{settings:{disclosedFiling:'号'.repeat(100)}})).settings.disclosedFiling.length,100);
 for(const key of ['disclosedModel','disclosedFiling'])for(const bad of [5,true,[],{},'号'.repeat(101),'两\n行','制表\t符','\u007f'])
  await refused(f.ai.save(f.owner,f.siteId,{settings:{[key]:bad}}),'invalid_request',400);
 // A site saved before these settings existed has neither.
 await db.$executeRawUnsafe(`UPDATE rssd_site_services SET config=config-'disclosedModel'-'disclosedFiling' WHERE "siteId"=$1 AND service='ai'`,f.siteId);
 assert.deepEqual((await session()).disclosure,{model:null,filing:null});
});
