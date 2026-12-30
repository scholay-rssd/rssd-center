'use strict';
// The site on this machine (serve.cjs), called over HTTP the way a page and a client application call a site.
// Needs its one dependency: npm ci --prefix rssd/local-site
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),http=require('node:http'),path=require('node:path'),{randomBytes}=require('node:crypto');
const {createLocalSite,options,ROUTES,STREAMED,ALIASES}=require('./serve.cjs'),{challengeOf}=require('../site-accounts.cjs'),{device,bytes,messageId}=require('../site-clients.test.fixture.cjs');

const CLIENT={id:'ime',name:'输入法',redirectUris:['xsime://sign-in']},PASSWORD='correct horse battery';
let site,base;
before(async()=>{
 site=await createLocalSite({clients:[CLIENT],heartbeatMs:1000,delay:1,log:()=>{}});
 await new Promise(resolve=>site.server.listen(0,'127.0.0.1',resolve));
 base='http://127.0.0.1:'+site.server.address().port;
});
after(async()=>{if(site)await site.close();});

const owner=async(route,body)=>{const response=await fetch(base+'/local'+route,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});return {status:response.status,body:await response.json()};};
const address=()=>'reader-'+randomBytes(4).toString('hex')+'@mail.example';

// A browser on the site's page: it keeps the cookies it is given, and its calls carry the page's origin and CSRF value.
function browser(){
 const jar=new Map();let csrf='';
 const call=async(route,body,headers={})=>{
  const response=await fetch(base+'/api/account/'+route,{method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
   headers:{...(body?{'Content-Type':'application/json',Origin:base,'X-RSSD-CSRF':csrf}:{}),...(jar.size?{Cookie:[...jar].map(([name,value])=>name+'='+value).join('; ')}:{}),...headers}});
  for(const line of response.headers.getSetCookie()){const [pair]=line.split(';'),at=pair.indexOf('=');if(/Max-Age=0\b/.test(line))jar.delete(pair.slice(0,at));else jar.set(pair.slice(0,at),pair.slice(at+1));}
  return {status:response.status,body:await response.json(),cookies:response.headers.getSetCookie()};
 };
 return {jar,call,open:async()=>{const session=await call('session');csrf=session.body.csrf;return session;}};
}
// A client application's sign-in: the page's part, then the trade of the code for tokens.
async function signIn(page){
 const verifier=randomBytes(32).toString('base64url'),asked={clientId:CLIENT.id,redirectUri:'xsime://sign-in',codeChallenge:challengeOf(verifier),codeChallengeMethod:'S256',state:randomBytes(12).toString('base64url')};
 const check=await page.call('authorize/check',asked);assert.equal(check.status,201);assert.deepEqual(check.body.client,{id:'ime',name:'输入法'});assert.equal(check.body.signedIn,true);
 const agreed=await page.call('authorize',asked),callback=new URL(agreed.body.callback);
 assert.equal(callback.protocol+'//'+callback.host,'xsime://sign-in');assert.equal(callback.searchParams.get('state'),asked.state);
 let tokens;
 const post=async(route,body,token=tokens?.accessToken)=>{const response=await fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});return {status:response.status,body:await response.json()};};
 const get=async(route,token=tokens?.accessToken)=>{const response=await fetch(base+route,{headers:token?{Authorization:'Bearer '+token}:{}});return {status:response.status,body:await response.json(),headers:response.headers};};
 const traded=await post('/api/account/token',{grantType:'authorization_code',code:callback.searchParams.get('code'),codeVerifier:verifier,clientId:CLIENT.id,redirectUri:'xsime://sign-in',deviceName:'测试设备'},null);
 assert.equal(traded.status,201,JSON.stringify(traded.body));tokens=traded.body;
 // The stream of notices: each event as [name, data], read one at a time. `ping` is the heartbeat.
 const listen=async()=>{
  const gone=new AbortController(),response=await fetch(base+'/api/account/events',{headers:{Authorization:'Bearer '+tokens.accessToken},signal:gone.signal});
  if(!response.ok)return {status:response.status,body:await response.json()};
  const reader=response.body.getReader(),decoder=new TextDecoder(),waiting=[];let text='',ended=false;
  const pull=async()=>{
   for(;;){
    const cut=text.indexOf('\n\n');
    if(cut>=0){const block=text.slice(0,cut);text=text.slice(cut+2);return [/^event: (.*)$/m.exec(block)[1],JSON.parse(/^data: (.*)$/m.exec(block)[1])];}
    if(ended)return null;
    const {done,value}=await reader.read().catch(()=>({done:true}));
    if(done)ended=true;else text+=decoder.decode(value,{stream:true});
   }
  };
  // The next event that is not a heartbeat, or null once the Center has closed the stream.
  const next=async()=>{for(;;){const event=waiting.shift()||await pull();if(!event||event[0]!=='ping')return event;}};
  return {status:response.status,headers:response.headers,next,pull,close:()=>gone.abort()};
 };
 return {post,get,listen,tokens:()=>tokens,refresh:async()=>{const fresh=await post('/api/account/token',{grantType:'refresh_token',refreshToken:tokens.refreshToken,clientId:CLIENT.id},null);if(fresh.status===201)tokens=fresh.body;return fresh;}};
}
// A registered visitor with the page still open.
async function reader(email=address()){
 const page=browser();await page.open();
 const registered=await page.call('register',{email,password:PASSWORD});assert.equal(registered.status,201,JSON.stringify(registered.body));
 return {email,page};
}

test('it answers the routes the Center\'s controllers answer, and no others',()=>{
 const declared=[];
 for(const name of ['account','ai','relay','storage']){
  const source=fs.readFileSync(path.join(__dirname,'../../apps/backend/src/rssd/rssd.site-'+name+'.controller.ts'),'utf8');
  assert.match(source,new RegExp("@Controller\\('/rssd/public/v1/sites/:siteId/"+name+"'\\)"));
  for(const [,method,route] of source.matchAll(/@(Get|Post)\('([^']+)'\)/g))declared.push(method.toUpperCase()+' /api/'+name+route);
 }
 // A sign-in with an outside platform, and a platform's own callers, are not set up on this site.
 const here=declared.filter(route=>!route.includes(':platform')).sort();
 assert.deepEqual([...Object.keys(ROUTES),...STREAMED].sort(),here);
 // The addresses of ready-made clients lead to routes there are.
 for(const route of Object.values(ALIASES))assert(STREAMED.includes(route));
 assert.deepEqual(declared.filter(route=>route.includes(':platform')).sort(),['GET /api/account/oauth/:platform/callback','GET /api/account/oauth/:platform/start','POST /api/ai/platform/:platform/chat']);
});

test('a page signs its visitor in over plain HTTP, and a client trades the page\'s code for tokens',async()=>{
 const page=browser(),opened=await page.open();
 assert.equal(opened.status,200);assert.deepEqual({...opened.body,csrf:''},{csrf:'',signedIn:false,account:null,registration:true,emailCodes:false,providers:[],notice:true});
 // The cookies are the Center's, less what a browser would not keep from a plain HTTP address.
 assert.match(opened.cookies[0],/^rssd-visitor-local-site=[^;]+; Max-Age=31536000; Path=\/; HttpOnly; SameSite=Strict$/);
 const email=address(),registered=await page.call('register',{email,password:PASSWORD});
 assert.equal(registered.status,201);assert.equal(registered.body.account.email,email);
 assert.match(registered.cookies[0],/^rssd-account-local-site=[^;]+; Max-Age=\d+; Path=\/; HttpOnly; SameSite=Lax$/);
 assert.equal((await page.call('session')).body.signedIn,true);
 // A call that is not from the site's own page is refused, as on a site.
 const elsewhere=await page.call('sign-out',{},{Origin:'http://elsewhere.example'});
 assert.equal(elsewhere.status,403);assert.equal(elsewhere.body.error.code,'account_session_required');
 const unknown=await page.call('authorize/check',{clientId:'other',redirectUri:'xsime://sign-in',codeChallenge:challengeOf('v'.repeat(43)),codeChallengeMethod:'S256',state:'state-0123456789'});
 assert.equal(unknown.status,400);assert.equal(unknown.body.error.code,'account_client_unknown');

 const client=await signIn(page),tokens=client.tokens();
 assert.equal(tokens.tokenType,'Bearer');assert.match(tokens.accessToken,/^rssd_at_/);assert.match(tokens.refreshToken,/^rssd_rt_/);assert.equal(tokens.expiresIn,3600);
 assert.deepEqual(tokens.account,{email,identities:[],membership:null,improve:true});
 const me=await client.get('/api/account/me');assert.equal(me.status,200);assert.equal(me.headers.get('cache-control'),'no-store');assert.deepEqual(me.body,{account:{email,identities:[],membership:null,improve:true},client:{id:'ime'}});
 const none=await client.get('/api/account/me','rssd_at_'+'x'.repeat(43));assert.equal(none.status,401);assert.equal(none.body.error.code,'account_token_invalid');
 // Signing out on the page clears its cookie, and leaves the client signed in.
 const out=await page.call('sign-out',{});assert.equal(out.status,201);assert.match(out.cookies[0],/^rssd-account-local-site=; Max-Age=0; /);assert.equal(page.jar.has('rssd-account-local-site'),false);
 assert.equal((await client.get('/api/account/me')).status,200);

 // The page that stands in for the site's own.
 const html=await fetch(base+'/account/authorize/?client_id=ime');assert.equal(html.status,200);assert.match(html.headers.get('content-type'),/^text\/html/);assert.match(await html.text(),/本机联调站点/);
});

test('two devices of one account: their records, the relay, storage and the notices of each',async()=>{
 const {email,page}=await reader(),mac=await signIn(page),phone=await signIn(page),a=device(),b=device({platform:'ios',name:'手机'});
 const first=await mac.post('/api/account/device',{signedRecord:a.record(1)});assert.equal(first.status,201,JSON.stringify(first.body));assert.equal(first.body.device.deviceId,a.id);
 const stale=await mac.post('/api/account/device',{signedRecord:a.record(1,{name:'改了名'})});assert.equal(stale.status,409);assert.deepEqual([stale.body.error.code,stale.body.error.seq],['account_device_stale','1']);
 const heard=await phone.listen();assert.equal(heard.status,200);assert.match(heard.headers.get('content-type'),/^text\/event-stream/);assert.equal(heard.headers.get('x-accel-buffering'),'no');
 // A sign-in that has said nothing of its device has no envelopes to hear of.
 assert.deepEqual(await heard.next(),['ready',{relay:null,storage:{epoch:1,cursor:'0'},heartbeat:1}]);
 assert.equal((await phone.post('/api/account/device',{signedRecord:b.record(1)})).status,201);
 assert.equal((await heard.next())[0],'devices');
 const listed=await mac.get('/api/account/devices');assert.deepEqual(listed.body.devices.map(item=>[item.deviceId,item.platform,item.current]),[[a.id,'macos',true],[b.id,'ios',false]]);
 // Which account this is: every device of it is told the same.
 assert.match(listed.body.account,/^\S{16,}$/);assert.equal((await phone.get('/api/account/devices')).body.account,listed.body.account);

 // Passing text between them is for members. The owner's part is played over /local.
 const envelope={to:b.id,id:messageId(),ciphertext:bytes(300)};
 const early=await mac.post('/api/relay/send',envelope);assert.equal(early.status,403);assert.equal(early.body.error.code,'relay_membership_required');
 const nobody=await owner('/membership',{email:'nobody@mail.example',until:'2027-06-01T00:00:00Z'});assert.equal(nobody.status,404);assert.equal(nobody.body.error.code,'not_found');
 const granted=await owner('/membership',{email,until:new Date(site.now()+30*86400000).toISOString()});assert.equal(granted.status,200,JSON.stringify(granted.body));
 assert.deepEqual((await mac.get('/api/account/me')).body.account.membership.entitlements,['ai','relay','sync']);
 const sent=await mac.post('/api/relay/send',envelope);assert.equal(sent.status,201,JSON.stringify(sent.body));assert.equal(sent.body.stored,true);
 assert.deepEqual(await heard.next(),['relay',{waiting:true}]);
 const inbox=await phone.get('/api/relay/inbox?limit=10');assert.equal(inbox.status,200);assert.equal(inbox.body.envelopes.length,1);
 assert.deepEqual([inbox.body.envelopes[0].id,inbox.body.envelopes[0].from,inbox.body.envelopes[0].ciphertext],[envelope.id,a.id,envelope.ciphertext]);
 // An envelope the phone leaves where it is does not stand in the way of the next one.
 const second={to:b.id,id:messageId(),ciphertext:bytes(20)};await mac.post('/api/relay/send',second);assert.deepEqual(await heard.next(),['relay',{waiting:true}]);
 const behind=await phone.get('/api/relay/inbox?after='+inbox.body.envelopes[0].receipt);assert.deepEqual(behind.body.envelopes.map(item=>item.id),[second.id]);
 assert.deepEqual((await phone.post('/api/relay/ack',{receipts:[inbox.body.envelopes[0].receipt,behind.body.envelopes[0].receipt]})).body,{deleted:2});
 const wrong=await phone.get('/api/relay/inbox?limit=10&limit=20');assert.equal(wrong.status,400);assert.equal(wrong.body.error.code,'relay_invalid_request');

 // Storage: a write is told to the other device, which reads it by cursor.
 const wrote=await mac.post('/api/storage/write',{epoch:1,writes:[{collection:'settings',id:'main',base:0,ciphertext:bytes(64)}]});
 assert.equal(wrote.status,201,JSON.stringify(wrote.body));assert.deepEqual(wrote.body,{epoch:1,results:[{collection:'settings',id:'main',version:1}]});
 assert.deepEqual(await heard.next(),['storage',{epoch:1,cursor:'1'}]);
 const changes=await phone.get('/api/storage/changes?after=0');assert.equal(changes.body.changes.length,1);assert.equal(changes.body.cursor,'1');
 const clash=await phone.post('/api/storage/write',{epoch:1,writes:[{collection:'settings',id:'main',base:0,ciphertext:bytes(8)}]});
 assert.equal(clash.status,201);assert.deepEqual([clash.body.results[0].error,clash.body.results[0].current.version],['storage_conflict',1]);
 const moved=await phone.post('/api/storage/write',{epoch:2,writes:[{collection:'settings',id:'main',base:1,ciphertext:bytes(8)}]});
 assert.equal(moved.status,409);assert.deepEqual([moved.body.error.code,moved.body.error.epoch],['storage_epoch_changed',1]);
 const status=await phone.get('/api/storage/status');assert.deepEqual([status.body.objects,status.body.writable,status.body.deleteAt],[1,true,null]);

 // Removing a device ends its sign-in: its stream is told and closed, its tokens are dead.
 assert.equal((await mac.post('/api/account/devices/remove',{deviceId:b.id})).status,201);
 assert.deepEqual(await heard.next(),['end',{reason:'device_removed'}]);assert.equal(await heard.next(),null);
 assert.equal((await phone.get('/api/account/me')).status,401);
 const over=await phone.refresh();assert.equal(over.status,400);assert.deepEqual([over.body.error.code,over.body.error.reason],['account_grant_invalid','device_removed']);
 // Signed in again, the phone is refused its old key, and registers with a new one in the same sign-in.
 const back=await signIn(page),fresh=device({platform:'ios',name:'手机'}),gone=await back.post('/api/account/device',{signedRecord:b.record(2)});
 assert.equal(gone.status,409);assert.equal(gone.body.error.code,'account_device_removed');
 assert.equal((await back.post('/api/account/device',{signedRecord:fresh.record(1)})).status,201);
});

test('a client that lost the answer to a refresh asks again, until it has used the new tokens',async()=>{
 // One address registers three accounts an hour, and here every caller has the same one.
 await owner('/counts/clear',{});
 const {page}=await reader(),client=await signIn(page),held=client.tokens().refreshToken;
 const refresh=token=>client.post('/api/account/token',{grantType:'refresh_token',refreshToken:token,clientId:CLIENT.id},null);
 const lost=await refresh(held),again=await refresh(held);assert.deepEqual([lost.status,again.status],[201,201]);
 assert.equal((await client.get('/api/account/me',lost.body.accessToken)).status,401);
 assert.equal((await client.get('/api/account/me',again.body.accessToken)).status,200);
 // The new access token was used, so the old refresh token is used up. Shown at once it may be a late request, and
 // is only refused. Two minutes on it is a replay, and ends the sign-in.
 const late=await refresh(held);assert.deepEqual([late.status,late.body.error.code],[429,'account_rate_limited']);
 assert.equal((await client.get('/api/account/me',again.body.accessToken)).status,200);
 await owner('/clock',{advance:120});
 const replayed=await refresh(held);assert.equal(replayed.status,400);assert.deepEqual([replayed.body.error.code,'reason' in replayed.body.error],['account_grant_invalid',false]);
 assert.equal((await client.get('/api/account/me',again.body.accessToken)).status,401);
});

test('the owner\'s part: limits, the clock, counts, and an account that is shut',async()=>{
 const {email,page}=await reader(),mac=await signIn(page),phone=await signIn(page),a=device(),b=device({platform:'ios'});
 await mac.post('/api/account/device',{signedRecord:a.record(1)});await phone.post('/api/account/device',{signedRecord:b.record(1)});
 await owner('/membership',{email,until:new Date(site.now()+5*86400000).toISOString()});
 // A limit set low is reached with two envelopes, and the refusal names it.
 const set=await owner('/settings',{relay:{settings:{inboxEnvelopes:1}},ai:{settings:{memberFiveHours:1,disclosedFiling:'示例备案号'}}});
 assert.equal(set.status,200,JSON.stringify(set.body));assert.equal(set.body.relay.inboxEnvelopes,1);assert.equal(set.body.storage.maxObjects,5000);
 assert.equal((await mac.post('/api/relay/send',{to:b.id,id:messageId(),ciphertext:bytes(16)})).status,201);
 const full=await mac.post('/api/relay/send',{to:b.id,id:messageId(),ciphertext:bytes(16)});assert.equal(full.status,409,JSON.stringify(full.body));assert.equal(full.body.error.code,'relay_inbox_full');
 assert.equal((await owner('/settings',{relay:{settings:{inboxEnvelopes:0}}})).body.error.code,'invalid_request');

 // The AI session says what the owner wrote for the site to show, before anyone has signed in too, and a member's allowance of one in five hours is spent by one answer.
 assert.deepEqual((await (await fetch(base+'/api/ai/session')).json()).disclosure,{model:'通义千问大模型',filing:'示例备案号'});
 const session=await mac.get('/api/ai/session');assert.equal(session.status,200);assert.equal(session.body.signedIn,true);assert.equal(session.body.csrf,null);
 assert.deepEqual(session.body.disclosure,{model:'通义千问大模型',filing:'示例备案号'});assert.equal(session.body.remaining,1);
 const ask=(route,body)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+mac.tokens().accessToken},body:JSON.stringify(body)});
 const answered=await ask('/api/ai/chat',{messages:[{role:'user',content:'你好'}],stream:true});
 assert.equal(answered.status,200);assert.match(answered.headers.get('content-type'),/^text\/event-stream/);
 const said=(await answered.text()).split('\n').filter(line=>line.startsWith('data: {')).map(line=>JSON.parse(line.slice(6)).choices?.[0]?.delta?.content||'').join('');
 assert.equal(said,'这是本机联调的固定回答。你说的是：你好');
 const spent=await ask('/api/ai/messages',{model:'local',max_tokens:100,messages:[{role:'user',content:'再来'}]});
 assert.equal(spent.status,429);assert.equal((await spent.json()).error.type,'rate_limit_error');
 const refused=await ask('/api/ai/chat',{messages:[{role:'user',content:'再来'}]});assert.equal(refused.status,429);assert.equal((await refused.json()).error.code,'ai_five_hour_limit');
 // Counts are forgotten on request: the allowance is whole again, and a whole answer comes in the format asked for.
 assert.equal((await owner('/counts/clear',{})).status,200);
 const whole=await ask('/api/ai/messages',{model:'local',max_tokens:100,messages:[{role:'user',content:'再来'}]});
 assert.equal(whole.status,200);assert.equal((await whole.json()).content[0].text,'这是本机联调的固定回答。你说的是：再来');

 // The clock: an hour on, the access token is dead and a refresh gives a new pair. Eight days on, the envelope is gone.
 const heard=await phone.listen();assert.equal((await heard.next())[0],'ready');
 const later=await owner('/clock',{advance:3601});assert.equal(later.status,200);assert.equal(later.body.ahead,120+3601);
 assert.equal((await mac.get('/api/account/me')).status,401);
 assert.equal((await mac.refresh()).status,201);assert.equal((await mac.get('/api/account/me')).status,200);
 assert.equal((await owner('/clock',{advance:-1})).status,400);
 await owner('/clock',{advance:8*86400});
 assert.equal((await phone.refresh()).status,201);
 assert.deepEqual((await phone.get('/api/relay/inbox')).body,{envelopes:[],more:false});
 // The membership ran out on the way: the entitlements are gone, and what is stored says when it will be deleted.
 assert.equal((await mac.refresh()).status,201);assert.equal((await mac.get('/api/account/me')).body.account.membership,null);
 assert.equal((await mac.post('/api/storage/write',{epoch:1,writes:[{collection:'settings',id:'main',base:0,ciphertext:bytes(8)}]})).body.error.code,'storage_membership_required');

 // An account the owner shuts is signed out everywhere, at once.
 const again=await phone.listen();assert.equal((await again.next())[0],'ready');
 assert.equal((await owner('/status',{email,status:'disabled'})).status,200);
 assert.deepEqual(await again.next(),['end',{reason:'signed_out'}]);
 assert.equal((await phone.refresh()).body.error.code,'account_grant_invalid');
 assert.equal((await owner('/status',{email,status:'gone'})).body.error.code,'invalid_request');
 const told=await owner('');assert.equal(told.status,200);assert.equal(told.body.site,'local-site');assert.equal(told.body.services.relay.inboxEnvelopes,1);assert(told.body.routes.includes('POST /api/relay/send'));
});

test('the AI under the addresses of ready-made clients, a refused question, and what is on record of it all',async()=>{
 await owner('/counts/clear',{});
 const {email,page}=await reader(),mac=await signIn(page),now=new Date(site.now()).toISOString().slice(0,10);
 const ask=(route,body)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+mac.tokens().accessToken},body:JSON.stringify(body)});
 const say=(content,extra={})=>({model:'xsime-ai',max_tokens:100,messages:[{role:'user',content}],...extra});
 const chat=await ask('/api/ai/v1/chat/completions',say('一'));assert.equal(chat.status,200);assert.equal((await chat.json()).choices[0].message.content,'这是本机联调的固定回答。你说的是：一');
 const messages=await ask('/api/ai/v1/messages',say('二'));assert.equal(messages.status,200);const whole=await messages.json();assert.equal(whole.type,'message');assert.equal(whole.model,'xsime-ai');
 // Turned down before an answer, and stopped in the middle of one, in both formats.
 for(const [route,body,shape] of [['/api/ai/v1/chat/completions',say('#refuse-input'),answer=>answer.error.code],['/api/ai/v1/messages',say('#refuse-output'),answer=>answer.error.code]]){
  const answer=await ask(route,body);assert.equal(answer.status,400);assert.equal(shape(await answer.json()),'ai_content_refused');
 }
 const stopped=await (await ask('/api/ai/v1/chat/completions',say('#refuse-output',{stream:true}))).text();
 assert.match(stopped,/"content":"这是本机联调"/);assert.match(stopped,/^data: \{"error":\{"code":"ai_content_refused","message":"[^"]+"\}\}$/m);assert(!stopped.includes('inappropriate'));
 assert.match(await (await ask('/api/ai/v1/messages',say('#refuse-output',{stream:true}))).text(),/^event: error\ndata: \{.*"code":"ai_content_refused"/m);
 // Sent while the user types: answered, and no word of it kept.
 assert.equal((await ask('/api/ai/chat',say('三',{request_source:'typing'}))).status,200);
 // The accounts of the other tests are on record too, before these.
 let {body:kept}=await owner('/records');const mine=list=>list.map(item=>item.question).filter(question=>['一','二','三','四'].includes(question));
 assert.deepEqual([mine(kept.conversations),mine(kept.reviews)],[['二','一'],['二','一']]);
 assert.deepEqual(kept.refusals.map(item=>[item.stage,item.question,item.answer,item.account.email]),[['output','#refuse-output','这是本机联调的固定回答。',email],['output','#refuse-output','这是本机联调的固定回答。',email],['output','#refuse-output','',email],['input','#refuse-input','',email]]);
 assert.deepEqual(kept.calls.slice(0,7).map(item=>[item.outcome,item.source,Number.isInteger(item.port)]),[['answered','typing',true],...Array(4).fill(['refused',null,true]),['answered',null,true],['answered',null,true]]);
 assert.equal(kept.calls[0].at.slice(0,10),now);
 // Improving turned off by the client: what was kept for it goes, and the copies for review stay.
 const off=await mac.post('/api/account/improve',{agree:false,notice:'2'});assert.equal(off.status,201);assert.deepEqual(off.body,{improve:false});assert.equal((await mac.get('/api/account/me')).body.account.improve,false);
 await ask('/api/ai/chat',say('四'));({body:kept}=await owner('/records'));assert.deepEqual([mine(kept.conversations),mine(kept.reviews)],[[],['四','二','一']]);
 // A month on, the copies are gone. The rest stays for its 190 days.
 await owner('/clock',{advance:31*86400});({body:kept}=await owner('/records'));assert.deepEqual(kept.reviews,[]);assert.equal(kept.refusals.length,4);
 // As at a site that keeps none of this.
 assert.equal((await owner('/settings',{compliance:false})).body.compliance,false);assert.equal((await mac.refresh()).status,201);
 const plain=await ask('/api/ai/chat',say('#refuse-input'));assert.equal(plain.status,400);assert.equal((await plain.json()).error.code,'ai_request_rejected');
 assert.equal((await owner('/records')).body.refusals.length,4);assert.equal((await owner('/settings',{compliance:true})).body.compliance,true);
});

test('what a membership is here: the owner gives a trial or opens the services to all, and nothing is sold',async()=>{
 const {page}=await reader(),mac=await signIn(page),phone=await signIn(page),a=device({platform:'macos'}),b=device({platform:'ios'});
 assert.equal((await mac.post('/api/account/device',{signedRecord:a.record(1)})).status,201);assert.equal((await phone.post('/api/account/device',{signedRecord:b.record(1)})).status,201);
 const send=()=>mac.post('/api/relay/send',{to:b.id,id:messageId(),ciphertext:bytes(32)}),offer=async()=>(await mac.get('/api/account/membership/plans')).body;
 // As a site starts: sending is a member's, there is no trial, and nothing to buy.
 assert.deepEqual(await offer(),{gated:true,trialDays:0,trialAvailable:false,purchase:false,currency:null,plans:[]});
 assert.equal((await send()).body.error.code,'relay_membership_required');
 const checkout=await mac.post('/api/account/membership/checkout',{plan:'month'});assert.equal(checkout.status,403);assert.equal(checkout.body.error.code,'membership_purchase_unavailable');
 // No payment platform knows this site: its webhook finds nobody, whatever is sent.
 const hook=await fetch(base+'/api/account/membership/waffo/webhook',{method:'POST',headers:{'Content-Type':'application/json','X-Waffo-Signature':'t=1765684800000,v1=AAAAAAAAAAAAAAAAAAAAAA=='},body:'{"eventType":"order.completed"}'});
 assert.equal(hook.status,404);assert.equal((await hook.json()).error.code,'not_found');
 // The owner gives a trial: the first sending starts it, and the account is told it is a member by its trial.
 const set=await owner('/settings',{membership:{trialDays:14}});assert.equal(set.status,200,JSON.stringify(set.body));assert.deepEqual([set.body.membership.gate,set.body.membership.trialDays],[true,14]);
 assert.equal((await offer()).trialAvailable,true);assert.equal((await mac.get('/api/account/me')).body.account.membership,null);
 assert.equal((await send()).status,201);
 const held=(await mac.get('/api/account/me')).body.account.membership;
 assert.deepEqual([held.trial,held.sources.map(item=>item.source),held.entitlements],[true,['trial'],['ai','relay','sync']]);
 // This site's clock runs on: fourteen days from the sending, give or take the moment in between.
 assert(Math.abs(Date.parse(held.until)-(site.now()+14*86400000))<5000);assert.equal(held.sources[0].until,held.until);
 assert.equal((await offer()).trialAvailable,false);
 // Another account, on a site that asks no membership: it sends, and is no member.
 assert.equal((await owner('/settings',{membership:{gate:false,trialDays:0}})).body.membership.gate,false);
 const other=await reader(),tablet=await signIn(other.page),watch=await signIn(other.page),c=device({platform:'android'}),d=device({platform:'windows'});
 await tablet.post('/api/account/device',{signedRecord:c.record(1)});await watch.post('/api/account/device',{signedRecord:d.record(1)});
 assert.equal((await tablet.post('/api/relay/send',{to:d.id,id:messageId(),ciphertext:bytes(32)})).status,201);
 assert.equal((await tablet.post('/api/storage/write',{epoch:1,writes:[{collection:'settings',id:'main',base:0,ciphertext:bytes(8)}]})).status,201);
 assert.equal((await tablet.get('/api/account/me')).body.account.membership,null);
 // As it was, for the tests that follow.
 const back=await owner('/settings',{membership:{gate:true}});assert.deepEqual([back.body.membership.gate,back.body.membership.trialDays],[true,0]);
 assert.equal((await tablet.post('/api/relay/send',{to:d.id,id:messageId(),ciphertext:bytes(32)})).body.error.code,'relay_membership_required');
});

test('what a site refuses before the Center is asked, and the options of the command',async()=>{
 const missing=await fetch(base+'/api/account/nothing');assert.equal(missing.status,404);assert.equal((await missing.json()).error.code,'not_found');
 // A client that joins a base address ending in "/" with a route asks for "//…", and one may send no path at all. Neither ends the process.
 const asked=target=>new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port:site.server.address().port,path:target},response=>{response.resume();response.on('end',()=>resolve(response.statusCode));}).on('error',reject));
 assert.equal(await asked('//'),404);assert.equal(await asked('//api/account/session'),404);assert.equal(await asked('*%'),400);
 const broken=await fetch(base+'/api/account/token',{method:'POST',headers:{'Content-Type':'application/json'},body:'{'});assert.equal(broken.status,400);
 const large=await fetch(base+'/api/storage/write',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pad:'x'.repeat(4*1024*1024)})}).catch(()=>({status:413}));assert.equal(large.status,413);
 // A caller cannot name the site's credential or its own address: the site's proxy writes both.
 const forged=await fetch(base+'/api/account/session',{headers:{'X-RSSD-Site-Token':'rssd_site_wrong','X-RSSD-Client-IP':'not an address'}});assert.equal(forged.status,200);
 assert.deepEqual(options(['--port','9000','--client','ime=xsime://sign-in,xsime://again','--client','other=app://back']),
  {port:9000,clients:[{id:'ime',name:'ime',redirectUris:['xsime://sign-in','xsime://again']},{id:'other',name:'other',redirectUris:['app://back']}]});
 assert.deepEqual(options([]),{port:8792,clients:[]});
 for(const bad of [['--port','x'],['--client','ime'],['--client'],['--data','x']])assert.throws(()=>options(bad));
});
