'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {Pool,Client}=require('pg'),{randomUUID}=require('node:crypto');
const {RssdStore}=require('./store.cjs'),{RssdCoordination,windowFor,TRANSLATE_CONTINUATION_VERSION,TRANSLATE_CONTINUATION_GUARANTEES,supportsTranslateContinuation,STORE_ONLY_TRANSLATE_VERSION,STORE_ONLY_TRANSLATE_GUARANTEES,supportsStoreOnlyTranslate}=require('./coordination.cjs'),{RssdMcp}=require('./mcp.cjs');
const schema='rssd_coord_'+randomUUID().replaceAll('-','');let pool,db,store,coord,control;
function adapter(client){return {$queryRawUnsafe:async(sql,...a)=>(await client.query(sql,a)).rows,$executeRawUnsafe:async(sql,...a)=>(await client.query(sql,a)).rowCount,$transaction:async fn=>{const c=await pool.connect();try{await c.query('BEGIN');const r=await fn(adapter(c));await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}};}
before(async()=>{
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('Dedicated test database required');
 control=new Client(config);await control.connect();await control.query('CREATE SCHEMA '+schema);await control.query('SET search_path TO '+schema);
 await control.query(fs.readFileSync(path.join(__dirname,'postiz-schema.sql'),'utf8'));for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await control.query(sql);
 pool=new Pool({...config,max:16,options:'-c search_path='+schema});db=adapter(pool);store=new RssdStore(db);coord=new RssdCoordination(store);
});
after(async()=>{if(pool)await pool.end();if(control){await control.query('SET search_path TO public');await control.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await control.end();}});
async function fixture(){const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null};await db.$executeRawUnsafe('INSERT INTO "Organization" (id,name,"updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)',owner.orgId,'Isolated test');for(const id of ['a','b'])await store.saveWorkspace(owner,{id,name:id,sections:[{id:'news',name:'News',policy:{targets:[]}}]});const worker=await store.createWorker(owner,{name:'Test device',workspaceIds:['a']});return {owner,worker,ctx:await store.authenticate(worker.token)};}
test('goal periods use the configured timezone across day, week and month boundaries',()=>{
 assert.deepEqual(windowFor('Asia/Tokyo','week',new Date('2026-11-01T16:00:00Z')),{start:'2026-11-02',end:'2026-11-09'});
 assert.deepEqual(windowFor('America/New_York','month',new Date('2026-11-01T00:00:00Z')),{start:'2026-10-01',end:'2026-11-01'});
});
test('demand edits are replayable and concurrent edits conflict; a claim freezes the edited rules',async()=>{
 const f=await fixture(),d=await store.createDemand(f.owner,{workspaceId:'a',sectionId:'news',title:'Original'});
 const input={baseGeneration:0,requestId:randomUUID(),changes:{title:'Edited',brief:'Frozen direction',requiredLocales:['en']}};
 const first=await coord.editDemand(f.ctx,d.id,input);assert.equal(first.generation,1);assert.equal((await coord.editDemand(f.ctx,d.id,input)).generation,1);
 await assert.rejects(coord.editDemand(f.ctx,d.id,{...input,requestId:randomUUID()}),{code:'revision_conflict'});
 const claim=await store.claim(f.ctx,{demandId:d.id});assert.equal(claim.payload.brief,'Frozen direction');
 await assert.rejects(coord.editDemand(f.ctx,d.id,{...input,baseGeneration:claim.generation,requestId:randomUUID()}),{code:'demand_frozen'});
 const other=await store.createDemand(f.owner,{workspaceId:'b',sectionId:'news',title:'Other'});await assert.rejects(coord.editDemand(f.ctx,other.id,input),{code:'forbidden'});
});
test('an edit that turns a queued demand into a repeat is refused, and a cleared work type is cleared',async()=>{
 const f=await fixture(),make=(title,extra={})=>store.createDemand(f.owner,{workspaceId:'a',sectionId:'news',title,...extra});
 const first=await make('缅因猫：起源、特征与饲养要点'),second=await make('缅甸猫：起源、特征与饲养要点',{workType:'note',topicKey:'burmese'});
 const edit=(id,baseGeneration,changes)=>coord.editDemand(f.ctx,id,{baseGeneration,requestId:randomUUID(),changes});
 await assert.rejects(edit(second.id,0,{title:'缅因猫的来历'}),error=>error.code==='topic_repeat'&&error.message.includes(first.id));
 // An edit that keeps the subject, or changes something else, is not compared with the demand itself.
 const kept=await edit(second.id,0,{title:'缅甸猫：性格与照护',priority:5});assert.equal(kept.generation,1);assert.equal(kept.payload.workType,'note');assert.equal(kept.payload.topicKey,'burmese');
 const cleared=await edit(second.id,1,{workType:null,topicKey:null});assert.equal('workType' in cleared.payload,false);assert.equal('topicKey' in cleared.payload,false);
 await assert.rejects(edit(second.id,2,{workType:'video'}),/Invalid work type/);
 // An order can be told afterwards that its work needs no picture, and told again to follow the section.
 const unpictured=await edit(second.id,2,{images:{minimum:0}});assert.deepEqual(unpictured.payload.images,{minimum:0});
 assert.deepEqual((await store.claim(f.ctx,{demandId:second.id})).payload.images,{minimum:0});
});
test('an edit that stops setting pictures clears them',async()=>{
 const f=await fixture(),made=await store.createDemand(f.owner,{workspaceId:'a',sectionId:'news',title:'没有可用图片的选题',images:{minimum:0}});
 assert.deepEqual(made.payload.images,{minimum:0});
 const cleared=await coord.editDemand(f.ctx,made.id,{baseGeneration:0,requestId:randomUUID(),changes:{images:null}});
 assert.equal('images' in cleared.payload,false);
});
test('goal maintainer serializes concurrent runs and counts a bilingual work once without publishing',async()=>{
 const f=await fixture(),input={id:'weekly',baseRevision:0,requestId:randomUUID(),goal:{workspaceId:'a',sectionId:'news',period:'week',timezone:'Asia/Tokyo',target:2,title:'Goal brief',brief:'Verified sources required',requiredLocales:['zh-CN','en'],enabled:true}};
 await assert.rejects(coord.saveGoal(f.ctx,input),{code:'forbidden'});await coord.saveGoal(f.owner,input);await coord.saveGoal(f.owner,input);
 const now=new Date();const runs=await Promise.all(Array.from({length:4},()=>coord.maintainGoal(f.owner.orgId,'weekly',now)));assert.equal(runs.reduce((n,r)=>n+r.created,0),2);
 const claim=await store.claim(f.ctx,{workspaceIds:['a']});const workId=randomUUID();
 await store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'a',sectionId:'news',demandId:claim.id,claimToken:claim.claimToken,editions:[{locale:'zh-CN',title:'中文',bodyMarkdown:'Original Chinese'}]});
 assert.equal((await coord.goals(f.owner))[0].completed,0);
 await store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'a',sectionId:'news',demandId:claim.id,claimToken:claim.claimToken,editions:[{locale:'en',title:'English',bodyMarkdown:'Original English'}]});
 const goal=(await coord.goals(f.owner))[0];assert.equal(goal.completed,1);assert.equal(goal.pending,1);assert.equal(goal.published,0);
 assert.equal((await coord.maintainGoal(f.owner.orgId,'weekly',now)).created,0);assert.equal((await store.publications(f.owner)).length,0);
});
test('a goal queues no write demands where the published writing rules have none for its section that resolve, and says why',async()=>{
 // Published rules with rules for the `enabled` sections, or that cannot be read while `readable` is false.
 const enabled=new Set(),state={readable:true};
 const writingDefaults={sectionRules:async(workspaceId,sectionId)=>{
  if(!state.readable)throw Object.assign(Error('Published writing defaults are unavailable'),{status:503,code:'writing_defaults_unavailable'});
  if(!enabled.has(workspaceId+'/'+sectionId))throw Object.assign(Error('Section '+workspaceId+'/'+sectionId+' has no enabled writing defaults'),{status:409,code:'writing_defaults_scope'});
 }};
 const goals=new RssdCoordination(new RssdStore(db,{writingDefaults})),f=await fixture();
 await goals.saveGoal(f.owner,{id:'rules',baseRevision:0,requestId:randomUUID(),goal:{workspaceId:'a',sectionId:'news',period:'week',timezone:'Asia/Tokyo',target:2,title:'Goal brief',requiredLocales:['zh-CN'],enabled:true}});
 const queued=async()=>store.demands(f.owner,{workspaceId:'a'});
 const waiting=await goals.maintainGoal(f.owner.orgId,'rules');
 assert.equal(waiting.state,'writing_defaults_scope');assert.equal(waiting.created,0);assert.match(waiting.reason,/没有本栏目可用的写作配置/);assert.equal((await queued()).length,0);
 assert.equal((await goals.goals(f.owner,{workspaceId:'a'}))[0].status.state,'writing_defaults_scope');
 enabled.add('a/news');state.readable=false;
 const unreadable=await goals.maintainGoal(f.owner.orgId,'rules');
 assert.equal(unreadable.state,'writing_defaults_unavailable');assert.equal(unreadable.created,0);assert.match(unreadable.reason,/暂不可用/);
 state.readable=true;
 const ready=await goals.maintainGoal(f.owner.orgId,'rules');assert.equal(ready.state,'ready');assert.equal(ready.created,2);assert.equal((await queued()).length,2);
 // Its demands cover the goal, but once the section loses its rules they cannot be claimed, and the goal says so.
 enabled.delete('a/news');
 const covered=await goals.maintainGoal(f.owner.orgId,'rules');
 assert.equal(covered.state,'writing_defaults_scope');assert.equal(covered.created,0);assert.equal(covered.pending,2);
 // A claim would set them aside; an edit of one so set aside says why it is refused.
 const [first]=await queued();
 await db.$executeRawUnsafe(`UPDATE rssd_demands SET state='blocked',payload=payload || '{"setAside":"writing_defaults_scope","lastError":"Section a/news has no enabled writing defaults"}'::jsonb WHERE "orgId"=$1 AND id=$2`,f.owner.orgId,first.id);
 await assert.rejects(goals.editDemand(f.owner,first.id,{baseGeneration:first.generation,requestId:randomUUID(),changes:{priority:3}}),error=>error.code==='demand_frozen'&&error.message.includes('Section a/news'));
 // One set aside because the rules it froze no longer validate never returns by itself, so the goal replaces it.
 enabled.add('a/news');
 await db.$executeRawUnsafe(`UPDATE rssd_demands SET payload=payload || '{"setAside":"writing_defaults_invalid"}'::jsonb WHERE "orgId"=$1 AND id=$2`,f.owner.orgId,first.id);
 const replaced=await goals.maintainGoal(f.owner.orgId,'rules');
 assert.equal(replaced.state,'ready');assert.equal(replaced.pending,1);assert.equal(replaced.created,1);
});
test('unified calendar preserves native posts and scoped channels without leaking unmapped accounts',async()=>{
 const f=await fixture(),integration=randomUUID();await db.$executeRawUnsafe('INSERT INTO "Integration" (id,"internalId","organizationId",name,"providerIdentifier",type,token) VALUES ($1,$1,$2,$3,$4,$5,$6)',integration,f.owner.orgId,'Private social','linkedin','social','never-return-this');
 const post=randomUUID();await db.$executeRawUnsafe('INSERT INTO "Post" (id,"organizationId","integrationId",state,"publishDate",content,"group","updatedAt") VALUES ($1,$2,$3,\'QUEUE\',CURRENT_TIMESTAMP,$4,$1,CURRENT_TIMESTAMP)',post,f.owner.orgId,integration,'Original native post');
 assert.equal((await coord.calendar(f.owner)).items.length,1);assert.equal((await coord.calendar(f.ctx)).items.length,0);
 assert.equal((await coord.channels(f.ctx)).channels.length,0);assert(!JSON.stringify(await coord.channels(f.owner)).includes('never-return-this'));
 const after=(await db.$queryRawUnsafe('SELECT content,state FROM "Post" WHERE id=$1',post))[0];assert.equal(after.content,'Original native post');assert.equal(after.state,'QUEUE');
});
test('MCP lists role-specific tools, rejects notification mutations and shares scope and audit rules',async()=>{
 const f=await fixture(),mcp=new RssdMcp(store,coord),call=(method,params)=>mcp.handle(f.ctx,{jsonrpc:'2.0',id:1,method,params});
 const names=(await call('tools/list')).result.tools.map(t=>t.name);assert(names.includes('rssd_claim'));assert(names.includes('rssd_create_demand'));assert(!names.includes('rssd_save_goal'));assert(!names.includes('rssd_schedule_publication'));assert(!names.includes('rssd_grant_capability'));
 assert.equal((await mcp.handle(f.ctx,{jsonrpc:'2.0',method:'tools/call',params:{name:'rssd_claim'}})).error.code,-32600);
 const read=await call('tools/call',{name:'rssd_overview',arguments:{workspaceIds:'a'}});assert.equal(JSON.parse(read.result.content[0].text).workspaces.length,1);
 const forbidden=await call('tools/call',{name:'rssd_overview',arguments:{workspaceIds:'b'}});assert(forbidden.result.isError);
 const ownerNames=(await mcp.handle(f.owner,{jsonrpc:'2.0',id:1,method:'tools/list'})).result.tools.map(t=>t.name);assert(ownerNames.includes('rssd_grant_capability'));assert(ownerNames.includes('rssd_schedule_publication'));
 const logs=await db.$queryRawUnsafe('SELECT action FROM rssd_audit WHERE "orgId"=$1',f.owner.orgId);assert(logs.some(r=>r.action==='mcp.rssd_overview'));
});
test('overview advertises translateContinuation as a read-only contract, not a grant; tool names are not enough',async()=>{
 const f=await fixture();
 const device=await coord.overview(f.ctx,{workspaceIds:'a'});
 assert.equal(device.capabilities.publicationScheduling,false);assert.equal(device.capabilities.goalManagement,false);
 assert.equal(device.contracts.translateContinuation.version,TRANSLATE_CONTINUATION_VERSION);
 assert.deepEqual(device.contracts.translateContinuation.guarantees,[...TRANSLATE_CONTINUATION_GUARANTEES]);
 assert.equal(supportsTranslateContinuation(device),true);
 await assert.rejects(coord.overview(f.ctx,{workspaceIds:'b'}),{code:'forbidden'});
 await assert.rejects(coord.overview({},{workspaceIds:'a'}),{status:401});
 const mcp=new RssdMcp(store,coord);
 const listed=(await mcp.handle(f.ctx,{jsonrpc:'2.0',id:1,method:'tools/list'})).result.tools;
 assert.equal(listed.some(t=>t.name==='rssd_create_demand'),true);
 assert.equal(supportsTranslateContinuation({tools:listed,capabilities:{mcp:true}}),false);
 const viaMcp=JSON.parse((await mcp.handle(f.ctx,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'rssd_overview',arguments:{workspaceIds:'a'}}})).result.content[0].text);
 assert.equal(supportsTranslateContinuation(viaMcp),true);
 assert.equal(supportsTranslateContinuation({}),false);
 assert.equal(supportsTranslateContinuation({capabilities:{translateContinuation:true},contracts:{}}),false);
 assert.equal(supportsTranslateContinuation({contracts:{translateContinuation:true}}),false);
 assert.equal(supportsTranslateContinuation({contracts:{translateContinuation:{version:0,guarantees:[...TRANSLATE_CONTINUATION_GUARANTEES]}}}),false);
 assert.equal(supportsTranslateContinuation({contracts:{translateContinuation:{version:1,guarantees:['receipt']}}}),false);
 assert.equal(supportsTranslateContinuation({contracts:{translateContinuation:{version:'1',guarantees:[...TRANSLATE_CONTINUATION_GUARANTEES]}}}),false);
});
test('overview advertises storeOnlyTranslate separately; tools and translateContinuation are not enough',async()=>{
 const f=await fixture();
 const device=await coord.overview(f.ctx,{workspaceIds:'a'});
 assert.equal(device.contracts.storeOnlyTranslate.version,STORE_ONLY_TRANSLATE_VERSION);
 assert.deepEqual(device.contracts.storeOnlyTranslate.guarantees,[...STORE_ONLY_TRANSLATE_GUARANTEES]);
 assert.equal(supportsStoreOnlyTranslate(device),true);
 assert.equal(supportsStoreOnlyTranslate({contracts:{translateContinuation:device.contracts.translateContinuation}}),false);
 const mcp=new RssdMcp(store,coord);
 const listed=(await mcp.handle(f.ctx,{jsonrpc:'2.0',id:1,method:'tools/list'})).result.tools;
 const create=listed.find(t=>t.name==='rssd_create_demand'),claim=listed.find(t=>t.name==='rssd_claim');
 assert.equal(create.inputSchema.properties.storeOnly.type,'boolean');
 assert.equal(claim.inputSchema.properties.storeOnly.type,'boolean');
 assert.equal(supportsStoreOnlyTranslate({tools:listed,capabilities:{mcp:true}}),false);
 const viaMcp=JSON.parse((await mcp.handle(f.ctx,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'rssd_overview',arguments:{workspaceIds:'a'}}})).result.content[0].text);
 assert.equal(supportsStoreOnlyTranslate(viaMcp),true);
 assert.equal(supportsStoreOnlyTranslate({contracts:{storeOnlyTranslate:true}}),false);
 assert.equal(supportsStoreOnlyTranslate({contracts:{storeOnlyTranslate:{version:1,guarantees:['receipt']}}}),false);
 assert.equal(supportsStoreOnlyTranslate({contracts:{storeOnlyTranslate:{version:'1',guarantees:[...STORE_ONLY_TRANSLATE_GUARANTEES]}}}),false);
});
test('MCP create_demand and claim forward storeOnly and reject unknown write fields',async()=>{
 const f=await fixture(),workId=randomUUID();
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'a',sectionId:'news',editions:[{locale:'zh-CN',title:'源',bodyMarkdown:'完整的中文正文。'}]},{publish:false});
 const mcp=new RssdMcp(store,coord),call=(id,name,args)=>mcp.handle(f.ctx,{jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}});
 const extra=await call(1,'rssd_create_demand',{workspaceId:'a',sectionId:'news',title:'x',publish:false});
 assert.equal(extra.error.code,-32602);
 const created=JSON.parse((await call(2,'rssd_create_demand',{workspaceId:'a',sectionId:'news',kind:'translate',title:'en',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:1},storeOnly:true})).result.content[0].text);
 assert.equal(created.status,'created');assert.equal(created.payload.storeOnly,true);assert.equal(created.payload.storeOnlyWorkerId,f.ctx.workerId);
 const bad=JSON.parse((await call(3,'rssd_create_demand',{workspaceId:'a',sectionId:'news',kind:'translate',title:'bad',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:1},storeOnly:'true'})).result.content[0].text);
 assert.equal(bad.code,'invalid_request');
 const omitted=JSON.parse((await call(4,'rssd_claim',{demandId:created.id})).result.content[0].text);
 assert.equal(omitted.code,'store_only_required');
 const claimed=JSON.parse((await call(5,'rssd_claim',{demandId:created.id,storeOnly:true})).result.content[0].text);
 assert.equal(claimed.payload.storeOnly,true);
});
test('scheduling preserves the original publication, replays after a lost response and fences a started delivery',async()=>{
 const f=await fixture(),id=randomUUID(),workId=randomUUID();
 await db.$executeRawUnsafe('INSERT INTO rssd_publications ("orgId",id,"workId","workspaceId",locale,revision,"destinationId",payload) VALUES ($1,$2,$3,\'a\',\'en\',1,\'site-a\',\'{"edition":{"title":"Original"}}\')',f.owner.orgId,id,workId);
 const old=(await store.publications(f.owner))[0],input={requestId:randomUUID(),expectedUpdatedAt:old.updatedAt.toISOString(),scheduledAt:new Date(Date.now()+86400000).toISOString()};
 await assert.rejects(coord.schedule(f.ctx,id,input),{code:'forbidden'});
 const first=await coord.schedule(f.owner,id,input);assert.equal(first.id,id);assert.equal((await coord.schedule(f.owner,id,input)).id,id);
 assert.equal((await store.publications(f.owner)).length,1);
 await db.$executeRawUnsafe('UPDATE rssd_publications SET attempts=1 WHERE "orgId"=$1 AND id=$2',f.owner.orgId,id);
 await assert.rejects(coord.schedule(f.owner,id,{...input,requestId:randomUUID(),expectedUpdatedAt:first.updatedAt.toISOString()}),{code:'publication_started'});
 const event=(await coord.calendar(f.owner)).items[0];assert.equal(event.hasSchedule,true);assert.equal(event.workId,workId);
});
test('Owner-granted publication scheduling is scoped, revocable and read back; unauthorized devices stay 403',async()=>{
 const f=await fixture(),id=randomUUID(),other=randomUUID(),workId=randomUUID();
 await db.$executeRawUnsafe('INSERT INTO rssd_destinations ("orgId",id,name,kind,"workspaceIds",config,enabled) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,true)',f.owner.orgId,'site-a','Site A','site',JSON.stringify(['a']),'{}');
 await db.$executeRawUnsafe('INSERT INTO rssd_destinations ("orgId",id,name,kind,"workspaceIds",config,enabled) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,true)',f.owner.orgId,'site-other','Other','site',JSON.stringify(['a']),'{}');
 await db.$executeRawUnsafe('INSERT INTO rssd_publications ("orgId",id,"workId","workspaceId",locale,revision,"destinationId",payload) VALUES ($1,$2,$3,\'a\',\'en\',1,\'site-a\',\'{"edition":{"title":"Original"}}\')',f.owner.orgId,id,workId);
 await db.$executeRawUnsafe('INSERT INTO rssd_publications ("orgId",id,"workId","workspaceId",locale,revision,"destinationId",payload) VALUES ($1,$2,$3,\'a\',\'en\',1,\'site-other\',\'{"edition":{"title":"Out of scope"}}\')',f.owner.orgId,other,workId);
 const wide=await store.createWorker(f.owner,{name:'Wide',workspaceIds:['a','b']});
 const grantInput={workerId:wide.id,operation:'publicationScheduling',workspaceIds:['a'],destinationIds:['site-a'],requestId:randomUUID()};
 await assert.rejects(coord.grantCapability(f.ctx,grantInput),{code:'forbidden'});
 const grant=await coord.grantCapability(f.owner,grantInput);assert.equal((await coord.grantCapability(f.owner,grantInput)).id,grant.id);
 await assert.rejects(coord.grantCapability(f.owner,{workerId:f.worker.id,operation:'publicationScheduling',workspaceIds:['b'],destinationIds:['site-a'],requestId:randomUUID()}),{code:'forbidden'});
 await assert.rejects(coord.grantCapability(f.owner,{...grantInput,requestId:randomUUID(),workspaceIds:['b']}),{code:'invalid_destination'});
 await assert.rejects(coord.grantCapability(f.owner,{...grantInput,requestId:randomUUID(),destinationIds:['missing']}),{status:404});
 await assert.rejects(coord.grantCapability(f.owner,{...grantInput,requestId:randomUUID(),operation:'admin'}),/Unsupported capability/);
 const authed=await store.authenticate(wide.token),stranger=await store.authenticate((await store.createWorker(f.owner,{name:'No grant',workspaceIds:['a']})).token);
 assert.equal((await coord.overview(authed,{workspaceIds:'a'})).capabilities.publicationScheduling,true);
 assert.equal((await coord.overview(authed,{workspaceIds:'b'})).capabilities.publicationScheduling,false);
 assert.equal((await coord.overview(stranger)).capabilities.publicationScheduling,false);
 const mcp=new RssdMcp(store,coord),call=(ctx,name,args)=>mcp.handle(ctx,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
 const listedTools=(ctx)=>mcp.handle(ctx,{jsonrpc:'2.0',id:1,method:'tools/list'});
 assert((await listedTools(authed)).result.tools.some(t=>t.name==='rssd_schedule_publication'));
 assert(!(await listedTools(stranger)).result.tools.some(t=>t.name==='rssd_schedule_publication'));
 const listed=await store.workers(f.owner);assert.equal(listed.find(w=>w.id===wide.id).grants[0].id,grant.id);
 const row=(await store.publications(f.owner)).find(item=>item.id===id),input={requestId:randomUUID(),expectedUpdatedAt:row.updatedAt.toISOString(),scheduledAt:new Date(Date.now()+86400000).toISOString()};
 await assert.rejects(coord.schedule(stranger,id,input),{code:'forbidden'});
 const denied=JSON.parse((await call(stranger,'rssd_schedule_publication',{id,...input})).result.content[0].text);assert.equal(denied.code,'forbidden');
 const first=await coord.schedule(authed,id,input);assert.equal(first.id,id);assert.equal((await coord.schedule(authed,id,input)).id,id);
 const replayed=JSON.parse((await call(authed,'rssd_schedule_publication',{id,...input})).result.content[0].text);assert.equal(replayed.id,id);
 const outside=(await store.publications(f.owner)).find(item=>item.id===other);
 await assert.rejects(coord.schedule(authed,other,{requestId:randomUUID(),expectedUpdatedAt:outside.updatedAt.toISOString(),scheduledAt:input.scheduledAt}),{code:'forbidden'});
 const scoped=JSON.parse((await call(authed,'rssd_schedule_publication',{id:other,requestId:randomUUID(),expectedUpdatedAt:outside.updatedAt.toISOString(),scheduledAt:input.scheduledAt})).result.content[0].text);assert.equal(scoped.code,'forbidden');
 await assert.rejects(coord.revokeCapability(f.ctx,{id:grant.id,requestId:randomUUID()}),{code:'forbidden'});
 await coord.revokeCapability(f.owner,{id:grant.id,requestId:randomUUID()});
 const after=await store.authenticate(wide.token);
 assert.equal((await coord.overview(after)).capabilities.publicationScheduling,false);
 assert.equal((await store.workers(f.owner)).find(w=>w.id===wide.id).grants[0].revokedAt!=null,true);
 await assert.rejects(coord.schedule(after,id,{...input,requestId:randomUUID(),expectedUpdatedAt:first.updatedAt.toISOString()}),{code:'forbidden'});
 await assert.rejects(coord.schedule(authed,id,{...input,requestId:randomUUID(),expectedUpdatedAt:first.updatedAt.toISOString()}),{code:'forbidden'});
 assert(!(await listedTools(after)).result.tools.some(t=>t.name==='rssd_schedule_publication'));
 const staleCall=JSON.parse((await call(authed,'rssd_schedule_publication',{id,...input,requestId:randomUUID(),expectedUpdatedAt:first.updatedAt.toISOString()})).result.content[0].text);assert.equal(staleCall.code,'forbidden');
});
test('paused and staged goals cannot create new demands and goal updates require current revision',async()=>{
 const f=await fixture(),input={id:'disabled',baseRevision:0,requestId:randomUUID(),goal:{workspaceId:'a',sectionId:'news',period:'day',timezone:'UTC',target:2,title:'Paused goal',requiredLocales:['en'],enabled:false}};
 await coord.saveGoal(f.owner,input);assert.equal((await coord.maintainGoal(f.owner.orgId,input.id)).created,0);
 await assert.rejects(coord.saveGoal(f.owner,{...input,requestId:randomUUID()}),{code:'revision_conflict'});
 await db.$executeRawUnsafe('INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary) VALUES ($1,\'a\',\'a\',\'staged\',\'{}\',\'{}\')',f.owner.orgId);
 await assert.rejects(coord.saveGoal(f.owner,{...input,requestId:randomUUID(),baseRevision:1,goal:{...input.goal,enabled:true}}),{code:'migration_staged'});
 assert.equal((await store.demands(f.owner)).length,0);
});

test('every key opens the Center view of its scope; the former center option is accepted and ignored',async()=>{
 const f=await fixture();
 const ticked=await store.createWorker(f.owner,{name:'Writer with Center',workspaceIds:['b','a'],center:true});
 const plain=await store.createWorker(f.owner,{name:'Writer',workspaceIds:['a']});
 assert.equal(ticked.center,true);assert.equal(plain.center,true);
 const authed=await store.authenticate(plain.token);
 assert.equal(authed.center,true);assert.deepEqual(authed.workspaceIds,['a']);assert.deepEqual(authed.grants,[]);
 assert.deepEqual((await store.authenticate(ticked.token)).workspaceIds,['a','b']);
 await assert.rejects(store.createWorker(f.owner,{name:'Bad',workspaceIds:['a'],center:'yes'}),/Invalid center option/);
 // Center access does not open publication scheduling.
 assert.equal((await coord.overview(authed,{workspaceIds:'a'})).capabilities.publicationScheduling,false);
 await store.revokeWorker(f.owner,plain.id);await assert.rejects(store.authenticate(plain.token),{status:401});
});
test('an all-workspaces device covers workspaces created later; a listed device does not',async()=>{
 const f=await fixture();
 const all=await store.createWorker(f.owner,{name:'Everything',allWorkspaces:true});
 assert.equal(all.allWorkspaces,true);assert.deepEqual(all.workspaceIds,[]);
 assert.deepEqual((await store.authenticate(all.token)).workspaceIds,['a','b']);
 await assert.rejects(store.createWorker(f.owner,{name:'Empty',workspaceIds:[]}),/Select at least one workspace/);
 await assert.rejects(store.createWorker(f.owner,{name:'Bad',allWorkspaces:'yes',workspaceIds:['a']}),/Invalid allWorkspaces option/);
 await store.saveWorkspace(f.owner,{id:'c',name:'c',sections:[{id:'news',name:'News',policy:{targets:[]}}]});
 const later=await store.authenticate(all.token);
 assert.deepEqual(later.workspaceIds,['a','b','c']);
 assert.deepEqual((await store.registry(later)).workspaces.map(w=>w.id),['a','b','c']);
 assert.deepEqual((await store.authenticate(f.worker.token)).workspaceIds,['a']);
 const demand=await store.createDemand(f.owner,{workspaceId:'c',sectionId:'news',title:'New site topic'});
 assert.equal((await store.claim(later,{demandId:demand.id})).id,demand.id);
 const listed=(await store.workers(f.owner)).find(w=>w.id===all.id);
 assert.equal(listed.allWorkspaces,true);assert.deepEqual(listed.effectiveWorkspaceIds,['a','b','c']);
});
test('the owner edits a device scope without a new key; narrowing cuts grants and returns claims to the queue',async()=>{
 const f=await fixture();
 await db.$executeRawUnsafe('INSERT INTO rssd_destinations ("orgId",id,name,kind,"workspaceIds",config,enabled) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,true)',f.owner.orgId,'site-a','Site A','site',JSON.stringify(['a']),'{}');
 await db.$executeRawUnsafe('INSERT INTO rssd_destinations ("orgId",id,name,kind,"workspaceIds",config,enabled) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,true)',f.owner.orgId,'site-b','Site B','site',JSON.stringify(['b']),'{}');
 const listed=()=>store.workers(f.owner).then(rows=>rows.find(w=>w.id===f.worker.id));
 let row=await listed();
 const widen={workerId:f.worker.id,requestId:randomUUID(),expectedUpdatedAt:row.updatedAt.toISOString(),allWorkspaces:true};
 await assert.rejects(coord.updateWorker(f.ctx,widen),{code:'forbidden'});
 const widened=await coord.updateWorker(f.owner,widen);
 assert.equal(widened.allWorkspaces,true);assert.deepEqual(widened.effectiveWorkspaceIds,['a','b']);
 assert.equal(new Date((await coord.updateWorker(f.owner,widen)).updatedAt).toISOString(),new Date(widened.updatedAt).toISOString());
 await assert.rejects(coord.updateWorker(f.owner,{...widen,requestId:randomUUID()}),{code:'revision_conflict'});
 const ctx=await store.authenticate(f.worker.token);assert.deepEqual(ctx.workspaceIds,['a','b']);
 const grant=await coord.grantCapability(f.owner,{workerId:f.worker.id,operation:'publicationScheduling',workspaceIds:['a','b'],destinationIds:['site-a','site-b'],requestId:randomUUID()});
 const inB=await store.createDemand(f.owner,{workspaceId:'b',sectionId:'news',title:'Topic in b'});
 const claimed=await store.claim(ctx,{demandId:inB.id});
 row=await listed();
 const narrowed=await coord.updateWorker(f.owner,{workerId:f.worker.id,requestId:randomUUID(),expectedUpdatedAt:new Date(row.updatedAt).toISOString(),workspaceIds:['a'],name:'Renamed'});
 assert.equal(narrowed.name,'Renamed');assert.equal(narrowed.allWorkspaces,false);assert.deepEqual(narrowed.effectiveWorkspaceIds,['a']);
 assert.deepEqual(narrowed.released,[inB.id]);assert.deepEqual(narrowed.grantsRevoked,[]);
 assert.equal(narrowed.grantsNarrowed.length,1);assert.equal(narrowed.grantsNarrowed[0].from,grant.id);
 assert.deepEqual(narrowed.grantsNarrowed[0].workspaceIds,['a']);assert.deepEqual(narrowed.grantsNarrowed[0].destinationIds,['site-a']);
 const back=(await store.demands(f.owner)).find(d=>d.id===inB.id);
 assert.equal(back.state,'queued');assert.equal(back.workerId,null);assert.equal(back.generation,claimed.generation+1);
 const after=await store.authenticate(f.worker.token);assert.deepEqual(after.workspaceIds,['a']);
 assert.deepEqual(after.grants.map(g=>g.workspaceIds),[['a']]);
 await assert.rejects(store.changeDemand(after,inB.id,{action:'release',claimToken:claimed.claimToken}),{code:'forbidden'});
 // The old context still carries the wider list, but scheduling checks the live scope.
 await db.$executeRawUnsafe('INSERT INTO rssd_worker_grants ("orgId",id,"workerId",operation,"workspaceIds","destinationIds","grantedBy") VALUES ($1,$2,$3,\'publicationScheduling\',\'["b"]\'::jsonb,\'["site-b"]\'::jsonb,\'owner\')',f.owner.orgId,randomUUID(),f.worker.id);
 await assert.rejects(coord.authorizeSchedule(ctx,db,'b','site-b'),{code:'forbidden'});
 row=await listed();
 const gone=await coord.updateWorker(f.owner,{workerId:f.worker.id,requestId:randomUUID(),expectedUpdatedAt:new Date(row.updatedAt).toISOString(),workspaceIds:['b']});
 assert.equal(gone.grantsRevoked.length,1);assert.deepEqual(gone.grantsNarrowed,[]);
 const goneAt=new Date(gone.updatedAt).toISOString();
 await assert.rejects(coord.updateWorker(f.owner,{workerId:f.worker.id,requestId:randomUUID(),expectedUpdatedAt:goneAt,workspaceIds:[]}),/Select at least one workspace/);
 await assert.rejects(coord.updateWorker(f.owner,{workerId:f.worker.id,requestId:randomUUID(),expectedUpdatedAt:goneAt,workspaceIds:['missing']}),{status:404});
 const audit=await db.$queryRawUnsafe('SELECT payload FROM rssd_audit WHERE "orgId"=$1 AND action=\'worker.update\' ORDER BY "createdAt"',f.owner.orgId);
 assert.equal(audit.length,3);assert.deepEqual(audit[1].payload.released,[inB.id]);
});
test('a demand records who placed it: the Center names the device, and an edit keeps the record',async()=>{
 const f=await fixture();
 const agent={by:'agent',agentId:'claude',agentName:'Claude Code',modelId:'claude-opus-5-5',workerId:'forged-device',at:'2026-12-05T09:00:00.000Z'};
 const placed=await store.createDemand(f.ctx,{workspaceId:'a',sectionId:'news',title:'Placed by an agent',origin:agent});
 assert.deepEqual(placed.payload.origin,{...agent,workerId:f.ctx.workerId});
 const owned=await store.createDemand(f.owner,{workspaceId:'a',sectionId:'news',title:'Placed in the Center'});
 assert.deepEqual(owned.payload.origin,{by:'person'});
 const quiet=await store.createDemand(f.ctx,{workspaceId:'a',sectionId:'news',title:'Placed without saying'});
 assert.equal('origin' in quiet.payload,false);
 const edited=await coord.editDemand(f.owner,placed.id,{baseGeneration:placed.generation,requestId:randomUUID(),changes:{brief:'New brief',origin:{by:'person'}}});
 assert.deepEqual(edited.payload.origin,{...agent,workerId:f.ctx.workerId});
 const editedQuiet=await coord.editDemand(f.owner,quiet.id,{baseGeneration:quiet.generation,requestId:randomUUID(),changes:{origin:{by:'agent',agentId:'cursor'}}});
 assert.equal('origin' in editedQuiet.payload,false);
});
