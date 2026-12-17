'use strict';
// The AI relay for sites. A site's pages (or a signed-in client) call the
// site's own /api/ai routes; the site's reverse proxy forwards them here with
// the site credential. The Center decides who is asking and how often, then
// relays an OpenAI-compatible chat request to one upstream and streams the
// answer back. It stores counts, never prompts, answers or keys.
const p=require('./protocol.cjs'),{admin}=require('./store.cjs');

const MINUTE=60000,DAY=86400000;
const DEFAULTS={dailySignedIn:30,dailyAnonymous:3,dailyAnonymousPerAddress:30,perMinute:10,maxOutputTokens:8192,maxBodyBytes:1048576,maxConcurrent:10,ownKey:false};
const LIMITS={dailySignedIn:100000,dailyAnonymous:100000,dailyAnonymousPerAddress:100000,perMinute:600,maxOutputTokens:1000000,maxBodyBytes:4194304,maxConcurrent:1000};
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
const fail=(message,status,code)=>p.fail(message,status,code);

function endpoint(value,{https=false}={}){
 let url;try{url=new URL(value);}catch{fail('Invalid model endpoint',400,'invalid_request');}
 if(!['http:','https:'].includes(url.protocol)||https&&url.protocol!=='https:'||url.username||url.password||url.search||url.hash)fail('Invalid model endpoint',400,'invalid_request');
 return url.origin+url.pathname.replace(/\/+$/,'');
}
function modelName(value){if(typeof value!=='string'||!value.trim()||value.length>200||/[\x00-\x1f\x7f]/.test(value))fail('Invalid model name',400,'invalid_request');return value;}
function settings(input,previous={}){
 p.object(input,'AI settings');
 const known=['models','defaultModel','visionModel',...Object.keys(DEFAULTS)];
 if(Object.keys(input).some(key=>!known.includes(key)))fail('Unknown AI setting',400,'invalid_request');
 const value={...DEFAULTS,visionModel:null,...previous,...input};
 if(!Array.isArray(value.models)||!value.models.length||value.models.length>50||new Set(value.models).size!==value.models.length)fail('List the models this site may use',400,'invalid_request');
 value.models.forEach(modelName);
 if(!value.models.includes(value.defaultModel))fail('The default model must be one of the site\'s models',400,'invalid_request');
 if(value.visionModel!==null&&!value.models.includes(value.visionModel))fail('The picture model must be one of the site\'s models',400,'invalid_request');
 for(const key of Object.keys(LIMITS))p.integer(value[key],key,key.startsWith('daily')?0:1,LIMITS[key]);
 if(typeof value.ownKey!=='boolean')fail('ownKey must be true or false',400,'invalid_request');
 return Object.fromEntries(known.map(key=>[key,value[key]]));
}

// A request carries a picture when any message has an image part.
const pictured=messages=>messages.some(message=>Array.isArray(message?.content)&&message.content.some(part=>['image_url','input_image','image'].includes(part?.type)));
// A paid request uses one of the site's models. With a picture model set, a
// request with a picture always gets it and a request without one never does.
function choose(body,config){
 const asked=config.models.includes(body.model)?body.model:config.defaultModel,picture=config.visionModel;
 if(!picture)return asked;
 return pictured(body.messages)?picture:asked===picture?config.defaultModel:asked;
}

// Validate a chat request and decide what is sent upstream.
function prepare(body,config,ownKeyEndpoints){
 if(!body||typeof body!=='object'||Array.isArray(body)||!Array.isArray(body.messages)||!body.messages.length||body.messages.length>400)fail('请求格式不正确',400,'ai_invalid_request');
 if(body.stream!==undefined&&typeof body.stream!=='boolean')fail('请求格式不正确',400,'ai_invalid_request');
 if(Buffer.byteLength(JSON.stringify(body))>config.maxBodyBytes)fail('请求内容过长',413,'ai_request_too_large');
 // One answer per request; the caller's own label for its user is not passed on.
 const {api_key:key,base_url:base,user,n,...payload}=body;
 let own=null;
 if(key!==undefined||base!==undefined){
  if(!config.ownKey)fail('本站未开放自带密钥',403,'ai_own_key_disabled');
  if(typeof key!=='string'||!/^[\x21-\x7e]{1,256}$/.test(key)||typeof base!=='string')fail('自带密钥格式不正确',400,'ai_invalid_own_key');
  let baseUrl;try{baseUrl=endpoint(base,{https:true});}catch{fail('不支持这个模型服务地址',403,'ai_own_key_endpoint');}
  if(!ownKeyEndpoints.includes(baseUrl))fail('不支持这个模型服务地址',403,'ai_own_key_endpoint');
  if(typeof payload.model!=='string'||!payload.model.trim()||payload.model.length>200)fail('请指定模型',400,'ai_invalid_request');
  own={key,baseUrl};
 }else{
  payload.model=choose(payload,config);
  for(const name of ['max_tokens','max_completion_tokens'])if(payload[name]!==undefined){
   if(!Number.isSafeInteger(payload[name])||payload[name]<1)fail('请求格式不正确',400,'ai_invalid_request');
   payload[name]=Math.min(payload[name],config.maxOutputTokens);
  }
 }
 // Ask for the usage block, so a streamed answer can be counted when the upstream sends one.
 if(payload.stream)payload.stream_options={...(payload.stream_options&&typeof payload.stream_options==='object'&&!Array.isArray(payload.stream_options)?payload.stream_options:{}),include_usage:true};
 else delete payload.stream_options;
 return {payload,own};
}

// Reads the usage block out of an answer as it passes, without holding the answer.
class UsageReader{
 constructor(stream){this.stream=stream;this.text='';this.usage=null;this.decoder=new TextDecoder();}
 push(chunk){
  this.text+=this.decoder.decode(chunk,{stream:true});
  if(this.stream){
   const lines=this.text.split('\n');this.text=lines.pop();
   for(const line of lines)if(line.startsWith('data:')&&line.includes('"usage"'))this.read(line.slice(5));
   if(this.text.length>1048576)this.text='';
  }else if(this.text.length>8388608)this.text='';
 }
 read(text){
  let value;try{value=JSON.parse(text);}catch{return;}
  const usage=value?.usage,input=usage?.prompt_tokens,output=usage?.completion_tokens;
  if(Number.isSafeInteger(input)&&Number.isSafeInteger(output)&&input>=0&&output>=0)this.usage={input,output};
 }
 end(){if(this.stream){if(this.text.startsWith('data:'))this.read(this.text.slice(5));}else this.read(this.text);return this.usage;}
}

// Puts the caller's own model name where an answer names the site's model, so a site's
// visitors and clients never learn which model the site uses. Lines without a model pass
// through byte for byte; a streamed answer is held back only until its line is complete.
class ModelNameMask{
 constructor(stream,name){this.stream=stream;this.name=name;this.decoder=new TextDecoder();this.encoder=new TextEncoder();this.text='';this.whole=[];this.size=0;}
 rename(json){
  let value;try{value=JSON.parse(json);}catch{return null;}
  if(!value||typeof value!=='object'||Array.isArray(value)||!Object.hasOwn(value,'model'))return null;
  value.model=this.name;return JSON.stringify(value);
 }
 line(line){
  if(!line.startsWith('data:'))return line;
  const named=line.includes('"model"')&&this.rename(line.slice(5).trim());
  return named?'data: '+named:line;
 }
 push(chunk){
  if(!this.stream){
   // A whole answer is renamed once it is complete; one too large to hold is not passed on.
   this.size+=chunk.byteLength;if(this.size<=8388608)this.whole.push(chunk);return null;
  }
  this.text+=this.decoder.decode(chunk,{stream:true});
  const end=this.text.lastIndexOf('\n');if(end<0)return null;
  const ready=this.text.slice(0,end+1);this.text=this.text.slice(end+1);
  return this.encoder.encode(ready.split('\n').map(line=>this.line(line)).join('\n'));
 }
 end(){
  if(this.stream){const rest=this.text+this.decoder.decode();this.text='';return rest?this.encoder.encode(this.line(rest)):null;}
  if(this.size>8388608)return null;
  const text=Buffer.concat(this.whole.map(part=>Buffer.from(part))).toString('utf8');
  return this.encoder.encode(this.rename(text)??text);
 }
}
// The name an answer reports: the one the caller asked for, or a neutral one.
const reportedModel=asked=>typeof asked==='string'&&asked.trim()&&asked.length<=200&&!/[\x00-\x1f\x7f]/.test(asked)?asked:'default';

class SiteAi{
 // identify(context,headers,cookies) names a signed-in caller as {id, client}; the account service provides it.
 constructor(store,services,{fetchImpl=fetch,identify=async()=>null,maxStreams=Number(process.env.RSSD_AI_MAX_STREAMS)||40,firstByteMs=60000,idleMs=60000,totalMs=600000}={}){
  this.store=store;this.db=store.db;this.services=services;this.fetch=fetchImpl;this.identify=identify;
  this.maxStreams=maxStreams;this.firstByteMs=firstByteMs;this.idleMs=idleMs;this.totalMs=totalMs;this.active=0;this.bySite=new Map();
 }

 // Owner settings.
 async saveUpstream(ctx,input){
  admin(ctx);p.object(input,'AI upstream');
  const baseUrl=endpoint(input.baseUrl),ownKeyEndpoints=input.ownKeyEndpoints??[];
  if(!Array.isArray(ownKeyEndpoints)||ownKeyEndpoints.length>20)fail('Invalid own-key endpoints',400,'invalid_request');
  const endpoints=[...new Set(ownKeyEndpoints.map(value=>endpoint(value,{https:true})))];
  await x(this.db,`INSERT INTO rssd_ai_upstreams ("orgId","baseUrl","ownKeyEndpoints") VALUES ($1,$2,$3::jsonb)
   ON CONFLICT ("orgId") DO UPDATE SET "baseUrl"=EXCLUDED."baseUrl","ownKeyEndpoints"=EXCLUDED."ownKeyEndpoints","updatedAt"=CURRENT_TIMESTAMP`,ctx.orgId,baseUrl,JSON.stringify(endpoints));
  return {baseUrl,ownKeyEndpoints:endpoints};
 }
 async save(ctx,siteId,input){
  admin(ctx);p.object(input,'AI service');
  const previous=await this.services.row(ctx,siteId,'ai'),{sealedToken:stored,...old}=previous?.config||{};
  const config=settings(input.settings??{},old);
  let sealedToken=stored;
  if(input.upstreamToken!==undefined){
   if(typeof input.upstreamToken!=='string'||!/^[\x21-\x7e]{8,512}$/.test(input.upstreamToken))fail('Invalid upstream token',400,'invalid_request');
   sealedToken=this.services.cipher.seal(input.upstreamToken,'site-ai:'+ctx.orgId+':'+siteId);
  }
  const enabled=input.enabled??previous?.enabled??false;
  if(enabled&&!sealedToken)fail('Give the site its upstream token before switching the service on',409,'ai_upstream_token_required');
  if(enabled&&!await one(this.db,'SELECT 1 FROM rssd_ai_upstreams WHERE "orgId"=$1',ctx.orgId))fail('Set the AI upstream first',409,'ai_upstream_required');
  const saved=await this.services.save(ctx,siteId,'ai',{workspaceId:input.workspaceId??previous?.workspaceId,enabled,config:{...config,...(sealedToken?{sealedToken}:{})}});
  return {...saved,settings:config,hasUpstreamToken:Boolean(sealedToken)};
 }
 async overview(ctx){
  admin(ctx);
  const {sites,services}=await this.services.list(ctx),upstream=await one(this.db,'SELECT "baseUrl","ownKeyEndpoints" FROM rssd_ai_upstreams WHERE "orgId"=$1',ctx.orgId);
  return {upstream,sites:sites.map(site=>{
   const row=services.find(item=>item.siteId===site.siteId&&item.service==='ai');
   if(!row)return {...site,ai:null};
   const {sealedToken,...config}=row.config;
   return {...site,ai:{workspaceId:row.workspaceId,enabled:row.enabled,settings:config,hasUpstreamToken:Boolean(sealedToken)}};
  })};
 }
 async usage(ctx,siteId,{days=30}={}){
  admin(ctx);const span=p.integer(Number(days),'days',1,366);
  if(!await this.services.row(ctx,siteId,'ai'))fail('AI service not found',404,'not_found');
  const rows=await q(this.db,`SELECT day,model,"signedIn","ownKey",sum(requests)::integer AS requests,count(*)::integer AS callers,sum("inputTokens")::bigint AS "inputTokens",sum("outputTokens")::bigint AS "outputTokens"
   FROM rssd_ai_usage WHERE "siteId"=$1 AND day>=$2 GROUP BY day,model,"signedIn","ownKey" ORDER BY day DESC,model`,siteId,new Date(this.services.now()-span*DAY).toISOString().slice(0,10));
  return {siteId,days:span,usage:rows.map(row=>({...row,inputTokens:Number(row.inputTokens),outputTokens:Number(row.outputTokens)}))};
 }

 // Who is asking, and against which daily allowance.
 async caller(c,headers,cookies){
  const account=await this.identify(c,headers,cookies),visitor=this.services.visitor(c,cookies);
  if(account)return {account,visitor,subject:'account:'+account.id,limit:c.config.dailySignedIn};
  return {account:null,visitor,subject:visitor?'visitor:'+visitor:null,limit:c.config.dailyAnonymous};
 }
 async session(siteId,headers,cookies){
  const c=await this.services.authorized(siteId,'ai',headers);let who=await this.caller(c,headers,cookies),cookie;
  // A client with its user's token is not a browser: it gets no visitor cookie and needs no CSRF value.
  if(!who.visitor&&!who.account?.client){
   await this.services.take(c,'identity:'+c.clientIp,30,MINUTE,{message:'请求过于频繁，请稍后重试',code:'ai_rate_limited'});
   const issued=this.services.issueVisitor(c);cookie=issued.cookie;
   who={...who,visitor:issued.visitor,subject:who.subject||'visitor:'+issued.visitor};
  }
  const used=await this.services.count(c,'ai:day:'+c.day+':'+who.subject);
  // Which models the site uses is the owner's business: callers are not told, and a request
  // that names none of them gets the site's default.
  return {cookie,body:{csrf:who.visitor?this.services.csrf(c,who.visitor):null,signedIn:Boolean(who.account),day:c.day,limit:who.limit,remaining:Math.max(0,who.limit-used),
   ownKey:c.config.ownKey}};
 }

 // Relays one chat request. Returns {status, contentType, stream}: the caller writes the stream out and
 // aborts `signal` when the visitor goes away.
 async chat(siteId,headers,cookies,body,{signal}={}){
  const c=await this.services.authorized(siteId,'ai',headers),who=await this.caller(c,headers,cookies);
  // A client presenting its own user token is not a browser page; everything else must come from the site's pages.
  if(!who.account?.client&&!this.services.sameSite(c,headers,who.visitor))fail('请刷新页面后重试',403,'ai_session_required');
  const upstream=await one(this.db,'SELECT "baseUrl","ownKeyEndpoints" FROM rssd_ai_upstreams WHERE "orgId"=$1',c.orgId);
  if(!upstream||!c.config.sealedToken)fail('Service unavailable',403,'service_unavailable');
  const {payload,own}=prepare(body,c.config,upstream.ownKeyEndpoints);
  const mask=own?null:new ModelNameMask(payload.stream===true,reportedModel(body?.model));
  await this.services.take(c,'ai:minute:'+who.subject,c.config.perMinute,MINUTE,{message:'说得太快了，请稍后再问',code:'ai_rate_limited'});
  // What this request used of the daily allowances; given back if no answer comes.
  const taken=[],daily={message:'今天的次数已用完，请明天再来',code:'ai_daily_limit'};
  const take=async(key,max)=>{await this.services.take(c,key,max,2*DAY,daily);taken.push(key);};
  const release=()=>Promise.all(taken.splice(0).map(key=>this.services.giveBack(c,key)));
  if(!own){
   if(who.limit<=0)fail(who.account?'今天的次数已用完，请明天再来':'请登录后使用',who.account?429:403,who.account?'ai_daily_limit':'ai_sign_in_required');
   try{
    // Clearing cookies gives a new visitor, so anonymous use is also counted by address.
    if(!who.account)await take('ai:address:'+c.day+':'+c.clientIp,c.config.dailyAnonymousPerAddress);
    await take('ai:day:'+c.day+':'+who.subject,who.limit);
   }catch(error){await release();throw error;}
  }
  const site=this.bySite.get(siteId)||0;
  if(this.active>=this.maxStreams||site>=c.config.maxConcurrent){await release();fail('现在使用的人较多，请稍后再试',503,'ai_busy');}
  this.active++;this.bySite.set(siteId,site+1);
  let open=true;const leave=()=>{if(!open)return;open=false;this.active--;const left=this.bySite.get(siteId)-1;if(left>0)this.bySite.set(siteId,left);else this.bySite.delete(siteId);};

  const controller=new AbortController(),stop=()=>controller.abort();
  if(signal){if(signal.aborted)stop();else signal.addEventListener('abort',stop,{once:true});}
  const key=own?own.key:this.services.cipher.open(c.config.sealedToken,'site-ai:'+c.orgId+':'+siteId);
  const first=setTimeout(stop,this.firstByteMs);
  let response;
  try{
   response=await this.fetch((own?own.baseUrl:upstream.baseUrl)+'/chat/completions',{method:'POST',redirect:'error',signal:controller.signal,
    headers:{authorization:'Bearer '+key,'content-type':'application/json',accept:payload.stream?'text/event-stream':'application/json'},body:JSON.stringify(payload)});
  }catch{clearTimeout(first);leave();await release();fail('模型服务暂时连不上，请稍后再试',502,'ai_upstream_unreachable');}
  clearTimeout(first);
  if(!response.ok){
   const detail=await refusal(response);leave();await release();
   const quota=/quota|insufficient|balance|额度|余额/i.test(detail.code+' '+detail.message);
   if(own)fail(detail.message||'模型服务拒绝了这次请求',[400,401,403,404,429].includes(response.status)?response.status:502,response.status===401?'ai_own_key_rejected':'ai_upstream_error');
   // The site's upstream token carries the site's budget; the upstream refuses once it is spent.
   if(response.status===402||response.status===429||quota)fail('本站的额度已用尽，请稍后再来',429,'ai_site_budget');
   // The upstream's own words may name its model; a site's caller gets the plain reason only.
   if([400,404,413,422].includes(response.status))fail(response.status===413||/context_length|too long|maximum context/i.test(detail.code+' '+detail.message)?'内容太长，请缩短后再试':'模型服务拒绝了这次请求',400,'ai_request_rejected');
   fail('模型服务暂时不可用，请稍后再试',502,response.status===401||response.status===403?'ai_upstream_rejected':'ai_upstream_error');
  }
  const reader=new UsageReader(payload.stream===true),self=this,deadline=this.services.now()+this.totalMs;
  const finish=async()=>{
   leave();if(signal)signal.removeEventListener('abort',stop);
   const usage=reader.end();
   // A failed count must not fail an answer that was already delivered.
   try{
    await x(self.db,`INSERT INTO rssd_ai_usage ("siteId",day,subject,"signedIn",model,"ownKey",requests,"inputTokens","outputTokens") VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8)
     ON CONFLICT ("siteId",day,subject,model,"ownKey") DO UPDATE SET requests=rssd_ai_usage.requests+1,"inputTokens"=rssd_ai_usage."inputTokens"+EXCLUDED."inputTokens","outputTokens"=rssd_ai_usage."outputTokens"+EXCLUDED."outputTokens"`,
     siteId,c.day,c.hash('usage:'+who.subject),Boolean(who.account),payload.model,Boolean(own),usage?.input||0,usage?.output||0);
   }catch(error){console.error('RSSD site AI usage was not recorded:',error?.message);}
  };
  async function* stream(){
   const body=response.body.getReader();
   try{
    for(;;){
     let timer;
     const idle=new Promise(resolve=>{timer=setTimeout(()=>resolve({idle:true}),self.idleMs);});
     const part=await Promise.race([body.read(),idle]).finally(()=>clearTimeout(timer));
     if(part.idle||part.done||self.services.now()>deadline)break;
     reader.push(part.value);
     if(!mask){yield part.value;continue;}
     const out=mask.push(part.value);if(out?.byteLength)yield out;
    }
    const rest=mask?.end();if(rest?.byteLength)yield rest;
   }finally{stop();await body.cancel().catch(()=>{});await finish();}
  }
  return {status:200,contentType:response.headers.get('content-type')||(payload.stream?'text/event-stream':'application/json'),stream:stream()};
 }
}
// What an upstream said when it refused, cut short and never passed on whole.
async function refusal(response){
 let text='';try{text=(await response.text()).slice(0,65536);}catch{}
 let value;try{value=JSON.parse(text);}catch{value=null;}
 const error=value&&typeof value.error==='object'&&value.error?value.error:value||{};
 const message=typeof error.message==='string'?error.message.slice(0,300):'',code=typeof error.code==='string'?error.code:typeof error.type==='string'?error.type:'';
 return {message,code};
}
module.exports={SiteAi,settings,prepare,UsageReader,ModelNameMask,reportedModel,DEFAULTS};
