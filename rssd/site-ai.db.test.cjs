'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Pool}=require('pg');
const {RssdStore}=require('./store.cjs'),{SiteServices}=require('./site-services.cjs'),{SiteAi}=require('./site-ai.cjs');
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
 assert.deepEqual({...b.session.body,csrf:undefined},{csrf:undefined,signedIn:false,day:'2026-12-14',limit:3,remaining:3,ownKey:false});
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
 const usage=(await f.ai.usage(f.owner,f.siteId)).usage;
 assert.deepEqual(usage,[{day:'2026-12-14',model:'deep',signedIn:false,ownKey:false,requests:1,callers:1,inputTokens:10,outputTokens:20},{day:'2026-12-14',model:'fast',signedIn:false,ownKey:false,requests:2,callers:1,inputTokens:20,outputTokens:40}]);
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
 const usage=(await ai.usage(f.owner,f.siteId)).usage;assert.deepEqual(usage.map(row=>[row.signedIn,row.requests,row.callers,row.inputTokens,row.outputTokens]),[[true,3,2,3,6]]);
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
