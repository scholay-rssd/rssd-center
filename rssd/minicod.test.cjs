'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {RssdMinicod,OPERATIONS,configuration}=require('./minicod.cjs');
const {RssdMcp}=require('./mcp.cjs');

const KEY='sk-fixture-minicod-key-0123456789abcdef';
const device={orgId:'fixture-org',workerId:'device-a',admin:false,workspaceIds:['fixture']};
async function setup(t,config={orgId:'fixture-org',apiKey:KEY},mode=0o600){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rssd-minicod-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const configFile=path.join(directory,'minicod.json');await fs.writeFile(configFile,JSON.stringify(config),{mode});await fs.chmod(configFile,mode);
 return configFile;
}
function fake(responses){
 const calls=[];
 const fetchImpl=async(url,init)=>{calls.push({url:String(url),init});const next=responses.length>1?responses.shift():responses[0];if(next instanceof Error)throw next;
  return {ok:next.status>=200&&next.status<300,status:next.status,text:async()=>typeof next.body==='string'?next.body:JSON.stringify(next.body)};};
 return {calls,fetchImpl};
}
const noKey=error=>{assert(!String(error.message).includes(KEY));return true;};

test('configuration is a private file naming the organization and the key',async t=>{
 assert.equal(await configuration(undefined),null);
 await assert.rejects(configuration('relative.json'),/absolute/);
 const open=await setup(t,{orgId:'fixture-org',apiKey:KEY},0o644);
 if(process.platform!=='win32')await assert.rejects(configuration(open),/private/);
 await assert.rejects(configuration(await setup(t,{orgId:'fixture-org'})),/apiKey/);
 await assert.rejects(configuration(await setup(t,{orgId:'fixture-org',apiKey:KEY,endpoint:'http://minicod.example'})),/https/);
 const config=await configuration(await setup(t));
 assert.deepEqual(config,{orgId:'fixture-org',apiKey:KEY,endpoint:'https://www.minicod.com/'});
});

test('only devices and the owner of the configured organization may ask',async t=>{
 const configFile=await setup(t),{fetchImpl,calls}=fake([{status:200,body:{success:true,data:{items:[]}}}]);
 const minicod=new RssdMinicod({configFile,fetchImpl});
 await assert.rejects(minicod.call({orgId:'fixture-org',userId:'member',admin:false},{operation:'jnl/journals/search'}),{status:403});
 await assert.rejects(minicod.call({...device,orgId:'other-org'},{operation:'jnl/journals/search'}),{status:503,code:'minicod_unavailable'});
 assert.deepEqual(await minicod.status({...device,orgId:'other-org'}),{configured:false,operations:OPERATIONS});
 assert.deepEqual(await minicod.status(device),{configured:true,operations:OPERATIONS});
 assert.deepEqual(await new RssdMinicod({configFile:null}).status({orgId:'fixture-org',admin:true}),{configured:false,operations:OPERATIONS});
 await assert.rejects(new RssdMinicod({configFile:null}).call(device,{operation:'jnl/journals/search'}),{status:503,message:'中心还没有配置 Minicod'});
 assert.equal(calls.length,0);
 const broken=await setup(t,{orgId:'fixture-org',apiKey:KEY},0o644);
 if(process.platform!=='win32')await assert.rejects(new RssdMinicod({configFile:broken}).call(device,{operation:'jnl/journals/search'}),error=>error.status===503&&!error.message.includes(broken));
});

test('a listed read is forwarded with the key and its data returned unchanged',async t=>{
 const configFile=await setup(t),data={items:[{id:3078,name:'Nature'}],lookup:{matched_count:1}};
 const {fetchImpl,calls}=fake([{status:200,body:{success:true,data}}]);
 const result=await new RssdMinicod({configFile,fetchImpl,now:()=>Date.parse('2026-12-15T08:00:00Z')}).call(device,{operation:'jnl/journals/batch',params:{issns:['0028-0836']}});
 assert.deepEqual(result,{operation:'jnl/journals/batch',readAt:'2026-12-15T08:00:00.000Z',data});
 assert.equal(calls.length,1);assert.equal(calls[0].url,'https://www.minicod.com/v1/jnl/journals/batch');
 assert.equal(calls[0].init.method,'POST');assert.equal(calls[0].init.redirect,'error');assert.equal(calls[0].init.headers.authorization,'Bearer '+KEY);
 assert.deepEqual(JSON.parse(calls[0].init.body),{issns:['0028-0836']});
 assert(!JSON.stringify(result).includes(KEY));
});

test('anything outside the listed reads is refused before Minicod is asked',async t=>{
 const configFile=await setup(t),{fetchImpl,calls}=fake([{status:200,body:{success:true,data:{}}}]),minicod=new RssdMinicod({configFile,fetchImpl});
 for(const operation of ['chat/completions','jnl/journals/export','jnl/journals/submission/guideline','jnl/journals/submission/latex','../v2/admin','',undefined,42])
  await assert.rejects(minicod.call(device,{operation}),{status:400,code:'minicod_operation'});
 await assert.rejects(minicod.call(device,{operation:'jnl/journals/get',params:[3078]}),{status:400});
 await assert.rejects(minicod.call(device,{operation:'jnl/journals/search',params:{keyword:'x'.repeat(9000)}}),{status:400});
 await assert.rejects(minicod.call(device,null),{status:400});
 assert.equal(calls.length,0);
});

test('Minicod errors are reported without the key or upstream details',async t=>{
 const configFile=await setup(t);
 const cases=[
  [{status:401,body:{success:false,error:{code:401,message:'Invalid key '+KEY}}},503,'minicod_unavailable'],
  [{status:403,body:{success:false,error:{message:'Quota exceeded'}}},503,'minicod_quota'],
  [{status:403,body:{success:false,error:{code:403,message:'No active subscription',details:{plan:'basic'}}}},503,'minicod_quota'],
  [{status:403,body:{success:false,error:{code:403,message:'Membership required',details:{upstream_error:'top_tier_required'}}}},403,'minicod_plan'],
  [{status:429,body:{success:false,error:{message:'Too many'}}},429,'minicod_busy'],
  [{status:400,body:{success:false,error:{message:'status must be one of …'}}},400,'minicod_invalid'],
  [{status:404,body:{success:false,error:{message:'journal_not_found'}}},404,'minicod_not_found'],
  [{status:410,body:{success:false,error:{message:'journal_deleted'}}},410,'minicod_gone'],
  [{status:500,body:'<html>oops</html>'},502,'minicod_unavailable'],
  [{status:200,body:'not json'},502,'minicod_unavailable'],
  [{status:200,body:{success:false}},502,'minicod_unavailable'],
  [new TypeError('fetch failed '+KEY),502,'minicod_unavailable'],
 ];
 for(const [response,status,code] of cases){
  const {fetchImpl}=fake([response]);
  await assert.rejects(new RssdMinicod({configFile,fetchImpl}).call(device,{operation:'jnl/journals/get',params:{id:1}}),error=>error.status===status&&error.code===code&&noKey(error));
 }
 const {fetchImpl}=fake([{status:404,body:{success:false,error:{message:'journal_not_found'}}}]);
 await assert.rejects(new RssdMinicod({configFile,fetchImpl}).call(device,{operation:'jnl/journals/get',params:{id:1}}),{message:'Minicod 没有找到：journal_not_found'});
 const quota=fake([{status:403,body:{success:false,error:{message:'No active subscription'}}}]);
 await assert.rejects(new RssdMinicod({configFile,fetchImpl:quota.fetchImpl}).call(device,{operation:'jnl/journals/get',params:{id:1}}),{message:'中心的 Minicod 订阅已失效，请联系管理员'});
});

test('callers share Minicod limits: a burst waits, a full minute is refused',async t=>{
 const configFile=await setup(t),{fetchImpl,calls}=fake([{status:200,body:{success:true,data:{}}}]);
 let now=Date.parse('2026-12-15T08:00:00Z');const waits=[];
 const minicod=new RssdMinicod({configFile,fetchImpl,now:()=>now,sleep:async ms=>{waits.push(ms);now+=ms;}});
 const ask=ctx=>minicod.call(ctx,{operation:'jnl/journals/autocomplete',params:{q:'nat'}});
 for(let i=0;i<3;i++)await ask(device);
 assert.deepEqual(waits,[]);
 await ask(device);assert.equal(waits.length,1);assert(waits[0]>0&&waits[0]<=1100);
 // One device may use 40 of the 60 calls a minute; others keep the rest.
 while(calls.length<40)await ask(device);
 await assert.rejects(ask(device),{status:429,code:'minicod_busy'});
 const other={...device,workerId:'device-b'};
 while(calls.length<60)await ask(other);
 await assert.rejects(ask({orgId:'fixture-org',admin:true,userId:'owner'}),{status:429,code:'minicod_busy'});
 assert.equal(calls.length,60);
 now+=60001;await ask(device);assert.equal(calls.length,61);
});

test('the MCP tool reaches Minicod for devices and the owner only',async t=>{
 const configFile=await setup(t),{fetchImpl}=fake([{status:200,body:{success:true,data:{items:[{id:3078}]}}}]);
 const audits=[],mcp=new RssdMcp({db:{$executeRawUnsafe:async(...args)=>{audits.push(args);return 1;}}},{}, null, null,{minicod:new RssdMinicod({configFile,fetchImpl})});
 assert(mcp.definitions(device).rssd_minicod.readOnly);
 assert.deepEqual(mcp.definitions(device).rssd_minicod.inputSchema.properties.operation.enum,OPERATIONS);
 assert.equal(mcp.definitions({orgId:'fixture-org',userId:'member'}).rssd_minicod,undefined);
 assert.equal(new RssdMcp({},{}).definitions(device).rssd_minicod,undefined);
 const reply=await mcp.handle(device,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'rssd_minicod',arguments:{operation:'jnl/journals/batch',params:{names:['Nature']}}}});
 assert.equal(JSON.parse(reply.result.content[0].text).data.items[0].id,3078);
 const refused=await mcp.handle(device,{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'rssd_minicod',arguments:{operation:'chat/completions'}}});
 assert.equal(refused.result.isError,true);assert.equal(JSON.parse(refused.result.content[0].text).code,'minicod_operation');
 assert.equal(audits.length,1);assert(!JSON.stringify(audits).includes(KEY));
});
