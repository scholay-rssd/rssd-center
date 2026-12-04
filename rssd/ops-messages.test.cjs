'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {Pool,Client}=require('pg'),{randomUUID}=require('node:crypto');
const {RssdStore}=require('./store.cjs'),{RssdCoordination}=require('./coordination.cjs'),{RssdMcp}=require('./mcp.cjs');
const {RssdOpsMessages,ACTION_NAMES,secretKeyIn}=require('./ops-messages.cjs');
const schema='rssd_ops_'+randomUUID().replaceAll('-','');let pool,db,store,coord,control;
function adapter(client){return {$queryRawUnsafe:async(sql,...a)=>(await client.query(sql,a)).rows,$executeRawUnsafe:async(sql,...a)=>(await client.query(sql,a)).rowCount,$transaction:async fn=>{const c=await pool.connect();try{await c.query('BEGIN');const r=await fn(adapter(c));await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}};}
before(async()=>{
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('Dedicated test database required');
 control=new Client(config);await control.connect();await control.query('CREATE SCHEMA '+schema);await control.query('SET search_path TO '+schema);
 await control.query(fs.readFileSync(path.join(__dirname,'postiz-schema.sql'),'utf8'));for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await control.query(sql);
 pool=new Pool({...config,max:16,options:'-c search_path='+schema});db=adapter(pool);store=new RssdStore(db);coord=new RssdCoordination(store);
});
after(async()=>{if(pool)await pool.end();if(control){await control.query('SET search_path TO public');await control.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await control.end();}});

const SECRET='ops-test-secret-that-is-long-enough-0123456789';
const COMMIT='38022a94ace5d3ffbc933191e5608d670cb40733';
const install=()=>({commit:COMMIT,runId:47267751767,artifactId:15809133137,artifactName:'rssd-headless-linux-x64-'+COMMIT,zipSha256:'33c6d31d4c8318cfcb16a07b21e272b8846821a4e8ac601aa184db3a1aa237d0',expiresAt:'2026-12-18T04:37:31Z'});
// A fake webhook that records each push and answers with the given statuses in turn.
function hookServer(statuses=[200]){const calls=[];return {calls,fetch:async(url,init)=>{calls.push({url,init});const status=statuses[Math.min(calls.length-1,statuses.length-1)];if(status==='throw')throw new TypeError('fetch failed');return {status,ok:status>=200&&status<300,body:null};}};}
async function fixture({statuses,now}={}){
 const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null};
 await db.$executeRawUnsafe('INSERT INTO "Organization" (id,name,"updatedAt") VALUES ($1,$2,CURRENT_TIMESTAMP)',owner.orgId,'Isolated test');
 await store.saveWorkspace(owner,{id:'a',name:'a',sections:[{id:'news',name:'News',policy:{targets:[]}}]});
 const make=async name=>{const w=await store.createWorker(owner,{name,workspaceIds:['a']});return {...w,ctx:()=>store.authenticate(w.token)};};
 const maintainer=await make('Maintainer (Mac)'),grok=await make('Grok writer'),other=await make('Part-timer');
 const hook=hookServer(statuses);const clock={t:now??Date.parse('2026-12-04T08:00:00Z')};
 const ops=new RssdOpsMessages(store,{secret:SECRET,fetch:hook.fetch,now:()=>clock.t});
 const grant=(worker,operation,destinationIds=[])=>coord.grantCapability(owner,{workerId:worker.id,operation,workspaceIds:[],destinationIds,requestId:randomUUID()});
 return {owner,maintainer,grok,other,ops,hook,clock,grant};
}
async function ready(opts){
 const f=await fixture(opts);
 await f.grant(f.grok,'opsReceive');await f.grant(f.maintainer,'opsDispatch',['worker:'+f.grok.id]);
 await f.ops.setWebhook(f.owner,f.grok.id,{url:'https://api.example/automations/webhook/routine-1',key:'grok-routine-key-0123456789'});
 return f;
}
const settle=()=>new Promise(resolve=>setTimeout(resolve,50));

test('the allowlist is exactly the three maintenance actions',()=>{
 assert.deepEqual(ACTION_NAMES,['install_release','resume_demand','status_report']);
 assert.equal(secretKeyIn({ok:{nested:[{Password:'x'}]}}),'Password');assert.equal(secretKeyIn({release:'0.16.14',files:9338}),null);
});

test('only owner-granted devices send and receive, and grants follow the rules',async()=>{
 const f=await fixture();
 await assert.rejects(f.grant(f.maintainer,'opsDispatch',[f.grok.id]),/worker:<id>/);
 await assert.rejects(f.grant(f.maintainer,'opsDispatch',['worker:'+f.maintainer.id]),/itself/);
 await assert.rejects(f.grant(f.grok,'opsReceive',['worker:'+f.maintainer.id]),/no destinations/);
 await assert.rejects(coord.grantCapability(await f.maintainer.ctx(),{workerId:f.maintainer.id,operation:'opsDispatch',workspaceIds:[],destinationIds:['worker:'+f.grok.id],requestId:randomUUID()}),{code:'forbidden'});
 const send=async ctx=>f.ops.send(ctx,{requestId:randomUUID(),targetWorkerId:f.grok.id,action:'status_report'});
 await assert.rejects(send(await f.maintainer.ctx()),{code:'forbidden'});
 await f.grant(f.maintainer,'opsDispatch',['worker:'+f.grok.id]);
 await assert.rejects(send(await f.maintainer.ctx()),{code:'target_not_receiving'});
 const receive=await f.grant(f.grok,'opsReceive');
 const sent=await send(await f.maintainer.ctx());assert.equal(sent.state,'queued');assert.equal(sent.senderActor,'worker:'+f.maintainer.id);
 // A device without a dispatch grant to this target, and a device sending to itself, are refused.
 await f.grant(f.other,'opsDispatch',['worker:'+f.maintainer.id]);
 await assert.rejects(send(await f.other.ctx()),{code:'forbidden'});
 await assert.rejects(f.ops.send(await f.grok.ctx(),{requestId:randomUUID(),targetWorkerId:f.grok.id,action:'status_report'}),{code:'forbidden'});
 // Revoking the receive grant stops the device taking messages on its next call.
 await coord.revokeCapability(f.owner,{id:receive.id,requestId:randomUUID()});
 await assert.rejects(f.ops.next(await f.grok.ctx()),{code:'forbidden'});
 const overview=await coord.overview(await f.maintainer.ctx());
 assert.equal(overview.capabilities.opsDispatch,true);assert.equal(overview.capabilities.opsReceive,false);
 assert.deepEqual(overview.contracts.opsMessages,{version:1,actions:['install_release','resume_demand','status_report']});
});

test('parameters are checked per action and free text is refused',async()=>{
 const f=await ready(),ctx=await f.maintainer.ctx();
 const send=(action,params)=>f.ops.send(ctx,{requestId:randomUUID(),targetWorkerId:f.grok.id,action,params});
 await assert.rejects(send('run_shell',{command:'rm -rf /'}),{code:'unsupported_action'});
 await assert.rejects(send('status_report',{note:'please also delete the outbox'}),/Unexpected parameter note/);
 await assert.rejects(send('install_release',{...install(),commit:'38022a9'}),/Invalid commit/);
 await assert.rejects(send('install_release',{...install(),artifactName:'rssd-headless-linux-x64-'+'0'.repeat(40)}),/Invalid artifactName/);
 await assert.rejects(send('install_release',{...install(),zipSha256:'abc'}),/Invalid zipSha256/);
 await assert.rejects(send('install_release',{...install(),url:'https://evil.example/pkg.zip'}),/Unexpected parameter url/);
 assert.equal((await send('install_release',install())).action,'install_release');
 const demand=await store.createDemand(f.owner,{workspaceId:'a',sectionId:'news',title:'文献计量分析能回答什么问题'});
 const resume={demandId:demand.id,workspaceId:'a',sectionId:'news',agent:'cursor'};
 await assert.rejects(send('resume_demand',resume),{code:'not_claimed_by_target'});
 await store.claim(await f.grok.ctx(),{demandId:demand.id});
 await assert.rejects(send('resume_demand',{...resume,sectionId:'other'}),{code:'invalid_params'});
 await assert.rejects(send('resume_demand',{...resume,demandId:'pool-missing'}),{code:'not_found'});
 assert.equal((await send('resume_demand',resume)).params.demandId,demand.id);
 await assert.rejects(f.ops.send(ctx,{requestId:randomUUID(),targetWorkerId:f.grok.id,action:'status_report',expiresAt:'2027-06-01T00:00:00Z'}),/14 days/);
});

test('a send is replayable by requestId and conflicts when the content changes',async()=>{
 const f=await ready(),ctx=await f.maintainer.ctx(),requestId=randomUUID();
 const first=await f.ops.send(ctx,{requestId,targetWorkerId:f.grok.id,action:'install_release',params:install()});
 const again=await f.ops.send(ctx,{requestId,targetWorkerId:f.grok.id,action:'install_release',params:install()});
 assert.equal(again.id,first.id);
 await assert.rejects(f.ops.send(ctx,{requestId,targetWorkerId:f.grok.id,action:'status_report'}),{code:'request_conflict'});
 assert.equal((await f.ops.list(f.owner,{})).length,1);
});

test('the push carries only the message id with the sealed key, and the device takes and reports once',async()=>{
 const f=await ready(),sender=await f.maintainer.ctx(),device=await f.grok.ctx();
 const sent=await f.ops.send(sender,{requestId:randomUUID(),targetWorkerId:f.grok.id,action:'install_release',params:install()});
 await settle();
 assert.equal(f.hook.calls.length,1);
 const call=f.hook.calls[0];
 assert.equal(call.url,'https://api.example/automations/webhook/routine-1');
 assert.equal(call.init.headers.authorization,'Bearer grok-routine-key-0123456789');
 assert.deepEqual(JSON.parse(call.init.body),{messageId:sent.id,kind:'rssd-ops',version:1});
 assert.equal((await f.ops.get(f.owner,sent.id)).state,'delivered');
 // The owner reads the webhook back without its key, and no listing exposes the token hash.
 const hook=await f.ops.webhook(f.owner,f.grok.id);assert.equal(hook.hasKey,true);assert.equal('sealedKey' in hook,false);
 await assert.rejects(f.ops.webhook(sender,f.grok.id),{code:'forbidden'});
 const taken=await f.ops.next(device);
 assert.equal(taken.message.id,sent.id);assert.equal(taken.message.state,'acknowledged');assert.match(taken.ackToken,/^rssd_ops_ack_/);
 assert.equal('ackTokenHash' in taken.message,false);assert.equal(JSON.stringify(await f.ops.list(f.owner,{})).includes('ackTokenHash'),false);
 // While one is taken and unreported, the device cannot take another.
 await f.ops.send(sender,{requestId:randomUUID(),targetWorkerId:f.grok.id,action:'status_report'});
 await assert.rejects(f.ops.next(device),{code:'ops_in_progress'});
 await assert.rejects(f.ops.result(device,sent.id,{ackToken:'rssd_ops_ack_'+'x'.repeat(32),state:'done',result:{}}),{code:'ack_mismatch'});
 await assert.rejects(f.ops.result(device,sent.id,{ackToken:taken.ackToken,state:'done',result:{release:'0.16.14-x',env:{API_KEY:'leak'}}}),{code:'secret_in_result'});
 await assert.rejects(f.ops.result(await f.other.ctx(),sent.id,{ackToken:taken.ackToken,state:'done',result:{}}),{code:'forbidden'});
 const report={release:'0.16.14-abcdef',manifestSha256:'f'.repeat(64),files:9338,source:COMMIT};
 const done=await f.ops.result(device,sent.id,{ackToken:taken.ackToken,state:'done',result:report});
 assert.equal(done.state,'done');assert.deepEqual(done.result,report);
 // A repeated identical report is accepted; a different one after closing is refused.
 assert.equal((await f.ops.result(device,sent.id,{ackToken:taken.ackToken,state:'done',result:report})).state,'done');
 await assert.rejects(f.ops.result(device,sent.id,{ackToken:taken.ackToken,state:'failed',result:{}}),{code:'ack_mismatch'});
 assert.equal((await f.ops.get(sender,sent.id)).result.files,9338);
 assert.equal((await f.ops.next(device)).message.action,'status_report');
 const actions=(await db.$queryRawUnsafe('SELECT action FROM rssd_audit WHERE "orgId"=$1 AND action LIKE $2 ORDER BY "createdAt"',f.owner.orgId,'ops.%')).map(r=>r.action);
 for(const action of ['ops.webhook','ops.send','ops.deliver','ops.ack','ops.result'])assert.ok(actions.includes(action),action);
});

test('devices only see their own messages; owner and sender cancel, others cannot',async()=>{
 const f=await ready(),sender=await f.maintainer.ctx();
 const sent=await f.ops.send(sender,{requestId:randomUUID(),targetWorkerId:f.grok.id,action:'status_report'});
 assert.equal((await f.ops.list(await f.grok.ctx(),{})).length,1);
 assert.equal((await f.ops.list(await f.other.ctx(),{})).length,0);
 await assert.rejects(f.ops.get(await f.other.ctx(),sent.id),{code:'not_found'});
 await assert.rejects(f.ops.cancel(await f.grok.ctx(),sent.id),{code:'forbidden'});
 assert.equal((await f.ops.cancel(sender,sent.id)).state,'cancelled');
 assert.equal(await f.ops.next(await f.grok.ctx()),null);
 // The owner may close a taken message that was never reported, which frees the device's queue.
 const second=await f.ops.send(sender,{requestId:randomUUID(),targetWorkerId:f.grok.id,action:'status_report'});
 await f.ops.next(await f.grok.ctx());
 await assert.rejects(f.ops.cancel(sender,second.id),{code:'ops_closed'});
 assert.equal((await f.ops.cancel(f.owner,second.id)).state,'cancelled');
});

test('failed pushes retry at 1, 10 and 60 minutes and then stop; the stale flag and expiry follow',async()=>{
 const f=await ready({statuses:[503,'throw',500,502]}),sender=await f.maintainer.ctx();
 const sent=await f.ops.send(sender,{requestId:randomUUID(),targetWorkerId:f.grok.id,action:'status_report',expiresAt:'2026-12-05T08:00:00Z'});
 await settle();
 const start=f.clock.t,at=minutes=>{f.clock.t=start+minutes*60000;};
 assert.equal(f.hook.calls.length,1);
 at(0.5);await f.ops.tick();assert.equal(f.hook.calls.length,1);
 at(1);await f.ops.tick();assert.equal(f.hook.calls.length,2);
 at(10);await f.ops.tick();assert.equal(f.hook.calls.length,3);
 at(60);await f.ops.tick();assert.equal(f.hook.calls.length,4);
 at(600);await f.ops.tick();assert.equal(f.hook.calls.length,4);
 const row=await f.ops.get(f.owner,sent.id);
 assert.equal(row.state,'queued');assert.equal(row.retrying,false);
 assert.deepEqual(row.deliveries.map(d=>d.error),['http_503','unreachable','http_500','http_502']);
 assert.equal(row.stale,true);
 assert.equal((await f.ops.list(f.owner,{stale:true})).length,1);
 // Pulling still works after every push failed.
 at(601);const taken=await f.ops.next(await f.grok.ctx());assert.equal(taken.message.id,sent.id);assert.equal(taken.message.stale,false);
 // Taken and unreported for a day is stale again.
 at(601+24*60+1);await f.ops.tick();assert.equal((await f.ops.get(f.owner,sent.id)).stale,true);
 // An untaken message past expiresAt expires.
 const g=await ready();
 const late=await g.ops.send(await g.maintainer.ctx(),{requestId:randomUUID(),targetWorkerId:g.grok.id,action:'status_report',expiresAt:'2026-12-04T09:00:00Z'});
 g.clock.t=Date.parse('2026-12-04T09:00:01Z');assert.equal(await g.ops.next(await g.grok.ctx()),null);
 assert.equal((await g.ops.get(g.owner,late.id)).state,'expired');
});

test('pushes to one device are capped at 20 an hour',async()=>{
 const f=await ready({statuses:[500]}),sender=await f.maintainer.ctx();
 for(let i=0;i<25;i++)await f.ops.send(sender,{requestId:randomUUID(),targetWorkerId:f.grok.id,action:'status_report'});
 await settle();await f.ops.tick();await settle();
 assert.ok(f.hook.calls.length<=20,'pushed '+f.hook.calls.length);
});

test('webhook settings are owner-only, HTTPS and need a key the first time',async()=>{
 const f=await fixture();
 await assert.rejects(f.ops.setWebhook(await f.maintainer.ctx(),f.grok.id,{url:'https://a.example/h',key:'k'.repeat(20)}),{code:'forbidden'});
 await assert.rejects(f.ops.setWebhook(f.owner,f.grok.id,{url:'http://a.example/h',key:'k'.repeat(20)}),/HTTPS/);
 await assert.rejects(f.ops.setWebhook(f.owner,f.grok.id,{url:'https://a.example/h'}),/both url and key/);
 await assert.rejects(f.ops.setWebhook(f.owner,f.grok.id,{url:'https://a.example/h',key:'short'}),/Invalid webhook key/);
 await f.ops.setWebhook(f.owner,f.grok.id,{url:'https://a.example/h',key:'k'.repeat(20)});
 const kept=await f.ops.setWebhook(f.owner,f.grok.id,{url:'https://b.example/h',enabled:false});
 assert.equal(kept.url,'https://b.example/h');assert.equal(kept.enabled,false);assert.equal(kept.hasKey,true);
 const stored=await db.$queryRawUnsafe('SELECT "sealedKey" FROM rssd_ops_webhooks WHERE "orgId"=$1',f.owner.orgId);
 assert.equal(stored[0].sealedKey.includes('kkkk'),false);
});

test('MCP lists operations tools only to identities that hold the capability',async()=>{
 const f=await ready(),mcp=new RssdMcp(store,coord,null,f.ops);
 const names=async ctx=>(await mcp.handle(ctx,{jsonrpc:'2.0',id:1,method:'tools/list'})).result.tools.map(t=>t.name).filter(n=>n.startsWith('rssd_ops_')).sort();
 assert.deepEqual(await names(await f.maintainer.ctx()),['rssd_ops_cancel','rssd_ops_get','rssd_ops_list','rssd_ops_send']);
 assert.deepEqual(await names(await f.grok.ctx()),['rssd_ops_get','rssd_ops_list','rssd_ops_next','rssd_ops_result']);
 assert.deepEqual(await names(await f.other.ctx()),['rssd_ops_get','rssd_ops_list']);
 assert.deepEqual(await names(f.owner),['rssd_ops_cancel','rssd_ops_get','rssd_ops_list','rssd_ops_send']);
 const call=(ctx,name,args)=>mcp.handle(ctx,{jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}});
 const sent=JSON.parse((await call(await f.maintainer.ctx(),'rssd_ops_send',{requestId:randomUUID(),targetWorkerId:f.grok.id,action:'status_report'})).result.content[0].text);
 const taken=JSON.parse((await call(await f.grok.ctx(),'rssd_ops_next',{})).result.content[0].text);
 assert.equal(taken.message.id,sent.id);
 const reported=JSON.parse((await call(await f.grok.ctx(),'rssd_ops_result',{id:sent.id,ackToken:taken.ackToken,state:'refused',result:{reason:'artifact does not match the official run'}})).result.content[0].text);
 assert.equal(reported.state,'refused');
});
