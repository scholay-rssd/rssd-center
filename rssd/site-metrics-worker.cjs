'use strict';
// Archives daily site metrics (see site-metrics.cjs). Runs only when
// RSSD_SITE_METRICS_ENABLED=1 and a private configuration is present; the HTTP
// service never imports this worker.
const {setTimeout:pause}=require('node:timers/promises');
const {configuration,runDue}=require('./site-metrics.cjs');
const CYCLE_MS=10*60000;
async function main(){
 const config=await configuration();if(!config)throw Error('Site metrics configuration is missing');
 const {Client}=require('pg'),client=new Client({connectionString:process.env.DATABASE_URL});await client.connect();
 let stopping=false;const wake=new AbortController();
 for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{stopping=true;wake.abort();});
 try{while(!stopping){
  const current=await configuration();
  if(!current||JSON.stringify(current)!==JSON.stringify(config))break;
  for(const result of await runDue(client,current))console.log(`Site metrics ${result.source}: ${result.state}${result.rows!==undefined?' ('+result.rows+' rows)':''}`);
  if(!stopping)await pause(CYCLE_MS,null,{signal:wake.signal}).catch(()=>{});
 }}finally{await client.end();}
}
main().catch(()=>{console.error('Site metrics worker stopped; inspect the private configuration');process.exitCode=1;});
