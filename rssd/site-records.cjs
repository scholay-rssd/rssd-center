'use strict';
// How long the Center keeps what its site services record of accounts and callers: the account.* and storage.* rows
// of rssd_audit, and the counts in rssd_ai_usage. Neither holds an address or any content, and both outlive the
// account they are about. The owner sets one period for the organization. Until then nothing is deleted.
// See "How long records are kept" in SITE-SERVICES.md.
const p=require('./protocol.cjs'),{admin}=require('./store.cjs');

const DAY=86400000,HOUR=3600000;
// What the owner's page fills in before a period has been saved: a little over six months.
const SUGGESTED=190;
// The usage page shows 30 days, so a period is at least that.
const LEAST=30,MOST=3650;
// The other rows of rssd_audit are about editorial work, and the Center reads them back (editorial.cjs).
const OURS=`(action LIKE 'account.%' OR action LIKE 'storage.%')`;
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;

class SiteRecords{
 constructor(store,services){this.store=store;this.db=store.db;this.services=services;this.sweptAt=0;}

 // The period in force, or null, and what is on record: how much, and since when.
 async overview(ctx){
  admin(ctx);
  const [period,audit,usage]=await Promise.all([
   one(this.db,'SELECT days FROM rssd_site_record_periods WHERE "orgId"=$1',ctx.orgId),
   one(this.db,`SELECT count(*)::integer AS count,min("createdAt") AS oldest FROM rssd_audit WHERE "orgId"=$1 AND ${OURS}`,ctx.orgId),
   one(this.db,'SELECT count(*)::integer AS count,min(u.day) AS oldest FROM rssd_ai_usage u JOIN rssd_site_access a ON a."siteId"=u."siteId" WHERE a."orgId"=$1',ctx.orgId)]);
  return {days:period?.days??null,suggested:SUGGESTED,audit:{count:audit.count,oldest:audit.oldest?new Date(audit.oldest).toISOString():null},usage:{count:usage.count,oldest:usage.oldest}};
 }
 // Sets the period, or with `days: null` stops the deleting. What is already older goes at the timer's next call.
 async save(ctx,input){
  admin(ctx);p.object(input,'record period');
  if(input.days===null)await x(this.db,'DELETE FROM rssd_site_record_periods WHERE "orgId"=$1',ctx.orgId);
  else await x(this.db,`INSERT INTO rssd_site_record_periods ("orgId",days) VALUES ($1,$2) ON CONFLICT ("orgId") DO UPDATE SET days=EXCLUDED.days,"updatedAt"=CURRENT_TIMESTAMP`,
   ctx.orgId,p.integer(input.days,'days',LEAST,MOST));
  this.sweptAt=0;
  return this.overview(ctx);
 }
 // Deletes what is older than its organization's period. The backend's timer calls here each minute, and it looks at
 // most once an hour. A count goes by its day, which is the site's own calendar day.
 async sweep(){
  const now=this.services.now();if(this.sweptAt&&now-this.sweptAt<HOUR)return;this.sweptAt=now;
  for(const {orgId,days} of await q(this.db,'SELECT "orgId",days FROM rssd_site_record_periods')){
   const before=new Date(now-days*DAY).toISOString();
   await x(this.db,`DELETE FROM rssd_audit WHERE "orgId"=$1 AND "createdAt"<$2::timestamptz AND ${OURS}`,orgId,before);
   await x(this.db,'DELETE FROM rssd_ai_usage WHERE "siteId" IN (SELECT "siteId" FROM rssd_site_access WHERE "orgId"=$1) AND day<$2',orgId,before.slice(0,10));
  }
 }
}
module.exports={SiteRecords};
