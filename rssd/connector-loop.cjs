'use strict';
// The loop every scheduled connector's worker runs (hot lists, site metrics, source activity; see
// CONNECTORS.md). A worker says how often to wake and what one cycle does; which outside addresses are due in a
// cycle stays with the connector and its own ledger, so the loop never decides what is asked or how often.
// The loop owns what the workers used to copy: stopping on a signal, ending when the configuration changes,
// waiting longer after each failed cycle, giving up after several, and reporting each cycle's outcome.
const {setTimeout:pause}=require('node:timers/promises');
const {ConnectorLog,CENTER}=require('./connectors.cjs');

const MINUTE=60000;
// A cycle's error can name a host, an address or a file, so only its code is reported.
function reasonOf(error){
 const code=error?.code;
 return typeof code==='string'&&/^[A-Za-z0-9_]{2,40}$/.test(code)?code:'cycle failed';
}
// How long to wait after the nth failed cycle in a row: retryMs, doubled each time, up to maxRetryMs.
const retryDelay=(failures,retryMs,maxRetryMs)=>Math.min(retryMs*2**Math.min(failures-1,20),maxRetryMs);

/**
 * Runs `cycle` every `cycleMs` until `signal` aborts (returns 'stopped') or `unchanged` answers false (returns
 * 'changed': the worker ends and its supervisor starts it again with the new configuration).
 *
 * A cycle that throws is a failed cycle: `recover` runs (to drop a broken database connection, say), then the
 * loop waits retryMs, doubling up to maxRetryMs, and tries again. After `giveUpAfter` failures in a row the
 * error is thrown, so the process ends and its supervisor restarts it. The first wait is one minute, the
 * supervisor's own restart delay, so a failing worker never asks more often than it did when every failure
 * ended the process. `unchanged` throwing is not retried: a configuration that cannot be read ends the worker.
 *
 * `report({ok,reason})` hears each cycle's outcome and must not throw into the loop (it is guarded). A cycle
 * still running after `overdueMs` is reported once as a failure, and left to finish.
 */
async function runLoop({cycle,cycleMs,signal,unchanged=async()=>true,recover=async()=>{},report=async()=>{},retryMs=MINUTE,maxRetryMs=15*MINUTE,giveUpAfter=5,overdueMs=30*MINUTE,sleep=pause}){
 const tell=async outcome=>{try{await report(outcome);}catch{}};
 const wait=ms=>sleep(ms,null,{signal}).catch(()=>{});
 let failures=0;
 while(!signal.aborted){
  if(!await unchanged())return 'changed';
  const overdue=setTimeout(()=>{void tell({ok:false,reason:`cycle running longer than ${Math.round(overdueMs/MINUTE)} minutes`});},overdueMs);
  overdue.unref?.();
  try{await cycle();}
  catch(error){
   clearTimeout(overdue);failures++;
   await tell({ok:false,reason:reasonOf(error)});
   try{await recover();}catch{}
   if(failures>=giveUpAfter)throw error;
   await wait(retryDelay(failures,retryMs,maxRetryMs));
   continue;
  }
  clearTimeout(overdue);failures=0;
  await tell({ok:true});
  if(!signal.aborted)await wait(cycleMs);
 }
 return 'stopped';
}

/**
 * A worker over the Center's database. `prepare()` returns the settings the worker runs with and throws when
 * the connector is not configured; the worker ends when a later `prepare()` answers differently.
 * `cycle(client,settings)` does one cycle and may return a line for the log. Each cycle's outcome is written to
 * rssd_connector_state as `worker:<connector>`, for `orgId(settings)` (default: the whole Center), so the
 * connector list can tell a worker that stopped from one with nothing to do.
 */
async function runWorker({connector,cycleMs,prepare,cycle,orgId=()=>CENTER,connect=connectDatabase,signal,log=console.log,...loop}){
 const settings=await prepare(),fingerprint=JSON.stringify(settings),owner=orgId(settings);
 let client=null,stop=null;
 if(!signal){stop=new AbortController();signal=stop.signal;for(const name of ['SIGINT','SIGTERM'])process.on(name,()=>stop.abort());}
 const close=async()=>{const open=client;client=null;if(open)await open.end().catch(()=>{});};
 const notes=new ConnectorLog((sql,params)=>client?client.query(sql,params):Promise.reject(Error('No database connection')),{quietMs:0});
 try{
  return await runLoop({...loop,cycleMs,signal,
   unchanged:async()=>JSON.stringify(await prepare())===fingerprint,
   cycle:async()=>{if(!client)client=await connect();const line=await cycle(client,settings);if(line)log(line);},
   // A failure is reported on a fresh connection when the old one is the thing that broke.
   report:async({ok,reason})=>{
    if(ok)return notes.success(owner,'worker:'+connector);
    await close();try{client=await connect();}catch{return;}
    await notes.failure(owner,'worker:'+connector,reason);
   },
   recover:close});
 }finally{await close();}
}
async function connectDatabase(){
 const {Client}=require('pg'),client=new Client({connectionString:process.env.DATABASE_URL});
 // An idle connection that drops must not end the process: the next cycle fails and the loop reconnects.
 client.on('error',()=>{});
 await client.connect();return client;
}

module.exports={runLoop,runWorker,reasonOf,retryDelay};
