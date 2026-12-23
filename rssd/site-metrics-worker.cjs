'use strict';
// Archives daily site metrics (see site-metrics.cjs). Runs only when
// RSSD_SITE_METRICS_ENABLED=1 and a private configuration is present; the HTTP
// service never imports this worker. The loop is the shared one (connector-loop.cjs).
const {runWorker}=require('./connector-loop.cjs');
const {configuration,runDue}=require('./site-metrics.cjs');
runWorker({connector:'site-metrics',cycleMs:10*60000,orgId:config=>config.orgId,
 prepare:async()=>{const config=await configuration();if(!config)throw Error('Site metrics configuration is missing');return config;},
 cycle:async(client,config)=>(await runDue(client,config)).map(result=>`Site metrics ${result.source}: ${result.state}${result.rows!==undefined?' ('+result.rows+' rows)':''}`).join('\n')||null,
}).catch(()=>{console.error('Site metrics worker stopped; inspect the private configuration');process.exitCode=1;});
