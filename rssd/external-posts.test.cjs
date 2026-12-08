'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Pool}=require('pg'),{RssdStore}=require('./store.cjs'),{RssdExternalPosts}=require('./external-posts.cjs');
let pool,db,store,posts,contract;
const adapter=client=>({$queryRawUnsafe:async(sql,...v)=>(await client.query(sql,v)).rows,$executeRawUnsafe:async(sql,...v)=>(await client.query(sql,v)).rowCount,
 $transaction:async fn=>{const c=await pool.connect();try{await c.query('BEGIN');const r=await fn(adapter(c));await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}});
before(async()=>{
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('Tests require a dedicated rssd_*test database');
 pool=new Pool({...config,max:8});db=adapter(pool);
 store=new RssdStore(db,{writingDefaults:{catalog:async()=>null,freeze:async()=>null}});
 for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await db.$executeRawUnsafe(sql);
 posts=new RssdExternalPosts(store);contract=await import('./external-posts.mjs');
});
after(async()=>{if(pool)await pool.end();});

async function fixture(){
 const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null};
 for(const id of ['research','pets'])await store.saveWorkspace(owner,{id,name:id,sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
 const device=async(name,workspaceIds=['research'])=>store.authenticate((await store.createWorker(owner,{name,workspaceIds})).token);
 const wang=await device('小王-笔记本'),li=await device('小李-台式机'),outsider=await device('小赵-笔记本',['pets']),workId=randomUUID();
 await store.submit(wang,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',baseRevisions:{'zh-CN':0},editions:[{locale:'zh-CN',title:'倾向得分',bodyMarkdown:'正文。',metadata:{}}]},{publish:false});
 return {owner,wang,li,outsider,workId};
}
const marked=(f,over={})=>({workspaceId:'research',workId:f.workId,locale:'zh-CN',revision:1,destination:'wechat-official-account',kind:'marked',requestKey:randomUUID(),url:'https://mp.example.com/s/abc',account:'研究方法',...over});

test('a record names its maker from the device key, never from the request, and is audited',async()=>{
 const f=await fixture();
 const saved=await posts.record(f.wang,{...marked(f),actor:'device:someone-else',actorName:'假名'});
 assert.equal(saved.actor,'device:'+f.wang.workerId);assert.equal(saved.actorName,'小王-笔记本');
 assert.equal(saved.url,'https://mp.example.com/s/abc');assert.equal(saved.account,'研究方法');assert.equal(saved.kind,'marked');
 assert.ok(contract.externalPostRecord(saved),'what the Center returns is a record the contract reads');
 const audit=await db.$queryRawUnsafe(`SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action='external-post.record'`,f.owner.orgId);
 assert.equal(audit.length,1);assert.equal(audit[0].actor,f.wang.workerId);assert.equal(audit[0].payload.id,saved.id);
 const byOwner=await posts.record(f.owner,marked(f));assert.equal(byOwner.actor,'user:owner');assert.equal(byOwner.actorName,'');
});

test('the same request key returns the first record; a different record under it is refused',async()=>{
 const f=await fixture(),value=marked(f);
 const first=await posts.record(f.wang,value),again=await posts.record(f.wang,value);
 assert.equal(again.id,first.id);
 await assert.rejects(posts.record(f.wang,{...value,url:'https://mp.example.com/s/other'}),{code:'request_conflict'});
 const both=await Promise.all([posts.record(f.li,{...value,requestKey:'same-moment'}),posts.record(f.li,{...value,requestKey:'same-moment'})]);
 assert.equal(both[0].id,both[1].id);
 assert.equal((await posts.list(f.owner,{workId:f.workId})).length,2);
});

test('a record is checked against the contract, the device\'s spaces and the work\'s editions',async()=>{
 const f=await fixture();
 await assert.rejects(posts.record(f.wang,marked(f,{url:'http://mp.example.com/'})),{code:'invalid_url',status:400});
 await assert.rejects(posts.record(f.wang,{...marked(f),kind:'copied',url:undefined,account:undefined}),{code:'invalid_manifestHash'});
 await assert.rejects(posts.record(f.outsider,marked(f)),{code:'forbidden'});
 // A work named under another space: a device of that space is still refused the work, the owner learns of the mismatch.
 await assert.rejects(posts.record(f.outsider,marked(f,{workspaceId:'pets'})),{code:'forbidden'});
 await assert.rejects(posts.record(f.owner,marked(f,{workspaceId:'pets'})),{code:'invalid_workspaceId'});
 await assert.rejects(posts.record(f.wang,marked(f,{revision:2})),{code:'not_found'});
 await assert.rejects(posts.record(f.wang,marked(f,{workId:randomUUID()})),{code:'not_found'});
 await assert.rejects(posts.record({},marked(f)),{code:'unauthorized'});
 const copied=await posts.record(f.wang,{...marked(f),kind:'copied',url:undefined,account:undefined,manifestHash:'a'.repeat(64),style:'site:plain'});
 assert.equal(copied.manifestHash,'a'.repeat(64));assert.equal(copied.url,undefined);
});

test('a withdrawal names a record of the same work, language and destination',async()=>{
 const f=await fixture(),first=await posts.record(f.wang,marked(f)),second=await posts.record(f.li,marked(f));
 const withdraw=(over={})=>({workspaceId:'research',workId:f.workId,locale:'zh-CN',revision:1,destination:'wechat-official-account',kind:'withdrawn',requestKey:randomUUID(),withdraws:second.id,...over});
 await assert.rejects(posts.record(f.wang,withdraw({destination:'xiaohongshu'})),{code:'invalid_withdraws'});
 await assert.rejects(posts.record(f.wang,withdraw({withdraws:randomUUID()})),{code:'invalid_withdraws'});
 const taken=await posts.record(f.wang,withdraw());
 await assert.rejects(posts.record(f.wang,withdraw({withdraws:taken.id})),{code:'invalid_withdraws'});
 const state=contract.latestExternalPosts(await posts.list(f.wang,{workspaceId:'research'}));
 assert.equal(contract.externalPostsOf(state,{workId:f.workId})['wechat-official-account'].posted.id,first.id);
});

test('every device of a space sees its records, newest first, and nothing of other spaces',async()=>{
 const f=await fixture(),a=await posts.record(f.wang,marked(f)),b=await posts.record(f.li,marked(f,{destination:'xiaohongshu',url:undefined}));
 const seen=await posts.list(f.li,{workspaceId:'research'});
 assert.deepEqual(seen.map(r=>r.id),[b.id,a.id]);assert.deepEqual(seen.map(r=>r.actorName),['小李-台式机','小王-笔记本']);
 assert.deepEqual((await posts.list(f.li)).map(r=>r.id),[b.id,a.id]);
 assert.deepEqual(await posts.list(f.outsider),[]);
 await assert.rejects(posts.list(f.outsider,{workspaceId:'research'}),{code:'forbidden'});
 assert.deepEqual((await posts.list(f.wang,{workId:f.workId,limit:1})).map(r=>r.id),[b.id]);
 assert.ok(!(await posts.list(f.wang,{workId:f.workId,since:a.createdAt})).some(r=>r.id===a.id),'since is exclusive');
 await assert.rejects(posts.list(f.wang,{since:'yesterday'}),{code:'invalid_since'});
 // A revoked key's records keep its name.
 await db.$executeRawUnsafe('UPDATE rssd_workers SET "revokedAt"=CURRENT_TIMESTAMP WHERE "orgId"=$1 AND id=$2',f.owner.orgId,f.wang.workerId);
 assert.equal((await posts.list(f.li,{workId:f.workId})).find(r=>r.id===a.id).actorName,'小王-笔记本');
});
