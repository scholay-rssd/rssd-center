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
const tagged=(f,over={})=>({workspaceId:'research',workId:f.workId,locale:'zh-CN',revision:1,kind:'tagged',tagId:'seed-wechat-1',requestKey:randomUUID(),url:'https://mp.example.com/s/abc',...over});
const copied=(f,over={})=>({workspaceId:'research',workId:f.workId,locale:'zh-CN',revision:1,kind:'copied',destination:'wechat-official-account',requestKey:randomUUID(),manifestHash:'a'.repeat(64),style:'site:plain',...over});

test('a tag carries an icon and a colour, which devices and the owner may change; its text stays',async()=>{
 const f=await fixture();
 assert.deepEqual((await posts.tags(f.wang)).map(t=>[t.icon,t.color]).slice(0,2),[['',''],['','']],'seed tags start with none');
 const made=await posts.createTag(f.wang,{text:'视频待剪',icon:'scissors',color:'orange',requestKey:'s1'});
 assert.equal(made.icon,'scissors');assert.equal(made.color,'orange');
 await assert.rejects(posts.createTag(f.wang,{text:'别的',icon:'no-such-icon',requestKey:'s2'}),{code:'invalid_icon',status:400});
 const styled=await posts.styleTag(f.li,'seed-wechat-1',{icon:'brand-wechat',color:'green'});
 assert.deepEqual([styled.id,styled.text,styled.icon,styled.color],['seed-wechat-1','文章已发','brand-wechat','green']);
 assert.equal((await posts.styleTag(f.owner,'seed-wechat-1',{color:''})).icon,'brand-wechat','only what is given changes');
 const listed=(await posts.tags(f.wang)).find(t=>t.id==='seed-wechat-1');assert.equal(listed.icon,'brand-wechat');assert.equal(listed.color,'');
 await assert.rejects(posts.styleTag(f.wang,'seed-wechat-1',{}),{code:'empty_style',status:400});
 await assert.rejects(posts.styleTag(f.wang,'seed-wechat-1',{color:'#fff'}),{code:'invalid_color',status:400});
 await assert.rejects(posts.styleTag(f.wang,'missing-tag',{color:'red'}),{code:'not_found'});
});
test('an organization starts with the seed tags, adds its own, and only the owner retires one',async()=>{
 const f=await fixture();
 const list=await posts.tags(f.wang);
 assert.deepEqual(list.map(t=>t.id),contract.DEFAULT_POST_TAGS.map(t=>t.id));
 assert.deepEqual(list[0],{...list[0],text:'文章已发',group:'公众号',platform:'wechat-official-account',retiredAt:''});
 const made=await posts.createTag(f.wang,{text:'  视频  待剪 ',group:'小红书',platform:'xiaohongshu',requestKey:'k1'});
 assert.equal(made.text,'视频 待剪');
 assert.equal((await posts.createTag(f.wang,{text:'视频 待剪',group:'小红书',requestKey:'k1'})).id,made.id,'a replay returns the tag');
 assert.equal((await posts.createTag(f.li,{text:'视频 待剪',group:'小红书',requestKey:'k2'})).id,made.id,'the same tag in use is returned, not doubled');
 const other=await posts.createTag(f.li,{text:'视频 待剪',group:'抖音',requestKey:'k3'});assert.notEqual(other.id,made.id,'another group is another tag');
 await assert.rejects(posts.createTag(f.wang,{text:'长'.repeat(21),requestKey:'k4'}),{code:'invalid_text',status:400});
 await assert.rejects(posts.retireTag(f.wang,made.id),{code:'forbidden'});
 const retired=await posts.retireTag(f.owner,made.id);assert.ok(retired.retiredAt);
 await assert.rejects(posts.retireTag(f.owner,'missing-tag'),{code:'not_found'});
 // A retired tag's words can be used again: a new tag, while the old one stays retired.
 const again=await posts.createTag(f.wang,{text:'视频 待剪',group:'小红书',requestKey:'k5'});assert.notEqual(again.id,made.id);
 // A retired seed is not brought back.
 await posts.retireTag(f.owner,'seed-douyin-2');
 assert.ok((await new RssdExternalPosts(store).tags(f.wang)).find(t=>t.id==='seed-douyin-2').retiredAt);
 const audit=await db.$queryRawUnsafe(`SELECT action FROM rssd_audit WHERE "orgId"=$1 AND action LIKE 'external-post-tag.%' ORDER BY "createdAt"`,f.owner.orgId);
 assert.deepEqual(audit.map(a=>a.action),['external-post-tag.create','external-post-tag.create','external-post-tag.retire','external-post-tag.create','external-post-tag.retire']);
 // Another organization has its own list.
 const g=await fixture();assert.equal((await posts.tags(g.wang)).length,contract.DEFAULT_POST_TAGS.length);
});

test('a record names its maker from the device key and is audited; the same key returns the first record',async()=>{
 const f=await fixture(),value=tagged(f);
 const saved=await posts.record(f.wang,{...value,actor:'device:someone-else',actorName:'假名'});
 assert.equal(saved.actor,'device:'+f.wang.workerId);assert.equal(saved.actorName,'小王-笔记本');assert.equal(saved.tagId,'seed-wechat-1');assert.equal(saved.url,value.url);
 assert.equal(saved.destination,undefined);
 assert.ok(contract.externalPostRecord(saved),'what the Center returns is a record the contract reads');
 assert.equal((await posts.record(f.wang,value)).id,saved.id);
 await assert.rejects(posts.record(f.wang,{...value,url:'https://mp.example.com/s/other'}),{code:'request_conflict'});
 const both=await Promise.all([posts.record(f.li,{...value,requestKey:'same-moment'}),posts.record(f.li,{...value,requestKey:'same-moment'})]);
 assert.equal(both[0].id,both[1].id);
 const copy=await posts.record(f.wang,copied(f));assert.equal(copy.destination,'wechat-official-account');assert.equal(copy.manifestHash,'a'.repeat(64));assert.equal(copy.tagId,undefined);
 const audit=await db.$queryRawUnsafe(`SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action='external-post.record' ORDER BY "createdAt"`,f.owner.orgId);
 assert.equal(audit.length,3);assert.equal(audit[0].actor,f.wang.workerId);assert.equal(audit[0].payload.tagId,'seed-wechat-1');
 const byOwner=await posts.record(f.owner,tagged(f));assert.equal(byOwner.actor,'user:owner');assert.equal(byOwner.actorName,'');
});

test('a record is checked against the contract, the device\'s spaces, the work\'s editions and the tag list',async()=>{
 const f=await fixture();
 await assert.rejects(posts.record(f.wang,tagged(f,{url:'http://mp.example.com/'})),{code:'invalid_url',status:400});
 await assert.rejects(posts.record(f.wang,{...copied(f),manifestHash:undefined}),{code:'invalid_manifestHash'});
 await assert.rejects(posts.record(f.outsider,tagged(f)),{code:'forbidden'});
 await assert.rejects(posts.record(f.outsider,tagged(f,{workspaceId:'pets'})),{code:'forbidden'});
 await assert.rejects(posts.record(f.owner,tagged(f,{workspaceId:'pets'})),{code:'invalid_workspaceId'});
 await assert.rejects(posts.record(f.wang,tagged(f,{revision:2})),{code:'not_found'});
 await assert.rejects(posts.record(f.wang,tagged(f,{workId:randomUUID()})),{code:'not_found'});
 await assert.rejects(posts.record(f.wang,tagged(f,{tagId:'no-such-tag'})),{code:'tag_not_found'});
 await assert.rejects(posts.record({},tagged(f)),{code:'unauthorized'});
 // A retired tag cannot be put on, but can be taken off.
 await posts.record(f.wang,tagged(f,{tagId:'seed-wechat-2'}));
 await posts.retireTag(f.owner,'seed-wechat-2');
 await assert.rejects(posts.record(f.wang,tagged(f,{tagId:'seed-wechat-2'})),{code:'tag_retired'});
 await posts.record(f.wang,{...tagged(f,{tagId:'seed-wechat-2'}),kind:'untagged',url:undefined});
 const state=contract.currentPostTags(await posts.list(f.wang,{workId:f.workId}));
 assert.deepEqual(contract.postTagsOf(state,{workId:f.workId}),{});
});

test('every device of a space sees its records, newest first, and they fold into the tags each edition carries',async()=>{
 const f=await fixture();
 const a=await posts.record(f.wang,tagged(f)),b=await posts.record(f.li,tagged(f,{tagId:'seed-xiaohongshu-1',url:undefined})),c=await posts.record(f.li,copied(f));
 const seen=await posts.list(f.li,{workspaceId:'research'});
 assert.deepEqual(seen.map(r=>r.id),[c.id,b.id,a.id]);assert.deepEqual(seen.map(r=>r.actorName),['小李-台式机','小李-台式机','小王-笔记本']);
 assert.deepEqual(Object.keys(contract.postTagsOf(contract.currentPostTags(seen),{workId:f.workId})).sort(),['seed-wechat-1','seed-xiaohongshu-1']);
 assert.deepEqual((await posts.list(f.li)).map(r=>r.id),[c.id,b.id,a.id]);
 assert.deepEqual(await posts.list(f.outsider),[]);
 await assert.rejects(posts.list(f.outsider,{workspaceId:'research'}),{code:'forbidden'});
 assert.deepEqual((await posts.list(f.wang,{workId:f.workId,limit:1})).map(r=>r.id),[c.id]);
 assert.ok(!(await posts.list(f.wang,{workId:f.workId,since:a.createdAt})).some(r=>r.id===a.id),'since is exclusive');
 await assert.rejects(posts.list(f.wang,{since:'yesterday'}),{code:'invalid_since'});
 // A revoked key's records keep its name.
 await db.$executeRawUnsafe('UPDATE rssd_workers SET "revokedAt"=CURRENT_TIMESTAMP WHERE "orgId"=$1 AND id=$2',f.owner.orgId,f.wang.workerId);
 assert.equal((await posts.list(f.li,{workId:f.workId})).find(r=>r.id===a.id).actorName,'小王-笔记本');
});
