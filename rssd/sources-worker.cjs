'use strict';
// Keeps the activity of the catalogue's feed addresses current (see source-activity.cjs). Runs only when
// RSSD_SOURCES_PROBE_ENABLED=1. The HTTP service never imports this worker. The loop is the shared one
// (connector-loop.cjs); the worker serves every organization, so its outcome is recorded for the whole Center.
const {runWorker}=require('./connector-loop.cjs');
const {settings,runDue}=require('./source-activity.cjs');
runWorker({connector:'sources',cycleMs:5*60000,
 prepare:async()=>({intervalHours:settings().intervalHours}),
 cycle:async(client,{intervalHours})=>{
  const result=await runDue(client,{intervalHours});
  return result.checked?`Source activity: ${result.checked} asked, ${result.failed} failed, ${result.waiting} waiting for a later cycle`:null;
 },
}).catch(()=>{console.error('Source activity worker stopped; inspect RSSD_SOURCES_PROBE_HOURS and the database');process.exitCode=1;});
