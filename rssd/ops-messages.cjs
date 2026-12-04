'use strict';
// Operations messages: a maintainer device or the owner hands one allowlisted maintenance action to one device,
// the device takes it with `next`, runs it under its own fixed rules and reports back with a one-time token.
// Center only validates and relays. A push to the receiving routine's webhook carries the message id and nothing
// else, so a leaked webhook key can at most make the device ask Center again. See OPS-MESSAGES.md.
const {randomBytes,randomUUID}=require('node:crypto');
const p=require('./protocol.cjs');
const {CredentialCipher}=require('./publisher.cjs');
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args);
const x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(...args)=>(await q(...args))[0]||null;
const json=JSON.stringify;

const OPS_MESSAGES_VERSION=1;
const STATES=Object.freeze(['queued','delivered','acknowledged','done','failed','refused','expired','cancelled']);
const OPEN=['queued','delivered'];
const RESULT_STATES=['done','failed','refused'];
// Push again 1, 10 and 60 minutes after the first attempt: four attempts in all.
const RETRY_MINUTES=[1,10,60];
const PUSHES_PER_TARGET_HOUR=20;
const PUSH_TIMEOUT_MS=10000;
const UNTAKEN_STALE_MS=2*3600000,UNREPORTED_STALE_MS=24*3600000;
const DEFAULT_TTL_MS=72*3600000,MAX_TTL_MS=14*86400000;
const PARAMS_MAX=8192,RESULT_MAX=65536;
const SECRET_KEY=/^(token|secret|password|passwd|cookie|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key)$/i;

const sha=value=>/^[0-9a-f]{64}$/.test(value);
const exact=(params,keys)=>{const extra=Object.keys(params).filter(k=>!keys.includes(k));if(extra.length)p.fail('Unexpected parameter '+extra[0]);};
function instant(value,name){if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(value)||!Number.isFinite(Date.parse(value)))p.fail('Invalid '+name);return new Date(value).toISOString();}
function positive(value,name){if(!Number.isSafeInteger(value)||value<1)p.fail('Invalid '+name);return value;}

// The allowlist. Each action names its parameters exactly; the receiving routine holds the steps and limits.
const ACTIONS={
 install_release:{
  description:'Install one official headless package built by scholay-rssd/rssd Actions, after checking its ZIP SHA-256 and manifest',
  async check(params){
   exact(params,['commit','runId','artifactId','artifactName','zipSha256','expiresAt']);
   if(typeof params.commit!=='string'||!/^[0-9a-f]{40}$/.test(params.commit))p.fail('Invalid commit');
   positive(params.runId,'runId');positive(params.artifactId,'artifactId');
   if(typeof params.artifactName!=='string'||params.artifactName!==params.artifactName.trim()||!/^rssd-headless-(linux|darwin)-(x64|arm64)-[0-9a-f]{40}$/.test(params.artifactName)||!params.artifactName.endsWith('-'+params.commit))p.fail('Invalid artifactName');
   if(typeof params.zipSha256!=='string'||!sha(params.zipSha256))p.fail('Invalid zipSha256');
   return {...params,expiresAt:instant(params.expiresAt,'expiresAt')};
  },
 },
 resume_demand:{
  description:'Resume one demand this device has claimed, in the same generation, with the official worker',
  async check(params,{db,orgId,targetWorkerId}){
   exact(params,['demandId','workspaceId','sectionId','agent']);
   p.id(params.demandId,'demandId');p.id(params.workspaceId,'workspaceId');p.id(params.sectionId,'sectionId');p.id(params.agent,'agent');
   const demand=await one(db,'SELECT id,"workspaceId","sectionId","workerId",state FROM rssd_demands WHERE "orgId"=$1 AND id=$2',orgId,params.demandId);
   if(!demand)p.fail('Demand not found',404,'not_found');
   if(demand.workspaceId!==params.workspaceId||demand.sectionId!==params.sectionId)p.fail('Demand belongs to another workspace or section',400,'invalid_params');
   if(demand.workerId!==targetWorkerId)p.fail('The demand is not claimed by the target device',409,'not_claimed_by_target');
   return {...params};
  },
 },
 status_report:{
  description:'Report the installed release, version, current claim, unresolved outbox and the last routine run; read only',
  async check(params){exact(params,[]);return {};},
 },
};
const ACTION_NAMES=Object.freeze(Object.keys(ACTIONS));
function opsMessagesContract(){return {version:OPS_MESSAGES_VERSION,actions:[...ACTION_NAMES]};}

function secretKeyIn(value,depth=0){
 if(depth>20||!value||typeof value!=='object')return null;
 for(const [key,child] of Object.entries(value)){if(SECRET_KEY.test(key))return key;const found=secretKeyIn(child,depth+1);if(found)return found;}
 return null;
}
const actorOf=ctx=>ctx.admin?'owner:'+(ctx.userId||'owner'):'worker:'+ctx.workerId;
function visible(row){
 if(!row)return row;
 const {ackTokenHash,requestHash,nextDeliveryAt,...rest}=row;
 return {...rest,deliveries:(row.deliveries||[]).map(({at,status,error})=>({at,status,error})),retrying:Boolean(nextDeliveryAt)};
}
async function audit(db,ctx,action,payload){await x(db,'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',ctx.orgId,randomUUID(),ctx.workerId||ctx.userId||'center',action,json(payload));}

class RssdOpsMessages {
 constructor(store,{secret,fetch=globalThis.fetch,now=Date.now}={}){this.store=store;this.db=store.db;this.secret=secret;this.fetch=fetch;this.now=now;this.running=false;}
 cipher(){if(!this._cipher)this._cipher=new CredentialCipher(this.secret);return this._cipher;}
 async liveWorker(db,ctx){
  if(!ctx.workerId)return;
  if(!await one(db,'SELECT id FROM rssd_workers WHERE "orgId"=$1 AND id=$2 AND "revokedAt" IS NULL',ctx.orgId,ctx.workerId))p.fail('Device revoked',401,'unauthorized');
 }
 // Grants are read again inside the transaction, so a revoke takes effect on the next call.
 async grant(db,ctx,operation,targetWorkerId){
  return one(db,`SELECT id FROM rssd_worker_grants WHERE "orgId"=$1 AND "workerId"=$2 AND operation=$3 AND "revokedAt" IS NULL${targetWorkerId?' AND "destinationIds" ? $4':''} LIMIT 1`,
   ...[ctx.orgId,ctx.workerId,operation,...(targetWorkerId?['worker:'+targetWorkerId]:[])]);
 }
 async receiver(db,ctx){
  if(!ctx.workerId)p.fail('Device credential required',403,'forbidden');
  await this.liveWorker(db,ctx);
  if(!await this.grant(db,ctx,'opsReceive'))p.fail('This device does not receive operations messages',403,'forbidden');
 }

 async send(ctx,input={}){
  p.object(input,'request');p.id(input.requestId,'requestId');p.id(input.targetWorkerId,'targetWorkerId');
  const action=p.text(input.action,'action',80);
  if(!Object.hasOwn(ACTIONS,action))p.fail('Unsupported operations action',400,'unsupported_action');
  const raw=input.params===undefined?{}:p.json(input.params,'params',PARAMS_MAX);
  const ttl=input.expiresAt===undefined?DEFAULT_TTL_MS:Date.parse(instant(input.expiresAt,'expiresAt'))-this.now();
  if(ttl<60000||ttl>MAX_TTL_MS)p.fail('expiresAt must be between one minute and 14 days ahead');
  if(!ctx.admin&&!ctx.workerId)p.fail('Owner access required',403,'forbidden');
  if(ctx.workerId===input.targetWorkerId)p.fail('A device cannot send operations messages to itself',403,'forbidden');
  const requestHash=p.hash({targetWorkerId:input.targetWorkerId,action,params:raw,expiresAt:input.expiresAt??null});
  const result=await this.store.transaction(async db=>{
   await x(db,'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',ctx.orgId+':ops:'+input.requestId);
   const old=await one(db,'SELECT * FROM rssd_ops_messages WHERE "orgId"=$1 AND "requestId"=$2',ctx.orgId,input.requestId);
   if(old){if(old.requestHash!==requestHash||old.senderActor!==actorOf(ctx))p.fail('Original request contains different content',409,'request_conflict');return {row:old,created:false};}
   await this.liveWorker(db,ctx);
   if(!ctx.admin&&!await this.grant(db,ctx,'opsDispatch',input.targetWorkerId))p.fail('Owner access required',403,'forbidden');
   const target=await one(db,'SELECT id FROM rssd_workers WHERE "orgId"=$1 AND id=$2 AND "revokedAt" IS NULL',ctx.orgId,input.targetWorkerId);
   if(!target)p.fail('Device not found',404,'not_found');
   if(!await this.grant(db,{...ctx,workerId:target.id},'opsReceive'))p.fail('The target device does not receive operations messages',409,'target_not_receiving');
   const params=await ACTIONS[action].check(raw,{db,orgId:ctx.orgId,targetWorkerId:target.id});
   const expiresAt=new Date(this.now()+ttl).toISOString();
   const row=await one(db,`INSERT INTO rssd_ops_messages ("orgId",id,"requestId","requestHash","targetWorkerId","senderActor",action,params,state,"nextDeliveryAt","expiresAt","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'queued',$9::timestamptz,$10::timestamptz,$9::timestamptz,$9::timestamptz) RETURNING *`,
     ctx.orgId,'ops-'+randomBytes(12).toString('hex'),input.requestId,requestHash,target.id,actorOf(ctx),action,json(params),new Date(this.now()).toISOString(),expiresAt);
   await audit(db,ctx,'ops.send',{id:row.id,targetWorkerId:target.id,action,paramsHash:p.hash(params)});
   return {row,created:true};
  });
  // The first push runs after the commit; a failure only leaves the message queued for the next retry or pull.
  if(result.created)this.deliver(ctx.orgId,result.row.id).catch(()=>{});
  return visible(result.row);
 }
 async list(ctx,input={}){
  const where=['"orgId"=$1'],args=[ctx.orgId];
  const add=(clause,value)=>{args.push(value);where.push(clause.replace('$?','$'+args.length));};
  if(!ctx.admin){if(!ctx.workerId)p.fail('Owner access required',403,'forbidden');args.push(ctx.workerId,'worker:'+ctx.workerId);where.push(`("targetWorkerId"=$${args.length-1} OR "senderActor"=$${args.length})`);}
  if(input.state!==undefined){const states=String(input.state).split(',').filter(Boolean);if(!states.length||states.some(s=>!STATES.includes(s)))p.fail('Invalid state');add('state = ANY($?::text[])',states);}
  if(input.targetWorkerId!==undefined)add('"targetWorkerId"=$?',p.id(input.targetWorkerId,'targetWorkerId'));
  if(input.updatedSince!==undefined)add('"updatedAt">$?::timestamptz',instant(input.updatedSince,'updatedSince'));
  if(input.stale!==undefined)add('stale=$?::boolean',String(input.stale)==='true');
  const limit=p.integer(Number(input.limit??50),'limit',1,200);
  const order=input.updatedSince!==undefined?'"updatedAt",id':'"createdAt" DESC,id';
  return (await q(this.db,`SELECT * FROM rssd_ops_messages WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${limit}`,...args)).map(visible);
 }
 async get(ctx,id){
  p.id(id);
  const row=await one(this.db,'SELECT * FROM rssd_ops_messages WHERE "orgId"=$1 AND id=$2',ctx.orgId,id);
  if(!row||!(ctx.admin||(ctx.workerId&&(row.targetWorkerId===ctx.workerId||row.senderActor==='worker:'+ctx.workerId))))p.fail('Operations message not found',404,'not_found');
  return visible(row);
 }
 // The owner or the original sender withdraws a message nobody has taken. The owner may also close one the
 // device took but never reported, so a stuck run does not block the device's queue for good.
 async cancel(ctx,id){
  p.id(id);
  return this.store.transaction(async db=>{
   await this.liveWorker(db,ctx);
   const row=await one(db,'SELECT * FROM rssd_ops_messages WHERE "orgId"=$1 AND id=$2 FOR UPDATE',ctx.orgId,id);
   const sender=ctx.admin||(ctx.workerId&&row?.senderActor==='worker:'+ctx.workerId);
   if(!row||!(sender||row.targetWorkerId===ctx.workerId))p.fail('Operations message not found',404,'not_found');
   if(!sender)p.fail('Only the owner or the sender can cancel',403,'forbidden');
   if(row.state==='cancelled')return visible(row);
   if(!(OPEN.includes(row.state)||(ctx.admin&&row.state==='acknowledged')))p.fail('The message is already '+row.state,409,'ops_closed');
   const updated=await one(db,`UPDATE rssd_ops_messages SET state='cancelled',"nextDeliveryAt"=NULL,"ackTokenHash"=NULL,"updatedAt"=CURRENT_TIMESTAMP WHERE "orgId"=$1 AND id=$2 RETURNING *`,ctx.orgId,id);
   await audit(db,ctx,'ops.cancel',{id,from:row.state});return visible(updated);
  });
 }
 // Takes the oldest open message for this device. A device runs one message at a time; while one is taken and
 // unreported, next refuses with ops_in_progress and names it.
 async next(ctx){
  return this.store.transaction(async db=>{
   await this.receiver(db,ctx);
   await x(db,'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',ctx.orgId+':ops-next:'+ctx.workerId);
   await this.expire(db,ctx.orgId,ctx.workerId);
   const busy=await one(db,`SELECT id FROM rssd_ops_messages WHERE "orgId"=$1 AND "targetWorkerId"=$2 AND state='acknowledged' LIMIT 1`,ctx.orgId,ctx.workerId);
   if(busy)p.fail('Operations message '+busy.id+' is taken and not yet reported',409,'ops_in_progress');
   const row=await one(db,`SELECT * FROM rssd_ops_messages WHERE "orgId"=$1 AND "targetWorkerId"=$2 AND state = ANY($3::text[]) ORDER BY "createdAt",id LIMIT 1 FOR UPDATE`,ctx.orgId,ctx.workerId,OPEN);
   if(!row)return null;
   const ackToken='rssd_ops_ack_'+randomBytes(24).toString('base64url');
   const updated=await one(db,`UPDATE rssd_ops_messages SET state='acknowledged',"ackTokenHash"=$3,"acknowledgedAt"=$4::timestamptz,"nextDeliveryAt"=NULL,stale=false,"updatedAt"=CURRENT_TIMESTAMP
     WHERE "orgId"=$1 AND id=$2 RETURNING *`,ctx.orgId,row.id,p.hash(ackToken),new Date(this.now()).toISOString());
   await audit(db,ctx,'ops.ack',{id:row.id,action:row.action});
   return {message:{...visible(updated),description:ACTIONS[row.action].description},ackToken};
  });
 }
 async result(ctx,id,input={}){
  p.id(id);p.object(input,'request');
  if(typeof input.ackToken!=='string'||!/^rssd_ops_ack_[A-Za-z0-9_-]{32}$/.test(input.ackToken))p.fail('Invalid ackToken');
  if(!RESULT_STATES.includes(input.state))p.fail('state must be done, failed or refused');
  const result=p.json(input.result??{},'result',RESULT_MAX);
  const secret=secretKeyIn(result);
  if(secret)p.fail('A result must not carry credentials ('+secret+')',400,'secret_in_result');
  return this.store.transaction(async db=>{
   await this.receiver(db,ctx);
   const row=await one(db,'SELECT * FROM rssd_ops_messages WHERE "orgId"=$1 AND id=$2 FOR UPDATE',ctx.orgId,id);
   if(!row||row.targetWorkerId!==ctx.workerId)p.fail('Operations message not found',404,'not_found');
   if(RESULT_STATES.includes(row.state)&&row.resultHash===p.hash({state:input.state,result}))return visible(row);
   if(row.state!=='acknowledged'||!row.ackTokenHash||row.ackTokenHash!==p.hash(input.ackToken))p.fail('The message is not taken with this token',409,'ack_mismatch');
   const updated=await one(db,`UPDATE rssd_ops_messages SET state=$3,result=$4::jsonb,"resultHash"=$5,"resultAt"=CURRENT_TIMESTAMP,"ackTokenHash"=NULL,stale=false,"updatedAt"=CURRENT_TIMESTAMP
     WHERE "orgId"=$1 AND id=$2 RETURNING *`,ctx.orgId,id,input.state,json(result),p.hash({state:input.state,result}));
   await audit(db,ctx,'ops.result',{id,state:input.state,resultHash:p.hash(result)});return visible(updated);
  });
 }

 // Owner-only push target of a receiving device. The key is sealed and never read back.
 async setWebhook(ctx,workerId,input={}){
  if(!ctx.admin)p.fail('Owner access required',403,'forbidden');
  p.id(workerId,'workerId');p.object(input,'request');
  const enabled=input.enabled!==false;
  let url=null;
  if(input.url!==undefined){url=p.publicUrl(input.url,'url');if(new URL(url).protocol!=='https:')p.fail('The webhook must use HTTPS');}
  if(input.key!==undefined&&(typeof input.key!=='string'||input.key.length<16||input.key.length>4096||/[\s]/.test(input.key)))p.fail('Invalid webhook key');
  return this.store.transaction(async db=>{
   if(!await one(db,'SELECT id FROM rssd_workers WHERE "orgId"=$1 AND id=$2 AND "revokedAt" IS NULL',ctx.orgId,workerId))p.fail('Device not found',404,'not_found');
   const old=await one(db,'SELECT * FROM rssd_ops_webhooks WHERE "orgId"=$1 AND "workerId"=$2 FOR UPDATE',ctx.orgId,workerId);
   if(!old&&(url===null||input.key===undefined))p.fail('A new webhook needs both url and key');
   const sealedKey=input.key!==undefined?this.cipher().seal(input.key,'ops-webhook:'+ctx.orgId+':'+workerId):old.sealedKey;
   const row=await one(db,`INSERT INTO rssd_ops_webhooks ("orgId","workerId",url,"sealedKey",enabled) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT ("orgId","workerId") DO UPDATE SET url=EXCLUDED.url,"sealedKey"=EXCLUDED."sealedKey",enabled=EXCLUDED.enabled,"updatedAt"=CURRENT_TIMESTAMP
     RETURNING "workerId",url,enabled,"updatedAt"`,ctx.orgId,workerId,url??old.url,sealedKey,enabled);
   await audit(db,ctx,'ops.webhook',{workerId,url:row.url,enabled,keyChanged:input.key!==undefined});
   return {...row,hasKey:true};
  });
 }
 async webhook(ctx,workerId){
  if(!ctx.admin)p.fail('Owner access required',403,'forbidden');
  p.id(workerId,'workerId');
  const row=await one(this.db,'SELECT "workerId",url,enabled,"updatedAt" FROM rssd_ops_webhooks WHERE "orgId"=$1 AND "workerId"=$2',ctx.orgId,workerId);
  return row?{...row,hasKey:true}:{workerId,url:null,enabled:false,hasKey:false,updatedAt:null};
 }

 // One push attempt. The due time is moved forward first, so two Center processes never push the same attempt.
 async deliver(orgId,id){
  const now=new Date(this.now());
  const row=await one(this.db,`UPDATE rssd_ops_messages SET "nextDeliveryAt"=$3::timestamptz WHERE "orgId"=$1 AND id=$2 AND state = ANY($4::text[])
    AND "nextDeliveryAt" IS NOT NULL AND "nextDeliveryAt"<=$5::timestamptz RETURNING *`,orgId,id,new Date(now.getTime()+5*60000).toISOString(),OPEN,now.toISOString());
  if(!row)return null;
  const hook=await one(this.db,'SELECT * FROM rssd_ops_webhooks WHERE "orgId"=$1 AND "workerId"=$2 AND enabled=true',orgId,row.targetWorkerId);
  if(!hook){await x(this.db,'UPDATE rssd_ops_messages SET "nextDeliveryAt"=NULL WHERE "orgId"=$1 AND id=$2',orgId,id);return null;}
  const recent=await one(this.db,`SELECT count(*)::int AS n FROM rssd_ops_messages m, jsonb_array_elements(m.deliveries) d
    WHERE m."orgId"=$1 AND m."targetWorkerId"=$2 AND (d->>'at')::timestamptz > $3::timestamptz`,orgId,row.targetWorkerId,new Date(now.getTime()-3600000).toISOString());
  if(recent.n>=PUSHES_PER_TARGET_HOUR){await x(this.db,'UPDATE rssd_ops_messages SET "nextDeliveryAt"=$3::timestamptz WHERE "orgId"=$1 AND id=$2',orgId,id,new Date(now.getTime()+10*60000).toISOString());return {status:null,error:'rate_limited'};}
  let status=null,error=null;
  try{
   const key=this.cipher().open(hook.sealedKey,'ops-webhook:'+orgId+':'+row.targetWorkerId);
   const response=await this.fetch(hook.url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(PUSH_TIMEOUT_MS),
    headers:{'content-type':'application/json',authorization:'Bearer '+key},body:json({messageId:row.id,kind:'rssd-ops',version:OPS_MESSAGES_VERSION})});
   status=response.status;if(!response.ok)error='http_'+status;
   try{await response.body?.cancel?.();}catch{}
  }catch(e){error=e?.name==='TimeoutError'?'timeout':'unreachable';}
  const attempts=(row.deliveries||[]).length+1,ok=error===null;
  // Retries count from the first attempt: 1, 10 and 60 minutes after it.
  const first=Date.parse((row.deliveries||[])[0]?.at||now.toISOString());
  const retry=!ok&&attempts<=RETRY_MINUTES.length?new Date(first+RETRY_MINUTES[attempts-1]*60000):null;
  await x(this.db,`UPDATE rssd_ops_messages SET deliveries=deliveries || $3::jsonb,"nextDeliveryAt"=$4::timestamptz,
    state=CASE WHEN $5::boolean AND state='queued' THEN 'delivered' ELSE state END,"updatedAt"=CURRENT_TIMESTAMP WHERE "orgId"=$1 AND id=$2`,
    orgId,id,json([{at:now.toISOString(),status,error}]),retry&&retry>now?retry.toISOString():retry?now.toISOString():null,ok);
  await x(this.db,'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',orgId,randomUUID(),'center','ops.deliver',json({id,attempt:attempts,status,error}));
  return {status,error};
 }
 async expire(db,orgId,workerId){
  const now=new Date(this.now()).toISOString();
  const rows=await q(db,`UPDATE rssd_ops_messages SET state='expired',"nextDeliveryAt"=NULL,"updatedAt"=CURRENT_TIMESTAMP
    WHERE "orgId"=$1 AND state = ANY($2::text[]) AND "expiresAt"<=$3::timestamptz${workerId?' AND "targetWorkerId"=$4':''} RETURNING id`,...[orgId,OPEN,now,...(workerId?[workerId]:[])]);
  for(const row of rows)await x(db,'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',orgId,randomUUID(),'center','ops.expire',json({id:row.id}));
  return rows.length;
 }
 // Runs once a minute in the dispatcher: due pushes, expiry, and the stale flag the maintainer reads to fall back
 // to email (untaken after two hours, or taken and unreported after a day).
 async tick(){
  if(this.running)return;this.running=true;
  try{
   const now=this.now();
   const due=await q(this.db,'SELECT "orgId",id FROM rssd_ops_messages WHERE "nextDeliveryAt" IS NOT NULL AND "nextDeliveryAt"<=$1::timestamptz AND state = ANY($2::text[]) ORDER BY "nextDeliveryAt" LIMIT 50',new Date(now).toISOString(),OPEN);
   for(const row of due)await this.deliver(row.orgId,row.id).catch(()=>{});
   for(const {orgId} of await q(this.db,'SELECT DISTINCT "orgId" FROM rssd_ops_messages WHERE state = ANY($1::text[])',OPEN))await this.expire(this.db,orgId);
   await x(this.db,`UPDATE rssd_ops_messages SET stale=true,"updatedAt"=CURRENT_TIMESTAMP WHERE stale=false AND
     ((state = ANY($1::text[]) AND "createdAt"<=$2::timestamptz) OR (state='acknowledged' AND "acknowledgedAt"<=$3::timestamptz))`,
     OPEN,new Date(now-UNTAKEN_STALE_MS).toISOString(),new Date(now-UNREPORTED_STALE_MS).toISOString());
  }finally{this.running=false;}
 }
}
module.exports={RssdOpsMessages,OPS_MESSAGES_VERSION,ACTION_NAMES,opsMessagesContract,secretKeyIn};
