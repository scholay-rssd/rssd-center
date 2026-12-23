'use strict';
// Minicod (www.minicod.com): journal and paper data for writers. The Center
// keeps the API key and asks Minicod for its devices and the owner, so the key
// stays on the server and a device needs only its Center credential. Only the
// read operations in OPERATIONS are forwarded, and the Center stores nothing
// Minicod answers. One key may make 3 calls a second and 60 a minute; the Center
// keeps to that for all its callers together. See MINICOD.md.
const fs=require('node:fs/promises'),path=require('node:path'),p=require('./protocol.cjs');

const OPERATIONS=Object.freeze([
 'jnl/journals/search','jnl/journals/batch','jnl/journals/get','jnl/journals/autocomplete','jnl/journals/comments',
 'jnl/journals/timeline','jnl/journals/compare',
 'olx/works/search','olx/works/get','olx/works/doi',
 'stc/papers/search','stc/papers/search/match','stc/papers/get','stc/papers/doi',
 'pmd/papers/search','pmd/papers/get','pmd/papers/doi','pmd/papers/fulltext',
]);
const DEFAULT_ENDPOINT='https://www.minicod.com/';
const PARAMS_LIMIT=8192,BODY_LIMIT=4<<20,TIMEOUT_MS=25000;
const PER_SECOND=3,PER_MINUTE=60,PER_CALLER_MINUTE=40,SECOND_MS=1100,MINUTE_MS=60000,WAIT_LIMIT_MS=5000;

// The configuration file is private: it holds the key.
// Shape: {orgId, apiKey, endpoint?}
async function configuration(file=process.env.RSSD_MINICOD_CONFIG){
 if(!file)return null;
 if(typeof file!=='string'||!path.isAbsolute(file))throw Error('Minicod configuration must be an absolute path');
 const info=await fs.stat(file);
 if(!info.isFile()||info.size>4096||process.platform!=='win32'&&(info.mode&0o077))throw Error('Minicod configuration must be a private file');
 const config=JSON.parse(await fs.readFile(file,'utf8'));
 p.id(config.orgId,'orgId');
 if(typeof config.apiKey!=='string'||!/^[\x21-\x7e]{16,512}$/.test(config.apiKey))throw Error('Minicod configuration needs an apiKey');
 const url=new URL(config.endpoint??DEFAULT_ENDPOINT);
 const local=url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname);
 if(url.protocol!=='https:'&&!local||url.username||url.password||url.search||url.hash)throw Error('Minicod endpoint must be a plain https address');
 return {orgId:config.orgId,apiKey:config.apiKey,endpoint:url.origin+url.pathname.replace(/\/*$/,'/')};
}

const FAULTS=new Set(['minicod_unavailable','minicod_quota']),ANSWERED=new Set(['minicod_plan','minicod_invalid','minicod_not_found','minicod_gone']);
const short=(value,max)=>typeof value==='string'?value.replace(/\s+/g,' ').trim().slice(0,max):'';
const caller=ctx=>ctx.workerId||ctx.userId||'owner';
function allowed(ctx){if(!ctx?.orgId||!ctx.admin&&!ctx.workerId)p.fail('Minicod 查询需要设备或管理员身份',403,'forbidden');}

class RssdMinicod{
 // `log` (a ConnectorLog, see connectors.cjs) is told how each call to Minicod went.
 constructor({configFile,fetchImpl,now=Date.now,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),log=null}={}){
  this.configFile=configFile;this.fetchImpl=fetchImpl;this.now=now;this.sleep=sleep;this.calls=[];this.log=log;
 }
 async read(ctx){
  let config;
  try{config=await configuration(this.configFile===undefined?process.env.RSSD_MINICOD_CONFIG:this.configFile);}
  catch{p.fail('中心的 Minicod 配置有误，请联系管理员',503,'minicod_unavailable');}
  return config&&config.orgId===ctx.orgId?config:null;
 }
 // Whether this Center can answer Minicod queries, and which ones.
 async status(ctx){
  allowed(ctx);
  const config=await this.read(ctx).catch(()=>null);
  return {configured:Boolean(config),operations:OPERATIONS};
 }
 // A slot under Minicod's limits, shared by every caller of this Center. A
 // burst waits for the next second; a full minute is refused.
 async slot(ctx){
  for(const started=this.now();;){
   const now=this.now();
   this.calls=this.calls.filter(call=>now-call.at<MINUTE_MS);
   if(this.calls.length>=PER_MINUTE)p.fail('Minicod 查询已到每分钟上限，请一分钟后再试',429,'minicod_busy');
   if(this.calls.filter(call=>call.caller===caller(ctx)).length>=PER_CALLER_MINUTE)p.fail('本设备的 Minicod 查询过于频繁，请一分钟后再试',429,'minicod_busy');
   const recent=this.calls.filter(call=>now-call.at<SECOND_MS);
   if(recent.length<PER_SECOND){this.calls.push({at:now,caller:caller(ctx)});return;}
   const wait=recent[0].at+SECOND_MS-now;
   if(now+wait-started>WAIT_LIMIT_MS)p.fail('Minicod 查询正忙，请稍后再试',429,'minicod_busy');
   await this.sleep(Math.max(wait,10));
  }
 }
 // One read. The answer is Minicod's `data`, unchanged; Minicod's own error
 // messages pass through only for requests it refused as written.
 async call(ctx,input){
  allowed(ctx);
  p.object(input,'Minicod request');
  const operation=input.operation;
  if(typeof operation!=='string'||!OPERATIONS.includes(operation))p.fail('不支持的 Minicod 查询：'+short(String(operation),80),400,'minicod_operation');
  const params=input.params===undefined?{}:p.object(input.params,'params');
  const body=JSON.stringify(params);
  if(body.length>PARAMS_LIMIT)p.fail('Minicod 查询参数过长',400,'invalid_request');
  const config=await this.read(ctx);
  if(!config)p.fail('中心还没有配置 Minicod',503,'minicod_unavailable');
  await this.slot(ctx);
  // For the connector list: Minicod failed when it could not be reached or read, or refused the Center's key or
  // quota. A query it answered, even with "not found" or "invalid", shows the connector working.
  try{const answer=await this.ask(config,operation,body);void this.log?.success(ctx.orgId,'minicod');return answer;}
  catch(error){
   if(FAULTS.has(error?.code))void this.log?.failure(ctx.orgId,'minicod',error.message);
   else if(ANSWERED.has(error?.code))void this.log?.success(ctx.orgId,'minicod');
   throw error;
  }
 }
 async ask(config,operation,body){
  let response,text;
  try{
   response=await (this.fetchImpl||fetch)(new URL('v1/'+operation,config.endpoint),{method:'POST',redirect:'error',signal:AbortSignal.timeout(TIMEOUT_MS),
    headers:{authorization:'Bearer '+config.apiKey,'content-type':'application/json',accept:'application/json'},body});
   text=await response.text();
  }catch(error){p.fail(error?.name==='TimeoutError'?'Minicod 没有及时回应，请稍后再试':'暂时连不上 Minicod',502,'minicod_unavailable');}
  if(text.length>BODY_LIMIT)p.fail('Minicod 返回的内容过大，请缩小查询范围',502,'minicod_unavailable');
  let value=null;try{value=JSON.parse(text);}catch{}
  if(!response.ok){
   const status=response.status,message=short(value?.error?.message,300);
   if(status===401)p.fail('中心的 Minicod 密钥无效，请联系管理员',503,'minicod_unavailable');
   // 403 is either the key's quota or subscription, or a download kept for Minicod's top membership tier.
   if(status===403&&(message==='Membership required'||value?.error?.details?.upstream_error==='top_tier_required'))p.fail('这项查询需要 Minicod 的最高档会员，中心的密钥没有这个权限',403,'minicod_plan');
   if(status===403)p.fail('中心的 Minicod '+(message==='No active subscription'||message==='Subscription plan not found'?'订阅已失效':'额度已用完')+'，请联系管理员',503,'minicod_quota');
   if(status===429)p.fail('Minicod 查询过于频繁，请稍后再试',429,'minicod_busy');
   if(status===400||status===422)p.fail('Minicod 拒绝了这次查询'+(message?'：'+message:''),400,'minicod_invalid');
   if(status===404)p.fail('Minicod 没有找到'+(message?'：'+message:''),404,'minicod_not_found');
   if(status===410)p.fail('Minicod 中这一条已删除'+(message?'：'+message:''),410,'minicod_gone');
   p.fail('Minicod 暂时不可用',502,'minicod_unavailable');
  }
  if(!value||typeof value!=='object'||value.success===false||value.data===undefined)p.fail('Minicod 返回了无法读取的内容',502,'minicod_unavailable');
  return {operation,readAt:new Date(this.now()).toISOString(),data:value.data};
 }
}

module.exports={configuration,RssdMinicod,OPERATIONS};
