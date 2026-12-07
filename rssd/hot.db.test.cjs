'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),fsp=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Pool}=require('pg'),m=require('./hot.cjs');
const NOW=Date.parse('2026-12-06T04:30:00Z'),MINUTE=60000;
let pool,directory;
before(async()=>{
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('Tests require a dedicated rssd_*test database');
 pool=new Pool({...config,max:4});
 for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await pool.query(sql);
 directory=await fsp.mkdtemp(path.join(os.tmpdir(),'rssd-hot-db-'));
});
after(async()=>{if(pool)await pool.end();if(directory)await fsp.rm(directory,{recursive:true,force:true});});

async function setup(sources=['weibo','zhihu']){
 const orgId='org-'+randomUUID(),file=path.join(directory,orgId+'.json');
 const write=value=>fsp.writeFile(file,JSON.stringify({orgId,endpoint:'http://newsnow.example:4444',sources,...value}),{mode:0o600});
 await write({});
 const store={db:{$queryRawUnsafe:async(sql,...v)=>(await pool.query(sql,v)).rows}};
 return {orgId,file,write,config:await m.configuration(file),client:await pool.connect(),store,ctx:{admin:true,orgId}};
}
// A NewsNow that answers each board from `boards`: an array is a list of titles, a number an HTTP status.
function newsnow(boards){
 const asked=[];
 return {asked,fetchImpl:async url=>{
  const id=new URL(url).searchParams.get('id'),board=boards[id];asked.push(id);
  if(typeof board==='number')return new Response(JSON.stringify({error:true}),{status:board});
  return new Response(JSON.stringify({status:'success',id,updatedTime:NOW,items:board.map(title=>({id:title,title,url:'https://example.com/'+encodeURIComponent(title),extra:{info:title+' 热度'}}))}));
 }};
}

test('reads keep what was first seen, move the latest list and mark newcomers',async()=>{
 const {file,config,client,store,ctx}=await setup();
 try{
  const reader=at=>new m.RssdHot({configFile:file,now:()=>at}).feed(store,ctx);
  const waiting=await reader(NOW);
  assert.equal(waiting.configured,true);assert.deepEqual(waiting.sources.map(source=>source.state),['waiting','waiting']);assert.deepEqual(waiting.lists,[]);

  const first=newsnow({weibo:['甲','乙','丙'],zhihu:['子','丑']});
  assert.deepEqual(await m.runDue(client,config,{fetchImpl:first.fetchImpl,now:NOW}),[{sourceId:'weibo',state:'ready',items:3},{sourceId:'zhihu',state:'ready',items:2}]);
  assert.deepEqual(await m.due(client,config,NOW+10*MINUTE),[]);
  assert.deepEqual(await m.runDue(client,config,{fetchImpl:first.fetchImpl,now:NOW+10*MINUTE}),[]);assert.deepEqual(first.asked,['weibo','zhihu']);
  let feed=await reader(NOW+10*MINUTE);
  // Everything is new on the first read, so nothing is marked as a newcomer.
  assert.deepEqual(feed.lists[0].items.map(item=>[item.rank,item.title,item.fresh]),[[1,'甲',false],[2,'乙',false],[3,'丙',false]]);
  assert.equal(feed.lists[0].items[0].info,'甲 热度');assert.equal(feed.sources[0].listedAt,new Date(NOW).toISOString());

  // Half an hour later 丙 leads, 甲 falls, 乙 is gone and 丁 arrives; zhihu fails.
  const later=NOW+30*MINUTE;
  assert.deepEqual(await m.due(client,config,later),['weibo','zhihu']);
  assert.deepEqual(await m.runDue(client,config,{fetchImpl:newsnow({weibo:['丙','丁','甲'],zhihu:500}).fetchImpl,now:later}),
   [{sourceId:'weibo',state:'ready',items:3},{sourceId:'zhihu',state:'failed',error:'NewsNow answered HTTP 500'}]);
  feed=await reader(later+MINUTE);
  assert.deepEqual(feed.lists[0].items.map(item=>[item.rank,item.title,item.bestRank,item.fresh]),[[1,'丙',1,false],[2,'丁',2,true],[3,'甲',1,false]]);
  assert.equal(feed.lists[0].items[2].firstSeenAt,new Date(NOW).toISOString());
  assert.deepEqual(feed.sources.map(source=>[source.id,source.name,source.state,source.items,source.error]),[['weibo','微博','ready',3,null],['zhihu','知乎','failed',2,'NewsNow answered HTTP 500']]);
  // The failed board keeps its last list.
  assert.deepEqual(feed.lists[1].items.map(item=>item.title),['子','丑']);assert.equal(feed.sources[1].lastSuccessAt,new Date(NOW).toISOString());
  // A newcomer stops being one after two intervals, and a board nobody read for three is stale.
  assert.equal((await reader(later+61*MINUTE)).lists[0].items[1].fresh,false);
  assert.equal((await reader(later+91*MINUTE)).sources[0].state,'stale');
  const {rows}=await pool.query('SELECT failures FROM rssd_hot_sources WHERE "orgId"=$1 AND "sourceId"=\'zhihu\'',[ctx.orgId]);assert.equal(rows[0].failures,1);
 }finally{client.release();}
});

test('old titles and boards that left the configuration are dropped',async()=>{
 const {orgId,file,write,config,client,store,ctx}=await setup();
 try{
  await m.runDue(client,config,{fetchImpl:newsnow({weibo:['旧','久'],zhihu:['子']}).fetchImpl,now:NOW});
  const week=NOW+7*86400000+MINUTE;
  await write({sources:['weibo']});const narrowed=await m.configuration(file);
  await m.runDue(client,narrowed,{fetchImpl:newsnow({weibo:['久','新']}).fetchImpl,now:week});
  const {rows}=await pool.query('SELECT "sourceId",title FROM rssd_hot_items WHERE "orgId"=$1 ORDER BY rank',[orgId]);
  assert.deepEqual(rows,[{sourceId:'weibo',title:'久'},{sourceId:'weibo',title:'新'}]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM rssd_hot_sources WHERE "orgId"=$1',[orgId])).rows[0].n,1);
  const feed=await new m.RssdHot({configFile:file,now:()=>week}).feed(store,ctx);
  assert.deepEqual(feed.sources.map(source=>source.id),['weibo']);assert.deepEqual(feed.lists[0].items.map(item=>[item.title,item.fresh]),[['久',false],['新',true]]);
 }finally{client.release();}
});

test('only the owner of the configured organization reads the lists',async()=>{
 const {file,config,client,store,ctx}=await setup(['weibo']);
 try{
  await m.runDue(client,config,{fetchImpl:newsnow({weibo:['甲']}).fetchImpl,now:NOW});
  const reader=new m.RssdHot({configFile:file,now:()=>NOW});
  assert.deepEqual(await reader.feed(store,{admin:true,orgId:'org-'+randomUUID()}),{configured:false,sources:[],lists:[]});
  await assert.rejects(reader.feed(store,{admin:false,orgId:ctx.orgId}),{status:403});
  assert.deepEqual(await new m.RssdHot({configFile:''}).feed(store,ctx),{configured:false,sources:[],lists:[]});
 }finally{client.release();}
});
