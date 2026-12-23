'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {runLoop,runWorker,reasonOf,retryDelay}=require('./connector-loop.cjs');
const {connectorsStatus}=require('./connectors.cjs');

const MINUTE=60000;
// A clock the loop sleeps on: every wait is recorded and returns at once; `stopAfter` waits abort the loop.
function clock(stopAfter=Infinity){
 const stop=new AbortController(),waits=[];
 return {signal:stop.signal,waits,stop,sleep:async ms=>{waits.push(ms);if(waits.length>=stopAfter)stop.abort();}};
}

test('a healthy loop runs a cycle, reports it and sleeps one interval, until it is stopped',async()=>{
 const c=clock(3),reports=[];let cycles=0;
 const ended=await runLoop({cycle:async()=>{cycles++;},cycleMs:5*MINUTE,signal:c.signal,sleep:c.sleep,report:async outcome=>{reports.push(outcome);}});
 assert.equal(ended,'stopped');assert.equal(cycles,3);assert.deepEqual(c.waits,[5*MINUTE,5*MINUTE,5*MINUTE]);assert.deepEqual(reports,[{ok:true},{ok:true},{ok:true}]);
 // Stopped before it starts: no cycle at all.
 const stopped=new AbortController();stopped.abort();
 assert.equal(await runLoop({cycle:async()=>{throw Error('must not run');},cycleMs:1,signal:stopped.signal}),'stopped');
});

test('a failed cycle waits one minute, then longer each time, and a success returns to the interval',async()=>{
 const c=clock(7),reports=[],recovered=[];let cycles=0;
 const cycle=async()=>{cycles++;if(cycles<=4)throw Object.assign(Error('connect ECONNREFUSED 192.0.2.7:5432'),{code:'ECONNREFUSED'});};
 await runLoop({cycle,cycleMs:5*MINUTE,signal:c.signal,sleep:c.sleep,report:async outcome=>{reports.push(outcome);},recover:async()=>{recovered.push(cycles);}});
 assert.deepEqual(c.waits,[MINUTE,2*MINUTE,4*MINUTE,8*MINUTE,5*MINUTE,5*MINUTE,5*MINUTE]);
 assert.deepEqual(recovered,[1,2,3,4]);
 assert.deepEqual(reports.slice(0,5),[{ok:false,reason:'ECONNREFUSED'},{ok:false,reason:'ECONNREFUSED'},{ok:false,reason:'ECONNREFUSED'},{ok:false,reason:'ECONNREFUSED'},{ok:true}]);
 assert(!JSON.stringify(reports).includes('192.0.2.7'));
 assert.deepEqual([1,2,3,4,5,6,30].map(n=>retryDelay(n,MINUTE,15*MINUTE)/MINUTE),[1,2,4,8,15,15,15]);
});

test('the fifth failure in a row ends the loop with the error, and a broken report or recovery does not',async()=>{
 const c=clock();let cycles=0;
 await assert.rejects(runLoop({cycle:async()=>{cycles++;throw Error('database is away');},cycleMs:MINUTE,signal:c.signal,sleep:c.sleep,
  report:async()=>{throw Error('report failed');},recover:async()=>{throw Error('recover failed');}}),/database is away/);
 assert.equal(cycles,5);assert.deepEqual(c.waits,[MINUTE,2*MINUTE,4*MINUTE,8*MINUTE]);
});

test('changed settings end the loop cleanly, and unreadable settings end it with the error',async()=>{
 const c=clock();let asked=0,cycles=0;
 assert.equal(await runLoop({cycle:async()=>{cycles++;},cycleMs:MINUTE,signal:c.signal,sleep:c.sleep,unchanged:async()=>++asked<3}),'changed');assert.equal(cycles,2);
 await assert.rejects(runLoop({cycle:async()=>{cycles++;},cycleMs:MINUTE,signal:c.signal,sleep:c.sleep,unchanged:async()=>{throw Error('configuration must be a private file');}}),/private file/);
 assert.equal(cycles,2);
});

test('a cycle that runs too long is reported once and left to finish',async()=>{
 const c=clock(1),reports=[];
 await runLoop({cycle:()=>new Promise(resolve=>setTimeout(resolve,60)),cycleMs:MINUTE,overdueMs:20,signal:c.signal,sleep:c.sleep,report:async outcome=>{reports.push(outcome);}});
 assert.deepEqual(reports,[{ok:false,reason:'cycle running longer than 0 minutes'},{ok:true}]);
});

test('only the code of an error is reported',()=>{
 assert.equal(reasonOf(Object.assign(Error('getaddrinfo ENOTFOUND db.private.example'),{code:'ENOTFOUND'})),'ENOTFOUND');
 assert.equal(reasonOf(Object.assign(Error('terminating connection'),{code:'57P01'})),'57P01');
 assert.equal(reasonOf(Error('open /config/rssd/hot.json failed')),'cycle failed');
 assert.equal(reasonOf(Object.assign(Error('x'),{code:'has spaces and /paths'})),'cycle failed');assert.equal(reasonOf(null),'cycle failed');
});

// A database that remembers what the worker wrote and can be told to break.
function fakeDatabase(){
 const state={connections:0,ended:0,writes:[],broken:false};
 const connect=async()=>{
  if(state.broken)throw Error('database is away');
  state.connections++;
  return {query:async(sql,params)=>{if(/rssd_connector_state/.test(sql))state.writes.push({failure:/"lastFailureAt"/.test(sql.split('VALUES')[0]),params});return {rows:[]};},end:async()=>{state.ended++;}};
 };
 return {state,connect};
}

test('a worker reads its settings, runs cycles on one connection and records each under its own name',async()=>{
 const c=clock(2),db=fakeDatabase(),lines=[],seen=[];
 const ended=await runWorker({connector:'hot',cycleMs:5*MINUTE,orgId:settings=>settings.orgId,prepare:async()=>({orgId:'fixture-org',interval:30}),
  cycle:async(client,settings)=>{seen.push(settings);await client.query('SELECT 1',[]);return seen.length===1?'Hot lists: 2 read, 0 failed':null;},connect:db.connect,signal:c.signal,sleep:c.sleep,log:line=>lines.push(line)});
 assert.equal(ended,'stopped');assert.deepEqual(seen,[{orgId:'fixture-org',interval:30},{orgId:'fixture-org',interval:30}]);assert.deepEqual(lines,['Hot lists: 2 read, 0 failed']);
 assert.equal(db.state.connections,1);assert.equal(db.state.ended,1);
 assert.deepEqual(db.state.writes.map(write=>[write.failure,write.params[0],write.params[1]]),[[false,'fixture-org','worker:hot'],[false,'fixture-org','worker:hot']]);
});

test('a worker whose cycle fails reports it on a fresh connection, reconnects and carries on; one without an organization reports for the whole Center',async()=>{
 const c=clock(3),db=fakeDatabase();let cycles=0;
 await runWorker({connector:'sources',cycleMs:5*MINUTE,prepare:async()=>({intervalHours:12}),
  cycle:async()=>{if(++cycles===1)throw Object.assign(Error('Connection terminated unexpectedly'),{code:'ECONNRESET'});},connect:db.connect,signal:c.signal,sleep:c.sleep});
 assert.deepEqual(c.waits,[MINUTE,5*MINUTE,5*MINUTE]);
 assert.deepEqual(db.state.writes.map(write=>[write.failure,write.params[0],write.params[1],write.params[3]]),[[true,'*','worker:sources','ECONNRESET'],[false,'*','worker:sources',undefined],[false,'*','worker:sources',undefined]]);
 // First connection, the one that reported the failure, and the one the next cycle opened.
 assert.equal(db.state.connections,3);assert.equal(db.state.ended,3);
});

test('a worker ends when its settings change, and does not start without them',async()=>{
 const c=clock(),db=fakeDatabase();let reads=0,cycles=0;
 assert.equal(await runWorker({connector:'hot',cycleMs:MINUTE,prepare:async()=>({orgId:'fixture-org',interval:++reads<3?30:60}),cycle:async()=>{cycles++;},connect:db.connect,signal:c.signal,sleep:c.sleep}),'changed');
 assert.equal(cycles,1);assert.equal(db.state.ended,1);
 await assert.rejects(runWorker({connector:'hot',cycleMs:MINUTE,prepare:async()=>{throw Error('Hot list configuration is missing');},cycle:async()=>{cycles++;},connect:db.connect,signal:c.signal,sleep:c.sleep}),/missing/);
 assert.equal(cycles,1);
});

test('the connector list shows a worker whose last cycle failed, and one that went quiet',async()=>{
 const NOW=Date.parse('2026-12-23T04:00:00Z'),at=minutes=>new Date(NOW-minutes*MINUTE),owner={admin:true,orgId:'fixture-org'};
 const catalog=[{present:1}],activity=[{addresses:4,failing:0,ok:at(10),checked:at(10),failed:null}];
 const list=async worker=>Object.fromEntries((await connectorsStatus({db:{$queryRawUnsafe:async sql=>sql.includes('rssd_connector_state')?(worker?[{orgId:'*',connector:'worker:sources',...worker}]:[]):sql.includes('rssd_source_catalogs')?catalog:sql.includes('rssd_source_activity')?activity:[]}},
  owner,{env:{RSSD_SOURCES_PROBE_ENABLED:'1'},now:NOW})).map(entry=>[entry.id,entry]));
 assert.equal((await list(null)).sources.state,'healthy');
 assert.equal((await list({lastSuccessAt:at(4),lastFailureAt:at(300),lastError:'ECONNRESET',failures:0})).sources.state,'healthy');
 const failed=(await list({lastSuccessAt:at(40),lastFailureAt:at(2),lastError:'ECONNRESET',failures:3})).sources;
 assert.equal(failed.state,'failed');assert.equal(failed.lastError,'采集进程出错：ECONNRESET');assert.equal(failed.lastFailureAt,at(2).toISOString());
 const quiet=(await list({lastSuccessAt:at(90),lastFailureAt:null,lastError:null,failures:0})).sources;
 assert.equal(quiet.state,'stale');assert.equal(quiet.detail,'4 个地址；采集进程没有在运行');
 // Switched off, the connector reads as disabled whatever its worker last said.
 const off=Object.fromEntries((await connectorsStatus({db:{$queryRawUnsafe:async sql=>sql.includes('rssd_connector_state')?[{orgId:'*',connector:'worker:sources',lastSuccessAt:at(900),lastFailureAt:null,lastError:null,failures:0}]:sql.includes('rssd_source_catalogs')?catalog:sql.includes('rssd_source_activity')?activity:[]}},owner,{env:{},now:NOW})).map(entry=>[entry.id,entry]));
 assert.equal(off.sources.state,'disabled');
});
