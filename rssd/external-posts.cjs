'use strict';
// External posts: what happened to a work outside RSSD (docs/external-posts.md in core). Two things are kept:
//
// - The organization's shared list of tags. People write them ("文章已发", "贴图待发"…), optionally in a group and
//   with a platform, an icon and a colour, and then pick from the list. Devices and the owner add tags and change a
//   tag's icon and colour; only the owner retires one. A tag is never renamed or deleted, so records that name it
//   keep their meaning. The core contract's seed tags
//   are added, under fixed IDs, the first time an organization's list is read.
// - Append-only records per language edition: the plug-in's own `copied` and `exported`, and `tagged` / `untagged`.
//
// The shapes and the fold into "which tags does this edition carry" are the core contract external-posts.mjs, copied
// here unchanged. Who made a record or a tag is never taken from the request: it is the device key (each person has
// their own) or the owner's account. Every device of a space sees the space's records.
const {randomUUID}=require('node:crypto');
const p=require('./protocol.cjs');
const {scope}=require('./store.cjs');
const rows=(db,sql,...values)=>db.$queryRawUnsafe(sql,...values);
const one=async(db,sql,...values)=>(await rows(db,sql,...values))[0]||null;
let contract;const loadContract=()=>contract||(contract=import('./external-posts.mjs'));

const DETAILS=['manifestHash','style','engineVersion','url'];
const SELECT=`SELECT e.id,e."workspaceId",e."workId",e.locale,e.revision,e.destination,e."tagId",e.kind,e."requestKey",e.actor,e.details,e."createdAt",
  coalesce(w.name,'') AS "actorName" FROM rssd_external_posts e LEFT JOIN rssd_workers w ON e.actor LIKE 'device:%' AND w."orgId"=e."orgId" AND w.id=substr(e.actor,8)`;
const TAG_COLUMNS='id,text,"group",platform,icon,color,"retiredAt","createdAt"';
const TAG='SELECT '+TAG_COLUMNS+' FROM rssd_post_tags';
const iso=value=>value?new Date(value).toISOString():'';
/** A stored row as the contract's record: the kind's fields spread back out, empty columns left out. */
const record=row=>{
 const {details,destination,tagId,...rest}=row;
 return {...rest,...(destination?{destination}:{}),...(tagId?{tagId}:{}),...details,createdAt:iso(row.createdAt)};
};
const tag=row=>({id:row.id,text:row.text,group:row.group,platform:row.platform,icon:row.icon||'',color:row.color||'',retiredAt:iso(row.retiredAt),createdAt:iso(row.createdAt)});

class RssdExternalPosts {
 constructor(store){this.store=store;this.db=store.db;this.seeded=new Set();}

 actor(ctx){
  const actor=ctx?.workerId?'device:'+ctx.workerId:ctx?.userId?'user:'+ctx.userId:null;
  if(!ctx?.orgId||!actor)p.fail('Authentication required',401,'unauthorized');
  return actor;
 }
 audit(ctx,action,payload){
  return this.db.$executeRawUnsafe('INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',ctx.orgId,randomUUID(),ctx.workerId||ctx.userId||'owner',action,JSON.stringify(payload));
 }

 /** Add the contract's seed tags an organization lacks. A seed the owner retired stays retired. Once per process. */
 async seed(ctx){
  if(this.seeded.has(ctx.orgId))return;
  const {DEFAULT_POST_TAGS}=await loadContract();
  // Seeds get fixed times a millisecond apart, so the list keeps the contract's order and comes before any tag people
  // add, however fast the inserts run.
  for(const [i,t] of DEFAULT_POST_TAGS.entries())
   await this.db.$executeRawUnsafe(`INSERT INTO rssd_post_tags ("orgId",id,text,"group",platform,"createdBy","createdAt") VALUES ($1,$2,$3,$4,$5,'seed',TIMESTAMPTZ '2000-01-01 00:00:00+00'+$6*INTERVAL '1 millisecond') ON CONFLICT DO NOTHING`,ctx.orgId,t.id,t.text,t.group,t.platform,i);
  this.seeded.add(ctx.orgId);
 }

 /** The organization's tags, retired ones included (with `retiredAt`), in the order they were made. */
 async tags(ctx){
  this.actor(ctx);await this.seed(ctx);
  return (await rows(this.db,TAG+' WHERE "orgId"=$1 ORDER BY "createdAt",id',ctx.orgId)).map(tag);
 }

 /**
  * Add a tag to the list. Sending the same requestKey again returns the tag it made. A tag in use with the same
  * group and text is returned as it is, so two people adding "视频待剪" at once end up with one tag.
  */
 async createTag(ctx,input){
  const actor=this.actor(ctx),{postTagRequest}=await loadContract();
  let value;try{value=postTagRequest(input);}catch(error){p.fail(error.message,400,error.code||'invalid_tag');}
  await this.seed(ctx);
  const replay=await one(this.db,TAG+' WHERE "orgId"=$1 AND "requestKey"=$2',ctx.orgId,value.requestKey);if(replay)return tag(replay);
  const id=randomUUID();
  const made=await one(this.db,`INSERT INTO rssd_post_tags ("orgId",id,text,"group",platform,icon,color,"requestKey","createdBy") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
   ON CONFLICT DO NOTHING RETURNING ${TAG_COLUMNS}`,ctx.orgId,id,value.text,value.group,value.platform,value.icon,value.color,value.requestKey,actor);
  if(made){await this.audit(ctx,'external-post-tag.create',{id,text:value.text,group:value.group,platform:value.platform,icon:value.icon,color:value.color});return tag(made);}
  const same=await one(this.db,TAG+' WHERE "orgId"=$1 AND (("group"=$2 AND text=$3 AND "retiredAt" IS NULL) OR "requestKey"=$4) LIMIT 1',ctx.orgId,value.group,value.text,value.requestKey);
  if(!same)p.fail('The tag could not be added; try again',409,'tag_conflict');
  return tag(same);
 }

 /** Retire a tag: it can no longer be put on a work; works that carry it keep showing it. Only the owner may. */
 async retireTag(ctx,id){
  this.actor(ctx);if(!ctx.admin)p.fail('Only the owner can retire a tag',403,'forbidden');
  p.id(id,'tag');await this.seed(ctx);
  const row=await one(this.db,`UPDATE rssd_post_tags SET "retiredAt"=coalesce("retiredAt",CURRENT_TIMESTAMP) WHERE "orgId"=$1 AND id=$2 RETURNING ${TAG_COLUMNS}`,ctx.orgId,id);
  if(!row)p.fail('Tag not found',404,'not_found');
  await this.audit(ctx,'external-post-tag.retire',{id});
  return tag(row);
 }

 /**
  * Change how a tag looks: its icon, its colour or both ('' goes back to none). Devices and the owner may; the
  * tag's text never changes, so what the tag means stays what it was. A retired tag can be restyled too, since works
  * may still show it.
  */
 async styleTag(ctx,id,input){
  this.actor(ctx);const {postTagStyle}=await loadContract();
  let value;try{value=postTagStyle(input);}catch(error){p.fail(error.message,400,error.code||'invalid_style');}
  p.id(id,'tag');await this.seed(ctx);
  const row=await one(this.db,`UPDATE rssd_post_tags SET icon=coalesce($3,icon),color=coalesce($4,color) WHERE "orgId"=$1 AND id=$2 RETURNING ${TAG_COLUMNS}`,ctx.orgId,id,value.icon??null,value.color??null);
  if(!row)p.fail('Tag not found',404,'not_found');
  await this.audit(ctx,'external-post-tag.style',{id,...value});
  return tag(row);
 }

 /**
  * Add one record. The work must be in the device's spaces and the edition must exist; a tag must be on the list,
  * and in use to be put on. Sending the same requestKey again returns the record it made; the same key with a
  * different record is refused.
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
  if(value.tagId){
   await this.seed(ctx);
   const found=await one(this.db,'SELECT "retiredAt" FROM rssd_post_tags WHERE "orgId"=$1 AND id=$2',ctx.orgId,value.tagId);
   if(!found)p.fail('Tag not found',404,'tag_not_found');
   if(value.kind==='tagged'&&found.retiredAt)p.fail('This tag is retired; pick another',409,'tag_retired');
  }
  const details={};for(const field of DETAILS)if(value[field]!==undefined)details[field]=value[field];
  const id=randomUUID();
  const inserted=await one(this.db,`INSERT INTO rssd_external_posts ("orgId",id,"workspaceId","workId",locale,revision,destination,"tagId",kind,"requestKey","requestHash",actor,details)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb) ON CONFLICT ("orgId","workspaceId","requestKey") DO NOTHING RETURNING id`,
   ctx.orgId,id,value.workspaceId,value.workId,value.locale,value.revision,value.destination||null,value.tagId||null,value.kind,value.requestKey,requestHash,actor,JSON.stringify(details));
  // Two sends of one key at once: the second finds the first's row.
  if(!inserted)return this.record(ctx,input);
  await this.audit(ctx,'external-post.record',{id,workId:value.workId,locale:value.locale,revision:value.revision,kind:value.kind,destination:value.destination||null,tagId:value.tagId||null,capability:EXTERNAL_POSTS_CAPABILITY});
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
