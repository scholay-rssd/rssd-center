#!/usr/bin/env node
'use strict';
// A site on this machine, for developing a client application without a Center. It serves the routes a site
// gives its clients (rssd/SITE-SERVICES.md): /api/account/*, /api/relay/*, /api/storage/* and /api/ai/*. What
// answers them is the Center's own code, the modules beside this folder, over a Postgres that lives in this
// process. Nothing leaves this machine and nothing is kept: every start is an empty Center with one site, its
// services on, and a model that only says back what it was asked.
//
//   npm ci --prefix rssd/local-site          once: the in-process database (PGlite), nothing else
//   node rssd/local-site/serve.cjs --client xsime=xsime://sign-in [--port 8792]
//
// Where it differs from a site on the internet:
// - It speaks plain HTTP, on loopback only. A browser keeps no `Secure` cookie from such an address, so a
//   page's two cookies go out without `Secure` and without the `__Host-` in their names. A client sends none.
// - /account/authorize/ is a plain page that stands in for the site's own: enough to register, sign in and let a client in.
// - Every caller has this machine's address, so the limits counted by network address are reached sooner.
// - The model refuses a question for its content when it is told to: "#refuse-input" in a question turns it down before
//   any answer, "#refuse-output" stops the answer after the first words. The site keeps compliance records, as a public one may.
// - What the owner does on the Center's pages is done here with POST /local/*, which only this stand-in has:
//     /local/membership   {"email", "until"}     until: a time, or null to end the membership
//     /local/status       {"email", "status"}    "disabled" or "active"
//     /local/sign-out     {"email"}              signs the account out everywhere
//     /local/settings     {"relay"?, "storage"?, "ai"?, "compliance"?}   each as the owner saves it, such as {"relay": {"settings": {"inboxEnvelopes": 2}}}; compliance: true or false
//     /local/clock        {"advance": seconds}   the Center's clock runs that much further ahead
//     /local/counts/clear                        forgets every count: rate limits and AI allowances
//   GET /local says what is set up, and GET /local/records what the AI relay has on record.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),{randomUUID,randomBytes}=require('node:crypto');
const CENTER=path.join(__dirname,'..'),from=name=>require(path.join(CENTER,name));
const {ProtocolError}=from('protocol.cjs'),{RssdStore}=from('store.cjs'),{SiteServices}=from('site-services.cjs'),{SiteAccounts,plansWith}=from('site-accounts.cjs');
const {SiteDevices}=from('site-devices.cjs'),{SiteRelay}=from('site-relay.cjs'),{SiteStorage}=from('site-storage.cjs'),{SiteEvents}=from('site-events.cjs'),{SiteAi,errorBody}=from('site-ai.cjs'),{SitePayments}=from('site-payments.cjs');
const {SiteRecords}=from('site-records.cjs'),{SiteCompliance}=from('site-compliance.cjs');

const SITE='local-site',HOME='https://local-site.invalid',POOL='local',WORKSPACE='local',MAX_BODY=4*1024*1024;
// What xsime.com tells its visitors of the model behind its AI, so that a client can be seen with the real words.
const DISCLOSED={disclosedModel:'通义千问大模型',disclosedFiling:'ZheJiang-TongYiQianWen-20230901'};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// The routes a client or a page calls, as the Center's controllers answer them (apps/backend/src/rssd/rssd.site-*.controller.ts):
// the module, its method, and what it is given after the site and the request's headers. The event stream and
// the AI routes are answered further down. A sign-in with an outside platform is not set up here.
const ROUTES={
 'GET /api/account/session':['accounts','session','cookies'],
 'POST /api/account/register':['accounts','register','cookies','body'],
 'POST /api/account/sign-in':['accounts','signIn','cookies','body'],
 'POST /api/account/sign-out':['accounts','signOut','cookies'],
 'POST /api/account/password':['accounts','changePassword','cookies','body'],
 'POST /api/account/email-code':['accounts','emailCode','cookies','body'],
 'POST /api/account/password/reset':['accounts','resetPassword','cookies','body'],
 'POST /api/account/credentials':['accounts','credentials','cookies','body'],
 'POST /api/account/improve':['accounts','improve','cookies','body'],
 'POST /api/account/delete':['accounts','deleteAccount','cookies','body'],
 'POST /api/account/authorize/check':['accounts','authorizeCheck','cookies','body'],
 'POST /api/account/authorize':['accounts','authorize','cookies','body'],
 'POST /api/account/token':['accounts','token','body'],
 'POST /api/account/token/revoke':['accounts','tokenRevoke','body'],
 'GET /api/account/me':['accounts','me'],
 // Nothing is sold on this site: it has no keys of a payment platform, so a checkout is refused and a webhook finds nobody.
 'GET /api/account/membership/plans':['payments','offer','cookies'],
 'POST /api/account/membership/checkout':['payments','checkout','cookies','body'],
 'POST /api/account/membership/waffo/webhook':['payments','webhook'],
 'POST /api/account/device':['devices','register','body'],
 'GET /api/account/devices':['devices','list'],
 'POST /api/account/devices/remove':['devices','remove','body'],
 'POST /api/relay/send':['relay','send','body'],
 'GET /api/relay/inbox':['relay','inbox','query'],
 'POST /api/relay/ack':['relay','ack','body'],
 'GET /api/storage/status':['storage','status'],
 'GET /api/storage/changes':['storage','changes','query'],
 'POST /api/storage/write':['storage','write','body'],
 'POST /api/storage/reset':['storage','reset','body'],
};
const STREAMED=['GET /api/account/events','GET /api/ai/session','POST /api/ai/chat','POST /api/ai/messages'];
// Where a ready-made client of either format asks. A site's proxy sends these to the Center's two routes.
const ALIASES={'POST /api/ai/v1/chat/completions':'POST /api/ai/chat','POST /api/ai/v1/messages':'POST /api/ai/messages'};

// The database: Postgres in this process, behind the three calls the Center's modules make.
async function database(){
 let PGlite;
 try{({PGlite}=require('@electric-sql/pglite'));}catch{throw Error('The in-process database is not installed. Run once: npm ci --prefix '+path.relative(process.cwd(),__dirname));}
 const pg=new PGlite();
 const on=runner=>({$queryRawUnsafe:async(sql,...values)=>(await runner.query(sql,values)).rows,$executeRawUnsafe:async(sql,...values)=>(await runner.query(sql,values)).affectedRows??0});
 const db={...on(pg),$transaction:fn=>pg.transaction(tx=>fn(on(tx)))};
 for(const sql of fs.readFileSync(path.join(CENTER,'schema.sql'),'utf8').split(';').filter(statement=>statement.trim()))await db.$executeRawUnsafe(sql);
 return {db,close:()=>pg.close()};
}

// The model behind the site's AI: the same few words and the question, in pieces when a stream is asked for. It turns a
// question down for its content when the question says so, in the words of the service behind xsime.com.
function model({delay=25}={}){
 const encoder=new TextEncoder(),line=value=>encoder.encode('data: '+(typeof value==='string'?value:JSON.stringify(value))+'\n\n');
 const inspected=side=>({error:{message:side+' data may contain inappropriate content.',type:'data_inspection_failed',param:'None',code:'data_inspection_failed'},id:'chatcmpl-local'});
 return async(url,init)=>{
  if(!String(url).endsWith('/chat/completions'))return new Response('{}',{status:404});
  const asked=JSON.parse(init.body),last=[...(asked.messages||[])].reverse().find(message=>message?.role==='user')?.content;
  const question=typeof last==='string'?last:Array.isArray(last)?last.map(part=>typeof part?.text==='string'?part.text:'').join(''):'';
  const answer='这是本机联调的固定回答。你说的是：'+question.slice(0,200),usage={prompt_tokens:question.length+8,completion_tokens:answer.length,total_tokens:question.length+8+answer.length};
  const head={id:'chatcmpl-local',created:Math.floor(Date.now()/1000),model:asked.model},stopped=question.includes('#refuse-output');
  if(question.includes('#refuse-input')||stopped&&!asked.stream)return new Response(JSON.stringify(inspected(stopped?'Output':'Input')),{status:400,headers:{'content-type':'application/json'}});
  if(!asked.stream)return new Response(JSON.stringify({...head,object:'chat.completion',choices:[{index:0,message:{role:'assistant',content:answer},finish_reason:'stop'}],usage}),{headers:{'content-type':'application/json'}});
  const pieces=Array.from(answer).reduce((list,letter,index)=>{if(index%6===0)list.push('');list[list.length-1]+=letter;return list;},[]);
  const chunk=(delta,finish=null)=>line({...head,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason:finish}]});
  return new Response(new ReadableStream({async start(controller){
   try{
    for(const piece of stopped?pieces.slice(0,2):pieces){if(init.signal?.aborted)break;controller.enqueue(chunk({content:piece}));await sleep(delay);}
    controller.enqueue(stopped?line(inspected('Output')):chunk({},'stop'));controller.enqueue(line({...head,object:'chat.completion.chunk',choices:[],usage}));controller.enqueue(line('[DONE]'));
   }finally{controller.close();}
  }}),{headers:{'content-type':'text/event-stream'}});
 };
}

// The page that stands in for the site's sign-in page: it does what that page does with the same calls.
const PAGE=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>登录（本机联调）</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:26em;margin:3em auto;padding:0 1em;color:#222}label{display:block;margin:.6em 0}input{font:inherit;width:100%;box-sizing:border-box;padding:.4em}button{font:inherit;padding:.4em 1em;margin:.6em .6em 0 0}small{color:#666}#said{color:#b00020}</style>
<h1>本机联调站点</h1><p><small>开发用的替身页面。账号只存在于这一次运行里，停掉服务就没有了。</small></p>
<form id="sign" hidden><label>邮箱<input name="email" type="email" required autocomplete="username"></label><label>密码（至少 8 位）<input name="password" type="password" required minlength="8" autocomplete="current-password"></label>
<button name="go" value="sign-in">登录</button><button name="go" value="register">注册并登录</button></form>
<div id="agree" hidden><p>应用 <b id="client"></b> 想用账号 <b id="who"></b> 登录</p><button id="yes">用这个账号继续</button><button id="other">换一个账号</button></div>
<p id="said" role="alert"></p>
<script>
const query=new URLSearchParams(location.search),asked={clientId:query.get('client_id'),redirectUri:query.get('redirect_uri'),codeChallenge:query.get('code_challenge'),codeChallengeMethod:query.get('code_challenge_method'),state:query.get('state')};
const $=id=>document.getElementById(id),say=text=>{$('said').textContent=text;};let csrf='';
async function call(route,body){
 const response=await fetch('/api/account/'+route,body?{method:'POST',headers:{'Content-Type':'application/json','X-RSSD-CSRF':csrf},body:JSON.stringify(body)}:{}),answer=await response.json();
 if(!response.ok)throw Error(answer.error?.message||'出错了');
 return answer;
}
async function show(){
 say('');csrf=(await call('session')).csrf;
 const check=await call('authorize/check',asked);
 $('sign').hidden=check.signedIn;$('agree').hidden=!check.signedIn;
 if(check.signedIn){$('client').textContent=check.client.name;$('who').textContent=check.account.email||'（没有邮箱的账号）';}
}
const run=work=>work().catch(error=>say(error.message)),back=async()=>{location.href=(await call('authorize',asked)).callback;};
$('sign').addEventListener('submit',event=>{event.preventDefault();const form=new FormData(event.target);run(async()=>{await call(event.submitter.value,{email:form.get('email'),password:form.get('password')});try{await back();}catch(error){await show();throw error;}});});
$('yes').addEventListener('click',()=>run(back));
$('other').addEventListener('click',()=>run(async()=>{await call('sign-out',{});await show();}));
run(show);
</script></html>`;

// Starts the Center's site services with one site and returns its HTTP server, not yet listening.
// `clients`: the client applications that may sign in, each {id, name, redirectUris}.
async function createLocalSite({clients=[],heartbeatMs,delay,log=error=>console.error(error)}={}){
 const {db,close:closeDatabase}=await database(),store=new RssdStore(db),owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null};
 let ahead=0;const now=()=>Date.now()+ahead;
 const services=new SiteServices(store,{secret:randomBytes(48).toString('hex'),now});
 // What the backend wires (rssd.service.ts): every module tells the open streams whose account changed.
 let events;const changed=accountId=>{events.poke(accountId);};
 const accounts=new SiteAccounts(store,services,{changed}),devices=new SiteDevices(store,services,accounts,{changed});
 const relay=new SiteRelay(store,services,{accounts,devices,arrived:changed}),storage=new SiteStorage(store,services,{accounts,changed,plans:()=>plansWith('sync')});
 events=new SiteEvents(store,services,accounts,heartbeatMs?{heartbeatMs}:{});
 const records=new SiteRecords(store,services),compliance=new SiteCompliance(store,services);
 const ai=new SiteAi(store,services,{fetchImpl:model({delay}),compliance,identify:(context,headers,cookies)=>accounts.identify(context,headers,cookies)});
 const payments=new SitePayments(store,services,accounts),modules={accounts,devices,relay,storage,payments};

 await store.saveWorkspace(owner,{id:WORKSPACE,name:'Local',sections:[{id:'notes',name:'Notes',policy:{version:1,targets:[]}}]});
 let timezone='UTC';try{timezone=Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';}catch{}
 const access=await services.saveAccess(owner,SITE,{home:HOME,timezone}),on={workspaceId:WORKSPACE,enabled:true};
 const set={account:await accounts.save(owner,SITE,{...on,settings:{pool:POOL,registration:true,clients}})};
 set.relay=await relay.save(owner,SITE,{...on,settings:{}});set.storage=await storage.save(owner,SITE,{...on,settings:{}});
 await ai.saveUpstream(owner,{baseUrl:'http://model.local-site.invalid/v1'});
 set.ai=await ai.save(owner,SITE,{...on,upstreamToken:'sk-local-site-model',settings:{models:['local'],defaultModel:'local',keepSignedIn:true,...DISCLOSED}});
 await records.save(owner,{days:190});set.compliance=(await compliance.save(owner,SITE,{enabled:true})).compliance;

 // What the Center does once a minute, and here also when its clock is moved.
 const sweep=async()=>{await devices.sweep();await relay.sweep();await storage.sweep();await ai.forgetOld();await records.sweep();await compliance.sweep();};
 const timer=setInterval(()=>sweep().catch(log),60000);timer.unref();

 const accountOf=async email=>{
  const row=(await db.$queryRawUnsafe('SELECT id FROM rssd_accounts WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3',owner.orgId,POOL,String(email??'').trim().toLowerCase()))[0];
  if(!row)throw new ProtocolError('No account with this address has registered here',404,'not_found');
  return row.id;
 };
 // The owner's part. Each is the call the Center's own page makes.
 const LOCAL={
  'POST /local/membership':async body=>body.until===null?accounts.endMembership(owner,await accountOf(body.email),{siteId:SITE}):accounts.setMembership(owner,await accountOf(body.email),{siteId:SITE,until:body.until}),
  'POST /local/status':async body=>accounts.setStatus(owner,await accountOf(body.email),{status:body.status}),
  'POST /local/sign-out':async body=>accounts.revoke(owner,await accountOf(body.email)),
  'POST /local/settings':async body=>{
   for(const [name,module] of [['relay',relay],['storage',storage],['ai',ai]])if(body[name]!==undefined)set[name]=await module.save(owner,SITE,body[name]);
   // What a membership is here: `membership: {gate, trialDays}` (SITE-SERVICES.md, Membership).
   if(body.membership!==undefined)set.account=await accounts.save(owner,SITE,{settings:{membership:body.membership}});
   if(body.compliance!==undefined)set.compliance=(await compliance.save(owner,SITE,{enabled:body.compliance})).compliance;
   return {relay:set.relay.settings,storage:set.storage.settings,ai:set.ai.settings,membership:set.account.settings.membership,compliance:set.compliance};
  },
  'GET /local/records':async()=>{
   const read=async(name,words)=>{const {items}=await compliance.list(owner,SITE,name),out=[];for(const item of items)out.push(words?(await compliance.open(owner,SITE,name,item.id)).item:item);return out;};
   return {conversations:(await ai.conversations(owner,SITE)).conversations,reviews:await read('reviews',true),refusals:await read('refusals',true),calls:await read('calls',false)};
  },
  'POST /local/clock':async body=>{
   if(!Number.isFinite(body.advance)||body.advance<0)throw new ProtocolError('advance is a number of seconds, not below 0',400,'invalid_request');
   ahead+=Math.round(body.advance*1000);await sweep();await events.tick();
   return {now:new Date(now()).toISOString(),ahead:ahead/1000};
  },
  'POST /local/counts/clear':async()=>({cleared:await db.$executeRawUnsafe('DELETE FROM rssd_service_guard')}),
  'GET /local':async()=>({site:SITE,pool:POOL,clients,now:new Date(now()).toISOString(),ahead:ahead/1000,
   services:{account:set.account.settings,relay:set.relay.settings,storage:set.storage.settings,ai:set.ai.settings},compliance:set.compliance,routes:[...Object.keys(ROUTES),...STREAMED,...Object.keys(ALIASES),...Object.keys(LOCAL)]}),
 };

 // The part of the site's proxy: it alone holds the site's credential and says where the caller is.
 const headersOf=request=>{
  const headers={...request.headers,'x-rssd-site-token':access.token,'x-rssd-client-ip':String(request.socket.remoteAddress||'127.0.0.1').replace(/^::ffff:/,''),'x-rssd-client-port':String(request.socket.remotePort||'')};
  // This site's pages come from the address the caller used. The Center knows the site by its HTTPS name.
  if(headers.origin==='http://'+request.headers.host)headers.origin=HOME;
  return headers;
 };
 const cookiesOf=request=>{
  const jar={};
  for(const part of String(request.headers.cookie||'').split(/;\s*/)){
   const at=part.indexOf('=');if(at<1)continue;
   let value=part.slice(at+1);try{value=decodeURIComponent(value);}catch{}
   jar[part.startsWith('rssd-')?'__Host-'+part.slice(0,at):part.slice(0,at)]=value;
  }
  return jar;
 };
 const queryOf=url=>{const query={};for(const [name,value] of url.searchParams)query[name]=name in query?[].concat(query[name],value):value;return query;};
 async function bodyOf(request){
  const chunks=[];let size=0;
  for await(const chunk of request){size+=chunk.length;if(size>MAX_BODY)throw Object.assign(Error('request entity too large'),{plain:413});chunks.push(chunk);}
  if(!size||!/^application\/json\b/i.test(request.headers['content-type']||''))return {};
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw Object.assign(Error('Bad Request'),{plain:400});}
 }
 // Cookies as the Center sets them, less what plain HTTP cannot carry.
 const baked=(name,value,sameSite,maxAge)=>`${name.replace(/^__Host-/,'')}=${encodeURIComponent(value)}; Max-Age=${Math.floor(maxAge/1000)}; Path=/; HttpOnly; SameSite=${sameSite}`;
 const cookiesFor=result=>[
  ...(result.cookie?[baked(result.cookie.name,result.cookie.value,'Strict',365*86400*1000)]:[]),
  ...(result.sessionCookie?[baked(result.sessionCookie.name,result.sessionCookie.value,'Lax',result.sessionCookie.maxAge)]:[]),
  ...(result.clearCookie?[baked(result.clearCookie,'','Lax',0)]:[]),
 ];
 const json=(response,status,body,cookies=[])=>{
  const text=JSON.stringify(body);
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Content-Length':Buffer.byteLength(text),'Cache-Control':'no-store',...(cookies.length?{'Set-Cookie':cookies}:{})});response.end(text);
 };
 // An answer that arrives over time: the headers at once, then each piece as it comes, waiting for a reader that is slow.
 async function streamed(response,answer,cut){
  response.writeHead(answer.status,{'Content-Type':answer.contentType,'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});response.flushHeaders();
  if(cut)answer.stream.cut=()=>response.destroy();
  try{
   for await(const chunk of answer.stream){
    if(response.destroyed)break;
    if(!response.write(chunk))await new Promise(resolve=>{response.once('drain',resolve);response.once('close',resolve);});
   }
  }catch{}finally{if(!response.destroyed)response.end();}
 }

 const server=http.createServer(async(request,response)=>{
  let url;try{url=new URL('http://local'+request.url);}catch{json(response,400,{statusCode:400,message:'Bad Request'});return;}
  const asked=request.method+' '+url.pathname,route=ALIASES[asked]||asked,service=url.pathname.split('/')[2]||'',format=route.endsWith('/messages')?'messages':'chat';
  try{
   if(request.method==='GET'&&/^\/account\/authorize\/?$/.test(url.pathname)){response.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});response.end(PAGE);return;}
   if(LOCAL[route]){const body=request.method==='POST'?await bodyOf(request):{};json(response,200,await LOCAL[route](body&&typeof body==='object'?body:{}));return;}
   if(!ROUTES[route]&&!STREAMED.includes(route)){json(response,404,{error:{code:'not_found',message:'This site has no such route: '+route}});return;}
   // A payment platform's webhook is checked against its bytes as they came, and answers with a status of its own.
   if(route==='POST /api/account/membership/waffo/webhook'){
    const chunks=[];let size=0;for await(const chunk of request){size+=chunk.length;if(size>MAX_BODY)throw Object.assign(Error('request entity too large'),{plain:413});chunks.push(chunk);}
    const result=await payments.webhook(SITE,request.headers['x-waffo-signature'],Buffer.concat(chunks));json(response,result.status,result.body);return;
   }
   const call={headers:headersOf(request),cookies:cookiesOf(request),query:queryOf(url),body:request.method==='POST'?await bodyOf(request):{}};
   const gone=new AbortController();response.on('close',()=>gone.abort());
   if(route==='GET /api/account/events')return await streamed(response,await events.open(SITE,call.headers,{signal:gone.signal}),true);
   if(route==='GET /api/ai/session'){const result=await ai.session(SITE,call.headers,call.cookies);json(response,200,result.body,cookiesFor(result));return;}
   if(service==='ai')return await streamed(response,await ai.chat(SITE,call.headers,call.cookies,call.body,{signal:gone.signal,format}));
   const [name,method,...given]=ROUTES[route],result=await modules[name][method](SITE,call.headers,...given.map(part=>call[part]));
   json(response,request.method==='POST'?201:200,result.body,cookiesFor(result));
  }catch(error){
   if(response.headersSent){response.destroy();return;}
   if(error instanceof ProtocolError){
    json(response,error.status,service==='ai'?errorBody(format,error.status,error.code||'ai_error',error.message):{error:{code:error.code||(service||'local')+'_error',message:error.message,...(error.detail||{})}});
   }else if(error.plain){json(response,error.plain,{statusCode:error.plain,message:error.message});request.destroy();}
   else{log(error);json(response,500,{statusCode:500,message:'Internal server error'});}
  }
 });
 const close=async()=>{
  clearInterval(timer);events.close();
  await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
  await closeDatabase();
 };
 return {server,close,site:SITE,home:HOME,sweep,now};
}

function options(argv){
 const result={port:8792,clients:[]};
 for(let index=0;index<argv.length;index++){
  const name=argv[index],value=()=>{if(index+1>=argv.length)throw Error(name+' needs a value');return argv[++index];};
  if(name==='--port'){result.port=Number(value());if(!Number.isInteger(result.port)||result.port<0||result.port>65535)throw Error('--port needs a port number');}
  else if(name==='--client'){
   // --client id=redirect-uri[,redirect-uri]  (repeatable)
   const [id,uris]=value().split(/=(.*)/s);if(!/^[a-z][a-z0-9-]{1,48}$/.test(id||'')||!uris)throw Error('--client needs id=redirect-uri');
   result.clients.push({id,name:id,redirectUris:uris.split(',')});
  }else throw Error('Unknown option '+name+'. Options: --port <number>, --client <id>=<redirect-uri>[,<redirect-uri>]');
 }
 return result;
}

if(require.main===module)(async()=>{
 let parsed;try{parsed=options(process.argv.slice(2));}catch(error){console.error(error.message);process.exit(2);}
 const {port,clients}=parsed,site=await createLocalSite({clients});
 site.server.listen(port,'127.0.0.1',()=>{
  const address='http://127.0.0.1:'+site.server.address().port;
  console.log(`A site on this machine: ${address}
  routes   /api/account/*  /api/relay/*  /api/storage/*  /api/ai/*   (rssd/SITE-SERVICES.md)
  clients  ${clients.length?clients.map(client=>client.id+' → '+client.redirectUris.join(', ')).join('; '):'none: give --client <id>=<redirect-uri> to let an application sign in'}
  sign-in  ${address}/account/authorize/   (a stand-in for the site's page)
  owner    GET ${address}/local | /local/records   POST /local/membership | status | sign-out | settings | clock | counts/clear
Nothing is kept: stopping it forgets every account.`);
 });
 for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>site.close().finally(()=>process.exit(0)));
})().catch(error=>{console.error(error.message||error);process.exit(1);});

module.exports={createLocalSite,options,ROUTES,STREAMED,ALIASES};
