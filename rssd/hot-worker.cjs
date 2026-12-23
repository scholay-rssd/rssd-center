'use strict';
// Keeps the hot lists current (see hot.cjs). Runs only when RSSD_HOT_ENABLED=1
// and a private configuration is present; the HTTP service never imports this
// worker. The loop is the shared one (connector-loop.cjs).
const {runWorker}=require('./connector-loop.cjs');
const {configuration,runDue}=require('./hot.cjs');
runWorker({connector:'hot',cycleMs:5*60000,orgId:config=>config.orgId,
 prepare:async()=>{const config=await configuration();if(!config)throw Error('Hot list configuration is missing');return config;},
 cycle:async(client,config)=>{
  const results=await runDue(client,config),failed=results.filter(result=>result.state==='failed');
  return results.length?`Hot lists: ${results.length-failed.length} read, ${failed.length} failed${failed.length?' ('+failed.map(result=>result.sourceId).join(', ')+')':''}`:null;
 },
}).catch(()=>{console.error('Hot list worker stopped; inspect the private configuration');process.exitCode=1;});
