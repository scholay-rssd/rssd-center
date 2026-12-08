'use strict';
// External posts: a person took a work out of RSSD (copied the formatted article, exported the cards) or says it was
// posted on a platform RSSD does not publish to, such as a WeChat official account or Xiaohongshu. The record's
// shape and the rule that folds records into "where has this work gone" are the core contract
// external-posts.mjs, copied here unchanged.
//
// Rows are only ever added. Who made a record is never taken from the request: it is the device key (each person
// has their own) or the owner's account. Every device in a space sees the space's records, so a part-time writer
// learns that someone else already posted a work.
const {randomUUID}=require('node:crypto');
const p=require('./protocol.cjs');
const {scope}=require('./store.cjs');
const rows=(db,sql,...values)=>db.$queryRawUnsafe(sql,...values);
const one=async(db,sql,...values)=>(await rows(db,sql,...values))[0]||null;
let contract;const loadContract=()=>contract||(contract=import('./external-posts.mjs'));

const DETAILS=['manifestHash','style','engineVersion','url','account','withdraws'];
const SELECT=`SELECT e.id,e."workspaceId",e."workId",e.locale,e.revision,e.destination,e.kind,e."requestKey",e.actor,e.details,e."createdAt",
  coalesce(w.name,'') AS "actorName" FROM rssd_external_posts e LEFT JOIN rssd_workers w ON e.actor LIKE 'device:%' AND w."orgId"=e."orgId" AND w.id=substr(e.actor,8)`;
/** A stored row as the contract's record: the details spread back out, the time as an ISO string. */
const record=row=>{const {details,...rest}=row;return {...rest,...details,createdAt:new Date(row.createdAt).toISOString()};};

class RssdExternalPosts {
 constructor(store){this.store=store;this.db=store.db;}

 actor(ctx){
  const actor=ctx?.workerId?'device:'+ctx.workerId:ctx?.userId?'user:'+ctx.userId:null;
  if(!ctx?.orgId||!actor)p.fail('Authentication required',401,'unauthorized');
  return actor;
 }

 /**
  * Add one record. The work must be in the device's spaces and the edition must exist. Sending the same
  * requestKey again returns the record it made; the same key with a different record is refused.
  */
 async record(ctx,input){
  const actor=this.actor(ctx),{externalPostRequest,EXTERNAL_POSTS_CAPABILITY}=await loadContract();
  let value;try{value=externalPostRequest(input);}catch(error){p.fail(error.message,400,error.code||'invalid_external_post');}
  scope(ctx,value.workspaceId);
  const requestHash=p.hash(value);
  const existing=await one(this.db,SELECT+` WHERE e."orgId"=$1 AND e."workspaceId"=$2 AND e."requestKey"=$3`,ctx.orgId,value.workspaceId,value.requestKey);
  if(existing){
   const stored=await one(this.db,'SELECT "requestHash" FROM rssd_external_posts WHERE "orgId"=$1 AND id=$2',ctx.orgId,existing.id);
   if(stored.requestHash!==requestHash)p.fail('This request key was used for a different record',409,'request_conflict');
   return record(existing);
  }
  const work=await this.store.work(ctx,value.workId);
  if(work.workspaceId!==value.workspaceId)p.fail('The work is not in that workspace',400,'invalid_workspaceId');
  if(!await one(this.db,'SELECT 1 AS found FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 AND locale=$3 AND revision=$4',ctx.orgId,value.workId,value.locale,value.revision))
   p.fail('Edition revision not found',404,'not_found');
  if(value.kind==='withdrawn'){
   const target=await one(this.db,'SELECT "workId",locale,destination,kind FROM rssd_external_posts WHERE "orgId"=$1 AND id=$2',ctx.orgId,value.withdraws);
   if(!target||target.workId!==value.workId||target.locale!==value.locale||target.destination!==value.destination||target.kind==='withdrawn')
    p.fail('Only a record of the same work, language and destination can be withdrawn',409,'invalid_withdraws');
  }
  const details={};for(const field of DETAILS)if(value[field]!==undefined)details[field]=value[field];
  const id=randomUUID();
  const inserted=await one(this.db,`INSERT INTO rssd_external_posts ("orgId",id,"workspaceId","workId",locale,revision,destination,kind,"requestKey","requestHash",actor,details)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) ON CONFLICT ("orgId","workspaceId","requestKey") DO NOTHING RETURNING id`,
   ctx.orgId,id,value.workspaceId,value.workId,value.locale,value.revision,value.destination,value.kind,value.requestKey,requestHash,actor,JSON.stringify(details));
  // Two sends of one key at once: the second finds the first's row.
  if(!inserted)return this.record(ctx,input);
  await this.db.$executeRawUnsafe('INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',ctx.orgId,randomUUID(),ctx.workerId||ctx.userId||'owner','external-post.record',
   JSON.stringify({id,workId:value.workId,locale:value.locale,revision:value.revision,destination:value.destination,kind:value.kind,capability:EXTERNAL_POSTS_CAPABILITY}));
  return record(await one(this.db,SELECT+' WHERE e."orgId"=$1 AND e.id=$2',ctx.orgId,id));
 }

 /** Records newest first, of one space, one work or every space the credential reaches. */
 async list(ctx,{workspaceId,workId,locale,since,limit=200,offset=0}={}){
  this.actor(ctx);
  if(workspaceId)scope(ctx,p.id(workspaceId,'workspaceId'));if(workId)p.id(workId,'workId');if(locale)p.locale(locale);
  if(since!==undefined&&since!==''&&Number.isNaN(Date.parse(since)))p.fail('Invalid since',400,'invalid_since');
  limit=p.integer(Number(limit),'limit',1,500);offset=p.integer(Number(offset),'offset',0,1000000);
  const found=await rows(this.db,SELECT+` WHERE e."orgId"=$1 AND ($2::text IS NULL OR e."workspaceId"=$2) AND ($3::jsonb IS NULL OR e."workspaceId" IN (SELECT jsonb_array_elements_text($3::jsonb)))
    AND ($4::text IS NULL OR e."workId"=$4) AND ($5::text IS NULL OR e.locale=$5) AND ($6::timestamptz IS NULL OR e."createdAt">$6::timestamptz)
   ORDER BY e."createdAt" DESC,e.id DESC LIMIT $7 OFFSET $8`,
   ctx.orgId,workspaceId||null,ctx.workspaceIds===null?null:JSON.stringify(ctx.workspaceIds),workId||null,locale||null,since||null,limit,offset);
  return found.map(record);
 }
}
module.exports={RssdExternalPosts};
