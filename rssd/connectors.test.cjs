'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {CONNECTORS,ConnectorLog,connectorsStatus,recorded}=require('./connectors.cjs');
const {health}=require('./health.cjs');
const {RssdMinicod}=require('./minicod.cjs'),{createMailer}=require('./mail.cjs'),{RssdLabels}=require('./labels.cjs');

const owner={admin:true,orgId:'fixture-org'},NOW=Date.parse('2026-12-23T04:00:00Z');
// A database that answers each query from the first matching table name.
const database=(tables={})=>({db:{$queryRawUnsafe:async(sql,org)=>{assert.equal(org,'fixture-org');const name=Object.keys(tables).find(table=>sql.includes(table));return name?tables[name]:[];}}});
const byId=list=>Object.fromEntries(list.map(entry=>[entry.id,entry]));
async function privateFile(t,value){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rssd-connectors-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const file=path.join(directory,'config.json');await fs.writeFile(file,JSON.stringify(value),{mode:0o600});return file;
}

test('the list is for the owner and names every connector once',async()=>{
 await assert.rejects(connectorsStatus(database(),{admin:false,orgId:'fixture-org',workerId:'device'}),{status:403});
 const list=await connectorsStatus(database(),owner,{env:{},now:NOW});
 assert.deepEqual(list.map(entry=>entry.id),CONNECTORS.map(entry=>entry.id));
 assert.equal(new Set(list.map(entry=>entry.id)).size,list.length);
 for(const id of ['hot','labels','site-metrics-ga4','site-metrics-clarity','sources','minicod','site-ai','mail','publish-site','publish-postiz','publish-discourse','community','backup'])assert(list.some(entry=>entry.id===id),id);
 for(const entry of list){
  assert.match(entry.mode,/^(scheduled|on_demand|outbound|inbound|host)$/);assert.match(entry.config.kind,/^(private_file|environment|database)$/);
  assert.equal(entry.configured,false,entry.id);assert.equal(entry.enabled,false,entry.id);assert.match(entry.state,/^(not_configured|unavailable)$/,entry.id);
 }
});

test('an entry names its variables and never their values, an address or a path',async t=>{
 const hot=await privateFile(t,{orgId:'fixture-org',endpoint:'http://newsnow-private.example:4444',sources:['weibo']});
 const minicod=await privateFile(t,{orgId:'fixture-org',apiKey:'sk-fixture-minicod-key-0123456789abcdef'});
 const env={RSSD_HOT_CONFIG:hot,RSSD_HOT_ENABLED:'1',RSSD_MINICOD_CONFIG:minicod,EMAIL_PROVIDER:'nodemailer',EMAIL_HOST:'smtp-private.example',EMAIL_FROM_ADDRESS:'sender@private.example',EMAIL_PASS:'fixture-mail-password'};
 const list=await connectorsStatus(database(),owner,{env,now:NOW}),text=JSON.stringify(list),entry=byId(list);
 for(const secret of [hot,minicod,'newsnow-private','sk-fixture','smtp-private','sender@private','fixture-mail-password',os.tmpdir()])assert(!text.includes(secret),secret);
 assert.deepEqual(entry.hot.config,{kind:'private_file',variables:['RSSD_HOT_CONFIG']});assert.equal(entry.hot.switch,'RSSD_HOT_ENABLED');
 assert.equal(entry.hot.configured,true);assert.equal(entry.hot.enabled,true);assert.equal(entry.hot.state,'waiting');assert.equal(entry.hot.schedule,'每个榜 30 分钟');
 assert.equal(entry.minicod.configured,true);assert.equal(entry.minicod.state,'waiting');assert.equal(entry.mail.configured,true);
 // Another organization's configuration is not this owner's.
 const other=byId(await connectorsStatus({db:{$queryRawUnsafe:async()=>[]}},{admin:true,orgId:'other-org'},{env,now:NOW}));
 assert.equal(other.hot.state,'not_configured');assert.equal(other.minicod.state,'not_configured');
});

test('a configured connector that is switched off reads as disabled, and one that cannot be read does not stop the others',async t=>{
 const hot=await privateFile(t,{orgId:'fixture-org',endpoint:'http://newsnow.example:4444',sources:['weibo']});
 const entry=byId(await connectorsStatus(database(),owner,{env:{RSSD_HOT_CONFIG:hot,RSSD_MINICOD_CONFIG:'relative.json'},now:NOW}));
 assert.equal(entry.hot.configured,true);assert.equal(entry.hot.enabled,false);assert.equal(entry.hot.state,'disabled');
 assert.equal(entry.minicod.state,'unavailable');assert.equal(entry.minicod.configured,true);assert.equal(entry.backup.state,'not_configured');
});

test('hot lists report the boards that fail and when the last read succeeded',async t=>{
 const hot=await privateFile(t,{orgId:'fixture-org',endpoint:'http://newsnow.example:4444',sources:['weibo','zhihu','gone']}),env={RSSD_HOT_CONFIG:hot,RSSD_HOT_ENABLED:'1'};
 const at=minutes=>new Date(NOW-minutes*60000);
 const rows=[{sourceId:'weibo',state:'ready',lastAttemptAt:at(5),lastSuccessAt:at(5),error:null},{sourceId:'zhihu',state:'failed',lastAttemptAt:at(3),lastSuccessAt:at(65),error:'NewsNow answered HTTP 502'},
  {sourceId:'removed',state:'failed',lastAttemptAt:at(1),lastSuccessAt:null,error:'not configured any more'}];
 let entry=byId(await connectorsStatus(database({rssd_hot_sources:rows}),owner,{env,now:NOW})).hot;
 assert.equal(entry.state,'partial');assert.equal(entry.lastSuccessAt,at(5).toISOString());assert.equal(entry.lastFailureAt,at(3).toISOString());assert.equal(entry.lastError,'NewsNow answered HTTP 502');assert.equal(entry.detail,'3 个榜，1 个读取失败');
 entry=byId(await connectorsStatus(database({rssd_hot_sources:[rows[1]]}),owner,{env,now:NOW})).hot;assert.equal(entry.state,'failed');
 entry=byId(await connectorsStatus(database({rssd_hot_sources:[{...rows[0],lastAttemptAt:at(200),lastSuccessAt:at(200)}]}),owner,{env,now:NOW})).hot;assert.equal(entry.state,'stale');
 entry=byId(await connectorsStatus(database({rssd_hot_sources:[rows[0]]}),owner,{env,now:NOW})).hot;assert.equal(entry.state,'healthy');assert.equal(entry.lastError,null);
});

test('publication destinations are grouped by kind, and a failure after the last success shows',async()=>{
 const at=minutes=>new Date(NOW-minutes*60000),env={RSSD_DISPATCH_ENABLED:'1'};
 const kinds=[{kind:'site',destinations:3,enabled:2,ok:at(10),blocked:0},{kind:'postiz',destinations:1,enabled:1,ok:at(90),blocked:2},{kind:'discourse',destinations:1,enabled:0,ok:null,blocked:0}];
 const failures=[{kind:'site',at:at(30),error:'Destination returned HTTP 502',code:'destination_http'},{kind:'postiz',at:at(20),error:'Destination rejected the publication (HTTP 401)',code:'destination_auth'}];
 const answer=async(sql,org)=>{assert.equal(org,'fixture-org');return /FROM rssd_destinations d LEFT JOIN/.test(sql)?kinds:/DISTINCT ON \(d\.kind\)/.test(sql)?failures:[];};
 const entry=byId(await connectorsStatus({db:{$queryRawUnsafe:answer}},owner,{env,now:NOW}));
 assert.equal(entry['publish-site'].state,'healthy');assert.equal(entry['publish-site'].detail,'3 个去向，1 个已停用');assert.equal(entry['publish-site'].lastFailureAt,at(30).toISOString());
 assert.equal(entry['publish-postiz'].state,'failed');assert.equal(entry['publish-postiz'].lastError,'destination_auth：Destination rejected the publication (HTTP 401)');
 assert.equal(entry['publish-discourse'].state,'disabled');assert.equal(entry['publish-discourse'].enabled,false);
 // With the dispatcher off nothing is sent, whatever the destinations say.
 assert.equal(byId(await connectorsStatus({db:{$queryRawUnsafe:answer}},owner,{env:{},now:NOW}))['publish-site'].state,'disabled');
});

test('recorded connectors take their state from the last outcome',async t=>{
 assert.deepEqual(recorded(undefined),{state:'waiting',lastSuccessAt:null,lastFailureAt:null,lastError:null});
 const ok=new Date(NOW-60000),failed=new Date(NOW-3600000);
 assert.deepEqual(recorded({lastSuccessAt:ok,lastFailureAt:failed,lastError:'暂时连不上 Minicod',failures:0}),{state:'healthy',lastSuccessAt:ok.toISOString(),lastFailureAt:failed.toISOString(),lastError:null});
 assert.equal(recorded({lastSuccessAt:failed,lastFailureAt:ok,lastError:'暂时连不上 Minicod',failures:2}).lastError,'暂时连不上 Minicod');
 const minicod=await privateFile(t,{orgId:'fixture-org',apiKey:'sk-fixture-minicod-key-0123456789abcdef'});
 const states=[{orgId:'*',connector:'mail',lastSuccessAt:null,lastFailureAt:ok,lastError:'EAUTH',failures:1},{orgId:'fixture-org',connector:'minicod',lastSuccessAt:ok,lastFailureAt:null,lastError:null,failures:0},
  {orgId:'fixture-org',connector:'site-ai',lastSuccessAt:null,lastFailureAt:ok,lastError:'模型上游返回 HTTP 500',failures:3}];
 const entry=byId(await connectorsStatus(database({rssd_connector_state:states,rssd_ai_upstreams:[{present:1}]}),owner,
  {env:{RSSD_MINICOD_CONFIG:minicod,EMAIL_PROVIDER:'nodemailer',EMAIL_HOST:'smtp.example',EMAIL_FROM_ADDRESS:'sender@example.com'},now:NOW}));
 assert.equal(entry.minicod.state,'healthy');assert.equal(entry.minicod.enabled,true);assert.equal(entry.mail.state,'failed');assert.equal(entry.mail.lastError,'EAUTH');
 assert.equal(entry['site-ai'].state,'failed');assert.equal(entry['site-ai'].lastError,'模型上游返回 HTTP 500');
});

test('the log writes a failure at once, successes at most once a minute, and never fails its caller',async()=>{
 let now=NOW;const writes=[],log=new ConnectorLog(async(sql,params)=>{writes.push({ok:/"lastSuccessAt"\) VALUES|"lastSuccessAt",failures\) VALUES/.test(sql),params});},{now:()=>now});
 await log.success('org','minicod');await log.success('org','minicod');assert.equal(writes.length,1);assert.deepEqual(writes[0].params,['org','minicod',new Date(NOW).toISOString()]);
 await log.success('org','mail');assert.equal(writes.length,2);
 await log.failure('org','minicod','  暂时连不上\n Minicod  ');assert.equal(writes.length,3);assert.equal(writes[2].ok,false);assert.equal(writes[2].params[3],'暂时连不上 Minicod');
 await log.success('org','minicod');assert.equal(writes.length,4);assert.equal(writes[3].ok,true);
 await log.success('org','minicod');assert.equal(writes.length,4);
 now+=61000;await log.success('org','minicod');assert.equal(writes.length,5);
 await log.failure('org','minicod','x'.repeat(900));assert.equal(writes[5].params[3].length,300);
 const broken=new ConnectorLog(async()=>{throw Error('database is away');});
 await broken.success('org','minicod');await broken.failure('org','minicod','reason');
});

test('Minicod notes a failure only when Minicod or the Center\'s key is at fault',async t=>{
 const configFile=await privateFile(t,{orgId:'fixture-org',apiKey:'sk-fixture-minicod-key-0123456789abcdef'}),notes=[];
 const log={success:async(org,id)=>{notes.push([org,id,'ok']);},failure:async(org,id,reason)=>{notes.push([org,id,reason]);}};
 const answers=[{status:200,body:{success:true,data:{items:[]}}},{status:404,body:{error:{message:'No such journal'}}},{status:401,body:{}},{status:429,body:{}},new TypeError('fetch failed'),{status:400,body:{error:{message:'Bad issn'}}}];
 const service=new RssdMinicod({configFile,log,fetchImpl:async()=>{const next=answers.shift();if(next instanceof Error)throw next;return {ok:next.status<300,status:next.status,text:async()=>JSON.stringify(next.body)};}});
 const ask=()=>service.call({orgId:'fixture-org',workerId:'device-a'},{operation:'jnl/journals/search',params:{q:'nature'}});
 await ask();await assert.rejects(ask(),{code:'minicod_not_found'});await assert.rejects(ask(),{code:'minicod_unavailable'});await assert.rejects(ask(),{code:'minicod_busy'});
 await assert.rejects(ask(),{code:'minicod_unavailable'});await assert.rejects(ask(),{code:'minicod_invalid'});
 await assert.rejects(service.call({orgId:'fixture-org',workerId:'device-a'},{operation:'not/allowed'}),{code:'minicod_operation'});
 assert.deepEqual(notes,[['fixture-org','minicod','ok'],['fixture-org','minicod','ok'],['fixture-org','minicod','中心的 Minicod 密钥无效，请联系管理员'],['fixture-org','minicod','暂时连不上 Minicod'],['fixture-org','minicod','ok']]);
 assert(!JSON.stringify(notes).includes('sk-fixture'));
});

test('mail notes each send, keeping only the code of an error',async()=>{
 const notes=[],log={success:async(org,id)=>{notes.push([org,id,'ok']);},failure:async(org,id,reason)=>{notes.push([org,id,reason]);}};
 const outcomes=[{accepted:['reader@example.com']},Object.assign(Error('Invalid login for sender@private.example at smtp-private.example'),{code:'EAUTH'}),{accepted:[]},Error('connect refused 192.0.2.7:465')];
 const mailer=createMailer({EMAIL_PROVIDER:'nodemailer',EMAIL_HOST:'smtp-private.example',EMAIL_FROM_ADDRESS:'sender@private.example'},{log,transport:{sendMail:async()=>{const next=outcomes.shift();if(next instanceof Error)throw next;return next;}}});
 const send=()=>mailer.send({to:'reader@example.com',subject:'Code',text:'123456'});
 assert.deepEqual(await send(),{accepted:1});await assert.rejects(send(),/Invalid login/);await assert.rejects(send(),/did not accept/);await assert.rejects(send(),/refused/);
 assert.deepEqual(notes,[['*','mail','ok'],['*','mail','EAUTH'],['*','mail','NOT_ACCEPTED'],['*','mail','SEND_FAILED']]);
});

test('labels report the collection from the ledger without counting a read or naming the ledger',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rssd-connectors-labels-'));let service;t.after(async()=>{service?.close();await fs.rm(directory,{recursive:true,force:true});});
 const store=await import('./legacy-labels/labels-store.mjs'),{LABEL_ENDPOINTS}=await import('./legacy-labels/labels-provider.mjs');
 const file=path.join(directory,'labels.sqlite'),db=store.openLabelsStore(file);
 store.configureLabelPlatforms(db,LABEL_ENDPOINTS);store.noteLabelWorker(db,{configured:true,now:NOW-60000,message:'fixture'});
 const [first,second]=LABEL_ENDPOINTS;
 db.prepare("UPDATE label_platforms SET status='error',message='官方费用或连接校验未通过，未发起付费采集',last_attempt=? WHERE id=?").run(NOW-120000,first.platformId);
 if(second)db.prepare("UPDATE label_platforms SET status='budget_exhausted' WHERE id=?").run(second.platformId);
 db.close();
 const configFile=path.join(directory,'labels.json');await fs.writeFile(configFile,JSON.stringify({orgId:'fixture-org',database:file,collectionEnabled:true,collectAt:['09:00']}),{mode:0o600});
 service=new RssdLabels({configFile,now:()=>NOW});
 await assert.rejects(service.health({orgId:'fixture-org',workerId:'device'}),{status:403});await assert.rejects(service.health({orgId:'other-org',admin:true}),{status:403});
 const env={RSSD_LABELS_CONFIG:configFile,RSSD_LABELS_COLLECTION_ENABLED:'1'};
 let entry=byId(await connectorsStatus(database(),owner,{env,now:NOW,labels:service})).labels;
 assert.equal(entry.configured,true);assert.equal(entry.enabled,true);assert.equal(entry.state,LABEL_ENDPOINTS.length>1?'partial':'failed');assert.equal(entry.schedule,'每天 09:00（北京时间）');
 assert.equal(entry.lastFailureAt,new Date(NOW-120000).toISOString());assert.equal(entry.lastError,'官方费用或连接校验未通过，未发起付费采集');assert.match(entry.detail,/1 个采集失败/);
 assert(!JSON.stringify(entry).includes(directory));
 // The worker has not written for five minutes: it is not running.
 entry=byId(await connectorsStatus(database(),owner,{env,now:NOW+10*60000,labels:service})).labels;assert.equal(entry.state,'stale');assert.match(entry.detail,/采集进程没有在运行/);
 entry=byId(await connectorsStatus(database(),owner,{env:{RSSD_LABELS_CONFIG:configFile},now:NOW,labels:service})).labels;assert.equal(entry.state,'disabled');
 // Without the backend's reader, or without a configuration, the entry says so and the list still answers.
 assert.equal(byId(await connectorsStatus(database(),owner,{env,now:NOW})).labels.state,'unavailable');
 assert.equal(byId(await connectorsStatus(database(),owner,{env:{},now:NOW,labels:new RssdLabels({configFile:''})})).labels.state,'not_configured');
});

test('health carries the connector list beside its earlier fields',async()=>{
 const value=await health(database(),owner,{dispatchEnabled:false,env:{},backupFile:undefined,siteMetricsConfig:undefined,now:NOW});
 assert.deepEqual(value.connectors.map(entry=>entry.id),CONNECTORS.map(entry=>entry.id));assert.equal(value.backup.state,'not_configured');assert.deepEqual(value.siteMetrics,{ga4:{state:'not_configured'},clarity:{state:'not_configured'}});
});
