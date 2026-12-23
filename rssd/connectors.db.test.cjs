'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Pool}=require('pg'),{ConnectorLog,connectorsStatus}=require('./connectors.cjs');
const NOW=Date.parse('2026-12-23T04:00:00Z'),MINUTE=60000,at=minutes=>new Date(NOW-minutes*MINUTE).toISOString();
let pool,store;
before(async()=>{
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('Tests require a dedicated rssd_*test database');
 pool=new Pool({...config,max:4});
 for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await pool.query(sql);
 store={db:{$queryRawUnsafe:async(sql,...values)=>(await pool.query(sql,values)).rows}};
});
after(async()=>{if(pool)await pool.end();});
const byId=list=>Object.fromEntries(list.map(entry=>[entry.id,entry]));
const fresh=()=>({admin:true,orgId:'org-'+randomUUID()});

test('the log keeps one row per connector: the last success, the last failure and the failures in a row',async()=>{
 const ctx=fresh();let now=NOW-10*MINUTE;
 const log=new ConnectorLog((sql,params)=>pool.query(sql,params),{now:()=>now});
 const row=async()=>(await pool.query('SELECT "lastSuccessAt","lastFailureAt","lastError",failures FROM rssd_connector_state WHERE "orgId"=$1 AND connector=$2',[ctx.orgId,'minicod'])).rows[0];
 await log.failure(ctx.orgId,'minicod','暂时连不上 Minicod');now+=MINUTE;await log.failure(ctx.orgId,'minicod','Minicod 暂时不可用');
 let value=await row();assert.equal(value.failures,2);assert.equal(value.lastError,'Minicod 暂时不可用');assert.equal(value.lastSuccessAt,null);assert.equal(value.lastFailureAt.toISOString(),at(9));
 now+=MINUTE;await log.success(ctx.orgId,'minicod');
 value=await row();assert.equal(value.failures,0);assert.equal(value.lastSuccessAt.toISOString(),at(8));assert.equal(value.lastFailureAt.toISOString(),at(9));assert.equal(value.lastError,'Minicod 暂时不可用');
 assert.equal((await pool.query('SELECT count(*)::integer AS n FROM rssd_connector_state WHERE "orgId"=$1',[ctx.orgId])).rows[0].n,1);
});

test('the list reads each connector from the tables it already keeps',async()=>{
 const ctx=fresh(),other=fresh(),org=ctx.orgId;
 await pool.query('INSERT INTO rssd_ai_upstreams ("orgId","baseUrl") VALUES ($1,$2)',[org,'https://models.example/v1']);
 await pool.query(`INSERT INTO rssd_connector_state ("orgId",connector,"lastSuccessAt","lastFailureAt","lastError",failures) VALUES ($1,'site-ai',$2,$3,'模型上游返回 HTTP 500',0),($4,'site-ai',NULL,$3,'另一个组织的失败',4)`,[org,at(2),at(50),other.orgId]);
 // Sources: a catalogue, two addresses, one failing.
 await pool.query('INSERT INTO rssd_source_catalogs ("orgId",hash,catalog,"uploadedBy") VALUES ($1,$2,$3::jsonb,$4)',[org,'hash','{"spaces":[]}','owner']);
 await pool.query(`INSERT INTO rssd_source_activity ("orgId","urlHash",url,"checkedAt","okAt",failures,"httpStatus",error) VALUES ($1,'a','https://a.example/feed',$2,$2,0,200,NULL),($1,'b','https://b.example/feed',$3,$4,2,403,'HTTP 403')`,[org,at(30),at(20),at(900)]);
 // Publications: a site destination that published and later failed, and a disabled forum.
 for(const [id,kind,enabled] of [['site-a','site',true],['site-b','site',false],['forum','discourse',false]])
  await pool.query('INSERT INTO rssd_destinations ("orgId",id,name,kind,"workspaceIds",config,enabled) VALUES ($1,$2,$2,$3,$4::jsonb,$5::jsonb,$6)',[org,id,kind,'["a"]','{}',enabled]);
 const publication=(id,destination,state,updated,error=null,receipt='{}')=>pool.query(`INSERT INTO rssd_publications ("orgId",id,"workId","workspaceId",locale,revision,"destinationId",state,payload,receipt,error,"updatedAt")
  VALUES ($1,$2,$2,'a','en',1,$3,$4,'{}'::jsonb,$5::jsonb,$6,$7)`,[org,id,destination,state,receipt,error,updated]);
 await publication('p1','site-a','published',at(40));await publication('p2','site-a','blocked',at(15),'Destination rejected the publication (HTTP 401)','{"failureCode":"destination_auth"}');
 await publication('p3','site-a','superseded',at(5),'A newer revision is already published');
 const list=byId(await connectorsStatus(store,ctx,{env:{RSSD_SOURCES_PROBE_ENABLED:'1',RSSD_DISPATCH_ENABLED:'1'},now:NOW}));
 assert.deepEqual({state:list['site-ai'].state,ok:list['site-ai'].lastSuccessAt,failed:list['site-ai'].lastFailureAt,error:list['site-ai'].lastError},{state:'healthy',ok:at(2),failed:at(50),error:null});
 assert.deepEqual({state:list.sources.state,ok:list.sources.lastSuccessAt,failed:list.sources.lastFailureAt,detail:list.sources.detail,schedule:list.sources.schedule},
  {state:'healthy',ok:at(30),failed:at(20),detail:'2 个地址，1 个读取失败',schedule:'每个地址 12 小时'});
 const site=list['publish-site'];
 assert.deepEqual({state:site.state,ok:site.lastSuccessAt,failed:site.lastFailureAt,error:site.lastError,detail:site.detail},
  {state:'failed',ok:at(40),failed:at(15),error:'destination_auth：Destination rejected the publication (HTTP 401)',detail:'2 个去向，1 个已停用，1 条发布需要处理'});
 assert.equal(list['publish-discourse'].state,'disabled');assert.equal(list['publish-postiz'].state,'not_configured');
 assert.equal(list['site-metrics-ga4'].state,'not_configured');assert.equal(list.hot.state,'not_configured');
 // The other organization sees only its own.
 const theirs=byId(await connectorsStatus(store,other,{env:{RSSD_SOURCES_PROBE_ENABLED:'1',RSSD_DISPATCH_ENABLED:'1'},now:NOW}));
 assert.equal(theirs['site-ai'].state,'not_configured');assert.equal(theirs.sources.state,'not_configured');assert.equal(theirs['publish-site'].state,'not_configured');
 // Sources with the probe switched off, and with no address asked for five intervals.
 assert.equal(byId(await connectorsStatus(store,ctx,{env:{},now:NOW})).sources.state,'disabled');
 assert.equal(byId(await connectorsStatus(store,ctx,{env:{RSSD_SOURCES_PROBE_ENABLED:'1'},now:NOW+61*3600000})).sources.state,'stale');
});

test('a worker on the shared loop records its cycles, and the list shows a worker that failed',async()=>{
 const {runWorker}=require('./connector-loop.cjs'),ctx=fresh(),stop=new AbortController();let cycles=0;
 const connect=async()=>{const client=await pool.connect();return {query:(sql,params)=>client.query(sql,params),end:async()=>client.release()};};
 await pool.query('INSERT INTO rssd_source_catalogs ("orgId",hash,catalog,"uploadedBy") VALUES ($1,$2,$3::jsonb,$4)',[ctx.orgId,'hash','{"spaces":[]}','owner']);
 await pool.query(`INSERT INTO rssd_source_activity ("orgId","urlHash",url,"checkedAt","okAt",failures,"httpStatus") VALUES ($1,'a','https://a.example/feed',$2,$2,0,200)`,[ctx.orgId,new Date().toISOString()]);
 const run=fail=>runWorker({connector:'sources',cycleMs:60000,orgId:()=>ctx.orgId,prepare:async()=>({intervalHours:12}),connect,signal:stop.signal,sleep:async()=>{stop.abort();},
  cycle:async client=>{cycles++;await client.query('SELECT 1');if(fail)throw Object.assign(Error('read failed at 192.0.2.7'),{code:'ECONNRESET'});}});
 assert.equal(await run(false),'stopped');
 const state=async()=>byId(await connectorsStatus(store,ctx,{env:{RSSD_SOURCES_PROBE_ENABLED:'1'},now:Date.now()})).sources;
 assert.equal((await state()).state,'healthy');
 stop.abort();const again=new AbortController();
 await runWorker({connector:'sources',cycleMs:60000,orgId:()=>ctx.orgId,prepare:async()=>({intervalHours:12}),connect,signal:again.signal,sleep:async()=>{again.abort();},
  cycle:async()=>{cycles++;throw Object.assign(Error('read failed at 192.0.2.7'),{code:'ECONNRESET'});}});
 const failed=await state();assert.equal(failed.state,'failed');assert.equal(failed.lastError,'采集进程出错：ECONNRESET');assert.equal(cycles,2);
 const row=(await pool.query(`SELECT "lastError",failures FROM rssd_connector_state WHERE "orgId"=$1 AND connector='worker:sources'`,[ctx.orgId])).rows[0];
 assert.deepEqual(row,{lastError:'ECONNRESET',failures:1});
});
