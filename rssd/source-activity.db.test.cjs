'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI. Every feed here is made up.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Pool}=require('pg'),m=require('./source-activity.cjs'),{RssdSources}=require('./sources.cjs');
const NOW=Date.parse('2026-12-06T04:30:00Z'),HOUR=3600000,DAY=86400000;
let pool,db;
before(async()=>{
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('Tests require a dedicated rssd_*test database');
 pool=new Pool({...config,max:4});
 for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await pool.query(sql);
 db={$queryRawUnsafe:async(sql,...v)=>(await pool.query(sql,v)).rows,$executeRawUnsafe:async(sql,...v)=>(await pool.query(sql,v)).rowCount};
});
after(async()=>{if(pool)await pool.end();});

const feed=(id,url,extra={})=>({id,url,siteUrl:null,title:'Fixture '+id,folderId:null,sourceType:'rss',archived:false,connectorId:null,...extra});
const A='https://a.example.test/alpha.xml',B='https://a.example.test/beta.xml',C='https://c.example.test/feed',LOCAL='http://127.0.0.1:8765/funding';
const catalogue=(feeds=[feed('alpha',A),feed('beta',B),feed('local',LOCAL,{connectorId:'local'}),feed('old','https://old.example.test/feed',{archived:true})])=>({version:1,workspaces:[
 {spaceId:'research',siteId:'research',name:'研究站',folders:[],feeds},{spaceId:'pets',siteId:'pets',name:'萌宠',folders:[],feeds:[feed('alpha',A),feed('gamma',C)]}]});
const rss=(...days)=>`<rss version="2.0"><channel>${days.map(day=>`<item><title>Never kept</title><pubDate>${new Date(NOW-day*DAY).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`;
// A web that answers each address from `pages`: a string is a feed document, a number an HTTP status, an Error a failed connection.
function web(pages){
 const asked=[];
 return {asked,getImpl:async(address,{validators}={})=>{
  asked.push([address,validators?.etag||null]);
  const page=pages[address];
  if(page instanceof Error)throw page;
  if(typeof page==='number')return {status:page,body:null,etag:null,lastModified:null};
  if(validators?.etag==='"'+page.length+'"')return {status:304,body:null,etag:validators.etag,lastModified:null};
  return {status:200,body:Buffer.from(page),etag:'"'+page.length+'"',lastModified:null};
 }};
}
async function setup(input=catalogue(),env={RSSD_SOURCES_PROBE_ENABLED:'1',RSSD_SOURCES_PROBE_HOURS:'6'}){
 const ctx={admin:true,orgId:'org-'+randomUUID(),userId:'owner-user'},clock={now:NOW},sources=new RssdSources({db},{now:()=>clock.now,env});
 await sources.save(ctx,input);
 const run=(pages,options={})=>{const net=web(pages);return m.runDue(pool,{orgId:ctx.orgId,intervalHours:6,now:clock.now,getImpl:net.getImpl,pauseMs:0,...options}).then(summary=>({summary,asked:net.asked}));};
 const board=async()=>{const value=await sources.board(ctx);return {...value.activity,by:new Map(value.activity.addresses.map(item=>[item.url,item]))};};
 return {ctx,clock,sources,run,board};
}

test('a cycle asks each address once and keeps only its state and the dates of its entries',async()=>{
 const {ctx,clock,run,board}=await setup();
 const before=await board();
 assert.deepEqual([before.enabled,before.intervalHours,before.addresses],[true,6,[]]);
 const first=await run({[A]:rss(1,3,40),[B]:404,[C]:new Error('connect ECONNREFUSED 203.0.113.7:443')});
 assert.deepEqual(first.summary,{checked:3,failed:2,waiting:0});
 // The shared address is asked once, the connector's and the archived one never.
 assert.deepEqual(first.asked.map(call=>call[0]).sort(),[A,B,C]);
 const shown=await board();
 assert.deepEqual(shown.addresses.map(item=>item.url),[A,B,C]);
 assert.deepEqual(shown.by.get(A),{url:A,state:'active',checkedAt:new Date(NOW).toISOString(),okAt:new Date(NOW).toISOString(),failures:0,httpStatus:200,error:null,entries:3,
  latestEntryAt:new Date(NOW-DAY).toISOString(),recent7:2,recent30:2});
 assert.deepEqual([shown.by.get(B).state,shown.by.get(B).httpStatus,shown.by.get(B).error,shown.by.get(B).okAt,shown.by.get(B).latestEntryAt],['failed',404,'The source answered HTTP 404',null,null]);
 assert.deepEqual([shown.by.get(C).state,shown.by.get(C).httpStatus,shown.by.get(C).error],['failed',null,'The source could not be reached']);
 // Nothing of an entry but its date reaches the table.
 const {rows}=await pool.query('SELECT * FROM rssd_source_activity WHERE "orgId"=$1',[ctx.orgId]);
 assert(!JSON.stringify(rows).includes('Never kept'));
 assert.deepEqual(Object.keys(rows[0]).sort(),['checkedAt','dates','entries','error','etag','failures','httpStatus','lastModified','okAt','orgId','url','urlHash']);

 // Nothing is due again until an interval has passed.
 clock.now=NOW+2*HOUR;
 assert.deepEqual((await run({})).summary,{checked:0,failed:0,waiting:0});

 // After one interval the good address is asked with its validators and answers unchanged: its dates stay and age.
 // The failing ones are asked without validators. B answers now, C fails again.
 clock.now=NOW+6*HOUR;
 const second=await run({[A]:rss(1,3,40),[B]:rss(200),[C]:503});
 assert.deepEqual(second.asked.sort(),[[A,'"'+rss(1,3,40).length+'"'],[B,null],[C,null]]);
 assert.deepEqual(second.summary,{checked:3,failed:1,waiting:0});
 const later=await board();
 assert.deepEqual([later.by.get(A).httpStatus,later.by.get(A).entries,later.by.get(A).latestEntryAt,later.by.get(A).checkedAt],[304,3,new Date(NOW-DAY).toISOString(),new Date(clock.now).toISOString()]);
 assert.deepEqual([later.by.get(B).state,later.by.get(B).failures,later.by.get(B).error,later.by.get(B).recent30],['dormant',0,null,0]);
 assert.deepEqual([later.by.get(C).state,later.by.get(C).failures,later.by.get(C).error],['failed',2,'The source answered HTTP 503']);

 // An address that failed twice waits two intervals. A good one that starts failing keeps what was known of its entries.
 clock.now=NOW+12*HOUR;
 const third=await run({[A]:'<html>Sign in</html>',[B]:rss(200),[C]:rss(0)});
 assert.deepEqual(third.asked.map(call=>call[0]).sort(),[A,B]);
 const last=await board();
 assert.deepEqual([last.by.get(A).state,last.by.get(A).error,last.by.get(A).entries,last.by.get(A).latestEntryAt,last.by.get(A).okAt],
  ['failed','The source did not return a feed',3,new Date(NOW-DAY).toISOString(),new Date(NOW+6*HOUR).toISOString()]);
 clock.now=NOW+18*HOUR;
 const fourth=await run({[A]:rss(0,1),[B]:rss(200),[C]:rss(0)});
 // A is asked for the whole document again after its failure.
 assert.deepEqual(fourth.asked.sort(),[[A,null],[B,'"'+rss(200).length+'"'],[C,null]]);
 assert.deepEqual((await board()).addresses.map(item=>item.state),['active','dormant','active']);
});

test('an address that left the catalogue is forgotten, and a cycle takes a bounded number',async()=>{
 const many=Array.from({length:7},(_,i)=>feed('f'+i,`https://many.example.test/${i}.xml`));
 const {ctx,clock,sources,run,board}=await setup(catalogue([...many,feed('solo','https://solo.example.test/feed')]));
 const pages=Object.fromEntries([...many.map(item=>[item.url,rss(2)]),['https://solo.example.test/feed',rss(2)],[A,rss(2)],[C,rss(2)]]);
 // Three addresses of one host per cycle, five in all: the rest wait for a later cycle.
 const first=await run(pages,{hostLimit:3,limit:5});
 assert.deepEqual(first.summary,{checked:5,failed:0,waiting:5});
 assert.equal(first.asked.filter(call=>call[0].includes('many.example.test')).length,3);
 const second=await run(pages,{hostLimit:3,limit:5}),third=await run(pages,{hostLimit:3,limit:5});
 assert.deepEqual([second.summary,third.summary],[{checked:4,failed:0,waiting:1},{checked:1,failed:0,waiting:0}]);
 assert.equal(new Set([...first.asked,...second.asked,...third.asked].map(call=>call[0])).size,10);
 assert.equal((await board()).addresses.length,10);
 // The catalogue is replaced: what is no longer subscribed is dropped on the next cycle, the rest keeps its state.
 await sources.save(ctx,catalogue([many[0]]));
 clock.now=NOW+HOUR;
 assert.deepEqual((await run(pages)).summary,{checked:0,failed:0,waiting:0});
 assert.deepEqual((await board()).addresses.map(item=>item.url),[A,C,many[0].url]);
});

test('the board reads without a worker, and another organization sees nothing of this one',async()=>{
 const {run,board}=await setup(catalogue(),{RSSD_SOURCES_PROBE_HOURS:'soon'});
 await run({[A]:rss(1),[B]:rss(1),[C]:rss(1)});
 const shown=await board();
 // A setting the worker would refuse does not take the board down.
 assert.deepEqual([shown.enabled,shown.intervalHours,shown.addresses.length],[false,null,3]);
 const other=await setup(catalogue(),{});
 assert.deepEqual([(await other.board()).enabled,(await other.board()).intervalHours,(await other.board()).addresses],[false,12,[]]);
 const empty=new RssdSources({db});
 assert.deepEqual(await empty.board({admin:true,orgId:'org-'+randomUUID()}),{uploaded:false,spaces:[]});
 await assert.rejects(empty.board({admin:false,orgId:'org-x'}),/Owner access required/);
});
