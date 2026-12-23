'use strict';
const {admin}=require('./store.cjs');
const {siteMetricsHealth}=require('./site-metrics.cjs');
const {connectorsStatus,backupStatus}=require('./connectors.cjs');
// `connectors` lists every outside service the Center calls (connectors.cjs). `backup` and `siteMetrics` are the
// same facts in their earlier shape, kept for readers that already use them.
async function health(store,ctx,{backupFile=process.env.RSSD_BACKUP_STATUS_FILE,dispatchEnabled=process.env.RSSD_DISPATCH_ENABLED==='1',siteMetricsConfig=process.env.RSSD_SITE_METRICS_CONFIG,now=Date.now(),env=process.env,labels=null,community=null}={}){
 admin(ctx);
 const [demands,publications,workers,works,actions,backup,siteMetrics,connectors]=await Promise.all([
  store.db.$queryRawUnsafe('SELECT state,count(*)::integer AS count FROM rssd_demands WHERE "orgId"=$1 GROUP BY state',ctx.orgId),
  store.db.$queryRawUnsafe('SELECT state,count(*)::integer AS count FROM rssd_publications WHERE "orgId"=$1 GROUP BY state',ctx.orgId),
  store.db.$queryRawUnsafe('SELECT id,name,state,"heartbeatAt" FROM rssd_workers WHERE "orgId"=$1 AND "revokedAt" IS NULL ORDER BY name,id',ctx.orgId),
  store.db.$queryRawUnsafe('SELECT count(*)::integer AS count FROM rssd_works WHERE "orgId"=$1',ctx.orgId),
  store.db.$queryRawUnsafe('SELECT state,count(*)::integer AS count FROM rssd_editorial_actions WHERE "orgId"=$1 GROUP BY state',ctx.orgId),backupStatus(backupFile,now),
  siteMetricsHealth(store,ctx,{configFile:siteMetricsConfig,now}),
  connectorsStatus(store,ctx,{env,now,labels,community,backupFile})
 ]);
 return {checkedAt:new Date(now).toISOString(),dispatchEnabled,works:works[0]?.count||0,demands,publications,actions,
  workers:workers.map(w=>({...w,online:Boolean(w.heartbeatAt)&&now-new Date(w.heartbeatAt).getTime()<120000})),backup,siteMetrics,connectors};
}
module.exports={health,backupStatus};
