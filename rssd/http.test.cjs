'use strict';
require('reflect-metadata');
const {test}=require('node:test'),assert=require('node:assert/strict');
const {Test}=require('@nestjs/testing');
const {ThrottlerModule}=require('@nestjs/throttler');
// Only replace the service dependency; exercise the shipped controller and
// Nest/Express serialization through real HTTP, including explicit JSON null.
const path=require.resolve('../apps/backend/dist/apps/backend/src/rssd/rssd.service.js');
class RssdService {}
require.cache[path]={id:path,filename:path,loaded:true,exports:{RssdService}};
const {RssdController}=require('../apps/backend/dist/apps/backend/src/rssd/rssd.controller.js');
const {RssdGuestbookController}=require('../apps/backend/dist/apps/backend/src/rssd/rssd.guestbook.controller.js');
const {RssdSiteAiController}=require('../apps/backend/dist/apps/backend/src/rssd/rssd.site-ai.controller.js');
const {RssdSiteAccountController}=require('../apps/backend/dist/apps/backend/src/rssd/rssd.site-account.controller.js');
const {RssdSiteRelayController}=require('../apps/backend/dist/apps/backend/src/rssd/rssd.site-relay.controller.js');
const {RssdSiteStorageController}=require('../apps/backend/dist/apps/backend/src/rssd/rssd.site-storage.controller.js');
const {RssdCommunityController}=require('../apps/backend/dist/apps/backend/src/rssd/rssd.community.controller.js');
const {RssdAuthController}=require('../apps/backend/dist/apps/backend/src/rssd/rssd.auth.controller.js');

test('RSSD MCP connects through the official client without replacing native Postiz MCP',async t=>{
 const {RssdMcp}=require('../apps/backend/dist/rssd/mcp.cjs');
 const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
 const {StreamableHTTPClientTransport}=require('@modelcontextprotocol/sdk/client/streamableHttp.js');
 const mcp=new RssdMcp({db:{$executeRawUnsafe:async()=>1}},{overview:async()=>({contractVersion:1,workspaces:[{id:'fixture'}]})});
 const module=await Test.createTestingModule({imports:[ThrottlerModule.forRoot([{ttl:60000,limit:100}])],controllers:[RssdController],providers:[{provide:RssdService,useValue:{mcp}}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use((req,res,next)=>{req.rssd={orgId:'fixture',workerId:'device',admin:false,workspaceIds:['fixture']};next();});await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const url=new URL('/rssd/v1/mcp',await app.getUrl()),client=new Client({name:'RSSD contract acceptance',version:'1'});
 const transport=new StreamableHTTPClientTransport(url);await client.connect(transport);t.after(()=>client.close());
 assert((await client.listTools()).tools.some(tool=>tool.name==='rssd_overview'));
 const reply=await client.callTool({name:'rssd_overview',arguments:{}});assert.equal(JSON.parse(reply.content[0].text).workspaces[0].id,'fixture');
 assert.equal((await fetch(url)).status,405);
 assert.equal((await fetch(url,{method:'POST',headers:{'content-type':'application/json','mcp-protocol-version':'invalid'},body:JSON.stringify({jsonrpc:'2.0',id:8,method:'ping'})})).status,400);
});

test('device bootstrap routes are no-store, independently rate-limited and preserve protocol errors',async t=>{
 const {ThrottlerModule}=require('@nestjs/throttler'),{ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');
 let started=0;
 const module=await Test.createTestingModule({imports:[ThrottlerModule.forRoot([{ttl:60000,limit:100}])],controllers:[RssdAuthController],providers:[{provide:RssdService,useValue:{authorization:{start:async()=>{started++;return {requestId:'synthetic-request'};},exchange:async()=>{throw new ProtocolError('Waiting for approval',400,'authorization_pending');}}}}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const origin=await app.getUrl();const post=path=>fetch(origin+'/rssd/v1/auth/'+path,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
 const token=await post('token');assert.equal(token.status,400);assert.equal((await token.json()).code,'authorization_pending');
 for(let i=0;i<6;i++){const response=await post('start');assert.equal(response.status,201);assert.equal(response.headers.get('cache-control'),'no-store');}
 assert.equal((await post('start')).status,429);assert.equal(started,6);
});

test('forum webhook receives original signed bytes and enforces the small raw body limit',async t=>{
 const original=Buffer.from('{ "post": { "cooked": "虚构正文" } }\n');let calls=0;
 const module=await Test.createTestingModule({controllers:[RssdCommunityController],providers:[{provide:RssdService,useValue:{community:{accept:async(raw,headers)=>{calls++;assert(Buffer.isBuffer(raw));assert(raw.equals(original));assert.equal(headers['x-discourse-event-signature'],'fixture-signature');return {statusCode:200,body:{ok:true}};}}}}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use('/rssd/public/v1/community/discourse',require('express').raw({type:'application/json',limit:'512kb'}));await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const url=await app.getUrl()+'/rssd/public/v1/community/discourse',headers={'content-type':'application/json','x-discourse-event-signature':'fixture-signature'};
 assert.equal((await fetch(url,{method:'POST',headers,body:original})).status,200);
 assert.equal((await fetch(url,{method:'POST',headers,body:'x'.repeat(512*1024+1)})).status,413);assert.equal(calls,1);
});

test('guestbook HTTP session keeps secure same-site cookies and owner fields out of public messages',async t=>{
 const service={guestbook:{
  session:async(site,headers)=>{assert.equal(site,'fixture');assert.equal(headers['x-rssd-site-token'],'fixture-token');return {cookie:{name:'__Host-today-guest-fixture',value:'fixture-cookie'},body:{csrf:'fixture-csrf',remaining:2,config:{siteId:site}}};},
  publicMessages:async()=>({messages:[{id:'message-1',kind:'message',name:'Synthetic',message:'Approved',created:1}]}),
  submit:async(site,headers,cookies,body)=>({id:body.requestKey,replayed:false,status:'received',remaining:1}),
 }};
 const module=await Test.createTestingModule({controllers:[RssdGuestbookController],providers:[{provide:RssdService,useValue:service}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);await app.listen(0,'127.0.0.1');t.after(()=>app.close());const origin=await app.getUrl(),base=origin+'/rssd/public/v1/guestbooks/fixture';
 const session=await fetch(base+'/session',{headers:{'x-rssd-site-token':'fixture-token'}});assert.equal(session.status,200);assert.equal(session.headers.get('cache-control'),'no-store');
 const cookie=session.headers.get('set-cookie');for(const attr of ['HttpOnly','Secure','SameSite=Strict','Path=/'])assert(cookie.includes(attr));assert(!cookie.includes('Domain='));
 assert.equal((await session.json()).remaining,2);
 const posted=await fetch(base+'/messages',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({requestKey:'original-request'})});assert.equal(posted.status,201);assert.equal((await posted.json()).id,'original-request');
 const publicResult=await(await fetch(base+'/messages')).json();assert.deepEqual(Object.keys(publicResult.messages[0]).sort(),['created','id','kind','message','name']);
});
test('site AI HTTP streams an answer as it arrives, stops the upstream when the visitor leaves and reports refusals as OpenAI errors',async t=>{
 const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');
 const encode=text=>new TextEncoder().encode(text);let release,aborted;const formats=[];
 const service={siteAi:{
  session:async(site,headers)=>{assert.equal(site,'fixture');assert.equal(headers['x-rssd-site-token'],'fixture-token');return {cookie:{name:'__Host-rssd-visitor-fixture',value:'fixture-cookie'},body:{csrf:'fixture-csrf',remaining:3}};},
  chat:async(site,headers,cookies,body,{signal,format})=>{
   formats.push(format);
   if(body.refuse)throw new ProtocolError('今天的次数已用完，请明天再来',429,'ai_daily_limit');
   assert.equal(cookies['__Host-rssd-visitor-fixture'],'fixture-cookie');assert.equal(headers['x-rssd-csrf'],'fixture-csrf');
   const held=new Promise(resolve=>{release=resolve;});aborted=new Promise(resolve=>signal.addEventListener('abort',()=>resolve(true),{once:true}));
   return {status:200,contentType:'text/event-stream',stream:(async function*(){yield encode('data: first\n\n');await Promise.race([held,aborted]);yield encode('data: second\n\n');})()};
  },
 }};
 const module=await Test.createTestingModule({controllers:[RssdSiteAiController],providers:[{provide:RssdService,useValue:service}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use(require('cookie-parser')());app.use(require('compression')());
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());const origin=await app.getUrl(),base=origin+'/rssd/public/v1/sites/fixture/ai';
 const session=await fetch(base+'/session',{headers:{'x-rssd-site-token':'fixture-token'}});assert.equal(session.status,200);assert.equal(session.headers.get('cache-control'),'no-store');
 const cookie=session.headers.get('set-cookie');for(const attr of ['HttpOnly','Secure','SameSite=Strict','Path=/'])assert(cookie.includes(attr));assert(!cookie.includes('Domain='));
 assert.equal((await session.json()).remaining,3);
 const headers={'content-type':'application/json','accept-encoding':'gzip',cookie:'__Host-rssd-visitor-fixture=fixture-cookie','x-rssd-csrf':'fixture-csrf'};
 const answer=await fetch(base+'/chat',{method:'POST',headers,body:JSON.stringify({messages:[{role:'user',content:'问'}],stream:true})});
 assert.equal(answer.status,200);assert.match(answer.headers.get('content-type'),/^text\/event-stream/);assert.equal(answer.headers.get('cache-control'),'no-store, no-transform');
 // Neither compression nor a proxy may hold the answer back.
 assert.equal(answer.headers.get('content-encoding'),null);assert.equal(answer.headers.get('x-accel-buffering'),'no');
 const reader=answer.body.getReader(),decoder=new TextDecoder();
 // The first part arrives while the upstream is still answering.
 assert.equal(decoder.decode((await reader.read()).value),'data: first\n\n');
 release();assert.equal(decoder.decode((await reader.read()).value),'data: second\n\n');assert.equal((await reader.read()).done,true);
 const leaving=new AbortController(),left=await fetch(base+'/chat',{method:'POST',headers,signal:leaving.signal,body:JSON.stringify({messages:[{role:'user',content:'问'}],stream:true})});
 await left.body.getReader().read();leaving.abort();assert.equal(await aborted,true);
 const refused=await fetch(base+'/chat',{method:'POST',headers,body:JSON.stringify({refuse:true})});
 assert.equal(refused.status,429);assert.equal(refused.headers.get('cache-control'),'no-store');assert.deepEqual(await refused.json(),{error:{code:'ai_daily_limit',message:'今天的次数已用完，请明天再来'}});
 // The messages route is the same relay; its refusals take that format's shape.
 const refusedMessages=await fetch(base+'/messages',{method:'POST',headers,body:JSON.stringify({refuse:true})});
 assert.equal(refusedMessages.status,429);assert.deepEqual(await refusedMessages.json(),{type:'error',error:{type:'rate_limit_error',code:'ai_daily_limit',message:'今天的次数已用完，请明天再来'}});
 assert.deepEqual(formats,['chat','chat','chat','messages']);
});
test('site AI HTTP gives a platform\'s users their own route, bound to the site\'s fixed path and to no query',async t=>{
 const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');const seen=[];
 const service={siteAi:{platformChat:async(site,platform,headers,body,{signal,path,query})=>{
  seen.push({site,platform,authorization:headers.authorization,path,query,signal:signal instanceof AbortSignal});
  if(body.refuse)throw new ProtocolError('授权校验没有通过，请刷新页面后再试',401,'platform_auth_failed');
  return {status:200,contentType:'text/event-stream',stream:(async function*(){yield new TextEncoder().encode('data: [DONE]\n\n');})()};
 }}};
 const module=await Test.createTestingModule({controllers:[RssdSiteAiController],providers:[{provide:RssdService,useValue:service}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use(require('cookie-parser')());
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());const base=await app.getUrl()+'/rssd/public/v1/sites/fixture/ai/platform/linuxdo/chat';
 const headers={'content-type':'application/json',authorization:'Bearer forum.token.value',host:'attacker.example','x-forwarded-host':'attacker.example'};
 const answer=await fetch(base,{method:'POST',headers,body:JSON.stringify({messages:[{role:'user',content:'问'}],stream:true})});
 assert.equal(answer.status,200);assert.equal(answer.headers.get('x-accel-buffering'),'no');assert.equal(await answer.text(),'data: [DONE]\n\n');
 await fetch(base+'?room=1',{method:'POST',headers,body:'{}'});
 assert.deepEqual(seen,[false,true].map(query=>({site:'fixture',platform:'linuxdo',authorization:'Bearer forum.token.value',path:'/api/ai/platform/linuxdo/chat',query,signal:true})));
 const refused=await fetch(base,{method:'POST',headers,body:JSON.stringify({refuse:true})});
 assert.equal(refused.status,401);assert.equal(refused.headers.get('cache-control'),'no-store');assert.deepEqual(await refused.json(),{error:{code:'platform_auth_failed',message:'授权校验没有通过，请刷新页面后再试'}});
 // The platform's route takes no other method, and the pages' routes are not reached through it.
 assert.equal((await fetch(base,{headers})).status,404);
});
test('HTTP schedule and grant writes return 403 from coordination, not from MCP listing',async t=>{
 const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');
 const coordination={
  schedule:async()=>{throw new ProtocolError('Owner access required',403,'forbidden');},
  grantCapability:async()=>{throw new ProtocolError('Owner access required',403,'forbidden');},
 };
 const module=await Test.createTestingModule({imports:[ThrottlerModule.forRoot([{ttl:60000,limit:100}])],controllers:[RssdController],providers:[{provide:RssdService,useValue:{coordination}}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use((req,res,next)=>{req.rssd={orgId:'org',workerId:'device',admin:false,workspaceIds:['a']};next();});
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const origin=await app.getUrl(),headers={'content-type':'application/json'};
 const schedule=await fetch(origin+'/rssd/v1/publications/pub-1/schedule',{method:'POST',headers,body:JSON.stringify({requestId:'req-schedule',expectedUpdatedAt:'2026-01-01T00:00:00.000Z',scheduledAt:'2026-01-02T00:00:00.000Z'})});
 assert.equal(schedule.status,403);assert.equal((await schedule.json()).code,'forbidden');
 const grant=await fetch(origin+'/rssd/v1/workers/worker-1/grants',{method:'POST',headers,body:JSON.stringify({requestId:'req-grant',operation:'publicationScheduling',workspaceIds:['a'],destinationIds:['site']})});
 assert.equal(grant.status,403);assert.equal((await grant.json()).code,'forbidden');
});

test('HTTP existing English site publish forwards identity fields and recovers the receipt',async t=>{
 const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');
 const calls=[];
 const existingSitePublish={
  publish:async(ctx,body)=>{calls.push(['publish',body]);if(body.retry)throw new ProtocolError('Unknown field',400,'invalid_request');return {status:'created',requestId:body.requestId,locale:'en',destinationId:body.destinationId,publicationIds:undefined};},
  receipt:async(ctx,requestId)=>{calls.push(['receipt',requestId]);return {status:'existing',requestId,locale:'en'};},
 };
 const module=await Test.createTestingModule({imports:[ThrottlerModule.forRoot([{ttl:60000,limit:100}])],controllers:[RssdController],providers:[{provide:RssdService,useValue:{existingSitePublish}}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use((req,res,next)=>{req.rssd={orgId:'org',workerId:'device',admin:false,workspaceIds:['enter']};next();});
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const origin=await app.getUrl(),headers={'content-type':'application/json'};
 const body={requestId:'req-site',workId:'work-1',locale:'en',revision:1,hash:'a'.repeat(64),destinationId:'site-enter',articleId:'shared-manuscript'};
 const created=await fetch(origin+'/rssd/v1/site-publications',{method:'POST',headers,body:JSON.stringify(body)});
 assert.equal(created.status,201);assert.equal((await created.json()).destinationId,'site-enter');assert.deepEqual(calls[0][1],body);
 const bad=await fetch(origin+'/rssd/v1/site-publications',{method:'POST',headers,body:JSON.stringify({...body,retry:true})});
 assert.equal(bad.status,400);assert.equal((await bad.json()).code,'invalid_request');
 const recovered=await fetch(origin+'/rssd/v1/site-publications/req-site');
 assert.equal(recovered.status,200);assert.equal((await recovered.json()).requestId,'req-site');assert.deepEqual(calls[2],['receipt','req-site']);
});

test('HTTP demands, claims, drafts and submissions forward storeOnly and publish flags',async t=>{
 const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');
 const calls=[];
 const store={
  createDemand:async(ctx,body)=>{calls.push(['create',body]);if(body.storeOnly!==undefined&&typeof body.storeOnly!=='boolean')throw new ProtocolError('storeOnly must be a boolean',400,'invalid_request');return {status:'created',storeOnly:body.storeOnly===true};},
  claim:async(ctx,body)=>{calls.push(['claim',body]);return {id:'demand-1',payload:{storeOnly:body.storeOnly===true}};},
  submit:async(ctx,body,opts={})=>{calls.push(['submit',opts.publish===false?'draft':'publish',body.requestId]);return {status:opts.publish===false?'draft_saved':'accepted',publicationIds:[],demandState:opts.publish===false?undefined:'completed'};},
 };
 const module=await Test.createTestingModule({imports:[ThrottlerModule.forRoot([{ttl:60000,limit:100}])],controllers:[RssdController],providers:[{provide:RssdService,useValue:{store}}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use((req,res,next)=>{req.rssd={orgId:'org',workerId:'device',admin:false,workspaceIds:['research']};next();});
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const origin=await app.getUrl(),headers={'content-type':'application/json'};
 const created=await fetch(origin+'/rssd/v1/demands',{method:'POST',headers,body:JSON.stringify({workspaceId:'research',sectionId:'methods',kind:'translate',title:'en',storeOnly:true})});
 assert.equal(created.status,201);assert.equal((await created.json()).storeOnly,true);assert.equal(calls.find(c=>c[0]==='create')[1].storeOnly,true);
 const invalid=await fetch(origin+'/rssd/v1/demands',{method:'POST',headers,body:JSON.stringify({workspaceId:'research',sectionId:'methods',title:'bad',storeOnly:'true'})});
 assert.equal(invalid.status,400);assert.equal((await invalid.json()).code,'invalid_request');
 const claimed=await fetch(origin+'/rssd/v1/claims',{method:'POST',headers,body:JSON.stringify({demandId:'demand-1',storeOnly:true})});
 assert.equal(claimed.status,201);assert.equal(calls.find(c=>c[0]==='claim')[1].storeOnly,true);
 const draft=await fetch(origin+'/rssd/v1/drafts',{method:'POST',headers,body:JSON.stringify({requestId:'req-draft'})});
 assert.equal(draft.status,201);assert.equal((await draft.json()).status,'draft_saved');
 const submitted=await fetch(origin+'/rssd/v1/submissions',{method:'POST',headers,body:JSON.stringify({requestId:'req-sub'})});
 assert.equal(submitted.status,201);assert.equal((await submitted.json()).status,'accepted');
 assert.deepEqual(calls.filter(c=>c[0]==='submit').map(c=>c[1]),['draft','publish']);
});

test('idle and active claims are valid JSON over the production HTTP controller',async t=>{
 let current=null;
 const module=await Test.createTestingModule({imports:[ThrottlerModule.forRoot([{ttl:60000,limit:100}])],controllers:[RssdController],providers:[{provide:RssdService,useValue:{store:{claim:async()=>current,activeClaim:async()=>current}}}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const origin=await app.getUrl();
 for(const expected of [null,{id:'claim',claimToken:'fixture'}]){
  current=expected;
  for(const [path,method] of [['/claims','POST'],['/claims/current','GET']]){
   const response=await fetch(origin+'/rssd/v1'+path,{method,headers:{'Content-Type':'application/json'},...(method==='POST'?{body:'{}'}:{})});
   assert.equal(response.status,method==='POST'?201:200);
   assert.match(response.headers.get('content-type'),/application\/json/);
   assert.deepEqual(await response.json(),expected);
  }
 }
});

test('editorial HTTP bridge preserves nested paths, query options, request keys and domain errors',async t=>{
 const calls=[];const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');
 const service={editorial:{api:async(ctx,workspace,method,path,query,body)=>{
   calls.push({ctx,workspace,method,path,query,body});
   if(path.join('/')==='actions')throw new ProtocolError('Action awaits receiver handover',409,'center_action_pending');
   return {centerManaged:true,path,requestKey:body?.requestKey};
 }}};
 const module=await Test.createTestingModule({imports:[ThrottlerModule.forRoot([{ttl:60000,limit:100}])],controllers:[RssdController],providers:[{provide:RssdService,useValue:service}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use((req,res,next)=>{req.rssd={orgId:'synthetic',workspaceIds:['research']};next();});
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());const base=await app.getUrl()+'/rssd/v1/editorial/research';
 let response=await fetch(base+'/drafts/requests/original-request');assert.equal(response.status,200);assert.deepEqual((await response.json()).path,['drafts','requests','original-request']);
 response=await fetch(base+'/catalog?scope=all&after=80&locale=en');assert.equal(response.status,200);assert.deepEqual({...calls.at(-1).query},{scope:'all',after:'80',locale:'en'});assert.equal(calls.at(-1).workspace,'research');
 response=await fetch(base+'/cloud/batch/read?locale=en&ids=one%2Ctwo');assert.equal(response.status,200);assert.deepEqual((await response.json()).path,['cloud','batch','read']);assert.deepEqual({...calls.at(-1).query},{locale:'en',ids:'one,two'});
 response=await fetch(base+'/publish',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({requestKey:'original-request'})});assert.equal(response.status,201);assert.equal((await response.json()).requestKey,'original-request');assert.equal(calls.at(-1).ctx.orgId,'synthetic');
 response=await fetch(base+'/actions',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});assert.equal(response.status,409);assert.equal((await response.json()).code,'center_action_pending');
});

test('migration proof HTTP route enforces device scope and never caches evidence',async t=>{
 const {RssdMigration}=require('../apps/backend/dist/rssd/migration.cjs');
 const p=require('../apps/backend/dist/rssd/protocol.cjs');
 const evidence={receiptId:'run:enter',baselineSha256:'a'.repeat(64),receiverRelease:'rev-1',rollbackReference:'/private/path'};
 const report={siteId:'enter',workspaceId:'enter',state:'active',cutover:{...evidence,evidenceHash:p.hash(evidence)}};
 const migration=new RssdMigration({db:{$queryRawUnsafe:async(sql,...args)=>args[0]==='org'&&args[1]==='enter'&&args[2]==='enter'?[{siteId:'enter',workspaceId:'enter',state:'active',report}]:[]}});
 const module=await Test.createTestingModule({imports:[ThrottlerModule.forRoot([{ttl:60000,limit:100}])],controllers:[RssdController],providers:[{provide:RssdService,useValue:{migration}}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use((req,res,next)=>{req.rssd={orgId:'org',workerId:'device',admin:false,workspaceIds:['enter']};next();});await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const base=await app.getUrl(),ok=await fetch(base+'/rssd/v1/migration-proof/enter/enter');assert.equal(ok.status,200);assert.match(ok.headers.get('cache-control'),/no-store/);const proof=await ok.json();assert.equal(proof.runId,'run');assert.doesNotMatch(JSON.stringify(proof),/private/);
 const denied=await fetch(base+'/rssd/v1/migration-proof/enter/other');assert.equal(denied.status,403);const missing=await fetch(base+'/rssd/v1/migration-proof/other/enter');assert.equal(missing.status,404);
});

test('operations message routes: next is 204 when empty, routes reach the right methods, nothing is cached',async t=>{
 const seen=[];let taken=null;
 const ops={send:async(ctx,body)=>{seen.push(['send',body]);return {id:'ops-1',state:'queued'};},list:async(ctx,query)=>{seen.push(['list',query]);return [];},
  get:async(ctx,id)=>{seen.push(['get',id]);return {id};},cancel:async(ctx,id)=>{seen.push(['cancel',id]);return {id,state:'cancelled'};},
  next:async()=>{seen.push(['next']);return taken;},result:async(ctx,id,body)=>{seen.push(['result',id,body]);return {id,state:body.state};},
  webhook:async(ctx,id)=>({workerId:id,url:null,enabled:false,hasKey:false}),setWebhook:async(ctx,id,body)=>{seen.push(['setWebhook',id,body]);return {workerId:id,url:body.url,enabled:true,hasKey:true};}};
 const module=await Test.createTestingModule({imports:[ThrottlerModule.forRoot([{ttl:60000,limit:100}])],controllers:[RssdController],providers:[{provide:RssdService,useValue:{ops}}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const origin=(await app.getUrl())+'/rssd/v1',call=(path,method='GET',body)=>fetch(origin+path,{method,headers:{'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
 const empty=await call('/ops/messages/next','POST',{});assert.equal(empty.status,204);assert.equal(empty.headers.get('cache-control'),'no-store');
 taken={message:{id:'ops-1'},ackToken:'rssd_ops_ack_fixture'};
 const next=await call('/ops/messages/next','POST',{});assert.equal(next.status,200);assert.deepEqual(await next.json(),taken);
 assert.equal((await call('/ops/messages','POST',{requestId:'r1',targetWorkerId:'grok',action:'status_report'})).status,201);
 assert.equal((await call('/ops/messages?state=queued')).headers.get('cache-control'),'no-store');
 assert.equal((await (await call('/ops/messages/ops-1')).json()).id,'ops-1');
 assert.equal((await (await call('/ops/messages/ops-1/cancel','POST',{})).json()).state,'cancelled');
 assert.equal((await (await call('/ops/messages/ops-1/result','POST',{ackToken:'t',state:'done',result:{}})).json()).state,'done');
 const hook=await call('/workers/grok/ops-webhook','PUT',{url:'https://h.example/x',key:'k'.repeat(20)});
 assert.equal(hook.headers.get('cache-control'),'no-store');assert.equal((await hook.json()).hasKey,true);
 assert.deepEqual(seen.map(s=>s[0]),['next','next','send','list','get','cancel','result','setWebhook']);
 assert.deepEqual({...seen.find(s=>s[0]==='list')[1]},{state:'queued'});
});

test('site account routes set the session cookie under the site\'s own domain and clear it on sign-out',async t=>{
 const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');
 const service={siteAccounts:{
  session:async(site,headers)=>{assert.equal(site,'fixture');assert.equal(headers['x-rssd-site-token'],'fixture-token');return {cookie:{name:'__Host-rssd-visitor-fixture',value:'fixture-cookie'},body:{csrf:'fixture-csrf',signedIn:false,account:null,registration:true}};},
  signIn:async(site,headers,cookies,body)=>{
   assert.equal(cookies['__Host-rssd-visitor-fixture'],'fixture-cookie');assert.equal(headers['x-rssd-csrf'],'fixture-csrf');
   if(body.password!=='right')throw new ProtocolError('邮箱或密码不正确',401,'account_sign_in_failed');
   return {sessionCookie:{name:'__Host-rssd-account-fixture',value:'rssd_acct_fixture',maxAge:60*86400000},body:{signedIn:true,account:{email:body.email}}};
  },
  signOut:async(site,headers,cookies)=>{assert.equal(cookies['__Host-rssd-account-fixture'],'rssd_acct_fixture');return {clearCookie:'__Host-rssd-account-fixture',body:{signedIn:false,account:null}};},
  deleteAccount:async(site,headers,cookies,body)=>{assert.equal(body.password,'right');return {clearCookie:'__Host-rssd-account-fixture',body:{deleted:true,signedIn:false,account:null}};},
 }};
 const module=await Test.createTestingModule({controllers:[RssdSiteAccountController],providers:[{provide:RssdService,useValue:service}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use(require('cookie-parser')());
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());const base=await app.getUrl()+'/rssd/public/v1/sites/fixture/account';
 const session=await fetch(base+'/session',{headers:{'x-rssd-site-token':'fixture-token'}});assert.equal(session.status,200);assert.equal(session.headers.get('cache-control'),'no-store');
 for(const attr of ['__Host-rssd-visitor-fixture=','HttpOnly','Secure','SameSite=Strict','Path=/'])assert(session.headers.get('set-cookie').includes(attr));
 assert.equal((await session.json()).registration,true);
 const headers={'content-type':'application/json',cookie:'__Host-rssd-visitor-fixture=fixture-cookie','x-rssd-csrf':'fixture-csrf'};
 const signedIn=await fetch(base+'/sign-in',{method:'POST',headers,body:JSON.stringify({email:'reader@mail.example',password:'right'})});
 assert.equal(signedIn.status,201);assert.equal(signedIn.headers.get('cache-control'),'no-store');
 const cookie=signedIn.headers.get('set-cookie');
 for(const attr of ['__Host-rssd-account-fixture=rssd_acct_fixture','HttpOnly','Secure','SameSite=Lax','Path=/','Max-Age=5184000'])assert(cookie.includes(attr),attr);assert(!cookie.includes('Domain='));
 assert.deepEqual(await signedIn.json(),{signedIn:true,account:{email:'reader@mail.example'}});
 const refused=await fetch(base+'/sign-in',{method:'POST',headers,body:JSON.stringify({email:'reader@mail.example',password:'wrong'})});
 assert.equal(refused.status,401);assert.equal(refused.headers.get('set-cookie'),null);assert.deepEqual(await refused.json(),{error:{code:'account_sign_in_failed',message:'邮箱或密码不正确'}});
 const out=await fetch(base+'/sign-out',{method:'POST',headers:{...headers,cookie:headers.cookie+'; __Host-rssd-account-fixture=rssd_acct_fixture'}});
 const cleared=out.headers.get('set-cookie');assert.match(cleared,/^__Host-rssd-account-fixture=;/);assert(cleared.includes('Expires=Thu, 01 Jan 1970'));assert(cleared.includes('Secure')&&cleared.includes('Path=/'));
 assert.deepEqual(await out.json(),{signedIn:false,account:null});
 const gone=await fetch(base+'/delete',{method:'POST',headers,body:JSON.stringify({password:'right'})});
 assert.equal(gone.status,201);assert.match(gone.headers.get('set-cookie'),/^__Host-rssd-account-fixture=;/);
 assert.deepEqual(await gone.json(),{deleted:true,signedIn:false,account:null});
});

test('a client\'s token routes take no cookie, pass the Authorization header on and set none',async t=>{
 const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');
 const service={siteAccounts:{
  authorize:async(site,headers,cookies,body)=>{assert.equal(cookies['__Host-rssd-account-fixture'],'rssd_acct_fixture');return {body:{callback:body.redirectUri+'?code=rssd_code_fixture&state='+body.state}};},
  token:async(site,headers,body)=>{
   assert.equal(site,'fixture');assert.equal(headers['x-rssd-site-token'],'fixture-token');
   if(body.code!=='rssd_code_fixture')throw new ProtocolError('请重新登录',400,'account_grant_invalid');
   return {body:{tokenType:'Bearer',accessToken:'rssd_at_fixture',expiresIn:3600,refreshToken:'rssd_rt_fixture',account:{email:'reader@mail.example'}}};
  },
  tokenRevoke:async(site,headers,body)=>{assert.equal(body.refreshToken,'rssd_rt_fixture');return {body:{signedIn:false}};},
  me:async(site,headers)=>{if(headers.authorization!=='Bearer rssd_at_fixture')throw new ProtocolError('登录已过期',401,'account_token_invalid');return {body:{account:{email:'reader@mail.example'},client:{id:'ime'}}};},
 }};
 const module=await Test.createTestingModule({controllers:[RssdSiteAccountController],providers:[{provide:RssdService,useValue:service}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use(require('cookie-parser')());
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());const base=await app.getUrl()+'/rssd/public/v1/sites/fixture/account',json={'content-type':'application/json','x-rssd-site-token':'fixture-token'};
 const agreed=await fetch(base+'/authorize',{method:'POST',headers:{...json,cookie:'__Host-rssd-account-fixture=rssd_acct_fixture'},body:JSON.stringify({redirectUri:'xsime://sign-in',state:'s'})});
 assert.deepEqual(await agreed.json(),{callback:'xsime://sign-in?code=rssd_code_fixture&state=s'});
 const tokens=await fetch(base+'/token',{method:'POST',headers:json,body:JSON.stringify({grantType:'authorization_code',code:'rssd_code_fixture'})});
 assert.equal(tokens.status,201);assert.equal(tokens.headers.get('cache-control'),'no-store');assert.equal(tokens.headers.get('set-cookie'),null);
 assert.equal((await tokens.json()).accessToken,'rssd_at_fixture');
 const bad=await fetch(base+'/token',{method:'POST',headers:json,body:JSON.stringify({grantType:'authorization_code',code:'other'})});
 assert.equal(bad.status,400);assert.deepEqual(await bad.json(),{error:{code:'account_grant_invalid',message:'请重新登录'}});
 const me=await fetch(base+'/me',{headers:{...json,authorization:'Bearer rssd_at_fixture'}});
 assert.equal(me.status,200);assert.equal(me.headers.get('cache-control'),'no-store');assert.deepEqual(await me.json(),{account:{email:'reader@mail.example'},client:{id:'ime'}});
 const stale=await fetch(base+'/me',{headers:json});assert.equal(stale.status,401);assert.equal((await stale.json()).error.code,'account_token_invalid');
 assert.deepEqual(await (await fetch(base+'/token/revoke',{method:'POST',headers:json,body:JSON.stringify({refreshToken:'rssd_rt_fixture'})})).json(),{signedIn:false});
});

test('a platform sign-in is two addresses the browser opens: redirects, a short cookie, then the session cookie',async t=>{
 const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');const seen=[];
 const service={siteAccounts:{
  oauthStart:async(site,platform,headers,cookies,query)=>{
   seen.push(['start',site,platform,headers['x-rssd-site-token'],query.return,query.notice]);
   if(platform!=='linuxdo')throw new ProtocolError('Service unavailable',403,'service_unavailable');
   return {redirect:'https://connect.linux.do/oauth2/authorize?state=fixture-state',oauthCookie:{name:'__Host-rssd-oauth-fixture',value:'fixture-state.L2FjY291bnQv.1797912000000.sig',maxAge:600000}};
  },
  oauthCallback:async(site,platform,headers,cookies,query)=>{
   seen.push(['callback',site,platform,cookies['__Host-rssd-oauth-fixture'],query.code,query.state]);
   if(query.code!=='good')return {redirect:'https://fixture.example/account/?account_error=account_identity_failed',clearOauth:'__Host-rssd-oauth-fixture'};
   return {redirect:'https://fixture.example/account/',clearOauth:'__Host-rssd-oauth-fixture',sessionCookie:{name:'__Host-rssd-account-fixture',value:'rssd_acct_fixture',maxAge:60*86400000}};
  },
  credentials:async(site,headers,cookies,body)=>{assert.equal(headers['x-rssd-csrf'],'fixture-csrf');return {body:{signedIn:true,account:{email:body.email,identities:[{platform:'linuxdo',label:'neo'}]}}};},
 }};
 const module=await Test.createTestingModule({controllers:[RssdSiteAccountController],providers:[{provide:RssdService,useValue:service}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use(require('cookie-parser')());
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());const base=await app.getUrl()+'/rssd/public/v1/sites/fixture/account';
 const proxy={'x-rssd-site-token':'fixture-token'};
 const start=await fetch(base+'/oauth/linuxdo/start?return=%2Faccount%2Fauthorize%2F&notice=2',{headers:proxy,redirect:'manual'});
 assert.equal(start.status,302);assert.equal(start.headers.get('location'),'https://connect.linux.do/oauth2/authorize?state=fixture-state');assert.equal(start.headers.get('cache-control'),'no-store');
 const kept=start.headers.get('set-cookie');
 for(const attr of ['__Host-rssd-oauth-fixture=fixture-state.L2FjY291bnQv.1797912000000.sig','HttpOnly','Secure','SameSite=Lax','Path=/','Max-Age=600'])assert(kept.includes(attr),attr);assert(!kept.includes('Domain='));
 const cookie='__Host-rssd-oauth-fixture=fixture-state.L2FjY291bnQv.1797912000000.sig';
 const back=await fetch(base+'/oauth/linuxdo/callback?code=good&state=fixture-state',{headers:{...proxy,cookie},redirect:'manual'});
 assert.equal(back.status,302);assert.equal(back.headers.get('location'),'https://fixture.example/account/');
 const set=back.headers.getSetCookie();
 assert(set.some(item=>/^__Host-rssd-oauth-fixture=;/.test(item)&&item.includes('Expires=Thu, 01 Jan 1970')));
 assert(set.some(item=>item.startsWith('__Host-rssd-account-fixture=rssd_acct_fixture')&&['HttpOnly','Secure','SameSite=Lax','Max-Age=5184000'].every(attr=>item.includes(attr))));
 const failed=await fetch(base+'/oauth/linuxdo/callback?code=bad&state=fixture-state',{headers:{...proxy,cookie},redirect:'manual'});
 assert.equal(failed.status,302);assert.equal(failed.headers.get('location'),'https://fixture.example/account/?account_error=account_identity_failed');
 assert(!failed.headers.getSetCookie().some(item=>item.startsWith('__Host-rssd-account-fixture')));
 // Where the platform is not offered the answer is the service's usual refusal, and neither address takes a POST.
 const off=await fetch(base+'/oauth/forum/start',{headers:proxy,redirect:'manual'});assert.equal(off.status,403);assert.deepEqual(await off.json(),{error:{code:'service_unavailable',message:'Service unavailable'}});
 assert.equal((await fetch(base+'/oauth/linuxdo/start',{method:'POST',headers:proxy})).status,404);
 assert.deepEqual(seen,[['start','fixture','linuxdo','fixture-token','/account/authorize/','2'],['callback','fixture','linuxdo','fixture-state.L2FjY291bnQv.1797912000000.sig','good','fixture-state'],
  ['callback','fixture','linuxdo','fixture-state.L2FjY291bnQv.1797912000000.sig','bad','fixture-state'],['start','fixture','forum','fixture-token',undefined,undefined]]);
 const added=await fetch(base+'/credentials',{method:'POST',headers:{...proxy,'content-type':'application/json','x-rssd-csrf':'fixture-csrf'},body:JSON.stringify({email:'neo@mail.example',password:'correct horse'})});
 assert.equal(added.status,201);assert.deepEqual(await added.json(),{signedIn:true,account:{email:'neo@mail.example',identities:[{platform:'linuxdo',label:'neo'}]}});
});

test('device, relay and storage routes take a client\'s token, answer no-store and say with a refusal what the client needs to go on',async t=>{
 const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs');
 const refuse=(message,status,code,detail)=>{throw Object.assign(new ProtocolError(message,status,code),detail?{detail}:{});};
 const signed=(site,headers)=>{assert.equal(site,'fixture');assert.equal(headers['x-rssd-site-token'],'fixture-token');if(headers.authorization!=='Bearer rssd_at_fixture')refuse('登录已过期',401,'account_token_invalid');};
 const asked=[];
 const service={
  siteAccounts:{token:async(site,headers,body)=>{assert.equal(site,'fixture');refuse(body.refreshToken==='removed'?'这台设备已经从账号里移除':'请重新登录',400,'account_grant_invalid',body.refreshToken==='removed'?{reason:'device_removed'}:undefined);}},
  siteDevices:{
   register:async(site,headers,body)=>{signed(site,headers);if(body.signedRecord==='stale')refuse('设备记录不是最新的',409,'account_device_stale',{seq:'7'});return {body:{device:{deviceId:'kzdvvj2umnduyauf35o36k6kw4',current:true}}};},
   list:async(site,headers)=>{signed(site,headers);return {body:{account:'a1',devices:[]}};},
   remove:async(site,headers,body)=>{signed(site,headers);return {body:{removed:body.deviceId==='kzdvvj2umnduyauf35o36k6kw4'}};}},
  siteRelay:{
   send:async(site,headers,body)=>{signed(site,headers);if(body.to==='full')refuse('对方设备暂存已满',409,'relay_inbox_full');return {body:{id:body.id,stored:true,expiresAt:'2026-12-30T09:41:07.000Z'}};},
   inbox:async(site,headers,query)=>{signed(site,headers);asked.push({...query});return {body:{envelopes:[],more:false}};},
   ack:async(site,headers,body)=>{signed(site,headers);return {body:{deleted:body.receipts.length}};}},
  siteStorage:{
   status:async(site,headers)=>{signed(site,headers);return {body:{epoch:1,cursor:0}};},
   changes:async(site,headers,query)=>{signed(site,headers);asked.push({...query});if(query.epoch==='1')refuse('云端的数据已被清空',409,'storage_epoch_changed',{epoch:2});return {body:{epoch:2,cursor:4,more:false,changes:[]}};},
   write:async(site,headers,body)=>{signed(site,headers);return {body:{epoch:body.epoch,cursor:1,results:body.writes.map(({collection,id})=>({collection,id,version:1}))}};},
   reset:async(site,headers,body)=>{signed(site,headers);return {body:{epoch:body.epoch+1,cursor:5}};}},
 };
 const module=await Test.createTestingModule({controllers:[RssdSiteAccountController,RssdSiteRelayController,RssdSiteStorageController],providers:[{provide:RssdService,useValue:service}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use(require('cookie-parser')());
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const base=await app.getUrl()+'/rssd/public/v1/sites/fixture',headers={'content-type':'application/json','x-rssd-site-token':'fixture-token',authorization:'Bearer rssd_at_fixture'};
 const call=async(path,body,extra={})=>{
  const response=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{...headers,...extra},body:body===undefined?undefined:JSON.stringify(body)});
  assert.equal(response.headers.get('cache-control'),'no-store');assert.equal(response.headers.get('set-cookie'),null);
  return [response.status,await response.json()];
 };
 assert.deepEqual(await call('/account/device',{signedRecord:'AQ'}),[201,{device:{deviceId:'kzdvvj2umnduyauf35o36k6kw4',current:true}}]);
 assert.deepEqual(await call('/account/device',{signedRecord:'stale'}),[409,{error:{code:'account_device_stale',message:'设备记录不是最新的',seq:'7'}}]);
 assert.deepEqual(await call('/account/devices'),[200,{account:'a1',devices:[]}]);
 assert.deepEqual(await call('/account/devices/remove',{deviceId:'kzdvvj2umnduyauf35o36k6kw4'}),[201,{removed:true}]);
 // A refresh that is refused says why only when the device was removed.
 assert.deepEqual(await call('/account/token',{refreshToken:'removed'}),[400,{error:{code:'account_grant_invalid',message:'这台设备已经从账号里移除',reason:'device_removed'}}]);
 assert.deepEqual(await call('/account/token',{refreshToken:'other'}),[400,{error:{code:'account_grant_invalid',message:'请重新登录'}}]);
 assert.deepEqual(await call('/relay/send',{to:'a',id:'m',ciphertext:'AA'}),[201,{id:'m',stored:true,expiresAt:'2026-12-30T09:41:07.000Z'}]);
 assert.deepEqual(await call('/relay/send',{to:'full',id:'m',ciphertext:'AA'}),[409,{error:{code:'relay_inbox_full',message:'对方设备暂存已满'}}]);
 assert.deepEqual(await call('/relay/inbox?limit=5&after=1842'),[200,{envelopes:[],more:false}]);
 assert.deepEqual(await call('/relay/ack',{receipts:['1','2']}),[201,{deleted:2}]);
 assert.deepEqual(await call('/storage/status'),[200,{epoch:1,cursor:0}]);
 assert.deepEqual(await call('/storage/changes?after=3&collection=phrases'),[200,{epoch:2,cursor:4,more:false,changes:[]}]);
 assert.deepEqual(await call('/storage/changes?after=3&epoch=1'),[409,{error:{code:'storage_epoch_changed',message:'云端的数据已被清空',epoch:2}}]);
 assert.deepEqual(await call('/storage/write',{epoch:2,writes:[{collection:'phrases',id:'a',base:0,ciphertext:'AA'}]}),[201,{epoch:2,cursor:1,results:[{collection:'phrases',id:'a',version:1}]}]);
 assert.deepEqual(await call('/storage/reset',{epoch:2}),[201,{epoch:3,cursor:5}]);
 // What a client asks in the address is passed on as it came: a number there is text.
 assert.deepEqual(asked,[{limit:'5',after:'1842'},{after:'3',collection:'phrases'},{after:'3',epoch:'1'}]);
 // Without a token each is refused in the one shape.
 for(const [path,body] of [['/account/devices'],['/relay/inbox'],['/storage/status'],['/account/device',{}],['/relay/send',{}],['/storage/write',{}]])
  assert.deepEqual(await call(path,body,{authorization:'Bearer other'}),[401,{error:{code:'account_token_invalid',message:'登录已过期'}}]);
});

test('the notification stream is written out event by event, unbuffered and uncompressed, and ends when either side closes',async t=>{
 const {ProtocolError}=require('../apps/backend/dist/rssd/protocol.cjs'),{Stream}=require('../apps/backend/dist/rssd/site-events.cjs');
 const opened=[];
 const service={siteEvents:{open:async(site,headers,{signal})=>{
  assert.equal(site,'fixture');assert.equal(headers['x-rssd-site-token'],'fixture-token');
  if(headers.authorization!=='Bearer rssd_at_fixture')throw new ProtocolError('登录已过期',401,'account_token_invalid');
  const stream=new Stream({siteId:site});
  // As the module does: the stream closes when the client has gone.
  stream.gone=new Promise(resolve=>signal.addEventListener('abort',()=>{stream.close();resolve(true);},{once:true}));
  opened.push(stream);stream.push('ready',{relay:null,storage:null,heartbeat:25});
  return {status:200,contentType:'text/event-stream; charset=utf-8',stream};
 }}};
 const module=await Test.createTestingModule({controllers:[RssdSiteAccountController],providers:[{provide:RssdService,useValue:service}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);app.use(require('cookie-parser')());app.use(require('compression')());
 await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const address=await app.getUrl()+'/rssd/public/v1/sites/fixture/account/events',headers={'x-rssd-site-token':'fixture-token',authorization:'Bearer rssd_at_fixture','accept-encoding':'gzip'};
 const answer=await fetch(address,{headers});
 assert.equal(answer.status,200);assert.match(answer.headers.get('content-type'),/^text\/event-stream/);assert.equal(answer.headers.get('cache-control'),'no-store, no-transform');
 // Neither compression nor a proxy may hold an event back.
 assert.equal(answer.headers.get('content-encoding'),null);assert.equal(answer.headers.get('x-accel-buffering'),'no');
 const reader=answer.body.getReader(),decoder=new TextDecoder(),next=async from=>decoder.decode((await from.read()).value);
 assert.equal(await next(reader),'event: ready\ndata: {"relay":null,"storage":null,"heartbeat":25}\n\n');
 // An event reaches the client when it happens.
 opened[0].push('relay',{waiting:true});
 assert.equal(await next(reader),'event: relay\ndata: {"waiting":true}\n\n');
 // The Center ends the stream: its last event is written, then the answer closes.
 opened[0].push('end',{reason:'signed_out'});opened[0].close();
 assert.equal(await next(reader),'event: end\ndata: {"reason":"signed_out"}\n\n');assert.equal((await reader.read()).done,true);
 // The client goes away: the Center hears of it and lets the stream go.
 const leaving=new AbortController(),left=await fetch(address,{headers,signal:leaving.signal});
 await left.body.getReader().read();leaving.abort();assert.equal(await opened[1].gone,true);
 // A stream whose client takes nothing asks for its connection to be closed.
 const stuck=(await fetch(address,{headers})).body.getReader();await stuck.read();
 opened[2].cut();await assert.rejects(stuck.read());assert.equal(await opened[2].gone,true);
 // A refusal is JSON, in the shape of the other account routes.
 const refused=await fetch(address,{headers:{'x-rssd-site-token':'fixture-token'}});
 assert.equal(refused.status,401);assert.equal(refused.headers.get('cache-control'),'no-store');assert.deepEqual(await refused.json(),{error:{code:'account_token_invalid',message:'登录已过期'}});
});

test('the owner sets a site\'s device relay and storage, and the overview names both beside its other services',async t=>{
 const saved=[];
 const service={
  siteServicesOverview:async()=>({upstream:null,sites:[{siteId:'fixture',ai:null,relay:{workspaceId:'research',enabled:true,settings:{keepDays:7},waiting:2,bytes:300},storage:null}]}),
  siteRelay:{save:async(ctx,siteId,body)=>{saved.push(['relay',siteId,body]);return {siteId,service:'relay',enabled:body.enabled,settings:body.settings};}},
  siteStorage:{save:async(ctx,siteId,body)=>{saved.push(['storage',siteId,body]);return {siteId,service:'storage',enabled:body.enabled,settings:body.settings};}},
  siteRecords:{save:async(ctx,body)=>{saved.push(['records',body]);return {days:body.days,suggested:190};}},
 };
 const module=await Test.createTestingModule({imports:[ThrottlerModule.forRoot([{ttl:60000,limit:100}])],controllers:[RssdController],providers:[{provide:RssdService,useValue:service}]}).compile();
 const app=module.createNestApplication();app.useLogger(false);await app.listen(0,'127.0.0.1');t.after(()=>app.close());
 const origin=(await app.getUrl())+'/rssd/v1',call=(path,method='GET',body)=>fetch(origin+path,{method,headers:{'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
 const overview=await call('/site-services');assert.equal(overview.headers.get('cache-control'),'private, no-store');
 assert.deepEqual((await overview.json()).sites[0].relay,{workspaceId:'research',enabled:true,settings:{keepDays:7},waiting:2,bytes:300});
 const relay=await call('/site-services/fixture/relay','POST',{workspaceId:'research',enabled:true,settings:{keepDays:3}});
 assert.equal(relay.headers.get('cache-control'),'no-store');assert.deepEqual(await relay.json(),{siteId:'fixture',service:'relay',enabled:true,settings:{keepDays:3}});
 const storage=await call('/site-services/fixture/storage','POST',{enabled:false,settings:{keepLapsedDays:30}});
 assert.equal(storage.headers.get('cache-control'),'no-store');assert.equal((await storage.json()).service,'storage');
 // How long records are kept is one setting for all the sites.
 const records=await call('/site-services/records','POST',{days:190});
 assert.equal(records.headers.get('cache-control'),'no-store');assert.deepEqual(await records.json(),{days:190,suggested:190});
 assert.deepEqual(saved,[['relay','fixture',{workspaceId:'research',enabled:true,settings:{keepDays:3}}],['storage','fixture',{enabled:false,settings:{keepLapsedDays:30}}],['records',{days:190}]]);
});
