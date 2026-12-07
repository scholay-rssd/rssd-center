'use strict';
// RSS sources: which feeds each workspace subscribes to. The list is one catalogue file kept outside the
// Center (version 1: workspaces, each with folders and feeds) and uploaded whole by the owner. The Center
// keeps the latest upload and shows it on the RSS 源 board, with what source-activity.cjs has learned about
// each address: whether it still answers and how recently it had an entry. No entry is kept.
const {createHash,randomUUID}=require('node:crypto');
const p=require('./protocol.cjs');
const {admin}=require('./store.cjs');
const {activity}=require('./source-activity.cjs');
const rows=(db,sql,...values)=>db.$queryRawUnsafe(sql,...values);
const one=async(db,sql,...values)=>(await rows(db,sql,...values))[0]||null;
const execute=(db,sql,...values)=>db.$executeRawUnsafe(sql,...values);
const MAX_SPACES=50,MAX_FOLDERS=500,MAX_FEEDS=3000,MAX_TOTAL=10000;
const bad=message=>p.fail(message,400,'invalid_catalog');

// An address the Center may store and show: http(s), without credentials.
function address(value){
 if(typeof value!=='string'||value.length>2000)return null;
 try{const url=new URL(value);return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password?url.href:null;}catch{return null;}
}
const list=(value,name,max)=>{if(!Array.isArray(value)||value.length>max)bad(`Invalid ${name}`);return value;};
const unique=(values,name)=>{if(new Set(values).size!==values.length)bad(`A ${name} is listed twice`);};
// The catalogue reduced to what the board shows. A feed is called by the reader's own title for it, else by
// the feed's title, else by its address. Fields the Center has no use for (how a reader opens an
// entry, translation switches) are dropped, and so is the connector list: a feed keeps only its connector's ID.
function reduce(input){
 if(!input||input.version!==1)bad('Unsupported source catalogue');
 const spaces=list(input.workspaces,'workspaces',MAX_SPACES).map(space=>{
  const spaceId=p.id(space?.spaceId,'spaceId'),where=`workspace ${spaceId}`;
  const folders=list(space.folders,`folders of ${where}`,MAX_FOLDERS).map(folder=>({id:p.id(folder?.id,'folder id'),name:p.text(folder.name,'folder name',200),
   parentId:folder.parentId==null?null:p.id(folder.parentId,'folder parent')}));
  const known=new Set(folders.map(folder=>folder.id));unique(folders.map(folder=>folder.id),`folder of ${where}`);
  if(folders.some(folder=>folder.parentId&&!known.has(folder.parentId)))bad(`A folder of ${where} names a parent that is not listed`);
  const feeds=list(space.feeds,`feeds of ${where}`,MAX_FEEDS).map(feed=>{
   const id=p.id(feed?.id,'feed id'),url=address(feed.url);
   if(!url)bad(`Feed ${id} of ${where} has no usable address`);
   if(feed.folderId!=null&&!known.has(feed.folderId))bad(`Feed ${id} of ${where} names a folder that is not listed`);
   const interval=feed.refreshIntervalMin;
   if(interval!=null&&(!Number.isInteger(interval)||interval<1||interval>43200))bad(`Feed ${id} of ${where} has an invalid refresh interval`);
   return {id,url,siteUrl:address(feed.siteUrl),title:([feed.customTitle,feed.title].find(value=>typeof value==='string'&&value.trim())||url).replace(/\s+/g,' ').trim().slice(0,500),folderId:feed.folderId??null,
    sourceType:feed.sourceType==null?'rss':p.id(feed.sourceType,'sourceType'),refreshIntervalMin:interval??null,archived:Boolean(feed.archived),
    connectorId:feed.connectorId==null?null:p.id(feed.connectorId,'connectorId')};
  });
  unique(feeds.map(feed=>feed.id),`feed of ${where}`);
  return {spaceId,siteId:p.id(space.siteId,'siteId'),name:p.text(space.name,'workspace name',200),folders,feeds};
 });
 if(!spaces.length)bad('The source catalogue has no workspace');
 unique(spaces.map(space=>space.spaceId),'workspace');
 if(spaces.reduce((n,space)=>n+space.feeds.length,0)>MAX_TOTAL)bad('The source catalogue has too many feeds');
 return {version:1,spaces};
}
const count=catalog=>catalog.spaces.reduce((n,space)=>n+space.feeds.length,0);

class RssdSources{
 constructor(store,{now=Date.now,env=process.env}={}){this.store=store;this.db=store.db;this.now=now;this.env=env;}
 /**
  * Replace the organization's catalogue with an upload. The whole file is checked first, so a file with one
  * unusable entry changes nothing. Uploading the same content again is reported as unchanged. Owner only.
  */
 async save(ctx,input){
  admin(ctx);
  const catalog=reduce(input),text=JSON.stringify(catalog),hash=createHash('sha256').update(text).digest('hex');
  const before=await one(this.db,'SELECT hash FROM rssd_source_catalogs WHERE "orgId"=$1',ctx.orgId);
  if(before?.hash!==hash){
   await execute(this.db,`INSERT INTO rssd_source_catalogs ("orgId",hash,catalog,"uploadedBy") VALUES ($1,$2,$3::jsonb,$4)
    ON CONFLICT ("orgId") DO UPDATE SET hash=EXCLUDED.hash,catalog=EXCLUDED.catalog,"uploadedBy"=EXCLUDED."uploadedBy","uploadedAt"=CURRENT_TIMESTAMP`,ctx.orgId,hash,text,ctx.userId||'owner');
   await execute(this.db,'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',ctx.orgId,randomUUID(),ctx.userId||'owner','sources.catalog.save',
    JSON.stringify({hash,previous:before?.hash||null,spaces:catalog.spaces.length,feeds:count(catalog)}));
  }
  return {changed:before?.hash!==hash,hash,spaces:catalog.spaces.length,feeds:count(catalog)};
 }
 /** The stored catalogue and what is known of each address's activity, for the board. Owner only. */
 async board(ctx){
  admin(ctx);
  const row=await one(this.db,'SELECT hash,catalog,"uploadedAt" FROM rssd_source_catalogs WHERE "orgId"=$1',ctx.orgId);
  if(!row)return {uploaded:false,spaces:[]};
  const known=await activity(this.db,ctx.orgId,{now:this.now(),env:this.env});
  const catalog=typeof row.catalog==='string'?JSON.parse(row.catalog):row.catalog;
  return {uploaded:true,hash:row.hash,uploadedAt:new Date(row.uploadedAt).toISOString(),spaces:catalog.spaces,activity:known};
 }
}

module.exports={RssdSources,reduce};
