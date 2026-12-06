'use strict';
// Keeps the activity of the catalogue's feed addresses current (see source-activity.cjs). Runs only when
// RSSD_SOURCES_PROBE_ENABLED=1. The HTTP service never imports this worker.
const {setTimeout:pause}=require('node:timers/promises');
const {settings,runDue}=require('./source-activity.cjs');
const CYCLE_MS=5*60000;
async function main(){
 const {intervalHours}=settings();
 const {Client}=require('pg'),client=new Client({connectionString:process.env.DATABASE_URL});await client.connect();
 let stopping=false;const wake=new AbortController();
 for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{stopping=true;wake.abort();});
 try{while(!stopping){
  const result=await runDue(client,{intervalHours});
  if(result.checked)console.log(`Source activity: ${result.checked} asked, ${result.failed} failed, ${result.waiting} waiting for a later cycle`);
  if(!stopping)await pause(CYCLE_MS,null,{signal:wake.signal}).catch(()=>{});
 }}finally{await client.end();}
}
main().catch(()=>{console.error('Source activity worker stopped; inspect RSSD_SOURCES_PROBE_HOURS and the database');process.exitCode=1;});
