'use strict';
// Keeps the hot lists current (see hot.cjs). Runs only when RSSD_HOT_ENABLED=1
// and a private configuration is present; the HTTP service never imports this
// worker.
const {setTimeout:pause}=require('node:timers/promises');
const {configuration,runDue}=require('./hot.cjs');
const CYCLE_MS=5*60000;
async function main(){
 const config=await configuration();if(!config)throw Error('Hot list configuration is missing');
 const {Client}=require('pg'),client=new Client({connectionString:process.env.DATABASE_URL});await client.connect();
 let stopping=false;const wake=new AbortController();
 for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{stopping=true;wake.abort();});
 try{while(!stopping){
  const current=await configuration();
  if(!current||JSON.stringify(current)!==JSON.stringify(config))break;
  const results=await runDue(client,current),failed=results.filter(result=>result.state==='failed');
  if(results.length)console.log(`Hot lists: ${results.length-failed.length} read, ${failed.length} failed${failed.length?' ('+failed.map(result=>result.sourceId).join(', ')+')':''}`);
  if(!stopping)await pause(CYCLE_MS,null,{signal:wake.signal}).catch(()=>{});
 }}finally{await client.end();}
}
main().catch(()=>{console.error('Hot list worker stopped; inspect the private configuration');process.exitCode=1;});
