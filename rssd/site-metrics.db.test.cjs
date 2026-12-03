'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),fsp=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Pool}=require('pg'),m=require('./site-metrics.cjs');
const NOW=Date.parse('2026-12-03T00:30:00Z');
let pool,directory;
before(async()=>{
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('Tests require a dedicated rssd_*test database');
 pool=new Pool({...config,max:4});
 for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await pool.query(sql);
 directory=await fsp.mkdtemp(path.join(os.tmpdir(),'rssd-site-metrics-db-'));
});
after(async()=>{if(pool)await pool.end();if(directory)await fsp.rm(directory,{recursive:true,force:true});});

async function setup(){
 const orgId='org-'+randomUUID(),file=path.join(directory,orgId+'.json');
 // GA4 is configured (the key is never read here); Clarity is not.
 await fsp.writeFile(file,JSON.stringify({orgId,sites:[{siteId:'today',origin:'https://today.example.com'}],ga4:{propertyId:'123',keyFile:path.join(directory,'unused-key.json')}}),{mode:0o600});
 const config=await m.configuration(file),client=await pool.connect();
 const store={db:{$queryRawUnsafe:async(sql,...v)=>(await pool.query(sql,v)).rows}};
 return {orgId,file,config,client,store};
}
const result=(rows,views)=>({source:'ga4',windowStart:'2026-11-30',windowEnd:'2026-12-02',truncated:false,quota:{requests:3},rows:rows.map(([day,p,v=views])=>({day,siteId:'today',path:p,segment:'',metrics:{screenPageViews:v,activeUsers:2,sessions:3,userEngagementDuration:60}}))});

test('a refetch replaces its window instead of adding to it, and pages link to published works',async()=>{
 const {orgId,file,config,client,store}=await setup();
 try{
  const first=await m.recordedRun(client,config,'ga4',{windowStart:'2026-11-30',windowEnd:'2026-12-02'},async()=>result([['2026-12-02','*'],['2026-12-02','/news/a/'],['2026-11-30','/old/']],10));
  assert.equal(first.state,'succeeded');
  await m.recordedRun(client,config,'ga4',{windowStart:'2026-11-30',windowEnd:'2026-12-02'},async()=>result([['2026-12-02','*'],['2026-12-02','/news/a/']],25));
  const {rows}=await pool.query('SELECT path,(metrics->>\'screenPageViews\')::int AS views FROM rssd_site_metrics_daily WHERE "orgId"=$1 ORDER BY path',[orgId]);
  assert.deepEqual(rows,[{path:'*',views:25},{path:'/news/a/',views:25}]);
  assert.deepEqual(await m.due(client,config,NOW),[]); // GA4 already done today; Clarity not configured.

  await pool.query('INSERT INTO rssd_works ("orgId",id,"workspaceId","sectionId") VALUES ($1,\'w1\',\'ws\',\'news\')',[orgId]);
  await pool.query('INSERT INTO rssd_editions ("orgId","workId",locale,revision,payload,hash) VALUES ($1,\'w1\',\'zh\',1,$2,\'h1\'),($1,\'w1\',\'zh\',2,$3,\'h2\')',[orgId,JSON.stringify({title:'旧标题'}),JSON.stringify({title:'新标题'})]);
  await pool.query('INSERT INTO rssd_publications ("orgId",id,"workId","workspaceId",locale,revision,"destinationId",state,payload,receipt) VALUES ($1,\'p1\',\'w1\',\'ws\',\'zh\',2,\'d1\',\'published\',\'{}\',$2)',[orgId,JSON.stringify({url:'https://today.example.com/news/a'})]);
  const reader=new m.RssdSiteMetrics({configFile:file,now:()=>NOW}),ctx={admin:true,orgId};
  const overview=await reader.overview(store,ctx,{days:'7'});
  assert.equal(overview.sites[0].current.views,25);assert.equal(overview.freshness.ga4.state,'healthy');assert.equal(overview.freshness.clarity.state,'not_configured');
  const site=await reader.site(store,ctx,'today',{days:'7'});
  assert.deepEqual(site.pages[0].work,{workId:'w1',locale:'zh',title:'新标题'});assert.equal(site.pages[0].scrollDepth,null);
  const other=await reader.overview(store,{admin:true,orgId:'org-'+randomUUID()},{days:'7'});assert.equal(other.configured,false);
 }finally{client.release();}
});

test('a failed run is recorded and leaves earlier data untouched',async()=>{
 const {orgId,config,client}=await setup();
 try{
  await m.recordedRun(client,config,'ga4',{windowStart:'2026-11-30',windowEnd:'2026-12-02'},async()=>result([['2026-12-02','*']],10));
  const failed=await m.recordedRun(client,config,'ga4',{windowStart:'2026-11-30',windowEnd:'2026-12-02'},async()=>{throw Error('GA4 report failed (HTTP 500)');});
  assert.equal(failed.state,'failed');
  const {rows}=await pool.query('SELECT state,error FROM rssd_site_metrics_runs WHERE "orgId"=$1 ORDER BY state',[orgId]);
  assert.deepEqual(rows.map(r=>r.state),['failed','succeeded']);assert.equal(rows[0].error,'GA4 report failed (HTTP 500)');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM rssd_site_metrics_daily WHERE "orgId"=$1',[orgId])).rows[0].n,1);
 }finally{client.release();}
});
