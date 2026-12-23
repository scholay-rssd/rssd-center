'use strict';
// How long the Center keeps what its site services record of accounts and callers: the account.*, storage.* and
// compliance.* rows of rssd_audit, the counts in rssd_ai_usage, and for a site that keeps compliance records
// (site-compliance.cjs) its refusals and calls. All of them outlive the account they are about. The owner sets one
// period for the organization. Until then no audit row and no count is deleted.
// See "How long records are kept" in SITE-SERVICES.md.
const p=require('./protocol.cjs'),{admin}=require('./store.cjs');

const DAY=86400000,HOUR=3600000;
// What the owner's page fills in before a period has been saved: a little over six months.
const SUGGESTED=190;
// The usage page shows 30 days, so a period is at least that.
const LEAST=30,MOST=3650;
// While a site keeps compliance records the period is at least six months, as the law has it for logs.
const LEAST_WITH_COMPLIANCE=183;
// The page says how many there are. Calls can be many, and counting them all would keep it waiting.
const COUNTED=100000;
// The other rows of rssd_audit are about editorial work, and the Center reads them back (editorial.cjs).
const OURS=`(action LIKE 'account.%' OR action LIKE 'storage.%' OR action LIKE 'compliance.%')`;
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
// The period and the sites' compliance switches depend on each other, so an organization changes one at a time.
const inTurn=(db,orgId)=>x(db,'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',orgId+':site-records');

class SiteRecords{
 constructor(store,services){this.store=store;this.db=store.db;this.services=services;this.sweptAt=0;}

 // The period in force, or null, and what is on record: how much, and since when.
 async overview(ctx){
  admin(ctx);
  const written=table=>one(this.db,`SELECT (SELECT count(*) FROM (SELECT 1 FROM ${table} r JOIN rssd_site_access a ON a."siteId"=r."siteId" WHERE a."orgId"=$1 LIMIT ${COUNTED}) counted)::integer AS count,
   (SELECT min(o.at) FROM rssd_site_access a CROSS JOIN LATERAL (SELECT r.at FROM ${table} r WHERE r."siteId"=a."siteId" ORDER BY r.at LIMIT 1) o WHERE a."orgId"=$1) AS oldest`,ctx.orgId);
  const [period,audit,usage,refusals,calls,least]=await Promise.all([
   one(this.db,'SELECT days FROM rssd_site_record_periods WHERE "orgId"=$1',ctx.orgId),
   one(this.db,`SELECT count(*)::integer AS count,min("createdAt") AS oldest FROM rssd_audit WHERE "orgId"=$1 AND ${OURS}`,ctx.orgId),
   one(this.db,'SELECT count(*)::integer AS count,min(u.day) AS oldest FROM rssd_ai_usage u JOIN rssd_site_access a ON a."siteId"=u."siteId" WHERE a."orgId"=$1',ctx.orgId),
   written('rssd_ai_refusals'),written('rssd_ai_calls'),this.least(this.db,ctx)]);
  const since=({count,oldest})=>({count,oldest:oldest?new Date(oldest).toISOString():null});
  return {days:period?.days??null,suggested:SUGGESTED,least,audit:since(audit),usage:{count:usage.count,oldest:usage.oldest},refusals:since(refusals),calls:since(calls),counted:COUNTED};
 }
 // The shortest period the owner may set now.
 async least(db,ctx){return await one(db,'SELECT 1 AS yes FROM rssd_site_access WHERE "orgId"=$1 AND compliance LIMIT 1',ctx.orgId)?LEAST_WITH_COMPLIANCE:LEAST;}
 // Sets the period, or with `days: null` stops the deleting. What is already older goes at the timer's next call.
 async save(ctx,input){
  admin(ctx);p.object(input,'record period');
  if(input.days!==null)p.integer(input.days,'days',LEAST,MOST);
  await this.store.transaction(async db=>{
   await inTurn(db,ctx.orgId);
   const least=await this.least(db,ctx);
   if(least>LEAST&&(input.days===null||input.days<least))p.fail(`A site keeps compliance records: the period is at least ${least} days`,409,'compliance_period');
   if(input.days===null)await x(db,'DELETE FROM rssd_site_record_periods WHERE "orgId"=$1',ctx.orgId);
   else await x(db,`INSERT INTO rssd_site_record_periods ("orgId",days) VALUES ($1,$2) ON CONFLICT ("orgId") DO UPDATE SET days=EXCLUDED.days,"updatedAt"=CURRENT_TIMESTAMP`,
    ctx.orgId,input.days);
  });
  this.sweptAt=0;
  return this.overview(ctx);
 }
 // Deletes what is older than its organization's period. The backend's timer calls here each minute, and it looks at
 // most once an hour. A count goes by its day, which is the site's own calendar day.
 async sweep(){
  const now=this.services.now();if(this.sweptAt&&now-this.sweptAt<HOUR)return;this.sweptAt=now;
  // An image from before compliance records lets the owner set a period that is too short for a site with them. It is not followed.
  for(const {orgId,days} of await q(this.db,`SELECT p."orgId",CASE WHEN EXISTS (SELECT 1 FROM rssd_site_access a WHERE a."orgId"=p."orgId" AND a.compliance) THEN GREATEST(p.days,$1::integer) ELSE p.days END AS days
   FROM rssd_site_record_periods p`,LEAST_WITH_COMPLIANCE)){
   const before=new Date(now-days*DAY).toISOString();
   await x(this.db,`DELETE FROM rssd_audit WHERE "orgId"=$1 AND "createdAt"<$2::timestamptz AND ${OURS}`,orgId,before);
   await x(this.db,'DELETE FROM rssd_ai_usage WHERE "siteId" IN (SELECT "siteId" FROM rssd_site_access WHERE "orgId"=$1) AND day<$2',orgId,before.slice(0,10));
  }
  // What a site kept while its compliance records were on does not stay for good where the period was taken back since.
  for(const table of ['rssd_ai_refusals','rssd_ai_calls'])await x(this.db,`DELETE FROM ${table} r USING rssd_site_access a LEFT JOIN rssd_site_record_periods p ON p."orgId"=a."orgId"
   WHERE a."siteId"=r."siteId" AND r.at<$1::timestamptz-make_interval(days=>GREATEST(COALESCE(p.days,$2::integer),CASE WHEN a.compliance THEN $3::integer ELSE 0 END))`,
   new Date(now).toISOString(),SUGGESTED,LEAST_WITH_COMPLIANCE);
 }
}
module.exports={SiteRecords,inTurn,LEAST_WITH_COMPLIANCE};
