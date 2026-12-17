'use strict';
const {test,before,after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {Pool} = require('pg');
const {RssdStore} = require('./store.cjs');
const {RssdPublisher,CredentialCipher,classifyDestinationError}=require('./publisher.cjs');
const {RssdMedia}=require('./media.cjs');
const mediaProtocol=require('./rssd-media.cjs');
const {RssdMigration}=require('./migration.cjs');
const p=require('./protocol.cjs');
const {RssdGuestbook}=require('./guestbook.cjs');
const {RssdEditorial,archiveBundle,legacyFingerprint}=require('./editorial.cjs');
const {RssdEditorialActions}=require('./editorial-actions.cjs');
const {WritingDefaults,publish:publishWritingDefaults}=require('./writing-defaults.cjs');
const rules=require('./writing-defaults-v1.cjs');
let pool,db,store;
function adapter(client) {
  return {$queryRawUnsafe:async(sql,...values)=>(await client.query(sql,values)).rows,
    $executeRawUnsafe:async(sql,...values)=>(await client.query(sql,values)).rowCount,
    $transaction:async fn=>{const connection=await pool.connect();try{await connection.query('BEGIN');const result=await fn(adapter(connection));await connection.query('COMMIT');return result;}catch(error){await connection.query('ROLLBACK');throw error;}finally{connection.release();}}};
}
before(async()=>{
  const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
  const database=config.database || new URL(config.connectionString).pathname.slice(1);
  if(!/^rssd_.*test/.test(database))throw Error('Tests require a dedicated rssd_*test database');
  pool=new Pool({...config,max:24});db=adapter(pool);store=new RssdStore(db);
  for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await db.$executeRawUnsafe(sql);
  await db.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "Media" (id TEXT PRIMARY KEY,"organizationId" TEXT NOT NULL,"deletedAt" TIMESTAMP)');
});
after(async()=>{if(pool)await pool.end();});
async function fixture() {
  const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null};
  await store.saveWorkspace(owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
  const worker=await store.createWorker(owner,{name:'Linux worker',workspaceIds:['research']});
  const ctx=await store.authenticate(worker.token);
  const packet={requestId:randomUUID(),workId:randomUUID(),workspaceId:'research',sectionId:'methods',editions:[{locale:'en',title:'English original',bodyMarkdown:'Original body.'}]};
  return {owner,worker,ctx,packet};
}

test('a device says what it runs; the list shows it, permission edits are not fenced by it, and nothing else may say it', async () => {
 const f=await fixture(),listed=async()=>(await store.workers(f.owner)).find(w=>w.id===f.ctx.workerId);
 assert.equal((await listed()).client,null);
 const before=(await listed()).updatedAt;
 assert.deepEqual(await store.reportClient(f.ctx,{kind:'obsidian',version:'0.9.4',app:'1.11.4',platform:'desktop'}),{ok:true});
 const row=await listed();
 assert.deepEqual({...row.client,reportedAt:undefined},{kind:'obsidian',version:'0.9.4',app:'1.11.4',platform:'desktop',reportedAt:undefined});
 assert.ok(Number.isFinite(Date.parse(row.client.reportedAt)));
 assert.equal(new Date(row.updatedAt).getTime(),new Date(before).getTime());
 await store.reportClient(f.ctx,{kind:'headless',version:'2026.12.17'});
 assert.deepEqual(Object.keys((await listed()).client),['kind','version','reportedAt']);
 for(const bad of [{kind:'browser',version:'1.0.0'},{kind:'obsidian'},{kind:'obsidian',version:'1.0 beta'},{kind:'obsidian',version:'x'.repeat(41)},
  {kind:'obsidian',version:'1.0.0',platform:'tablet'},{kind:'obsidian',version:'1.0.0',app:'<b>'},null])
  await assert.rejects(store.reportClient(f.ctx,bad),{status:400});
 await assert.rejects(store.reportClient(f.owner,{kind:'obsidian',version:'1.0.0'}),{status:403});
 await store.revokeWorker(f.owner,f.ctx.workerId);
 await assert.rejects(store.reportClient(f.ctx,{kind:'obsidian',version:'1.0.0'}),{status:401});
});

test('renditions use the editorial route with immutable source linkage and workspace-scoped media', async () => {
 const f=await fixture();
 await store.submit(f.ctx,f.packet,{publish:false});
 const edition=await store.edition(f.ctx,f.packet.workId,'en',1);
 const directory=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'rssd-rendition-test-'));
 try {
  const media=new RssdMedia(store,{directory}),editorial=new RssdEditorial(store,media);
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jC9sAAAAASUVORK5CYII=','base64');
  const asset=await media.upload(f.ctx,{workspaceId:'research',...mediaProtocol.imageManifest(bytes),data:bytes.toString('base64')});
  const lookup={workId:f.packet.workId,locale:'en',revision:'1'};
  const source=await editorial.api(f.ctx,'research','GET',['renditions','source'],lookup);
  const articleId='center-'+p.hash([f.packet.workId,'en']).slice(0,48);
  assert.equal(source.articleId,articleId);assert.equal(source.hash,edition.hash);assert.equal(source.siteId,'research');
  assert.equal(source.payload,undefined);
  const value={schemaVersion:1,format:'cards',workspaceId:'research',workId:f.packet.workId,locale:'en',
   source:{articleId,siteId:source.siteId,revision:1,editionHash:edition.hash,hash:p.hash('rendered source')},variant:'model',
   engine:{name:'synthetic',version:'1'},width:1080,height:1440,coverMediaId:asset.id,
   representation:'raster',pages:[{mediaId:asset.id},{mediaId:asset.id}]};
  const save=input=>editorial.api(f.ctx,'research','POST',['renditions'],{},input);
  for(const change of [{articleId:'other'},{siteId:'other'},{articleId:undefined,siteId:undefined}])
   await assert.rejects(save({...value,source:{...value.source,...change}}),{code:'identity_conflict'});
  const saved=await Promise.all(Array.from({length:4},()=>save(value)));
  assert.equal(new Set(saved.map(row=>row.id)).size,1);
  const id=saved[0].id;
  const detail=await editorial.api(f.ctx,'research','GET',['renditions',id]);
  assert.deepEqual(detail.pages,value.pages);
  const listed=await editorial.api(f.ctx,'research','GET',['renditions'],{locale:'en',limit:'1'});
  assert.equal(listed.items.length,1);assert.equal(listed.items[0].assetBytes,bytes.length);
  assert.equal(listed.items[0].current,true);assert.equal(listed.items[0].pages,undefined);
  assert.equal(listed.items[0].cover.mediaId,asset.id);
  assert.equal((await db.$queryRawUnsafe('SELECT * FROM rssd_rendition_media WHERE "orgId"=$1 AND "renditionId"=$2',f.ctx.orgId,id)).length,1);
  await assert.rejects(db.$executeRawUnsafe('DELETE FROM rssd_media WHERE "orgId"=$1 AND id=$2',f.ctx.orgId,asset.id),{code:'23503'});
  await assert.rejects(save({...value,source:{...value.source,editionHash:'0'.repeat(64)}}),{code:'source_conflict'});
  await assert.rejects(save({...value,pages:[{mediaId:'missing'}]}),{code:'missing_media'});
  await store.saveWorkspace(f.owner,{id:'second',name:'Second',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
  const second=await media.upload(f.owner,{workspaceId:'second',...mediaProtocol.imageManifest(bytes),data:bytes.toString('base64')});
  assert.equal(fs.readdirSync(path.join(directory,p.hash(f.ctx.orgId))).length,1);
  await assert.rejects(save({...value,pages:[{mediaId:second.id}]}),{code:'missing_media'});
  await assert.rejects(editorial.api(f.ctx,'second','GET',['renditions','source'],lookup),{status:403});
  await assert.rejects(editorial.api(f.owner,'second','GET',['renditions','source'],lookup),{status:404});
  await assert.rejects(editorial.api(f.ctx,'second','GET',['renditions',id]),{status:403});
  await assert.rejects(editorial.api(f.owner,'second','GET',['renditions',id]),{status:404});
  const other=await fixture();
  await assert.rejects(editorial.api(other.ctx,'research','GET',['renditions',id]),{status:404});
  await assert.rejects(editorial.api(other.ctx,'research','POST',['renditions'],{},value),{status:404});
  const layout={...value,variant:'smart',representation:'layout',css:'p {font-size:24px}',
   pages:[{html:'<p>Complete original body</p>'}],mediaIds:[]};
  const layoutSaved=await save(layout);
  assert.equal((await editorial.api(f.ctx,'research','GET',['renditions',layoutSaved.id])).pages[0].html,layout.pages[0].html);
  await assert.rejects(save({...layout,pages:[{html:'<img src="data:image/png;base64,AAAA">'}]}),{status:400});
  await assert.rejects(save({...layout,pages:[]}),{status:400});
  const first=await editorial.api(f.ctx,'research','GET',['renditions'],{locale:'en',limit:1,workId:value.workId});
  const last=await editorial.api(f.ctx,'research','GET',['renditions'],{locale:'en',limit:1,after:first.next,workId:value.workId});
  assert(first.next);assert.equal(last.next,null);assert.notEqual(first.items[0].id,last.items[0].id);
  // A newer source must not silently relabel an earlier generated set.
  await db.$executeRawUnsafe('INSERT INTO rssd_editions ("orgId","workId",locale,revision,payload,hash) VALUES ($1,$2,$3,2,$4::jsonb,$5)',f.ctx.orgId,value.workId,'en',JSON.stringify({...edition.payload,title:'New source'}),p.hash('new source'));
  assert.equal((await editorial.api(f.ctx,'research','GET',['renditions'],{locale:'en'})).items[0].current,false);
  assert.equal((await save(value)).id,id);
  await store.revokeWorker(f.owner,f.ctx.workerId);
  await assert.rejects(save(value),{status:401});
 } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('source lookup preserves historical migrated article IDs when site and workspace IDs differ', async () => {
 const f=await fixture(), workspace={id:'research',siteId:'research-site',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]};
 await store.saveWorkspace(f.owner,workspace,1);
 await store.submit(f.ctx,f.packet,{publish:false});
 const archive={document:{kind:'news'},revisions:[{version:1,payload:JSON.stringify({id:'original-id'})},{version:2,payload:JSON.stringify({id:'renamed-id'})}]};
 await db.$executeRawUnsafe(`INSERT INTO rssd_legacy_documents ("orgId","siteId","documentId","workId",locale,"sourceHash",source)
   VALUES ($1,'research-site','old-document',$2,'en',$3,$4::jsonb)`,f.ctx.orgId,f.packet.workId,p.hash(archive),JSON.stringify(archive));
 const editorial=new RssdEditorial(store,null), query={workId:f.packet.workId,locale:'en',revision:1};
 const source=await editorial.api(f.ctx,'research','GET',['renditions','source'],query);
 assert.equal(source.articleId,'original-id');assert.equal(source.siteId,'research-site');
});

test('rendition gallery paginates indexed summaries across a large workspace', async t => {
 const f=await fixture();
 await store.submit(f.ctx,f.packet,{publish:false});
 await db.$executeRawUnsafe(`INSERT INTO rssd_renditions ("orgId",id,"workspaceId","workId",locale,revision,variant,summary,payload)
   SELECT $1,'rendition-benchmark-'||lpad(i::text,8,'0'),'research',$2,'en',1,'model',
     jsonb_build_object('id','rendition-benchmark-'||lpad(i::text,8,'0'),'pageCount',20),
     jsonb_build_object('pages',repeat('x',10000)) FROM generate_series(1,10000) i`,f.ctx.orgId,f.packet.workId);
 let galleryQuery;
 const observedStore=new RssdStore({...db,$queryRawUnsafe(sql,...params){
   if(sql.includes('FROM rssd_renditions r'))galleryQuery=[sql,...params];
   return db.$queryRawUnsafe(sql,...params);
 }});
 const editorial=new RssdEditorial(observedStore,null);
 const start=performance.now();
 const page=await editorial.api(f.ctx,'research','GET',['renditions'],{locale:'en',after:'rendition-benchmark-00005000',limit:40});
 assert.equal(page.items.length,40);assert.equal(page.items[0].id,'rendition-benchmark-00005001');
 assert.equal(page.next,'rendition-benchmark-00005040');assert.equal(page.items[0].payload,undefined);
 const elapsed=performance.now()-start;
 const [sql,...params]=galleryQuery;
 const plan=await db.$queryRawUnsafe('EXPLAIN (ANALYZE,FORMAT JSON) '+sql,...params);
 t.diagnostic('10,000 renditions, 40-summary API page in '+elapsed.toFixed(1)+' ms; query plan '+JSON.stringify(plan[0]['QUERY PLAN']));
});

test('device authorization validates PKCE, owner scope and single-use exchange without exposing credentials',async()=>{
 const {DeviceAuthorization,CALLBACK}=require('./device-auth.cjs'),{createHash}=require('node:crypto');
 const f=await fixture(),auth=new DeviceAuthorization(store,{publicOrigin:'https://center.example',verifyOwner:async()=>true}),verifier='a'.repeat(64);
 const input={mode:'desktop',name:'Synthetic Mac',redirectUri:CALLBACK,state:'b'.repeat(64),codeChallengeMethod:'S256',codeChallenge:createHash('sha256').update(verifier).digest('base64url')};
 await assert.rejects(auth.start({...input,redirectUri:'https://evil.example'}),{code:'invalid_request'});
 const started=await auth.start(input);assert.equal(started.deviceCode,undefined);assert.equal(started.expiresIn,300);
 await assert.rejects(auth.describe(f.ctx,{requestId:started.requestId}),{code:'forbidden'});
 const description=await auth.describe(f.owner,{requestId:started.requestId});assert.equal(description.name,'Synthetic Mac');assert.equal(description.challenge,undefined);
 await assert.rejects(auth.decide(f.owner,started.requestId,{approved:true,workspaceIds:['another-tenant']}),{status:404});
 const decision=await auth.decide(f.owner,started.requestId,{approved:true,workspaceIds:['research']});
 const callback=new URL(decision.callback),exchange={grantType:'authorization_code',code:callback.searchParams.get('code'),codeVerifier:verifier,redirectUri:CALLBACK};
 assert.equal(callback.searchParams.get('state'),input.state);
 await assert.rejects(auth.exchange({...exchange,codeVerifier:'x'.repeat(64)}),{code:'invalid_grant'});
 const results=await Promise.allSettled([auth.exchange(exchange),auth.exchange(exchange)]);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 const token=results.find(x=>x.status==='fulfilled').value.token;assert.equal((await store.authenticate(token)).orgId,f.owner.orgId);
 const data=(await db.$queryRawUnsafe('SELECT * FROM rssd_device_authorizations WHERE id=$1',started.requestId))[0];assert(!JSON.stringify(data).includes(token));assert(!JSON.stringify(data).includes(exchange.code));
});
test('headless authorization handles pending, slowdown, denial, expiry and scoped revocation',async()=>{
 const {DeviceAuthorization}=require('./device-auth.cjs'),f=await fixture();let ownerEnabled=true;const auth=new DeviceAuthorization(store,{publicOrigin:'https://center.example',verifyOwner:async()=>ownerEnabled});
 const start=await auth.start({mode:'device',name:'Synthetic Linux'}),exchange={grantType:'device_code',deviceCode:start.deviceCode};
 assert.equal((await auth.describe(f.owner,{userCode:start.userCode})).requestId,start.requestId);
 await assert.rejects(auth.exchange(exchange),{code:'authorization_pending'});await assert.rejects(auth.exchange(exchange),{code:'slow_down'});
 await auth.decide(f.owner,start.requestId,{approved:true,workspaceIds:['research']});
 await db.$executeRawUnsafe('UPDATE rssd_device_authorizations SET "nextPollAt"=CURRENT_TIMESTAMP-interval \'1 second\' WHERE id=$1',start.requestId);
 const connected=await auth.exchange(exchange);assert.deepEqual(connected.identity.workspaceIds,['research']);
 await store.revokeWorker(f.owner,connected.identity.workerId);await assert.rejects(store.authenticate(connected.token),{status:401});
 const denied=await auth.start({mode:'device',name:'Denied'});await auth.decide(f.owner,denied.requestId,{approved:false});await assert.rejects(auth.exchange({grantType:'device_code',deviceCode:denied.deviceCode}),{code:'access_denied'});
 const expired=await auth.start({mode:'device',name:'Expired'});await db.$executeRawUnsafe('UPDATE rssd_device_authorizations SET "expiresAt"=CURRENT_TIMESTAMP-interval \'1 second\' WHERE id=$1',expired.requestId);await assert.rejects(auth.describe(f.owner,{requestId:expired.requestId}),{code:'expired_token'});
 const wide=await auth.start({mode:'device',name:'All workspaces'});await auth.decide(f.owner,wide.requestId,{approved:true,allWorkspaces:true});
 await db.$executeRawUnsafe('UPDATE rssd_device_authorizations SET "nextPollAt"=CURRENT_TIMESTAMP-interval \'1 second\' WHERE id=$1',wide.requestId);
 const wideConnected=await auth.exchange({grantType:'device_code',deviceCode:wide.deviceCode});
 assert.equal(wideConnected.identity.allWorkspaces,true);assert.equal(wideConnected.identity.center,true);assert.deepEqual(wideConnected.identity.workspaceIds,['research']);
 assert.equal((await store.authenticate(wideConnected.token)).allWorkspaces,true);
 const empty=await auth.start({mode:'device',name:'No scope'});await assert.rejects(auth.decide(f.owner,empty.requestId,{approved:true,workspaceIds:[]}),{code:'invalid_scope'});
 const removed=await auth.start({mode:'device',name:'Former owner'});await auth.decide(f.owner,removed.requestId,{approved:true,workspaceIds:['research']});ownerEnabled=false;await assert.rejects(auth.exchange({grantType:'device_code',deviceCode:removed.deviceCode}),{code:'access_denied'});
});

async function editorialFixture({origin='https://example.org'}={}){
 const f=await fixture();
 const publisher=new RssdPublisher(store,{secret:'synthetic editorial fixture secret key'});
 for(const id of ['site-research-site','external'])await publisher.saveDestination(f.owner,{id,name:id,kind:'site',workspaceIds:['research'],config:{origin,siteId:'research-site'},token:'synthetic-token-000000000000000000000000',enabled:true});
 await store.saveWorkspace(f.owner,{id:'research',siteId:'research-site',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:2,targets:[{destinationId:'site-research-site',locale:'zh-CN'},{destinationId:'site-research-site',locale:'en'},{destinationId:'external',locale:'en'}]}}]},1);
 const media=new RssdMedia(store,{directory:fs.mkdtempSync(path.join(require('node:os').tmpdir(),'rssd-editorial-test-'))});
 const service=new RssdEditorial(store,media);
 publisher.media=media;service.actions=new RssdEditorialActions(store,media,publisher,service);
 const packet={requestKey:randomUUID(),expectedVersion:0,expectedPublishedVersion:null,data:{id:'synthetic-manuscript',title:'Synthetic title',summary:'Synthetic summary',markdown:'Complete original body',author:'Author',date:'2026-01-01',category:'Methods',sectionId:'methods',assets:[]}};
 return {...f,service,media,packet,publisher};
}

async function actionHttpFixture(t){
 const contract=require('./publication.cjs'),requests=new Map(),heads=new Map(),visible=new Map(),publicPackets=new Map();
 const state={posts:0,loseNextResponse:false,converge:true};
 const server=require('node:http').createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost'),path=url.pathname;
  const send=(value,status=200)=>{res.statusCode=status;res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));};
  try{
   const protectedPath=path.startsWith('/api/rssd-receiver/');
   if(protectedPath&&req.headers.authorization!=='Bearer synthetic-token-000000000000000000000000')return send({error:'denied'},401);
   if(path.includes('/heads/')){const [,workId,locale]=path.split('/heads/')[1].match(/^([^/]+)\/(.+)$/)||[];const head=heads.get(workId+':'+locale);return send(head||{},head?200:404);}
   const marker='/submissions';
   if(path.endsWith(marker)&&req.method==='POST'){
    let raw='';for await(const chunk of req)raw+=chunk;
    const packet=contract.publication(JSON.parse(raw)),key=packet.workId+':'+packet.locale,old=heads.get(key),operation=packet.operation||'publish';
    if(requests.has(packet.requestId))return send(requests.get(packet.requestId));
    if(operation!=='publish'&&(!old||packet.expectedRevision!==old.revision||packet.expectedOperationSequence!==old.operationSequence))return send({message:'head conflict'},409);
    if(operation==='publish'&&old&&(['withdraw','delete'].includes(old.operation)||packet.revision<=old.revision))return send({message:'stale publish'},409);
    state.posts++;const sequence=packet.operationSequence||(old?.operationSequence||0)+1;
    const receipt={requestId:packet.requestId,siteId:packet.siteId,workId:packet.workId,locale:packet.locale,revision:packet.revision,contentHash:packet.contentHash,packetHash:p.hash(packet),operation,operationSequence:sequence,state:'success',release:'synthetic-'+sequence};
    requests.set(packet.requestId,receipt);heads.set(key,{siteId:packet.siteId,workId:packet.workId,locale:packet.locale,revision:packet.revision,contentHash:packet.contentHash,operation,operationSequence:sequence,route:packet.route});visible.set(packet.route,contract.visible(packet));
    if(state.converge)publicPackets.set(contract.contentKey(packet),packet);state.lastPacket=packet;
    if(state.loseNextResponse){state.loseNextResponse=false;req.socket.destroy();return;}
    return send(receipt);
   }
   if(path.includes(marker+'/')){const value=requests.get(path.split(marker+'/')[1]);return send(value||{},value?200:404);}
   if(path.startsWith('/rssd-content/')){const value=publicPackets.get(path.split('/').at(-1).replace(/\.json$/,''));return send(value||{},value?200:404);}
   res.statusCode=visible.get(path)?200:404;res.end(visible.get(path)?'<article>Synthetic body</article>':'Not found');
  }catch(error){send({message:error.message},500);}
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const f=await editorialFixture({origin:'http://127.0.0.1:'+server.address().port});
 return {...f,state,heads,requests,publicPackets,tick:async()=>{await db.$executeRawUnsafe('UPDATE rssd_editorial_actions SET "nextAttemptAt"=CURRENT_TIMESTAMP-interval \'1 second\' WHERE "orgId"=$1',f.ctx.orgId);return f.service.actions.tick({orgId:f.ctx.orgId});}};
}

test('editorial HTTP actions withdraw, edit, restore and soft-delete with original-request recovery and public readback',async t=>{
 const f=await actionHttpFixture(t);await f.service.submit(f.ctx,'research',f.packet);assert.equal((await f.publisher.tick({orgId:f.ctx.orgId})).state,'published');
 const first=await f.service.detail(f.ctx,'research',f.packet.data.id);const action=(name,version,published)=>({requestKey:randomUUID(),articleId:f.packet.data.id,action:name,expectedVersion:version,expectedPublishedVersion:published,confirmed:true});
 const withdraw=action('withdraw',1,1);assert.equal((await f.service.actions.submit(f.ctx,'research',withdraw)).status,'queued');
 await assert.rejects(store.submit(f.ctx,{requestId:randomUUID(),workId:first.workId,workspaceId:'research',sectionId:'methods',baseRevisions:{'zh-CN':1},editions:[{locale:'zh-CN',title:'Concurrent edit',bodyMarkdown:'Retained client result'}]}),{code:'publication_pending'});
 assert.equal((await f.tick()).state,'published');assert.equal((await f.service.detail(f.ctx,'research',f.packet.data.id)).publishedVersion,null);
 await assert.rejects(f.service.submit(f.ctx,'research',{...f.packet,requestKey:randomUUID(),expectedVersion:1}),{code:'edition_withdrawn'});
 await f.service.submit(f.ctx,'research',{...f.packet,requestKey:randomUUID(),expectedVersion:1,data:{...f.packet.data,markdown:'Updated while withdrawn'}},{intent:'draft'});
 const restore=action('publish',2,null);await f.service.actions.submit(f.ctx,'research',restore);f.state.loseNextResponse=true;
 assert.equal((await f.tick()).state,'queued');const count=f.state.posts;assert.equal((await f.tick()).state,'published');assert.equal(f.state.posts,count);
 assert.equal((await f.service.actions.status(f.ctx,'research',restore.requestKey)).status,'success');assert.equal((await f.service.detail(f.ctx,'research',f.packet.data.id)).publishedVersion,2);
 const deletion=action('delete',2,2);await f.service.actions.submit(f.ctx,'research',deletion);f.state.converge=false;
 assert.equal((await f.tick()).state,'queued');assert.equal((await f.service.detail(f.ctx,'research',f.packet.data.id)).publishedVersion,2);
 f.state.publicConverged=true;f.publicPackets.set(require('./publication.cjs').contentKey(f.state.lastPacket),f.state.lastPacket);
 assert.equal((await f.tick()).state,'published');assert.equal((await f.service.actions.status(f.ctx,'research',deletion.requestKey)).deleted,true);
 await assert.rejects(f.service.detail(f.ctx,'research',f.packet.data.id),{status:410});
 await assert.rejects(store.submit(f.ctx,{requestId:randomUUID(),workId:first.workId,workspaceId:'research',sectionId:'methods',baseRevisions:{'zh-CN':2},editions:[{locale:'zh-CN',title:'Automatic stale recovery',bodyMarkdown:'Retained original'}]}),{code:'edition_deleted'});
 const undelete=action('restore',2,null);await f.service.actions.submit(f.ctx,'research',undelete);f.state.converge=true;assert.equal((await f.tick()).state,'published');
 const restored=await f.service.detail(f.ctx,'research',f.packet.data.id);assert.equal(restored.workId,first.workId);assert.equal(restored.revision,2);assert.equal(restored.data.markdown,'Updated while withdrawn');assert.equal(restored.publishedVersion,2);
 const all=await qForTest('SELECT revision FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2',f.ctx.orgId,first.workId);assert.deepEqual(all.map(r=>r.revision),[1,2]);
 assert.equal(f.heads.get(first.workId+':zh-CN').operationSequence,5);
});
async function qForTest(sql,...values){return db.$queryRawUnsafe(sql,...values);}

test('editorial stale blocked actions cannot capture a newer publication on retry',async t=>{
 const f=await actionHttpFixture(t);await f.service.submit(f.ctx,'research',f.packet);await f.publisher.tick({orgId:f.ctx.orgId});
 const current=await f.service.detail(f.ctx,'research',f.packet.data.id),head=f.heads.get(current.workId+':zh-CN');head.state='queued';
 const action={requestKey:randomUUID(),articleId:f.packet.data.id,action:'withdraw',expectedVersion:1,expectedPublishedVersion:1,confirmed:true};
 const queued=await f.service.actions.submit(f.ctx,'research',action);assert.equal((await f.tick()).state,'blocked');head.state='success';
 await f.service.submit(f.ctx,'research',{...f.packet,requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:1,data:{...f.packet.data,markdown:'New public revision'}});await f.publisher.tick({orgId:f.ctx.orgId});
 const posts=f.state.posts;await assert.rejects(f.service.actions.retry(f.ctx,'research',action.requestKey,{confirmed:true,jobId:queued.job.id}),{code:'stale_action'});
 assert.equal(f.state.posts,posts);assert.equal((await f.service.detail(f.ctx,'research',f.packet.data.id)).publishedVersion,2);
});

test('editorial original actions become superseded instead of waiting forever for newer public state',async t=>{
 const f=await actionHttpFixture(t);await f.service.submit(f.ctx,'research',f.packet);await f.publisher.tick({orgId:f.ctx.orgId});
 const current=await f.service.detail(f.ctx,'research',f.packet.data.id),contract=require('./publication.cjs'),key=contract.contentKey({workId:current.workId,locale:'zh-CN'}),original=f.publicPackets.get(key);
 const action={requestKey:randomUUID(),articleId:f.packet.data.id,action:'withdraw',expectedVersion:1,expectedPublishedVersion:1,confirmed:true};await f.service.actions.submit(f.ctx,'research',action);f.state.converge=false;assert.equal((await f.tick()).state,'queued');
 f.state.converge=true;
 const later=contract.publication({...original,requestId:'later-visibility-request',operation:'restore',operationSequence:3,expectedOperationSequence:2,expectedRevision:1});
 const origin=(await qForTest('SELECT config FROM rssd_destinations WHERE "orgId"=$1 AND id=\'site-research-site\'',f.ctx.orgId))[0].config.origin;
 await f.publisher.request(origin+'/api/rssd-receiver/v1/sites/research-site/submissions',{token:'synthetic-token-000000000000000000000000',method:'POST',body:later});const posts=f.state.posts;
 assert.equal((await f.tick()).state,'superseded');assert.equal(f.state.posts,posts);assert.equal((await f.service.actions.status(f.ctx,'research',action.requestKey)).superseded,true);
 await f.service.submit(f.ctx,'research',{...f.packet,requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:1},{intent:'draft'});
});

test('editorial local visibility generations reject stale actions even when the content revision is unchanged',async t=>{
 const f=await actionHttpFixture(t);await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const current=await f.service.detail(f.ctx,'research',f.packet.data.id),head={siteId:'research-site',workId:current.workId,locale:'zh-CN',revision:0,operationSequence:0,operation:'publish',route:current.url,contentHash:null,state:'queued'};
 f.heads.set(current.workId+':zh-CN',head);
 const input={requestKey:randomUUID(),articleId:f.packet.data.id,action:'delete',expectedVersion:1,expectedPublishedVersion:null,confirmed:true},old=await f.service.actions.submit(f.ctx,'research',input);
 assert.equal((await f.tick()).state,'blocked');head.state='legacy';
 await f.service.actions.submit(f.ctx,'research',{...input,requestKey:randomUUID()});assert.equal((await f.tick()).state,'published');
 await f.service.actions.submit(f.ctx,'research',{...input,action:'restore',requestKey:randomUUID()});assert.equal((await f.tick()).state,'published');
 await assert.rejects(f.service.actions.retry(f.ctx,'research',input.requestKey,{confirmed:true,jobId:old.job.id}),{code:'stale_action'});
 assert.equal((await f.service.detail(f.ctx,'research',f.packet.data.id)).publishedVersion,null);assert.equal(f.state.posts,0);
});

test('editorial undelete restores the approved public revision and retains the newer unpublished draft',async t=>{
 const f=await actionHttpFixture(t);await f.service.submit(f.ctx,'research',f.packet);await f.publisher.tick({orgId:f.ctx.orgId});
 await f.service.submit(f.ctx,'research',{...f.packet,requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:1,data:{...f.packet.data,markdown:'Unapproved newer draft'}},{intent:'draft'});
 const input={requestKey:randomUUID(),articleId:f.packet.data.id,action:'delete',expectedVersion:2,expectedPublishedVersion:1,confirmed:true};await f.service.actions.submit(f.ctx,'research',input);assert.equal((await f.tick()).state,'published');
 await f.service.actions.submit(f.ctx,'research',{...input,requestKey:randomUUID(),action:'restore',expectedPublishedVersion:null});assert.equal((await f.tick()).state,'published');
 const cloud=await f.service.detail(f.ctx,'research',f.packet.data.id),live=await f.service.detail(f.ctx,'research',f.packet.data.id,{scope:'published'});
 assert.equal(cloud.revision,2);assert.equal(cloud.data.markdown,'Unapproved newer draft');assert.equal(cloud.publishedVersion,1);assert.equal(live.data.markdown,f.packet.data.markdown);assert.equal(f.state.lastPacket.revision,1);
});

test('editorial undelete of a previously withdrawn work restores only the private manuscript',async t=>{
 const f=await actionHttpFixture(t);await f.service.submit(f.ctx,'research',f.packet);await f.publisher.tick({orgId:f.ctx.orgId});
 const input={requestKey:randomUUID(),articleId:f.packet.data.id,action:'withdraw',expectedVersion:1,expectedPublishedVersion:1,confirmed:true};await f.service.actions.submit(f.ctx,'research',input);await f.tick();
 await f.service.actions.submit(f.ctx,'research',{...input,requestKey:randomUUID(),action:'delete',expectedPublishedVersion:null});await f.tick();const count=f.state.posts;
 const restore={...input,requestKey:randomUUID(),action:'restore',expectedPublishedVersion:null};await f.service.actions.submit(f.ctx,'research',restore);assert.equal((await f.tick()).state,'published');
 const result=await f.service.actions.status(f.ctx,'research',restore.requestKey);assert.equal(result.deleted,false);assert.equal(result.draftRestored,true);assert.equal(result.publishedVersion,null);assert.equal(f.state.posts,count);
});

test('editorial website publication retries cannot bypass queued visibility actions or a divergent receiver head',async t=>{
 const f=await actionHttpFixture(t);await f.service.submit(f.ctx,'research',f.packet);await f.publisher.tick({orgId:f.ctx.orgId});
 const second={...f.packet,requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:1,data:{...f.packet.data,markdown:'Second version'}};
 const receipt=await f.service.submit(f.ctx,'research',second);await db.$executeRawUnsafe("UPDATE rssd_publications SET state='blocked' WHERE \"orgId\"=$1 AND id=$2",f.ctx.orgId,receipt.job.id);
 const action={requestKey:randomUUID(),articleId:f.packet.data.id,action:'withdraw',expectedVersion:2,expectedPublishedVersion:1,confirmed:true};await f.service.actions.submit(f.ctx,'research',action);
 await assert.rejects(f.publisher.retry(f.owner,receipt.job.id),{code:'publication_pending'});await assert.rejects(f.service.retry(f.ctx,'research',second.requestKey,{jobId:receipt.job.id}),{code:'publication_pending'});
 const work=await f.service.detail(f.ctx,'research',f.packet.data.id),head=f.heads.get(work.workId+':zh-CN');head.revision=2;head.operationSequence=2;const posts=f.state.posts;
 assert.equal((await f.tick()).state,'blocked');assert.equal(f.state.posts,posts);
});

test('editorial unpublished deletion is reversible without sending a receiver publication',async t=>{
 const f=await actionHttpFixture(t);await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const action={requestKey:randomUUID(),articleId:f.packet.data.id,action:'delete',expectedVersion:1,expectedPublishedVersion:null,confirmed:true};
 await f.service.actions.submit(f.ctx,'research',action);assert.equal((await f.tick()).state,'published');assert.equal(f.state.posts,0);
 const restore={...action,requestKey:randomUUID(),action:'restore'};await f.service.actions.submit(f.ctx,'research',restore);assert.equal((await f.tick()).state,'published');assert.equal(f.state.posts,0);
 const result=await f.service.detail(f.ctx,'research',f.packet.data.id);assert.equal(result.publishedVersion,null);assert.equal(result.version,1);
 await assert.rejects(f.service.actions.submit(f.ctx,'research',{...restore,action:'withdraw'}),{code:'request_conflict'});
});

test('editorial legacy revision-zero tombstones restore a private draft until a separate explicit publish',async t=>{
 const f=await actionHttpFixture(t);await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const current=await f.service.detail(f.ctx,'research',f.packet.data.id);
 f.heads.set(current.workId+':zh-CN',{siteId:'research-site',workId:current.workId,locale:'zh-CN',revision:0,operationSequence:0,operation:'delete',route:current.url,contentHash:null,state:'legacy'});
 await db.$executeRawUnsafe(`INSERT INTO rssd_editorial_states ("orgId","workId",locale,visibility) VALUES ($1,$2,'zh-CN','deleted')`,f.ctx.orgId,current.workId);
 const restore={requestKey:randomUUID(),articleId:f.packet.data.id,action:'restore',expectedVersion:1,expectedPublishedVersion:null,confirmed:true};
 await f.service.actions.submit(f.ctx,'research',restore);assert.equal((await f.tick()).state,'published');assert.equal(f.state.posts,0);
 const receipt=await f.service.actions.status(f.ctx,'research',restore.requestKey);assert.equal(receipt.deleted,false);assert.equal(receipt.draftRestored,true);assert.equal(receipt.requiresExplicitPublish,true);assert.equal(receipt.publishedVersion,null);
 await assert.rejects(f.service.submit(f.ctx,'research',{...f.packet,requestKey:randomUUID(),expectedVersion:1}),{code:'edition_withdrawn'});
 const publish={...restore,requestKey:randomUUID(),action:'publish'};await f.service.actions.submit(f.ctx,'research',publish);assert.equal((await f.tick()).state,'published');assert.equal(f.state.posts,1);
 assert.equal((await f.service.detail(f.ctx,'research',f.packet.data.id)).publishedVersion,1);
});

test('editorial website actions block unfinished receiver heads and resume only after explicit original-job retry',async t=>{
 const f=await actionHttpFixture(t);await f.service.submit(f.ctx,'research',f.packet);await f.publisher.tick({orgId:f.ctx.orgId});
 const current=await f.service.detail(f.ctx,'research',f.packet.data.id),head=f.heads.get(current.workId+':zh-CN');head.state='queued';
 const action={requestKey:randomUUID(),articleId:f.packet.data.id,action:'withdraw',expectedVersion:1,expectedPublishedVersion:1,confirmed:true};
 const queued=await f.service.actions.submit(f.ctx,'research',action),posts=f.state.posts;
 assert.equal((await f.tick()).state,'blocked');assert.equal(f.state.posts,posts);assert.equal((await f.service.actions.status(f.ctx,'research',action.requestKey)).status,'failed');
 head.state='success';await assert.rejects(f.service.actions.retry(f.ctx,'research',action.requestKey,{jobId:queued.job.id}),{code:'request_conflict'});
 await f.service.actions.retry(f.ctx,'research',action.requestKey,{jobId:queued.job.id,confirmed:true});assert.equal((await f.tick()).state,'published');assert.equal(f.state.posts,posts+1);
});

test('editorial migrated requests retain historical job identities and never become new publications',async()=>{
 const f=await editorialFixture();await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const current=await f.service.detail(f.ctx,'research',f.packet.data.id),key='original-legacy-request',source={document:{kind:'news',permalink:current.url,latest_revision:1,published_revision:1},revisions:[{version:1,payload:JSON.stringify(f.packet.data)}],requests:[{key,revision:1,job_id:'original-legacy-job'}],drafts:[],jobs:[{id:'original-legacy-job',status:'success',release:'original-release'}],actions:[{key:'original-action-request',action:'publish',job_id:'original-legacy-job'}],sourceArchives:[]};
 await db.$executeRawUnsafe(`INSERT INTO rssd_legacy_documents ("orgId","siteId","documentId","workId",locale,"sourceHash",source) VALUES ($1,'research-site','original-document',$2,'zh-CN',$3,$4::jsonb)`,f.ctx.orgId,current.workId,p.hash(source),JSON.stringify(source));
 const receipt=await f.service.receipt(f.ctx,'research',key);assert.equal(receipt.job.id,'original-legacy-job');assert.equal(receipt.job.release,'original-release');assert.equal(receipt.legacy,true);
 await assert.rejects(f.service.submit(f.ctx,'research',{...f.packet,requestKey:key,expectedVersion:1}),{code:'legacy_request_exists'});
 await assert.rejects(f.service.submit(f.ctx,'research',{...f.packet,requestKey:key,expectedVersion:1},{intent:'draft'}),{code:'legacy_request_exists'});
 assert.equal((await f.service.actions.status(f.ctx,'research','original-action-request')).job.id,'original-legacy-job');
 await assert.rejects(f.service.actions.submit(f.ctx,'research',{requestKey:'original-action-request',articleId:f.packet.data.id,action:'delete',expectedVersion:1,expectedPublishedVersion:null,confirmed:true}),{code:'legacy_action_exists'});
 assert.equal((await store.publications(f.ctx)).length,0);
});

test('editorial native structured works expose a valid stable legacy record identity and retain their center work',async()=>{
 const f=await editorialFixture(),workId='native:calendar:identity';
 await store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'Synthetic calendar',summary:'Calendar summary',bodyMarkdown:'# Synthetic calendar\n\n## 摘要\n\nCalendar summary\n\n## 正文\n\nCalendar body',metadata:{author:'Author',date:'2026-01-01',category:'Methods',record:{kind:'year',fields:{id:'year:synthetic',category:'Methods',start:'2026-01-01'}}}}]},{publish:false});
 const catalog=await f.service.catalog(f.ctx,'research',{scope:'all'}),id=catalog.items[0].articleId;
 assert.match(id,/^record-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
 const detail=await f.service.detail(f.ctx,'research',id);assert.equal(detail.data.id,'record-'+detail.data.record.documentId);assert.equal(detail.data.record.fields.sectionId,'methods');
 await f.service.submit(f.ctx,'research',{requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:null,data:detail.data},{intent:'draft'});
 const updated=await f.service.detail(f.ctx,'research',id);assert.equal(updated.workId,workId);assert.equal(updated.version,2);assert.equal(updated.data.record.fields.body,'Calendar body');
});

test('editorial submissions retain stable requests, conflicts, original IDs and atomic concurrent bases',async()=>{
 const f=await editorialFixture();
 const result=await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 assert.equal(result.status,'draft_saved');assert.equal(result.version,1);assert.equal(result.articleId,f.packet.data.id);assert.equal(result.centerManaged,true);
 const again=await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});assert.deepEqual(again,result);
 const changed={...f.packet,data:{...f.packet.data,title:'Different request body'}};
 await assert.rejects(f.service.submit(f.ctx,'research',changed,{intent:'draft'}),{code:'request_conflict'});
 const next={...f.packet,expectedVersion:1,requestKey:randomUUID()};
 const results=await Promise.allSettled([f.service.submit(f.ctx,'research',next,{intent:'draft'}),f.service.submit(f.ctx,'research',{...next,requestKey:randomUUID()},{intent:'draft'})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'revision_conflict');
 const detail=await f.service.detail(f.ctx,'research',f.packet.data.id);assert.equal(detail.version,2);assert.equal(detail.data.markdown,f.packet.data.markdown);assert.equal(detail.url,'/news/'+f.packet.data.id+'/');
 assert.equal((await f.service.index(f.ctx,'research')).items[0].id,f.packet.data.id);
 await assert.rejects(f.service.receipt({...f.ctx,workspaceIds:[]},'research',f.packet.requestKey,{intent:'draft'}),{status:403});
});

test('editorial publishing only reports the website receipt and retries the same website identity',async()=>{
 const f=await editorialFixture();f.packet.data={...f.packet.data,locale:'en'};
 const receipt=await f.service.submit(f.ctx,'research',f.packet);assert.equal(receipt.job.status,'queued');
 const pubs=await store.publications(f.ctx);assert.equal(pubs.length,2);
 const site=pubs.find(p=>p.destinationId==='site-research-site'),external=pubs.find(p=>p.destinationId==='external');assert.equal(receipt.job.id,site.id);
 await db.$executeRawUnsafe("UPDATE rssd_publications SET state='blocked',error='Synthetic channel failure' WHERE \"orgId\"=$1 AND id=$2",f.ctx.orgId,external.id);
 assert.equal((await f.service.receipt(f.ctx,'research',f.packet.requestKey)).job.status,'queued');
 await db.$executeRawUnsafe("UPDATE rssd_publications SET state='blocked',error='Synthetic website failure' WHERE \"orgId\"=$1 AND id=$2",f.ctx.orgId,site.id);
 await assert.rejects(f.service.retry(f.ctx,'research',f.packet.requestKey,{jobId:external.id}),{code:'request_conflict'});
 assert.equal((await f.service.retry(f.ctx,'research',f.packet.requestKey,{jobId:site.id})).job.status,'queued');
 await db.$executeRawUnsafe(`UPDATE rssd_publications SET state='published',receipt='{"release":"synthetic-release"}' WHERE "orgId"=$1 AND id=$2`,f.ctx.orgId,site.id);
 const complete=await f.service.receipt(f.ctx,'research',f.packet.requestKey);assert.equal(complete.job.status,'success');assert.equal(complete.job.release,'synthetic-release');
 assert.equal((await f.service.submit(f.ctx,'research',f.packet)).job.id,site.id);
 assert.equal((await store.publications(f.ctx)).length,2);
 const after=await f.service.detail(f.ctx,'research',f.packet.data.id,{scope:'published'});assert.equal(after.revision,1);assert.equal(after.data.locale,'en');
});

test('editorial legacy drafts preserve existing attachment metadata, hidden assets and nested editorial metadata',async()=>{
 const f=await editorialFixture(),workId=randomUUID();
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=','base64');
 const image=async (bytes,name)=>{const manifest=mediaProtocol.imageManifest(bytes);const uploaded=await f.media.upload(f.ctx,{workspaceId:'research',name,...manifest,data:bytes.toString('base64')});return {...uploaded,bytes};};
 const inline=await image(png,'inline.png'),hidden=await image(Buffer.concat([png,Buffer.from([1])]),'retained.png');
 const sources=[{title:'A source',url:'https://example.org/source'}];
 const metadata={author:'Author',date:'2026-01-01',category:'Methods',publication:{path:'/news/synthetic-manuscript/',channel:'retained-channel'},editorial:{articleId:'synthetic-manuscript',extra:'retained-extra'},privateField:{keep:true}};
 await store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'Synthetic title',summary:'Synthetic summary',bodyMarkdown:'Inline ![visible]('+inline.url+')',media:[{id:inline.id,alt:'Important inline alt'},{id:hidden.id,alt:'Hidden attachment alt'}],sources,metadata}]},{publish:false});
 const detail=await f.service.detail(f.ctx,'research','synthetic-manuscript');assert.equal(detail.preservesEditorialFieldsOnSave,true);assert.equal(detail.data.assets.length,2);
 const bounded=await f.service.api(f.ctx,'research','GET',['cloud','synthetic-manuscript'],{locale:'zh-CN',media:'referenced'});
 assert.equal(bounded.boundedMediaReads,true);assert.deepEqual(bounded.data.assets.map(a=>a.path),[inline.manifest.path]);
 const batch=await f.service.api(f.ctx,'research','GET',['cloud','batch','read'],{locale:'zh-CN',ids:'synthetic-manuscript',media:'referenced'});
 assert.equal(batch.items[0].detail.boundedMediaReads,true);assert.deepEqual(batch.items[0].detail.data.assets.map(a=>a.path),[inline.manifest.path]);
 await assert.rejects(f.service.api(f.ctx,'research','GET',['cloud','synthetic-manuscript'],{media:'unknown'}),{status:400});
 const request={requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:null,data:{...detail.data,markdown:detail.data.markdown+' updated',assets:detail.data.assets.filter(a=>a.path===inline.manifest.path)}};
 const saved=await f.service.submit(f.ctx,'research',request,{intent:'draft'});assert.equal(saved.revision,2);
 const edition=(await store.edition(f.ctx,workId,'zh-CN',2)).payload;
 assert.deepEqual(edition.media,[{id:inline.id,alt:'Important inline alt'},{id:hidden.id,alt:'Hidden attachment alt'}]);
 assert.equal(edition.metadata.publication.channel,'retained-channel');assert.equal(edition.metadata.editorial.extra,'retained-extra');assert.deepEqual(edition.metadata.privateField,{keep:true});assert.deepEqual(edition.sources,sources);
 const again=await f.service.detail(f.ctx,'research','synthetic-manuscript');assert.equal(again.data.assets.length,2);
 await assert.rejects(f.service.submit(f.ctx,'research',{...request,requestKey:randomUUID()},{intent:'draft'}),{code:'revision_conflict'});
 const newBytes=Buffer.concat([png,Buffer.from([2])]),newManifest=mediaProtocol.imageManifest(newBytes),newAsset={path:newManifest.path,data:newBytes.toString('base64')};
 const third={requestKey:randomUUID(),expectedVersion:2,expectedPublishedVersion:null,data:{...again.data,markdown:again.data.markdown+' ![new]('+newAsset.path+')',assets:[again.data.assets.find(a=>a.path===inline.manifest.path),newAsset,newAsset]}};
 await f.service.submit(f.ctx,'research',third,{intent:'draft'});
 const next=(await store.edition(f.ctx,workId,'zh-CN',3)).payload,newId=mediaProtocol.mediaId('research',newManifest.sha256);
 assert.deepEqual(next.media,[{id:inline.id,alt:'Important inline alt'},{id:hidden.id,alt:'Hidden attachment alt'},{id:newId,alt:''}]);
 // Images the work already stores can be named by path alone; only new bytes count toward the 2 MiB.
 assert.equal(again.reusesStoredMediaOnSave,true);
 const big=await image(Buffer.concat([png,Buffer.alloc(2200*1024,7)]),'large.png');
 const current=(await store.edition(f.ctx,workId,'zh-CN',3)).payload;
 await store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',baseRevisions:{'zh-CN':3},editions:[{...current,locale:'zh-CN',bodyMarkdown:current.bodyMarkdown+' ![large]('+big.url+')',media:[...current.media,{id:big.id,alt:'Large alt'}]}]},{publish:false});
 const four=await f.service.detail(f.ctx,'research','synthetic-manuscript');
 const tooLarge={requestKey:randomUUID(),expectedVersion:4,expectedPublishedVersion:null,data:{...four.data,markdown:four.data.markdown+' bigger'}};
 await assert.rejects(f.service.submit(f.ctx,'research',tooLarge,{intent:'draft'}),/Invalid image bytes|exceeds 2 MiB/);
 const reused={...tooLarge,requestKey:randomUUID(),data:{...tooLarge.data,assets:four.data.assets.map(a=>a.path===big.manifest.path||a.path===inline.manifest.path?{path:a.path}:a)}};
 const reusedSave=await f.service.submit(f.ctx,'research',reused,{intent:'draft'});assert.equal(reusedSave.revision,5);
 const fifth=(await store.edition(f.ctx,workId,'zh-CN',5)).payload;
 assert.deepEqual(fifth.media,current.media.concat({id:big.id,alt:'Large alt'}));
 assert(fifth.bodyMarkdown.includes('/api/rssd/v1/media/'+big.id+'/raw')&&fifth.bodyMarkdown.includes('/api/rssd/v1/media/'+inline.id+'/raw')&&!fifth.bodyMarkdown.includes('/article-media/'));
 assert.equal((await f.service.submit(f.ctx,'research',reused,{intent:'draft'})).revision,5);
 const unknown=mediaProtocol.imageManifest(Buffer.concat([png,Buffer.from([3])]));
 const missing={requestKey:randomUUID(),expectedVersion:5,expectedPublishedVersion:null,data:{...tooLarge.data,markdown:tooLarge.data.markdown+' ![x]('+unknown.path+')',assets:[...reused.data.assets,{path:unknown.path}]}};
 await assert.rejects(f.service.submit(f.ctx,'research',missing,{intent:'draft'}),{code:'stored_media_missing'});
 await assert.rejects(f.service.submit(f.ctx,'research',{...missing,requestKey:randomUUID(),data:{...missing.data,assets:[...reused.data.assets,{path:unknown.path,name:'x'}]}},{intent:'draft'}),/Invalid stored image reference/);
});

test('editorial detail and private save distinguish locales sharing an article identity',async()=>{
 const f=await editorialFixture(),workId=randomUUID(),id='shared-language-article';
 const metadata={author:'Author',date:'2026-01-01',category:'Methods',editorial:{articleId:id}};
 await store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[
  {locale:'zh-CN',title:'中文版本',summary:'中文摘要',bodyMarkdown:'中文正文',metadata},
  {locale:'en',title:'English edition',summary:'English summary',bodyMarkdown:'English body',metadata}
 ]},{publish:false});
 await assert.rejects(f.service.detail(f.ctx,'research',id),{code:'identity_conflict'});
 const zh=await f.service.api(f.ctx,'research','GET',['cloud',id],{locale:'zh-CN'});
 const en=await f.service.api(f.ctx,'research','GET',['cloud',id],{locale:'en'});
 assert.equal(zh.locale,'zh-CN');assert.equal(zh.data.locale,undefined);assert.equal(zh.data.title,'中文版本');
 assert.equal(en.locale,'en');assert.equal(en.data.locale,'en');assert.equal(en.data.title,'English edition');
 await assert.rejects(f.service.detail(f.ctx,'research',id,{locale:'fr'}),{status:400});
 const req={requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:null,data:{...en.data,title:'Updated English'}};
 assert.equal((await f.service.submit(f.ctx,'research',req,{intent:'draft'})).revision,2);
 assert.equal((await f.service.detail(f.ctx,'research',id,{locale:'en'})).data.title,'Updated English');
 assert.equal((await f.service.detail(f.ctx,'research',id,{locale:'zh-CN'})).data.title,'中文版本');
 const zhReq={requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:null,data:{...zh.data,title:'更新中文',locale:'zh-CN'}};
 assert.equal((await f.service.submit(f.ctx,'research',zhReq,{intent:'draft'})).revision,2);
 assert.equal((await f.service.detail(f.ctx,'research',id,{locale:'en'})).version,2);
 assert.equal((await f.service.detail(f.ctx,'research',id,{locale:'zh-CN'})).data.title,'更新中文');
 const unique={...f.packet,requestKey:randomUUID(),data:{...f.packet.data,id:'unique-en-only',locale:'en'}};
 await f.service.submit(f.ctx,'research',unique,{intent:'draft'});
 assert.equal((await f.service.detail(f.ctx,'research',unique.data.id)).locale,'en');
 await assert.rejects(f.service.detail(f.ctx,'research',unique.data.id,{locale:'zh-CN'}),{status:404});
 await assert.rejects(f.service.submit(f.ctx,'research',{...f.packet,requestKey:randomUUID(),data:{...f.packet.data,id:'unique-en-only'}},{intent:'draft'}),{code:'identity_conflict'});
 const duplicateId='same-locale-conflict';
 for(let i=0;i<2;i++)await store.submit(f.ctx,{requestId:randomUUID(),workId:randomUUID(),workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'Duplicate',bodyMarkdown:'Body',metadata:{...metadata,editorial:{articleId:duplicateId}}}]},{publish:false});
 await assert.rejects(f.service.detail(f.ctx,'research',duplicateId,{locale:'zh-CN'}),{code:'identity_conflict'});
});

test('same-ID translation resolves its source in the opposite locale',async()=>{
 const f=await editorialFixture(),id='same-id-translation',zh={...f.packet,requestKey:randomUUID(),data:{...f.packet.data,id}};
 await f.service.submit(f.ctx,'research',zh,{intent:'draft'});
 const source=await f.service.detail(f.ctx,'research',id,{locale:'zh-CN'});
 const en={...f.packet,requestKey:randomUUID(),data:{...f.packet.data,id,locale:'en',translationOf:{articleId:id,revision:source.revision,sha256:legacyFingerprint(source.data)}}};
 await f.service.submit(f.ctx,'research',en,{intent:'draft'});
 const english=await f.service.detail(f.ctx,'research',id,{locale:'en'});assert.equal(english.workId,source.workId);assert.equal(english.data.translationOf.articleId,id);
 const next={requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:null,data:{...english.data,title:'Updated translation'}};
 await f.service.submit(f.ctx,'research',next,{intent:'draft'});
 assert.equal((await f.service.detail(f.ctx,'research',id,{locale:'en'})).version,2);
 assert.equal((await f.service.detail(f.ctx,'research',id,{locale:'zh-CN'})).version,1);
});

test('concurrent independent language creations with the same ID cannot accidentally share a work',async()=>{
 const f=await editorialFixture(),id='same-id-concurrent';
 const zh={...f.packet,requestKey:randomUUID(),data:{...f.packet.data,id}};
 const en={...f.packet,requestKey:randomUUID(),data:{...f.packet.data,id,locale:'en'}};
 const results=await Promise.allSettled([f.service.submit(f.ctx,'research',zh,{intent:'draft'}),f.service.submit(f.ctx,'research',en,{intent:'draft'})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(results.find(r=>r.status==='rejected').reason.code,'identity_conflict');
 const only=await f.service.detail(f.ctx,'research',id);assert(['en','zh-CN'].includes(only.locale));
});

test('editorial translations retain their work identity and exact source version while English originals stay independent',async()=>{
 const f=await editorialFixture();await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const source=await f.service.detail(f.ctx,'research',f.packet.data.id),translation={...f.packet,requestKey:randomUUID(),data:{...f.packet.data,id:'english-translation',locale:'en',translationOf:{articleId:f.packet.data.id,revision:1,sha256:legacyFingerprint(source.data)}}};
 await f.service.submit(f.ctx,'research',translation,{intent:'draft'});
 const en=await f.service.detail(f.ctx,'research',translation.data.id);assert.equal(en.workId,source.workId);assert.deepEqual(en.data.translationOf,translation.data.translationOf);assert.equal(en.data.centerTranslationOf,undefined);
 await assert.rejects(f.service.submit(f.ctx,'research',{...translation,requestKey:randomUUID(),expectedVersion:1,data:{...translation.data,translationOf:{...translation.data.translationOf,sha256:'0'.repeat(64)}}},{intent:'draft'}),{code:'source_conflict'});
 const alone={...f.packet,requestKey:randomUUID(),data:{...f.packet.data,id:'english-original',locale:'en'}};await f.service.submit(f.ctx,'research',alone,{intent:'draft'});
 const independent=await f.service.detail(f.ctx,'research',alone.data.id);assert.notEqual(independent.workId,source.workId);assert.equal(independent.data.translationOf,undefined);
});

test('editorial private originals round-trip exact bytes, keep author notes private and reject changed editions',async()=>{
 const f=await editorialFixture();await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const notes={version:1,bodySha:'a'.repeat(64),internalNotes:{writing:'Private writing note'},modelSignatures:[]},bytes=Buffer.from(JSON.stringify(notes));
 const bundle={articleId:f.packet.data.id,revision:1,files:[{path:'.local/today-publication/internal-notes.json',sha256:require('node:crypto').createHash('sha256').update(bytes).digest('hex'),data:bytes.toString('base64')}]};
 const saved=await f.service.saveArchive(f.ctx,'research',bundle),expected=require('node:crypto').createHash('sha256').update(JSON.stringify(bundle)).digest('hex');assert.equal(saved.archiveId,expected);
 assert.deepEqual((await f.service.archive(f.ctx,'research',saved.archiveId)).bundle,bundle);
 assert.equal((await f.service.privateNotes(f.ctx,'research',f.packet.data.id)).privateEditorial.internalNotes.writing,'Private writing note');
 assert(!(JSON.stringify(await f.service.catalog(f.ctx,'research',{scope:'all'}))).includes('Private writing note'));
 await assert.rejects(f.service.archive({...f.ctx,orgId:randomUUID()},'research',saved.archiveId),{status:404});
 await assert.rejects(f.service.saveArchive(f.ctx,'research',{...bundle,files:[{...bundle.files[0],path:'../unsafe'}]}),{status:400});
 await f.service.submit(f.ctx,'research',{...f.packet,requestKey:randomUUID(),expectedVersion:1},{intent:'draft'});
 await assert.rejects(f.service.saveArchive(f.ctx,'research',bundle),{code:'revision_conflict'});
});

test('private notes name the device that saved an edition\'s first version, and nothing for a person',async()=>{
 const f=await editorialFixture(),workId=randomUUID(),id='first-machine-'+randomUUID().slice(0,8),notebook={version:2,blocks:[],modelSignatures:[]};
 const edition=title=>({locale:'zh-CN',title,bodyMarkdown:'Body '+title,metadata:{editorial:{articleId:id},notebook}});
 await store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[edition('One')]},{publish:false});
 const name=(await db.$queryRawUnsafe('SELECT name FROM rssd_workers WHERE "orgId"=$1 AND id=$2',f.ctx.orgId,f.ctx.workerId))[0].name;
 assert.deepEqual((await f.service.privateNotes(f.ctx,'research',id)).firstMachine,{name});
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',baseRevisions:{'zh-CN':1},editions:[edition('Two')]},{publish:false});
 assert.deepEqual((await f.service.privateNotes(f.ctx,'research',id)).firstMachine,{name},'a later save does not change who wrote it first');
 const byOwner=randomUUID(),ownerId='owner-first-'+randomUUID().slice(0,8);
 await store.submit(f.owner,{requestId:randomUUID(),workId:byOwner,workspaceId:'research',sectionId:'methods',editions:[{...edition('Three'),metadata:{editorial:{articleId:ownerId},notebook}}]},{publish:false});
 assert.equal((await f.service.privateNotes(f.ctx,'research',ownerId)).firstMachine,null,'a person saving in the Center is not a machine');
});

test('native edition author notes are privately readable with immutable body hash and scope boundaries',async()=>{
 const f=await editorialFixture(),workId=randomUUID(),id='native-private-notes',body='Public native body',notebook={version:2,blocks:[{id:'para',type:'paragraph',text:body}],internalNotes:{writing:'NATIVE_PRIVATE'},blockNotes:{para:{notes:{verification:'ROW_PRIVATE'}}},modelSignatures:[]};
 await store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'Native title',bodyMarkdown:body,metadata:{editorial:{articleId:id},notebook}}]},{publish:false});
 const result=await f.service.privateNotes(f.ctx,'research',id,1);
 assert.equal(result.revision,1);assert.equal(result.privateEditorial.bodySha,require('node:crypto').createHash('sha256').update(body).digest('hex'));
 assert.equal(result.privateEditorial.internalNotes.writing,'NATIVE_PRIVATE');assert.deepEqual(result.privateEditorial.blockNotes.para.anchor,{type:'paragraph',text:body});
 assert.equal((await f.service.privateNotes(f.ctx,'research',id,0)).privateEditorial,null);
 assert(!(JSON.stringify(await f.service.catalog(f.ctx,'research',{scope:'all'}))).includes('NATIVE_PRIVATE'));
 assert(!(JSON.stringify(await f.service.detail(f.ctx,'research',id))).includes('ROW_PRIVATE'));
 await assert.rejects(f.service.privateNotes({...f.ctx,orgId:randomUUID()},'research',id),{status:404});
 await assert.rejects(f.service.privateNotes({...f.ctx,workspaceIds:['other']},'research',id),{status:403});
});

test('native notes use the newest bounded revision and prefer an original archive only at the same revision',async()=>{
 const f=await editorialFixture(),workId=randomUUID(),id='native-note-versions';
 const put=async(revision,writing,locale='zh-CN',articleId=id)=>store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',baseRevisions:{[locale]:revision-1},editions:[{locale,title:'Native notes',bodyMarkdown:'Body '+revision,metadata:{editorial:{articleId},notebook:{internalNotes:{writing},modelSignatures:[]}}}]},{publish:false});
 const archive=async(revision,writing)=>{const bytes=Buffer.from(JSON.stringify({version:1,bodySha:'a'.repeat(64),internalNotes:{writing},modelSignatures:[]}));return f.service.saveArchive(f.ctx,'research',{articleId:id,revision,files:[{path:'internal-notes.json',sha256:require('node:crypto').createHash('sha256').update(bytes).digest('hex'),data:bytes.toString('base64')}]});};
 await put(1,'NATIVE_V1');await archive(1,'ARCHIVE_V1');await put(2,'NATIVE_V2');await put(1,'ENGLISH_PRIVATE','en',id+'-en');
 assert.equal((await f.service.privateNotes(f.ctx,'research',id)).privateEditorial.internalNotes.writing,'NATIVE_V2');
 assert.equal((await f.service.privateNotes(f.ctx,'research',id,1)).privateEditorial.internalNotes.writing,'ARCHIVE_V1');
 assert.equal((await f.service.privateNotes(f.ctx,'research',id+'-en',99)).privateEditorial.internalNotes.writing,'ENGLISH_PRIVATE');
 await archive(2,'ARCHIVE_V2');assert.equal((await f.service.privateNotes(f.ctx,'research',id)).privateEditorial.internalNotes.writing,'ARCHIVE_V2');
 await put(3,'');assert.equal((await f.service.privateNotes(f.ctx,'research',id)).privateEditorial.internalNotes.writing,'');
 assert.equal((await f.service.privateNotes(f.ctx,'research',id,2)).privateEditorial.internalNotes.writing,'ARCHIVE_V2');
});

test('editorial migration fencing, revocation and a missing website policy retain manuscripts without publication',async()=>{
 const f=await editorialFixture();
 await db.$executeRawUnsafe(`INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary) VALUES ($1,'research-site','research','staged','{}','{}')`,f.ctx.orgId);
 await assert.rejects(f.service.submit(f.ctx,'research',f.packet),{code:'migration_staged'});
 assert.equal((await store.works(f.ctx)).length,0);
 await db.$executeRawUnsafe("UPDATE rssd_migrations SET state='active' WHERE \"orgId\"=$1",f.ctx.orgId);
 await store.revokeWorker(f.owner,f.worker.id);
 await assert.rejects(f.service.submit(f.ctx,'research',f.packet),{status:401});
 assert.equal((await store.works(f.owner)).length,0);
 const g=await editorialFixture();await store.saveWorkspace(g.owner,{id:'research',siteId:'research-site',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:3,targets:[]}}]},2);
 await assert.rejects(g.service.submit(g.ctx,'research',g.packet),{code:'missing_destination'});
 assert.equal((await store.works(g.ctx)).length,0);
});

test('editorial projection retains legacy identity, language, original archives and published revision',async()=>{
 const f=await fixture();
 await store.saveWorkspace(f.owner,{id:'research',siteId:'research-site',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]},1);
 const packet={...f.packet,editions:[{locale:'zh-CN',title:'Published title',bodyMarkdown:'Published body',summary:'Summary',metadata:{author:'Author',date:'2026-01-01',category:'Methods',publication:{path:'/news/original-article/'}}}]};
 await store.submit(f.ctx,packet,{publish:false});
 const edition=(await store.work(f.ctx,packet.workId)).editions[0];
 await db.$executeRawUnsafe(`INSERT INTO rssd_publications ("orgId",id,"workId","workspaceId",locale,revision,"destinationId",state,payload,receipt) VALUES ($1,$2,$3,'research','zh-CN',1,'site-research-site','legacy_published',$4::jsonb,$5::jsonb)`,f.owner.orgId,randomUUID(),packet.workId,JSON.stringify({edition:edition.payload}),JSON.stringify({legacy:true,url:'https://example.org/news/original-article/'}));
 await store.submit(f.ctx,{...packet,requestId:randomUUID(),baseRevisions:{'zh-CN':1},editions:[{...packet.editions[0],title:'Private newer title'}]},{publish:false});
 const original={articleId:'original-article',revision:1,files:[{path:'notes.txt',data:Buffer.from('Private original').toString('base64'),sha256:require('node:crypto').createHash('sha256').update('Private original').digest('hex')}]};
 const raw=JSON.stringify(original),archiveId=require('node:crypto').createHash('sha256').update(raw).digest('hex'),bytes=require('node:zlib').gzipSync(raw);
 const archive={id:archiveId,payload:bytes.toString('base64'),sha256:require('node:crypto').createHash('sha256').update(bytes).digest('hex')};
 const source={document:{kind:'news',source_key:'news:original-article',permalink:'/news/original-article/'},revisions:[{version:1,payload:JSON.stringify({id:'original-article'})}],sourceArchives:[archive]};
 await db.$executeRawUnsafe(`INSERT INTO rssd_legacy_documents ("orgId","siteId","documentId","workId",locale,"sourceHash",source) VALUES ($1,'research-site','legacy-document',$2,'zh-CN',$3,$4::jsonb)`,f.owner.orgId,packet.workId,p.hash(source),JSON.stringify(source));
 await db.$executeRawUnsafe(`INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary) VALUES ($1,'research-site','research','staged',$2::jsonb,'{}')`,f.owner.orgId,JSON.stringify({site:{origin:'https://example.org'}}));
 const editorial=new RssdEditorial(store,new RssdMedia(store));
 const published=await editorial.catalog(f.ctx,'research'),all=await editorial.catalog(f.ctx,'research',{scope:'all'});
 assert.equal(published.items[0].title,'Published title');assert.equal(all.items[0].title,'Private newer title');
 assert.equal(published.items[0].revision,1);assert.equal(all.items[0].revision,2);assert.equal(all.items[0].publishedVersion,1);
 assert.equal(all.items[0].articleId,'original-article');assert.equal(all.items[0].url,'https://example.org/news/original-article/');
 const detail=await editorial.detail(f.ctx,'research','original-article');assert.equal(detail.workId,packet.workId);assert.equal(detail.data.markdown,'Published body');
 assert.deepEqual((await editorial.archive(f.ctx,'research',archiveId)).bundle,original);
 await assert.rejects(editorial.archive({...f.ctx,workspaceIds:[]},'research',archiveId),{status:403});
 await assert.rejects(editorial.detail({...f.ctx,orgId:randomUUID()},'research','original-article'),{status:404});
 assert.throws(()=>archiveBundle({...archive,sha256:'0'.repeat(64)}),{code:'archive_conflict'});
 await db.$executeRawUnsafe('UPDATE rssd_legacy_documents SET "deletedAt"=CURRENT_TIMESTAMP WHERE "orgId"=$1',f.owner.orgId);
 assert.equal((await editorial.catalog(f.ctx,'research',{scope:'all'})).items.length,0);
 await assert.rejects(editorial.detail(f.ctx,'research','original-article'),{status:410});
});

test('editorial pagination rejects changed generations and scopes English-only editions independently',async()=>{
 const f=await fixture();await store.submit(f.ctx,f.packet,{publish:false});
 const editorial=new RssdEditorial(store,new RssdMedia(store));
 assert.equal((await editorial.catalog(f.ctx,'research',{scope:'all'})).items.length,0);
 const before=await editorial.catalog(f.ctx,'research',{scope:'all',locale:'en',limit:1});assert.equal(before.items.length,1);assert.equal(before.next,null);
 await store.submit(f.ctx,{...f.packet,requestId:randomUUID(),workId:randomUUID()},{publish:false});
 await assert.rejects(editorial.catalog(f.ctx,'research',{scope:'all',locale:'en',generation:before.generation}),{code:'catalog_changed'});
 const first=await editorial.catalog(f.ctx,'research',{scope:'all',locale:'en',limit:1});
 const second=await editorial.catalog(f.ctx,'research',{scope:'all',locale:'en',limit:1,after:first.next,generation:first.generation});
 assert.notEqual(first.items[0].articleId,second.items[0].articleId);assert.equal(second.next,null);
 assert.equal((await editorial.index(f.ctx,'research')).items.length,2);
});

async function guestFixture(){
 const f=await fixture(),siteId='fixture-'+randomUUID(),secret='a'.repeat(64),proxyToken='fixture-'+randomUUID();
 const service=new RssdGuestbook(store,{secret:'test encryption key '.repeat(3),now:()=>Date.parse('2026-11-01T04:00:00Z')});
 const bundle={version:1,siteId,workspaceId:'research',config:{siteId,name:'Fixture',home:'https://example.org',timezone:'Asia/Shanghai',dailyLimit:2,forms:[{id:'message',label:'交流',fields:[]}]},source:{guestbook_meta:[{key:'site',value:siteId},{key:'secret',value:secret}],messages:[],guard:[]}};
 bundle.sourceHash=p.hash(bundle.source);await service.importLegacy(f.owner,bundle,proxyToken);
 const headers={'x-rssd-site-token':proxyToken,'x-rssd-client-ip':'192.0.2.1',origin:'https://example.org'};
 return {...f,siteId,secret,proxyToken,service,bundle,headers};
}
test('guestbook migration keeps signed visitor identity, old receipt, moderation and quota',async()=>{
 const f=await guestFixture(),v='b'.repeat(48),hash=value=>require('node:crypto').createHmac('sha256',f.secret).update(f.siteId+':'+value).digest('hex');
 const payload={kind:'message',name:'Synthetic visitor',message:'Archived message',contact:'private@example.org',details:{}};
 f.bundle.source.messages.push({id:randomUUID(),visitor:hash('visitor:'+v),day:'2026-11-01',request_key:'original-request-key',payload:JSON.stringify(payload),status:'approved',created:1793505600000,reviewed:1793505600001,reviewer:'original-owner'});
 f.bundle.sourceHash=p.hash(f.bundle.source);await f.service.importLegacy(f.owner,f.bundle,f.proxyToken);
 await assert.rejects(f.service.session(f.siteId,f.headers,{}),{status:403});
 await assert.rejects(f.service.activate(f.owner,f.siteId,f.bundle.sourceHash,{}),{status:409});
 await f.service.activate(f.owner,f.siteId,f.bundle.sourceHash,{oldWriterDisabled:true});
 const cookies={['__Host-today-guest-'+f.siteId]:v+'.'+hash('cookie:'+v)},session=await f.service.session(f.siteId,f.headers,cookies);
 assert.equal(session.cookie,undefined);assert.equal(session.body.remaining,1);
 const result=await f.service.submit(f.siteId,{...f.headers,'x-guestbook-csrf':session.body.csrf},cookies,{...payload,requestKey:'original-request-key'});
 assert.equal(result.replayed,true);assert.equal(result.id,f.bundle.source.messages[0].id);assert.equal(result.remaining,1);
 const publicResult=await f.service.publicMessages(f.siteId,f.headers);assert.equal(publicResult.messages[0].message,payload.message);assert(!JSON.stringify(publicResult).includes('private@example.org'));
 assert.equal((await f.service.moderation(f.owner,f.siteId,'approved')).messages[0].contact,payload.contact);
 const stored=await oneForTest('SELECT * FROM rssd_guestbooks WHERE "siteId"=$1',f.siteId);assert(!JSON.stringify(stored).includes(f.secret));
 await assert.rejects(f.service.importLegacy(f.owner,f.bundle,f.proxyToken),{status:409});
});
const oneForTest=async(sql,...values)=>(await db.$queryRawUnsafe(sql,...values))[0];
test('concurrent guestbook posts admit two per browser and preserve replay without exposing contacts',async()=>{
 const f=await guestFixture();await f.service.activate(f.owner,f.siteId,f.bundle.sourceHash,{oldWriterDisabled:true});
 const session=await f.service.session(f.siteId,f.headers,{}),cookies={[session.cookie.name]:session.cookie.value},headers={...f.headers,'x-guestbook-csrf':session.body.csrf};
 const body={kind:'message',name:'Fixture',message:'Plain <script>text</script>',contact:'private phone',details:{}};
 const requests=Array.from({length:4},(_,i)=>({...body,requestKey:'fixture-request-'+i}));
 const results=await Promise.allSettled(requests.map(b=>f.service.submit(f.siteId,headers,cookies,b)));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,2);results.filter(r=>r.status==='rejected').forEach(r=>assert.equal(r.reason.status,429));
 assert.deepEqual((await f.service.publicMessages(f.siteId,headers)).messages,[]);
 const i=results.findIndex(r=>r.status==='fulfilled'),first=results[i].value;
 assert.equal((await f.service.submit(f.siteId,headers,cookies,requests[i])).id,first.id);
 await assert.rejects(f.service.submit(f.siteId,headers,cookies,{...requests[i],message:'different'}),{status:409});
 await f.service.review(f.owner,f.siteId,first.id,'approved');
 assert.deepEqual(Object.keys((await f.service.publicMessages(f.siteId,headers)).messages[0]).sort(),['created','id','kind','message','name']);
 await assert.rejects(f.service.review({...f.owner,orgId:randomUUID()},f.siteId,first.id,'rejected'),{status:404});
 await assert.rejects(f.service.moderation(f.ctx,f.siteId),{status:403});
 await assert.rejects(f.service.submit(f.siteId,{...headers,origin:'https://evil.example'},cookies,requests[i]),{status:403});
 await assert.rejects(f.service.session(f.siteId,{...headers,'x-rssd-site-token':'wrong'},cookies),{status:403});
 await assert.rejects(f.service.session(f.siteId,{...headers,'x-rssd-client-ip':'spoofed'},cookies),{status:403});
});
test('one demand is claimed exactly once by concurrent devices',async()=>{
  const f=await fixture();await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'One task'});
  const contexts=await Promise.all(Array.from({length:12},async(_,i)=>store.authenticate((await store.createWorker(f.owner,{name:'Device '+i,workspaceIds:['research']})).token)));
  const results=await Promise.all(contexts.map(ctx=>store.claim(ctx)));
  assert.equal(results.filter(Boolean).length,1);
});
test('concurrent requests on one device cannot acquire two tasks',async()=>{
  const f=await fixture();for(let i=0;i<2;i++)await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Task '+i});
  const results=await Promise.allSettled([store.claim(f.ctx),store.claim(f.ctx)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'worker_busy');
});
test('concurrent replay is idempotent; changed content cannot reuse its request identity',async()=>{
  const f=await fixture();const results=await Promise.all(Array.from({length:8},()=>store.submit(f.ctx,f.packet)));
  results.forEach(r=>assert.deepEqual(r,results[0]));
  assert.equal((await store.work(f.ctx,f.packet.workId)).editions[0].revision,1);
  await assert.rejects(store.submit(f.ctx,{...f.packet,editions:[{...f.packet.editions[0],bodyMarkdown:'Changed'}]}),{code:'request_conflict'});
});
test('competing editors retain the first revision and reject stale saves',async()=>{
  const f=await fixture();await store.submit(f.ctx,f.packet);
  const update={...f.packet,requestId:randomUUID(),baseRevisions:{en:1}};
  const results=await Promise.allSettled([store.submit(f.ctx,update),store.submit(f.owner,{...update,requestId:randomUUID(),editions:[{...update.editions[0],title:'Other editor'}]})]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'revision_conflict');
});
test('released claims and revoked credentials cannot publish late results',async()=>{
  const f=await fixture();await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Release me'});
  const claim=await store.claim(f.ctx);await store.changeDemand(f.owner,claim.id,{action:'release'});
  await assert.rejects(store.submit(f.ctx,{...f.packet,demandId:claim.id,claimToken:claim.claimToken}),{code:'claim_revoked'});
  await store.revokeWorker(f.owner,f.worker.id);
  await assert.rejects(store.authenticate(f.worker.token),{status:401});
  await assert.rejects(store.submit(f.ctx,f.packet),{status:401});
});
test('Chinese publishes before English and policy is frozen at claim time',async()=>{
  const f=await fixture();
  await db.$executeRawUnsafe('INSERT INTO rssd_destinations ("orgId",id,name,kind,"workspaceIds",config,enabled) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,true)',f.owner.orgId,'site','Example site','site','["research"]','{}');
  await store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:2,targets:[{destinationId:'site',locale:'zh-CN'},{destinationId:'site',locale:'en'}]}}]},1);
  await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Bilingual'});const claim=await store.claim(f.ctx);
  await store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:3,targets:[]}}]},2);
  const first={...f.packet,demandId:claim.id,claimToken:claim.claimToken,editions:[{locale:'zh-CN',title:'中文先发',bodyMarkdown:'完整的中文正文。'}]};
  const zh=await store.submit(f.ctx,first);assert.equal(zh.publicationIds.length,1);assert.equal(zh.demandState,'claimed');
  await assert.rejects(store.submit(f.ctx,{...f.packet,requestId:randomUUID(),workId:randomUUID(),demandId:claim.id,claimToken:claim.claimToken}),/original submission work identity/);
  const en=await store.submit(f.ctx,{...f.packet,requestId:randomUUID(),demandId:claim.id,claimToken:claim.claimToken});
  assert.equal(en.publicationIds.length,1);assert.equal(en.demandState,'completed');
  assert.equal((await store.publications(f.ctx)).length,2);
  assert.equal(await store.activeClaim(f.ctx),null);
});
test('draft save creates no publication and foreign tenants cannot read works or receipts',async()=>{
  const a=await fixture(),b=await fixture();
  const saved=await store.submit(a.owner,a.packet,{publish:false});assert.equal(saved.status,'draft_saved');assert.deepEqual(saved.publicationIds,[]);
  await assert.rejects(store.work(b.owner,a.packet.workId),{status:404});
  await assert.rejects(store.submissionStatus(b.owner,a.packet.requestId),{status:404});
  const constrained={...a.ctx,workspaceIds:[]};await assert.rejects(store.work(constrained,a.packet.workId),{status:403});
  assert.deepEqual(await store.works(constrained),[]);assert.deepEqual((await store.registry(constrained)).workspaces,[]);
});
test('invalid second edition rolls back the complete submission',async()=>{
  const f=await fixture();
  await assert.rejects(store.submit(f.ctx,{...f.packet,editions:[...f.packet.editions,{locale:'zh-CN',title:'中文',bodyMarkdown:'正文',media:[{id:'missing-media'}]}]}),{code:'invalid_media'});
  await assert.rejects(store.work(f.ctx,f.packet.workId),{status:404});
  assert.equal((await db.$queryRawUnsafe('SELECT * FROM rssd_editions WHERE "orgId"=$1',f.owner.orgId)).length,0);
});

async function publishingFixture(fetchImpl){
  const f=await fixture(),publisher=new RssdPublisher(store,{secret:'fixture-only-encryption-key-not-production',fetchImpl});
  await publisher.saveDestination(f.owner,{id:'site',name:'Example site',kind:'site',workspaceIds:['research'],config:{origin:'https://example.test',siteId:'demo'},token:'fixture-only-site-credential-000000000',enabled:true});
  await store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:2,targets:[{destinationId:'site',locale:'en'}]}}]},1);
  const submitted=await store.submit(f.ctx,f.packet);
  // timestamptz(3) rounds sub-millisecond timestamps. Put the fixture safely
  // in the past instead of depending on how quickly the next transaction runs.
  const ready=()=>db.$executeRawUnsafe('UPDATE rssd_publications SET "nextAttemptAt"=CURRENT_TIMESTAMP-interval \'1 second\' WHERE "orgId"=$1',f.owner.orgId);
  await ready();
  return {...f,publisher,submitted,ready,tick:()=>publisher.tick({orgId:f.owner.orgId})};
}
function fakeSite({losePost=false,wrongReadback=false}={}){
  let packet,posts=0,done=false;
  const response=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
  const receipt=()=>({...packet,packetHash:p.hash(packet),state:done?'success':'queued',release:'example-release'});
  const fetchImpl=async(url,options)=>{
    assert.equal(options.redirect,'error');
    if(url.includes('/rssd-content/')){assert.equal(options.headers.Authorization,undefined);return response(wrongReadback?{wrong:true}:packet);}
    assert.match(options.headers.Authorization,/^Bearer fixture-only/);
    if(options.method==='POST'){posts++;packet=JSON.parse(options.body);if(losePost){done=true;throw Error('Lost response');}return response(receipt());}
    return packet?response(receipt()):response({},404);
  };
  return {fetchImpl,get posts(){return posts;},complete(){done=true;}};
}
test('publication waits for successful build and matching unauthenticated public readback',async()=>{
  const remote=fakeSite(),f=await publishingFixture(remote.fetchImpl);
  assert.equal((await f.tick()).state,'queued');assert.equal(remote.posts,1);
  remote.complete();await f.ready();assert.equal((await f.tick()).state,'published');assert.equal(remote.posts,1);
  assert.equal((await store.publications(f.ctx))[0].receipt.verifiedAt.length>0,true);
});
test('lost publication response is queried under the original identity without another POST',async()=>{
  const remote=fakeSite({losePost:true}),f=await publishingFixture(remote.fetchImpl);
  assert.equal((await f.tick()).state,'queued');await f.ready();assert.equal((await f.tick()).state,'published');assert.equal(remote.posts,1);
});
test('a successful receipt cannot hide mismatched public content',async()=>{
  const remote=fakeSite({wrongReadback:true}),f=await publishingFixture(remote.fetchImpl);
  await f.tick();remote.complete();await f.ready();assert.equal((await f.tick()).state,'queued');assert.match((await store.publications(f.ctx))[0].error,/converged/);
});
test('destination credentials are encrypted, scoped to their identity, and omitted from reads',async()=>{
  const f=await publishingFixture(fakeSite().fetchImpl);const visible=await f.publisher.destinations(f.owner);
  assert.equal(visible[0].hasCredential,true);assert.equal(visible[0].config.sealedToken,undefined);assert(!JSON.stringify(visible).includes('fixture-only-site-credential'));
  const raw=await db.$queryRawUnsafe('SELECT config FROM rssd_destinations WHERE "orgId"=$1',f.owner.orgId);assert(!JSON.stringify(raw).includes('fixture-only-site-credential'));
  const cipher=new CredentialCipher('fixture-only-encryption-key-not-production');assert.throws(()=>cipher.open(raw[0].config.sealedToken,'other-org:site'));
  await assert.rejects(f.publisher.destinations(f.ctx),{status:403});
});
test('devices retry website jobs through editorial requests while destination configuration stays owner-only',async()=>{
  const f=await editorialFixture();
  f.packet.data={...f.packet.data,locale:'en'};
  const receipt=await f.service.submit(f.ctx,'research',f.packet);
  await assert.rejects(f.publisher.destinations(f.ctx),{status:403,code:'forbidden'});
  await assert.rejects(f.publisher.retry(f.ctx,receipt.job.id),{status:403,code:'forbidden'});
  await db.$executeRawUnsafe("UPDATE rssd_publications SET state='blocked',error='Synthetic website failure' WHERE \"orgId\"=$1 AND id=$2",f.ctx.orgId,receipt.job.id);
  assert.equal((await f.service.retry(f.ctx,'research',f.packet.requestKey,{jobId:receipt.job.id})).job.status,'queued');
  assert.equal((await f.publisher.destinations(f.owner)).some(row=>row.id==='site-research-site'),true);
});
test('native center submissions recover the original website job without the owner retry route',async()=>{
  const f=await editorialFixture();
  const packet={requestId:randomUUID(),workId:randomUUID(),workspaceId:'research',sectionId:'methods',editions:[{locale:'en',title:'Native article',bodyMarkdown:'Original body.'}]};
  const submitted=await store.submit(f.ctx,packet);
  const pubs=await store.publications(f.ctx);
  const site=pubs.find(row=>row.destinationId==='site-research-site'),external=pubs.find(row=>row.destinationId==='external');
  assert.equal(submitted.publicationIds.includes(site.id),true);
  const byRequest=await f.service.receipt(f.ctx,'research',packet.requestId);
  assert.equal(byRequest.job.id,site.id);assert.equal(byRequest.workId,packet.workId);assert.equal(byRequest.requestKey,packet.requestId);
  assert.equal((await f.service.receipt(f.ctx,'research',site.id)).job.id,site.id);
  await assert.rejects(f.service.receipt(f.ctx,'research',external.id),{code:'not_found'});
  await assert.rejects(f.service.receipt(f.ctx,'research',packet.requestId,{intent:'draft'}),{code:'not_found'});
  await assert.rejects(f.service.receipt({...f.ctx,workspaceIds:[]},'research',packet.requestId),{status:403});
  await assert.rejects(f.publisher.retry(f.ctx,site.id),{status:403,code:'forbidden'});
  await db.$executeRawUnsafe("UPDATE rssd_publications SET state='blocked',error='Synthetic website failure' WHERE \"orgId\"=$1 AND id=$2",f.ctx.orgId,site.id);
  assert.equal((await f.service.retry(f.ctx,'research',packet.requestId,{jobId:site.id})).job.status,'queued');
  await assert.rejects(f.service.retry(f.ctx,'research',packet.requestId,{jobId:external.id}),{code:'request_conflict'});
  await assert.rejects(f.publisher.retry(f.ctx,site.id),{status:403,code:'forbidden'});
});
test('a bilingual native submission must recover the specific website publication identity',async()=>{
  const f=await editorialFixture();
  const packet={requestId:randomUUID(),workId:randomUUID(),workspaceId:'research',sectionId:'methods',editions:[
    {locale:'zh-CN',title:'中文原稿',bodyMarkdown:'完整的中文正文。'},
    {locale:'en',title:'English original',bodyMarkdown:'Original body.'}
  ]};
  const submitted=await store.submit(f.ctx,packet);
  const sites=(await store.publications(f.ctx)).filter(row=>row.destinationId==='site-research-site');
  assert.equal(sites.length,2);assert.equal(submitted.publicationIds.filter(id=>sites.some(row=>row.id===id)).length,2);
  await assert.rejects(f.service.receipt(f.ctx,'research',packet.requestId),{code:'identity_conflict'});
  const zh=sites.find(row=>row.locale==='zh-CN');
  assert.equal((await f.service.receipt(f.ctx,'research',zh.id)).job.id,zh.id);
});
test('destination failures keep original identities and classify the observed cause without secrets',()=>{
  const network=classifyDestinationError(Object.assign(Error('fetch failed'),{code:'ECONNREFUSED'}));
  assert.equal(network.blocked,false);assert.equal(network.code,'destination_network');
  const auth=classifyDestinationError(Object.assign(Error('Destination returned HTTP 401'),{status:401}));
  assert.equal(auth.blocked,true);assert.equal(auth.code,'destination_auth');
  const http=classifyDestinationError(Object.assign(Error('Destination returned HTTP 502'),{status:502}));
  assert.equal(http.blocked,false);assert.equal(http.code,'destination_http');
  const storage=classifyDestinationError(Object.assign(Error('ENOSPC: no space left on device'),{code:'ENOSPC'}));
  assert.equal(storage.blocked,true);assert.equal(storage.code,'destination_storage');
  const opaque=classifyDestinationError(Error('unclassified'));
  assert.equal(opaque.code,'destination_unavailable');assert.match(opaque.message,/queried before retry/);
  assert.equal(JSON.stringify(opaque).includes('fixture-only'),false);
  const slow=classifyDestinationError(Object.assign(new DOMException('The operation was aborted due to timeout','TimeoutError'),{step:'GET /api/rssd-receiver/v1/sites/metho/submissions/publication-1'}));
  assert.equal(slow.blocked,false);assert.equal(slow.code,'destination_timeout');
  assert.equal(slow.detail,'GET /api/rssd-receiver/v1/sites/metho/submissions/publication-1: TimeoutError');
  assert.match(slow.message,/did not answer within 20 seconds \(GET \/api\/rssd-receiver\/v1\/sites\/metho\/submissions\/publication-1: TimeoutError\)/);
  const reset=classifyDestinationError(Object.assign(new TypeError('fetch failed'),{cause:Object.assign(Error('socket hang up fixture-only'),{code:'ECONNRESET'}),step:'POST /api/rssd-receiver/v1/sites/metho/submissions'}));
  assert.equal(reset.code,'destination_network');assert.equal(reset.detail,'POST /api/rssd-receiver/v1/sites/metho/submissions: TypeError ECONNRESET');
  assert.equal(JSON.stringify(reset).includes('fixture-only'),false);
  assert.equal(classifyDestinationError(Object.assign(Error('x'),{step:'GET https://token@host/'})).detail,'Error');
  assert.equal(classifyDestinationError(Object.assign(new TypeError('terminated'),{cause:{code:'UND_ERR_SOCKET'}})).code,'destination_network');
  const protocol=classifyDestinationError(new p.ProtocolError('Article references media missing from its edition manifest',400,'missing_media'));
  assert.equal(protocol.blocked,true);assert.equal(protocol.code,'missing_media');
});
test('concurrent publisher instances cannot acquire the same publication lease',async()=>{
  const f=await publishingFixture(fakeSite().fetchImpl);
  const results=await Promise.all(Array.from({length:6},()=>f.publisher.claim(f.owner.orgId)));
  assert.equal(results.filter(Boolean).length,1);
});
test('private center media is idempotent, workspace-scoped and rewritten only for publication',async()=>{
 const f=await fixture(),directory=await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(),'rssd-media-test-'));
 try{
  const media=new RssdMedia(store,{directory,origin:'https://center.example'}),bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=','base64'),manifest=mediaProtocol.imageManifest(bytes);
  const input={workspaceId:'research',name:'figure.png',...manifest,data:bytes.toString('base64')};const a=await media.upload(f.ctx,input),b=await media.upload(f.ctx,input);assert.equal(a.id,b.id);assert.deepEqual((await media.bytes(f.ctx,a.id)).bytes,bytes);
  await assert.rejects(media.status({...f.ctx,workspaceIds:[]},a.id),{status:403});await assert.rejects(media.status({...f.owner,orgId:randomUUID()},a.id),{status:404});
  const raw=await media.raw(f.ctx,a.id),etag='"'+manifest.sha256+'"',chunks=[];
  assert.equal(raw.status,200);assert.equal(raw.headers.ETag,etag);assert.equal(raw.headers['Cache-Control'],'private, max-age=31536000, immutable');
  assert.equal(raw.headers['Content-Length'],String(bytes.length));assert.equal(raw.headers['Content-Type'],'image/png');
  for await(const chunk of raw.stream())chunks.push(chunk);assert.deepEqual(Buffer.concat(chunks),bytes);
  for(const header of [etag,'W/'+etag,'"other", '+etag,'*']){const cached=await media.raw(f.ctx,a.id,header);assert.equal(cached.status,304);assert.equal(cached.stream,undefined);assert.equal(cached.headers.ETag,etag);}
  assert.equal((await media.raw(f.ctx,a.id,'"other"')).status,200);
  await assert.rejects(media.raw({...f.ctx,workspaceIds:[]},a.id,etag),{status:403});await assert.rejects(media.raw({...f.owner,orgId:randomUUID()},a.id,etag),{status:404});
  const absent=mediaProtocol.mediaId('research','0'.repeat(64));
  assert.deepEqual(await media.missing(f.ctx,{workspaceId:'research',ids:[a.id,absent,absent]}),{workspaceId:'research',missing:[absent]});
  await assert.rejects(media.missing({...f.ctx,workspaceIds:[]},{workspaceId:'research',ids:[a.id]}),{status:403});
  await assert.rejects(media.missing(f.ctx,{workspaceId:'research',ids:Array.from({length:1001},(_,i)=>'media-'+i)}),{status:400});
  const stored=media.path(f.ctx.orgId,manifest);await fs.promises.truncate(stored,1);
  await assert.rejects(media.raw(f.ctx,a.id),{code:'media_conflict'});assert.equal((await media.raw(f.ctx,a.id,etag)).status,304);
  await fs.promises.rm(stored);await assert.rejects(media.raw(f.ctx,a.id),{code:'media_conflict'});
  await media.upload(f.ctx,input);assert.equal((await media.raw(f.ctx,a.id)).status,200);
  const edition={...f.packet.editions[0],bodyMarkdown:'![Evidence]('+a.url+')',media:[{id:a.id,alt:'Evidence'}]},packet={...f.packet,editions:[edition]};await store.submit(f.ctx,packet);
  const output=await media.publication(f.owner.orgId,'research',edition);assert.equal(output.edition.bodyMarkdown,'![Evidence]('+manifest.path+')');assert.deepEqual(output.assets,[manifest]);assert.equal(output.uploads[0].id,a.id);
  const platformOnly=await media.publication(f.owner.orgId,'research',{...edition,bodyMarkdown:'Article without an inline image.'});assert.deepEqual(platformOnly.assets,[]);assert.deepEqual(platformOnly.uploads,[]);
  const omitted=await media.publication(f.owner.orgId,'research',{...edition,media:[]});
  assert.deepEqual(omitted.assets,[manifest]);assert.equal(omitted.uploads[0].id,a.id);assert.equal(omitted.edition.bodyMarkdown,'![Evidence]('+manifest.path+')');
  await assert.rejects(store.submit(f.ctx,{...f.packet,requestId:randomUUID(),editions:[{...edition,media:[]}]}),{code:'missing_media'});
  await assert.rejects(media.publication(f.owner.orgId,'research',{...edition,bodyMarkdown:'![Missing]('+a.url.replace(a.id,'media-missingasset000000000000000000000000000000')+')',media:[]}),{status:404});
  await store.revokeWorker(f.owner,f.worker.id);await assert.rejects(media.upload(f.ctx,input),{status:401});
 }finally{await fs.promises.rm(directory,{recursive:true,force:true});}
});

test('legacy import preserves revisions and receipts, is replayable, and fences the old writer handoff',async()=>{
 const f=await fixture(),directory=await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(),'rssd-migration-test-'));
 try{
  const siteId='fixture-site',media=new RssdMedia(store,{directory:path.join(directory,'media')}),migration=new RssdMigration(store,media);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=','base64'),manifestImage=mediaProtocol.imageManifest(png);
  const originalImage=await media.upload(f.ctx,{workspaceId:'research',name:'original',...manifestImage,data:png.toString('base64')});
  const payload=p.edition({...f.packet.editions[0],bodyMarkdown:'Original ![old]('+originalImage.url+')',media:[{id:originalImage.id,alt:'Keep original alt'}]});
  await store.saveWorkspace(f.owner,{id:'research',siteId,name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]},1);
  await db.$executeRawUnsafe('INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary) VALUES ($1,$2,\'research\',\'staged\',\'{}\',\'{}\')',f.owner.orgId,siteId);
  const source={document:{id:'original-doc',updated:1700000000000,published_revision:1,permalink:'/en/news/original/'},revisions:[{version:1,payload:JSON.stringify({title:'Original',markdown:'Full body'}),actor:'original-owner'}],requests:[{key:'original-request',revision:1}],jobs:[],tombstone:null};
  const value={version:1,siteId,workspaceId:'research',workId:f.packet.workId,sectionId:'methods',locale:'en',source,sourceHash:p.hash(source),editions:[{revision:1,payload,hash:p.hash(payload),createdAt:'2026-01-01T00:00:00.000Z'}]};
  const save=async(name,data)=>{const raw=JSON.stringify(data);await fs.promises.writeFile(path.join(directory,name),raw);return {path:name,sha256:p.hash(raw)};};
  const doc=await save('document.json',value),baseline=await save('baseline.json',{}),ancillary=await save('ancillary.json',{requests:source.requests});
  const manifest={version:1,site:{id:siteId,spaceId:'research',origin:'https://example.test'},workspace:{id:'research',siteId,name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]},databaseSha256:'a'.repeat(64),documents:[{...doc,documentId:'original-doc',workId:value.workId,locale:'en',sourceHash:value.sourceHash,revisions:1,publishedRevision:1,deleted:false}],media:[],baseline,ancillary,counts:{documents:1,revisions:1,published:1,deleted:0,media:0}};
  await save('manifest.json',manifest);
  const first=await migration.import(f.owner,directory),second=await migration.import(f.owner,directory);assert.equal(first.editionIndexSha256,second.editionIndexSha256);
  assert.equal((await store.work(f.owner,value.workId)).editions[0].hash,value.editions[0].hash);
  const pubs=await store.publications(f.owner);assert.equal(pubs.length,1);assert.equal(pubs[0].state,'legacy_published');assert.equal(pubs[0].receipt.requests[0].key,'original-request');assert.equal(pubs[0].title,payload.title);assert.equal('payload' in pubs[0],false);assert.equal('bodyMarkdown' in pubs[0],false);
  await assert.rejects(store.submit(f.owner,{...f.packet,baseRevisions:{en:1}}),{code:'migration_staged'});
  assert.equal((await store.registry(f.owner)).workspaces[0].writable,false);
  await assert.rejects(store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Cannot start before cutover'}),{code:'migration_staged'});
  assert.equal(await store.claim(f.ctx),null);
  await db.$executeRawUnsafe(`INSERT INTO rssd_staged_drafts ("orgId","workspaceId","workId",locale,"articleId","baseRevision","baseHash","baseSourceHash","basePublishedVersion","overlayRevision",data,"requestKey","requestHash",receipt) VALUES ($1,'research',$2,'en','fixture',1,$3,$3,1,1,'{}','test-request','fixture','{}')`,f.owner.orgId,value.workId,'a'.repeat(64));
  await assert.rejects(migration.import(f.owner,directory),{code:'staged_reconcile_conflict'});
  assert.equal((await migration.inspect(f.owner,siteId)).state,'staged');
  await db.$executeRawUnsafe('DELETE FROM rssd_staged_drafts WHERE "orgId"=$1',f.owner.orgId);
  const stagedService=new RssdEditorial(store,media),stagedRow=(await stagedService.entries(f.ctx,'research')).find(x=>x.workId===value.workId&&x.locale==='en');
  const stagedBase=await stagedService.api(f.ctx,'research','GET',['staged-drafts',stagedRow.articleId],{locale:'en'});
  const newImage=Buffer.concat([png,Buffer.from([42])]),newManifest=mediaProtocol.imageManifest(newImage),newAsset={path:newManifest.path,data:newImage.toString('base64')};
  const stagedInput={requestKey:randomUUID(),articleId:stagedBase.articleId,workId:stagedBase.workId,locale:'en',baseRevision:stagedBase.baseRevision,baseHash:stagedBase.baseHash,basePublishedVersion:stagedBase.basePublishedVersion,overlayRevision:0,data:{...stagedBase.data,markdown:'Retained private staged change ![new]('+newAsset.path+')',assets:[newAsset]}};
  await stagedService.api(f.ctx,'research','POST',['staged-drafts'],{},stagedInput);
  assert.equal((await migration.import(f.owner,directory)).state,'staged');
  const latestImage=Buffer.concat([png,Buffer.from([43])]),latestManifest=mediaProtocol.imageManifest(latestImage),latestAsset={path:latestManifest.path,data:latestImage.toString('base64')};
  const nextInput={...stagedInput,requestKey:randomUUID(),overlayRevision:1,data:{...stagedInput.data,markdown:'Retained private staged change ![new]('+latestAsset.path+')',assets:[latestAsset]}};
  await stagedService.api(f.ctx,'research','POST',['staged-drafts'],{},nextInput);
  await fs.promises.writeFile(path.join(directory,'document.json'),'corrupted');await assert.rejects(migration.import(f.owner,directory),/checksum/);
  assert.equal((await migration.inspect(f.owner,siteId)).state,'staged');
  const evidence={receiptId:'fixture-cutover:'+siteId,oldWriterDisabled:true,inFlightCount:0,pendingWorkReconciled:true,receiverRelease:'fixture-release',rollbackReference:'fixture-only-readonly-snapshot',sourceDatabaseSha256:manifest.databaseSha256,editionIndexSha256:first.editionIndexSha256,baselineSha256:manifest.baseline.sha256};
  for(const bad of [{...evidence,receiptId:'handoff'},{...evidence,receiptId:'bad run:'+siteId},{...evidence,receiverRelease:'release / v1'}]){
   await assert.rejects(migration.reconcile(f.owner,siteId,bad),{code:'invalid_evidence'});
   await assert.rejects(migration.activate(f.owner,siteId,bad),{code:'invalid_evidence'});
   assert.equal((await migration.inspect(f.owner,siteId)).state,'staged');
  }
  await assert.rejects(migration.activate(f.owner,siteId,{...evidence,oldWriterDisabled:false}),{code:'handoff_incomplete'});
  await assert.rejects(migration.activate(f.owner,siteId,{...evidence,baselineSha256:'b'.repeat(64)}),{code:'stale_snapshot'});
  await assert.rejects(migration.activate(f.owner,siteId,evidence),{code:'staged_drafts_unreconciled'});
  const racedInput={...nextInput,requestKey:randomUUID(),overlayRevision:2,data:{...nextInput.data,markdown:nextInput.data.markdown+' concurrent'}};
  const [beginRace,saveRace]=await Promise.allSettled([migration.reconcile(f.owner,siteId,evidence),stagedService.api(f.ctx,'research','POST',['staged-drafts'],{},racedInput)]);
  assert.equal(beginRace.status,'fulfilled');assert.deepEqual(beginRace.value,{state:'reconciling',processed:0,pending:1});
  if(saveRace.status==='rejected')assert.equal(saveRace.reason.code,'migration_state_changed');
  const winningRevision=saveRace.status==='fulfilled'?3:2,winningMarkdown=saveRace.status==='fulfilled'?racedInput.data.markdown:nextInput.data.markdown;
  await assert.rejects(stagedService.api(f.ctx,'research','POST',['staged-drafts'],{},{...stagedInput,requestKey:randomUUID(),overlayRevision:winningRevision}),{code:'migration_state_changed'});
  assert.equal((await stagedService.api(f.ctx,'research','POST',['staged-drafts'],{},stagedInput)).overlayRevision,1);
  assert.deepEqual(await migration.reconcile(f.owner,siteId,evidence),{state:'reconciling',processed:1,pending:0});
  assert.equal((await migration.inspect(f.owner,siteId)).state,'reconciling');assert.equal((await store.registry(f.owner)).workspaces[0].writable,false);
  await assert.rejects(stagedService.api(f.ctx,'research','GET',['staged-drafts','promotions',stagedRow.articleId],{locale:'en',overlayRevision:String(winningRevision)}),{code:'migration_state_changed'});
  assert.equal((await migration.activate(f.owner,siteId,evidence)).state,'active');
  assert.equal((await migration.activate(f.owner,siteId,evidence)).state,'active');
  assert.deepEqual(await migration.reconcile(f.owner,siteId,evidence),{state:'active',processed:0,pending:0});
  assert.equal((await migration.deviceProof(f.ctx,siteId,'research')).runId,'fixture-cutover');
  const promoted=(await db.$queryRawUnsafe('SELECT * FROM rssd_staged_draft_promotions WHERE "orgId"=$1',f.owner.orgId))[0];
  assert.equal(promoted.overlayRevision,winningRevision);assert.equal(promoted.canonicalRevision,2);
  const promotion=await stagedService.api(f.ctx,'research','GET',['staged-drafts','promotions',stagedRow.articleId],{locale:'en',overlayRevision:String(winningRevision)});
  assert.equal(promotion.baseHash,stagedBase.baseHash);assert.equal(promotion.overlayRevision,winningRevision);assert.equal(promotion.canonicalRevision,2);
  await assert.rejects(stagedService.api(f.ctx,'research','GET',['staged-drafts','promotions',stagedRow.articleId],{locale:'en',overlayRevision:String(winningRevision+1)}),{status:404});
  const promotedEdition=(await store.edition(f.owner,value.workId,'en',2)).payload;
  assert(promotedEdition.bodyMarkdown.includes('/api/rssd/v1/media/'));assert.equal(promotedEdition.media.find(a=>a.id===originalImage.id).alt,'Keep original alt');assert.equal(promotedEdition.media.length,2);
  assert(!promotedEdition.media.some(a=>a.id===mediaProtocol.mediaId('research',newManifest.sha256)));assert(promotedEdition.media.some(a=>a.id===mediaProtocol.mediaId('research',latestManifest.sha256)));
  assert.equal((await stagedService.detail(f.ctx,'research',stagedRow.articleId,{locale:'en'})).data.markdown,winningMarkdown);
  assert.equal((await store.publications(f.owner)).length,1);
  assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_staged_drafts WHERE "orgId"=$1',f.owner.orgId))[0].n,winningRevision);
  await assert.rejects(migration.import(f.owner,directory),/active workspace/);
  assert.equal((await store.registry(f.owner)).workspaces[0].writable,true);
  await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Now available'});assert.ok(await store.claim(f.ctx));
 }finally{await fs.promises.rm(directory,{recursive:true,force:true});}
});

test('HTTP pagination accepts numeric query strings and searches full latest bodies without crossing scope',async()=>{
 const f=await fixture();
 for(let i=0;i<3;i++)await store.submit(f.owner,{...f.packet,requestId:randomUUID(),workId:randomUUID(),editions:[{...f.packet.editions[0],title:'Untitled '+i,bodyMarkdown:'Body-only needle '+i}]},{publish:false});
 const first=await store.works(f.owner,{search:'Body-only needle',limit:'2',offset:'0'}),second=await store.works(f.owner,{search:'Body-only needle',limit:'2',offset:'2'});
 assert.equal(first.length,2);assert.equal(second.length,1);assert.equal(new Set([...first,...second].map(w=>w.id)).size,3);
 assert.deepEqual(await store.works({...f.ctx,workspaceIds:[]},{search:'Body-only needle',limit:'2'}),[]);
 for(const limit of ['1.5','Infinity','-1','201'])await assert.rejects(store.works(f.owner,{limit}),{status:400});
 await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Untitled demand',brief:'Brief-only needle'});
 assert.equal((await store.demands(f.owner,{search:'Brief-only needle',limit:'1',offset:'0'})).length,1);
 assert.deepEqual(await store.publications(f.owner,{limit:'1',offset:'0'}),[]);
});

test('forum dispatch persists uncertain creation before sending and recovers one public topic',async()=>{
 const f=await fixture();let topic=null,post=null,creates=0;
 const response=(value,status=200)=>new Response(JSON.stringify(value),{status});
 const publisher=new RssdPublisher(store,{secret:'fixture-only-encryption-key-not-production',fetchImpl:async(url,options)=>{
  const path=new URL(url).pathname;
  if(path.startsWith('/t/external_id/'))return topic?response(topic):response({},404);
  if(path==='/posts.json'){creates++;const body=JSON.parse(options.body);topic={id:17,title:body.title,post_stream:{posts:[{id:21,post_number:1}]}};post={id:21,topic_id:17,post_number:1,raw:body.raw};throw Error('Response lost after database commit');}
  if(path==='/t/17.json')return response(topic);
  if(path==='/posts/21.json')return response(post);
  throw Error('Unexpected forum route');
 }});
 await publisher.saveDestination(f.owner,{id:'forum',name:'Example forum',kind:'discourse',workspaceIds:['research'],config:{origin:'https://forum.example',username:'publisher',categoryId:5},token:'fixture-only-forum-credential-000000000',enabled:true});
 await store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:2,targets:[{destinationId:'forum',locale:'en'}]}}]},1);
 await store.submit(f.ctx,f.packet);
 const tick=async()=>{await db.$executeRawUnsafe('UPDATE rssd_publications SET "nextAttemptAt"=CURRENT_TIMESTAMP-interval \'1 second\' WHERE "orgId"=$1',f.owner.orgId);return publisher.tick({orgId:f.owner.orgId});};
 assert.equal((await tick()).state,'queued');assert.equal((await store.publications(f.ctx))[0].receipt.createIntent,true);
 assert.equal((await tick()).state,'published');assert.equal(creates,1);assert.equal((await store.publications(f.ctx))[0].receipt.topicId,17);
});

test('batch cloud reads preserve authorization, identities, locale and individual outcomes',async()=>{
 const f=await editorialFixture();
 await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const second={...f.packet,requestKey:randomUUID(),data:{...f.packet.data,id:'second-manuscript',title:'Other title'}};
 await f.service.submit(f.ctx,'research',second,{intent:'draft'});
 const response=await f.service.api(f.ctx,'research','GET',['cloud','batch','read'],{locale:'zh-CN',ids:'synthetic-manuscript,missing-manuscript,second-manuscript'});
 assert.equal(response.centerManaged,true);assert.equal(response.locale,'zh-CN');
 assert.deepEqual(response.items.map(item=>[item.articleId,item.ok]),[['synthetic-manuscript',true],['missing-manuscript',false],['second-manuscript',true]]);
 assert.equal(response.items[1].error.code,'not_found');
 assert.deepEqual(response.items[0].detail,await f.service.detail(f.ctx,'research','synthetic-manuscript',{scope:'cloud',locale:'zh-CN'}));
 assert.equal((await f.service.api(f.ctx,'research','GET',['cloud','batch','read'],{locale:'en',ids:'synthetic-manuscript'})).items[0].error.code,'not_found');
 await assert.rejects(f.service.api({...f.ctx,workspaceIds:[]},'research','GET',['cloud','batch','read'],{locale:'zh-CN',ids:'synthetic-manuscript'}),{status:403});
 for(const ids of ['', 'a,a', 'a/escape',Array.from({length:9},(_,i)=>'item'+i).join(',')])await assert.rejects(f.service.cloudBatch(f.ctx,'research',{locale:'zh-CN',ids}),{status:400});
 await assert.rejects(f.service.cloudBatch(f.ctx,'research',{locale:'fr',ids:'a'}),{status:400});
});

test('batch cloud reads bound total response size and keep internal errors private',async()=>{
 const service=new RssdEditorial({},{});let calls=0;
 const row=id=>({articleId:id,workId:'work-'+id,locale:'zh-CN',revision:1,publishedVersion:null});
 service.entries=async()=>{calls++;return [row('large'),row('small'),row('failed'),row('dup'),row('dup')];};
 service.data=async(_ctx,_space,r)=>{if(r.articleId==='failed')throw Error('private filesystem path');return {id:r.articleId,markdown:r.articleId==='large'?'x'.repeat(4*1024*1024):'small'};};
 const result=await service.cloudBatch({},'research',{locale:'zh-CN',ids:'large,small,failed,dup,missing'});
 assert.equal(calls,1);assert.equal(result.items[0].error.code,'batch_response_limit');assert.equal(result.items[1].ok,true);
 assert.equal(result.items[2].error.code,'batch_item_error');assert.doesNotMatch(JSON.stringify(result),/private filesystem path/);
 assert.equal(result.items[3].error.code,'identity_conflict');assert.equal(result.items[4].error.code,'not_found');
 assert.ok(Buffer.byteLength(JSON.stringify({...result,centerManaged:true}))<=4*1024*1024);
});

test('batch cloud error messages are bounded and redact accidental credentials',async()=>{
 const service=new RssdEditorial({},{});const ids=Array.from({length:8},(_,i)=>'id'+i);
 service.entries=async()=>ids.map(articleId=>({articleId,workId:'work-'+articleId,locale:'zh-CN',revision:1}));
 service.data=async()=>{throw new p.ProtocolError('rssd_device_'+'a'.repeat(48)+' '+('x'.repeat(10000)),400,'bad_asset');};
 const result=await service.cloudBatch({},'research',{locale:'zh-CN',ids:ids.join(',')});
 assert.equal(result.items.length,8);assert.ok(result.items.every(item=>item.error.message.length<=160));
 assert.doesNotMatch(JSON.stringify(result),/rssd_device_/);assert.ok(Buffer.byteLength(JSON.stringify(result))<4096);
});

test('staged private drafts retain canonical data, exact-base concurrency, receipts, scopes and migration fence',async()=>{
 const f=await editorialFixture();
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=','base64');
 const asset=bytes=>({path:mediaProtocol.imageManifest(bytes).path,data:bytes.toString('base64')});
 const inline=asset(png),hidden=asset(Buffer.concat([png,Buffer.from([1])]));
 f.packet.data.assets=[inline,hidden];f.packet.data.markdown+=' ![first]('+inline.path+')';
 await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const canonical=await f.service.detail(f.ctx,'research',f.packet.data.id,{locale:'zh-CN'});
 const source={document:{id:'original-document',kind:'news',permalink:'/news/original/',published_revision:null},revisions:[{payload:JSON.stringify({id:f.packet.data.id})}],requests:[],drafts:[],jobs:[]};
 await db.$executeRawUnsafe(`INSERT INTO rssd_legacy_documents ("orgId","siteId","documentId","workId",locale,"sourceHash",source) VALUES ($1,'research-site','original-document',$2,'zh-CN',$3,$4::jsonb)`,f.owner.orgId,canonical.workId,p.hash(source),JSON.stringify(source));
 await db.$executeRawUnsafe(`INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary) VALUES ($1,'research-site','research','staged','{}','{}')`,f.owner.orgId);
 const site=await f.service.api(f.ctx,'research','GET',['site']);assert(site.capabilities.includes('staged-drafts-v1'));
 const base=await f.service.api(f.ctx,'research','GET',['staged-drafts',f.packet.data.id],{locale:'zh-CN'});
 assert.equal(base.baseState,'current');assert.equal(base.overlayRevision,0);assert.equal(base.baseRevision,1);
 const input={requestKey:randomUUID(),articleId:base.articleId,locale:'zh-CN',baseRevision:base.baseRevision,baseHash:base.baseHash,basePublishedVersion:base.basePublishedVersion,overlayRevision:0,data:{...base.data,assets:[inline],markdown:'Private branch only ![first]('+inline.path+')'}};
 const [first,second]=await Promise.all([f.service.api(f.ctx,'research','POST',['staged-drafts'],{},input),f.service.api(f.ctx,'research','POST',['staged-drafts'],{},input)]);
 assert.deepEqual(first,second);assert.equal(first.overlayRevision,1);assert.equal(first.status,'draft_saved');
 assert.deepEqual(await f.service.api(f.ctx,'research','GET',['staged-drafts','requests',input.requestKey]),first);
 const overlay=await f.service.api(f.ctx,'research','GET',['staged-drafts',input.articleId],{locale:'zh-CN'});assert.equal(overlay.data.markdown,input.data.markdown);assert.equal(overlay.baseState,'current');assert(!overlay.data.assets.some(a=>a.path===hidden.path));
 const stored=(await db.$queryRawUnsafe('SELECT data FROM rssd_staged_drafts WHERE "orgId"=$1',f.owner.orgId))[0].data;assert(stored.assets.every(a=>a.id&&!('data' in a)));assert(stored.assets.some(a=>a.path===hidden.path));
 assert.equal((await f.service.detail(f.ctx,'research',input.articleId,{locale:'zh-CN'})).data.markdown,canonical.data.markdown);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_editions WHERE "orgId"=$1',f.owner.orgId))[0].n,1);
 assert.equal((await store.registry(f.ctx)).workspaces[0].writable,false);
 await assert.rejects(f.service.api(f.ctx,'research','POST',['drafts'],{},{...f.packet,requestKey:randomUUID()}),{code:'migration_staged'});
 await assert.rejects(f.service.api(f.ctx,'research','POST',['staged-drafts'],{},{...input,data:{...input.data,markdown:'changed payload'}}),{code:'request_conflict'});
 await assert.rejects(f.service.api(f.ctx,'research','POST',['staged-drafts'],{},{...input,requestKey:randomUUID(),data:{...input.data,unvalidated:'x'.repeat(1024*1024)}}),{status:400});
 await assert.rejects(f.service.api(f.ctx,'research','POST',['staged-drafts'],{},{...input,requestKey:randomUUID()}),{code:'revision_conflict'});
 const list=await f.service.api(f.ctx,'research','GET',['staged-drafts'],{locale:'zh-CN',limit:'1'});assert.equal(list.items.length,1);assert.equal(list.items[0].overlayRevision,1);assert.equal(list.next,null);
 const next={...input,requestKey:randomUUID(),overlayRevision:1};
 const competing=await Promise.allSettled([next,{...next,requestKey:randomUUID()}].map(v=>f.service.api(f.ctx,'research','POST',['staged-drafts'],{},v)));
 assert.equal(competing.filter(v=>v.status==='fulfilled'&&v.value.overlayRevision===2).length,1);
 assert.equal(competing.filter(v=>v.status==='rejected'&&v.reason.code==='revision_conflict').length,1);
 const revised=await f.service.api(f.ctx,'research','GET',['staged-drafts',input.articleId],{locale:'zh-CN'});assert.equal(revised.data.author,input.data.author);assert(!revised.data.assets.some(a=>a.path===hidden.path));
 await assert.rejects(f.service.api(f.ctx,'research','GET',['staged-drafts'],{locale:'zh-CN',generation:list.generation}),{code:'catalog_changed'});
 await assert.rejects(f.service.api({...f.ctx,workspaceIds:[]},'research','GET',['staged-drafts'],{locale:'zh-CN'}),{code:'forbidden'});
 await assert.rejects(new RssdMigration(store,f.media).activate(f.owner,'research-site',{receiptId:'fixture:research-site',oldWriterDisabled:true,inFlightCount:0,pendingWorkReconciled:true,receiverRelease:'fixture',rollbackReference:'fixture'}),{code:'stale_snapshot'});
 await db.$executeRawUnsafe('UPDATE rssd_editions SET hash=$2 WHERE "orgId"=$1',f.owner.orgId,'f'.repeat(64));
 const changed=await f.service.api(f.ctx,'research','GET',['staged-drafts',input.articleId],{locale:'zh-CN'});assert.equal(changed.baseState,'changed');assert.equal(changed.data.markdown,input.data.markdown);
 await assert.rejects(f.service.api(f.ctx,'research','POST',['staged-drafts'],{},{...input,requestKey:randomUUID(),overlayRevision:2}),{code:'staged_base_changed'});
});

test('private edits preserve legacy empty optional fields without weakening creation or publication',async()=>{
 const f=await editorialFixture(),workId=randomUUID();
 const edition={locale:'zh-CN',title:'Existing',summary:'',bodyMarkdown:'Original',metadata:{author:'',category:'',date:'2026-01-01',editorial:{articleId:'empty-legacy'}}};
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[edition]},{publish:false});
 const before=await f.service.detail(f.ctx,'research','empty-legacy',{locale:'zh-CN'});
 const update={requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:null,data:{...before.data,markdown:'Edited privately'}};
 const saved=await f.service.submit(f.ctx,'research',update,{intent:'draft'});assert.equal(saved.revision,2);
 const after=await f.service.detail(f.ctx,'research','empty-legacy',{locale:'zh-CN'});assert.equal(after.data.author,'');assert.equal(after.data.category,'');assert.equal(after.data.summary,'');assert.equal(after.data.markdown,'Edited privately');
 await assert.rejects(f.service.submit(f.ctx,'research',{...update,requestKey:randomUUID(),expectedVersion:2},{intent:'publish'}),{status:400});
 await assert.rejects(f.service.submit(f.ctx,'research',{...update,requestKey:randomUUID(),expectedVersion:0,data:{...update.data,id:'new-empty-record'}},{intent:'draft'}),{status:400});
 await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 await assert.rejects(f.service.submit(f.ctx,'research',{requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:null,data:{...f.packet.data,author:''}},{intent:'draft'}),{status:400});
});

test('staged translation source fingerprints do not load oversized source image bytes',async()=>{
 const f=await editorialFixture(),workId=randomUUID();
 const png=Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=','base64'),Buffer.alloc(2*1024*1024)]);
 const manifest=mediaProtocol.imageManifest(png),image=await f.media.upload(f.ctx,{workspaceId:'research',name:'large.png',...manifest,data:png.toString('base64')});
 const meta={author:'Author',date:'2026-01-01',category:'Methods',editorial:{articleId:'source-with-large-image'}};
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'中文',summary:'摘要',bodyMarkdown:'![image]('+image.url+')',media:[{id:image.id,alt:'image'}],metadata:meta}]},{publish:false});
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',baseRevisions:{en:0},editions:[{locale:'en',title:'English',summary:'Summary',bodyMarkdown:'English body',metadata:meta,translationOf:{workId,locale:'zh-CN',revision:1}}]},{publish:false});
 const rows=await f.service.entries(f.ctx,'research'),english=rows.find(x=>x.workId===workId&&x.locale==='en');
 const originalBytes=f.media.bytes.bind(f.media);f.media.bytes=async(ctx,id)=>{if(id===image.id)throw Error('oversized image was read');return originalBytes(ctx,id);};
 const result=await f.service.data(f.ctx,'research',english,english.revision,rows,{referencedOnly:true});
 assert.equal(result.markdown,'English body');assert.equal(result.translationOf.revision,1);assert.match(result.translationOf.sha256,/^[a-f0-9]{64}$/);
});

test('staged reads return only current referenced media, read past the save limit, and reject oversize before reading bytes',async()=>{
 const f=await editorialFixture();
 await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const initial=await f.service.detail(f.ctx,'research',f.packet.data.id,{locale:'zh-CN'});
 const source={document:{id:'media-source',kind:'news'},revisions:[{payload:JSON.stringify({id:f.packet.data.id})}],requests:[],drafts:[],jobs:[]};
 await db.$executeRawUnsafe('INSERT INTO rssd_legacy_documents ("orgId","siteId","documentId","workId",locale,"sourceHash",source) VALUES ($1,\'research-site\',\'media-source\',$2,\'zh-CN\',$3,$4::jsonb)',f.owner.orgId,initial.workId,p.hash(source),JSON.stringify(source));
 await db.$executeRawUnsafe('INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary) VALUES ($1,\'research-site\',\'research\',\'staged\',\'{}\',\'{}\')',f.owner.orgId);
 const base=await f.service.api(f.ctx,'research','GET',['staged-drafts',f.packet.data.id],{locale:'zh-CN'});
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=','base64');
 let last;for(let i=0;i<3;i++){
  const bytes=Buffer.concat([png,Buffer.alloc(900*1024,i)]),manifest=mediaProtocol.imageManifest(bytes),asset={path:manifest.path,data:bytes.toString('base64')};
  const input={requestKey:randomUUID(),articleId:base.articleId,workId:base.workId,locale:'zh-CN',baseRevision:base.baseRevision,baseHash:base.baseHash,basePublishedVersion:base.basePublishedVersion,overlayRevision:i,data:{...base.data,markdown:'![current]('+asset.path+')',assets:[asset]}};
  await f.service.api(f.ctx,'research','POST',['staged-drafts'],{},input);last=asset;
 }
 const raw=(await db.$queryRawUnsafe('SELECT data FROM rssd_staged_drafts WHERE "orgId"=$1 ORDER BY "overlayRevision" DESC LIMIT 1',f.owner.orgId))[0].data;
 assert.equal(raw.assets.length,3);
 const savedBytes=f.media.bytes.bind(f.media);let reads=0;f.media.bytes=async(...args)=>{reads++;return savedBytes(...args);};
 const detail=await f.service.api(f.ctx,'research','GET',['staged-drafts',base.articleId],{locale:'zh-CN'});assert.equal(reads,1);assert.deepEqual(detail.data.assets,[last]);
 const big=Buffer.concat([png,Buffer.alloc(2*1024*1024)]),manifest=mediaProtocol.imageManifest(big),uploaded=await f.media.upload(f.ctx,{workspaceId:'research',name:'large',...manifest,data:big.toString('base64')});
 raw.assets=[{id:uploaded.id,path:manifest.path}];raw.markdown='![large]('+manifest.path+')';
 await db.$executeRawUnsafe('UPDATE rssd_staged_drafts SET data=$2::jsonb WHERE "orgId"=$1 AND "overlayRevision"=3',f.owner.orgId,JSON.stringify(raw));
 // More than a device may save (2 MiB) is still read back, so the vault can download the work.
 reads=0;const large=await f.service.api(f.ctx,'research','GET',['staged-drafts',base.articleId],{locale:'zh-CN'});assert.equal(reads,1);assert.deepEqual(large.data.assets.map(a=>a.path),[manifest.path]);
 const row=f.media.row.bind(f.media);f.media.row=async(ctx,id)=>{const value=await row(ctx,id);return id===uploaded.id?{...value,manifest:{...value.manifest,bytes:mediaProtocol.DEVICE_READ_MEDIA_BYTES+1}}:value;};
 reads=0;await assert.rejects(f.service.api(f.ctx,'research','GET',['staged-drafts',base.articleId],{locale:'zh-CN'}),{code:'media_limit'});assert.equal(reads,0);
});

test('reconciliation promotes 100 matching staged branches in recoverable fenced batches',async()=>{
 const total=Number(process.env.RSSD_BRANCH_CAPACITY_TOTAL||100);assert(Number.isInteger(total)&&total>=100&&total<=3000);
 const f=await fixture(),siteId='capacity-fixture-site',dir=await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(),'rssd-branch-capacity-'));
 try{
  await store.saveWorkspace(f.owner,{id:'research',siteId,name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]},1);
  const media=new RssdMedia(store,{directory:dir}),migration=new RssdMigration(store,media),documents=[];
  for(let i=0;i<total;i++){
   const workId=randomUUID(),articleId='capacity-'+i,documentId='doc-'+i;
   const edition=p.edition({locale:'en',title:'Original '+i,summary:'Summary',bodyMarkdown:'Original',metadata:{author:'Author',category:'Methods',date:'2026-01-01',editorial:{articleId}}});
   await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[edition]},{publish:false});
   const source={document:{id:documentId,kind:'news',permalink:'/en/news/'+i+'/'},revisions:[{payload:JSON.stringify({id:articleId})}],requests:[],drafts:[],jobs:[]},sourceHash=p.hash(source),baseHash=p.hash(edition);
   await db.$executeRawUnsafe('INSERT INTO rssd_legacy_documents ("orgId","siteId","documentId","workId",locale,"sourceHash",source) VALUES ($1,$2,$3,$4,\'en\',$5,$6::jsonb)',f.owner.orgId,siteId,documentId,workId,sourceHash,JSON.stringify(source));
   if(i<100){const data={id:articleId,locale:'en',sectionId:'methods',title:'Original '+i,summary:'Summary',author:'Author',category:'Methods',date:'2026-01-01',markdown:'Private update '+i,assets:[]};
   await db.$executeRawUnsafe(`INSERT INTO rssd_staged_drafts ("orgId","workspaceId","workId",locale,"articleId","baseRevision","baseHash","baseSourceHash","basePublishedVersion","overlayRevision",data,"requestKey","requestHash",receipt) VALUES ($1,'research',$2,'en',$3,1,$4,$5,NULL,1,$6::jsonb,$7,'fixture','{}')`,f.owner.orgId,workId,articleId,baseHash,sourceHash,JSON.stringify(data),randomUUID());}
   documents.push({documentId,workId,locale:'en',sourceHash,deleted:false});
  }
  const manifest={version:1,site:{id:siteId,spaceId:'research'},workspace:{id:'research'},databaseSha256:'a'.repeat(64),baseline:{sha256:'b'.repeat(64)},documents,counts:{documents:total,revisions:total,published:0,deleted:0,media:0}};
  const report=await migration.verify(f.owner,manifest);
  await db.$executeRawUnsafe('INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary,report) VALUES ($1,$2,\'research\',\'staged\',$3::jsonb,\'{}\',$4::jsonb)',f.owner.orgId,siteId,JSON.stringify(manifest),JSON.stringify(report));
  const evidence={receiptId:'capacity-fixture:'+siteId,oldWriterDisabled:true,inFlightCount:0,pendingWorkReconciled:true,receiverRelease:'fixture',rollbackReference:'fixture',sourceDatabaseSha256:manifest.databaseSha256,editionIndexSha256:report.editionIndexSha256,baselineSha256:manifest.baseline.sha256};
  const start=Date.now();let longest=0,step=await migration.reconcile(f.owner,siteId,evidence);
  let inserted=0;const crashingStore={db:store.db,transaction:fn=>store.transaction(async tx=>fn({...tx,$executeRawUnsafe:async(sql,...args)=>{
   if(sql.includes('INSERT INTO rssd_staged_draft_promotions')&&++inserted===2)throw Error('synthetic process interruption');
   return tx.$executeRawUnsafe(sql,...args);
  }}))};
  await assert.rejects(new RssdMigration(crashingStore,media).reconcile(f.owner,siteId,evidence),/synthetic process interruption/);
  assert.equal((await migration.inspect(f.owner,siteId)).state,'reconciling');
  assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_staged_draft_promotions WHERE "orgId"=$1',f.owner.orgId))[0].n,0);
  assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_editions WHERE "orgId"=$1',f.owner.orgId))[0].n,total);
  assert.equal((await store.registry(f.owner)).workspaces[0].writable,false);
  await assert.rejects(migration.activate(f.owner,siteId,evidence),{code:'staged_drafts_unreconciled'});
  const frozen=(await migration.inspect(f.owner,siteId)).report;
  await db.$executeRawUnsafe('UPDATE rssd_migrations SET report=$3::jsonb WHERE "orgId"=$1 AND "siteId"=$2',f.owner.orgId,siteId,JSON.stringify({...frozen,reconciliation:{...frozen.reconciliation,manifestHash:'0'.repeat(64)}}));
  await assert.rejects(migration.reconcile(f.owner,siteId,evidence),{code:'reconcile_plan_changed'});
  await db.$executeRawUnsafe('UPDATE rssd_migrations SET report=$3::jsonb WHERE "orgId"=$1 AND "siteId"=$2',f.owner.orgId,siteId,JSON.stringify(frozen));
  const savedDraft=(await db.$queryRawUnsafe('SELECT "requestKey",data FROM rssd_staged_drafts WHERE "orgId"=$1 LIMIT 1',f.owner.orgId))[0];
  await db.$executeRawUnsafe('UPDATE rssd_staged_drafts SET data=$3::jsonb WHERE "orgId"=$1 AND "requestKey"=$2',f.owner.orgId,savedDraft.requestKey,JSON.stringify({...savedDraft.data,title:'tampered'}));
  await assert.rejects(migration.reconcile(f.owner,siteId,evidence),{code:'reconcile_plan_changed'});
  await db.$executeRawUnsafe('UPDATE rssd_staged_drafts SET data=$3::jsonb WHERE "orgId"=$1 AND "requestKey"=$2',f.owner.orgId,savedDraft.requestKey,JSON.stringify(savedDraft.data));
  const parallel=await Promise.all([migration.reconcile(f.owner,siteId,evidence),migration.reconcile(f.owner,siteId,evidence)]);
  assert.equal(parallel[0].processed+parallel[1].processed,16);
  assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_staged_draft_promotions WHERE "orgId"=$1',f.owner.orgId))[0].n,16);
  step=parallel.find(v=>v.pending===Math.min(...parallel.map(x=>x.pending)));
  while(step.pending){const tick=Date.now();step=await migration.reconcile(f.owner,siteId,evidence);longest=Math.max(longest,Date.now()-tick);assert(step.processed<=8);assert.equal(step.state,'reconciling');}
  const result=await migration.activate(f.owner,siteId,evidence),elapsed=Date.now()-start;
  assert.equal(result.stagedDraftReconciliation.count,100);assert(longest<15000,'an individual local batch must finish below the 20s transaction limit; observed '+longest+'ms');
  assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_staged_draft_promotions WHERE "orgId"=$1',f.owner.orgId))[0].n,100);
  assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_publications WHERE "orgId"=$1',f.owner.orgId))[0].n,0);
  console.log('100 synthetic branches in '+total+' documents total/longest batch milliseconds:',elapsed,longest);
 }finally{await fs.promises.rm(dir,{recursive:true,force:true});}
});

test('structured private drafts map only approved prose and preserve raw metadata for all record kinds',async()=>{
 const examples=[
  ['year','摘要','正文',{id:'year:1',category:'Event',start:'2026-01-01',tags:['original'],unknown:{private:'keep'}}],
  ['history','事实摘要','历史意义',{id:'history:1',year:1901,dateKey:'01-01',sources:[],unknown:{private:'keep'}}],
  ['openSource','项目简介','使用价值',{url:'https://example.org/tool',relatedUrl:'',status:'active',unknown:{private:'keep'}}],
 ];
 for(const [kind,first,second,fields] of examples){
  const f=await editorialFixture(),workId=randomUUID(),documentId=randomUUID(),id='record-'+documentId;
  const markdown=`# Original\n\n## ${first}\n\nFirst section\n\n## ${second}\n\nSecond section\n`;
  const metadata={author:'Author',category:'Methods',date:'2026-01-01',editorial:{documentId,unknown:'keep'},record:{kind,fields},privateUnknown:{nested:'keep'}};
  await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'Original',summary:'Summary',bodyMarkdown:markdown,metadata}]},{publish:false});
  const base=await f.service.detail(f.ctx,'research',id,{locale:'zh-CN'});assert.equal(base.preservesStructuredDraftsOnSave,true);assert.equal(base.data.record.kind,kind);
  const proposed={...base.data,title:'Revised',markdown:markdown.replace('# Original','# Revised').replace('First section','Revised first')};delete proposed.record;
  const input={requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:null,data:proposed};
  const receipt=await f.service.submit(f.ctx,'research',input,{intent:'draft'});assert.equal(receipt.revision,2);
  const saved=(await store.edition(f.owner,workId,'zh-CN',2)).payload;
  assert.deepEqual(saved.metadata.privateUnknown,{nested:'keep'});assert.deepEqual(saved.metadata.record.fields.unknown,{private:'keep'});assert.equal(saved.metadata.editorial.unknown,'keep');
  const updated=await f.service.detail(f.ctx,'research',id,{locale:'zh-CN'});assert.equal(updated.data.record.kind,kind);assert.match(updated.data.markdown,/Revised first/);
  await assert.rejects(f.service.submit(f.ctx,'research',{...input,requestKey:randomUUID(),expectedVersion:2,data:{...proposed,author:'Other'}},{intent:'draft'}),{code:'structured_property_unmapped'});
  await assert.rejects(f.service.submit(f.ctx,'research',{...input,requestKey:randomUUID(),expectedVersion:2,data:{...proposed,record:{...base.data.record,fields:{...base.data.record.fields,id:'forged'}}}},{intent:'draft'}),{code:'structured_fields_read_only'});
  assert.equal((await store.publications(f.owner)).length,0);
 }
});

test('structured staged drafts retain trusted fields through fenced reconciliation and promotion',async()=>{
 const f=await editorialFixture(),siteId='research-site',documents=[],works=[],branchRecords=new Map();
 const examples=[
  ['year','摘要','正文','summary',{id:'year:1',category:'Event',start:'2026-01-01',tags:['original'],unknown:{private:'keep'}}],
  ['history','事实摘要','历史意义','factSummary',{id:'history:1',year:1901,dateKey:'01-01',sources:[],unknown:{private:'keep'}}],
  ['openSource','项目简介','使用价值','summary',{url:'https://example.org/tool',relatedUrl:'',status:'active',unknown:{private:'keep'}}],
 ];
 for(const [kind,first,second,sectionKey,fields] of examples){
  const workId=randomUUID(),documentId=randomUUID(),id='record-'+documentId;
  const markdown=`# Original\n\n## ${first}\n\nFirst section\n\n## ${second}\n\nSecond section\n`;
  const metadata={author:'Author',category:'Methods',date:'2026-01-01',editorial:{documentId,unknown:'keep'},record:{kind,fields},privateUnknown:{nested:'keep'}};
  const edition=p.edition({locale:'zh-CN',title:'Original',summary:'Summary',bodyMarkdown:markdown,metadata});
  await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[edition]},{publish:false});
  const source={document:{id:documentId,kind,permalink:'/news/'+documentId+'/'},revisions:[{payload:JSON.stringify({id})}],requests:[],drafts:[],jobs:[]},sourceHash=p.hash(source);
  await db.$executeRawUnsafe('INSERT INTO rssd_legacy_documents ("orgId","siteId","documentId","workId",locale,"sourceHash",source) VALUES ($1,$2,$3,$4,\'zh-CN\',$5,$6::jsonb)',f.owner.orgId,siteId,documentId,workId,sourceHash,JSON.stringify(source));
  documents.push({documentId,workId,locale:'zh-CN',sourceHash,deleted:false});works.push({kind,workId,id,markdown,sectionKey});
 }
 const manifest={version:1,site:{id:siteId,spaceId:'research'},workspace:{id:'research'},databaseSha256:'a'.repeat(64),baseline:{sha256:'b'.repeat(64)},documents,counts:{documents:3,revisions:3,published:0,deleted:0,media:0}};
 const migration=new RssdMigration(store,f.media),report=await migration.verify(f.owner,manifest);
 await db.$executeRawUnsafe('INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary,report) VALUES ($1,$2,\'research\',\'staged\',$3::jsonb,\'{}\',$4::jsonb)',f.owner.orgId,siteId,JSON.stringify(manifest),JSON.stringify(report));
 for(const item of works){
  const base=await f.service.api(f.ctx,'research','GET',['staged-drafts',item.id],{locale:'zh-CN'});assert.equal(base.preservesStructuredDraftsOnSave,true);assert.equal(base.data.record.kind,item.kind);
  const data={...base.data,markdown:item.markdown.replace('First section','Private prose')};delete data.record;
  const input={requestKey:randomUUID(),articleId:item.id,workId:item.workId,locale:'zh-CN',baseRevision:base.baseRevision,baseHash:base.baseHash,basePublishedVersion:base.basePublishedVersion,overlayRevision:0,data};
  assert.equal((await f.service.api(f.ctx,'research','POST',['staged-drafts'],{},input)).overlayRevision,1);
  const branch=await f.service.api(f.ctx,'research','GET',['staged-drafts',item.id],{locale:'zh-CN'});assert.equal(branch.data.record.kind,item.kind);assert.equal(branch.data.record.fields[item.sectionKey],'Private prose');branchRecords.set(item.id,branch.data.record);
  await assert.rejects(f.service.api(f.ctx,'research','POST',['staged-drafts'],{},{...input,requestKey:randomUUID(),overlayRevision:1,data:{...data,author:'Changed'}}),{code:'structured_property_unmapped'});
  await assert.rejects(f.service.api(f.ctx,'research','POST',['staged-drafts'],{},{...input,requestKey:randomUUID(),overlayRevision:1,data:{...data,record:{kind:item.kind}}}),{status:400});
 }
 const evidence={receiptId:'structured-fixture:'+siteId,oldWriterDisabled:true,inFlightCount:0,pendingWorkReconciled:true,receiverRelease:'fixture',rollbackReference:'fixture',sourceDatabaseSha256:manifest.databaseSha256,editionIndexSha256:report.editionIndexSha256,baselineSha256:manifest.baseline.sha256};
 assert.equal((await migration.reconcile(f.owner,siteId,evidence)).pending,3);
 assert.equal((await migration.reconcile(f.owner,siteId,evidence)).pending,0);
 assert.equal((await migration.activate(f.owner,siteId,evidence)).state,'active');
 for(const item of works){
  const saved=(await store.edition(f.owner,item.workId,'zh-CN',2)).payload;
  assert.deepEqual(saved.metadata.privateUnknown,{nested:'keep'});assert.deepEqual(saved.metadata.record.fields.unknown,{private:'keep'});assert.equal(saved.metadata.record.fields[item.sectionKey],'Private prose');
  assert.deepEqual((await f.service.detail(f.ctx,'research',item.id,{locale:'zh-CN'})).data.record,branchRecords.get(item.id));
 }
 assert.equal((await store.publications(f.owner)).length,0);
});

test('overlapping imports are fenced by lease generation and stale importer cannot undo activation',async()=>{
 const f=await fixture(),siteId='import-fence-site',directory=await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(),'rssd-import-fence-'));
 try{
  const media=new RssdMedia(store,{directory:path.join(directory,'media')}),migration=new RssdMigration(store,media),payload=p.edition(f.packet.editions[0]);
  const source={document:{id:'original-doc',updated:1700000000000,published_revision:null,permalink:'/news/original/'},revisions:[{version:1,payload:JSON.stringify({title:'Original',markdown:'Body'})}],requests:[],jobs:[],tombstone:null};
  const value={version:1,siteId,workspaceId:'research',workId:f.packet.workId,sectionId:'methods',locale:'en',source,sourceHash:p.hash(source),editions:[{revision:1,payload,hash:p.hash(payload),createdAt:'2026-01-01T00:00:00.000Z'}]};
  const save=async(name,data)=>{const raw=JSON.stringify(data);await fs.promises.writeFile(path.join(directory,name),raw);return {path:name,sha256:p.hash(raw)};};
  const doc=await save('doc.json',value),baseline=await save('baseline.json',{}),ancillary=await save('ancillary.json',{});
  const manifest={version:1,site:{id:siteId,spaceId:'research',origin:'https://example.test'},workspace:{id:'research',siteId,name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]},databaseSha256:'a'.repeat(64),documents:[{...doc,documentId:'original-doc',workId:value.workId,locale:'en',sourceHash:value.sourceHash,revisions:1,publishedRevision:null,deleted:false}],media:[],baseline,ancillary,counts:{documents:1,revisions:1,published:0,deleted:0,media:0}};
  await save('manifest.json',manifest);
  let writerReached,releaseWriter;const writableRead=new Promise(r=>writerReached=r),writerGate=new Promise(r=>releaseWriter=r);
  const writerDb={...db,$transaction:fn=>db.$transaction(tx=>fn({...tx,$queryRawUnsafe:async(sql,...args)=>{const result=await tx.$queryRawUnsafe(sql,...args);if(sql.startsWith('SELECT state FROM rssd_migrations')){writerReached();await writerGate;}return result;}}))};
  const heldWriter=new RssdStore(writerDb).submit(f.owner,f.packet,{publish:false});await writableRead;
  await assert.rejects(migration.import(f.owner,directory),{code:'migration_bootstrap_required'});
  assert.equal(await migration.inspect(f.owner,siteId),null);releaseWriter();await heldWriter;
  await db.$executeRawUnsafe('INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary) VALUES ($1,$2,\'research\',\'staged\',\'{}\',\'{}\')',f.owner.orgId,siteId);
  let reached,release,didPause=false;const paused=new Promise(r=>reached=r),gate=new Promise(r=>release=r);
  const pausingStore={db:store.db,registry:(...args)=>store.registry(...args),saveWorkspace:(...args)=>store.saveWorkspace(...args),transaction:async fn=>{let starting=false;const result=await store.transaction(tx=>fn({...tx,$executeRawUnsafe:async(sql,...args)=>{if(sql.includes('INSERT INTO rssd_migrations')&&sql.includes("'staging'"))starting=true;return tx.$executeRawUnsafe(sql,...args);}}));if(starting&&!didPause){didPause=true;reached();await gate;}return result;}};
  const first=new RssdMigration(pausingStore,media).import(f.owner,directory);await paused;
  assert.equal((await migration.inspect(f.owner,siteId)).state,'staging');
  await assert.rejects(migration.import(f.owner,directory),{code:'import_in_progress'});
  const noProof={receiptId:'run:'+siteId,oldWriterDisabled:true,inFlightCount:0,pendingWorkReconciled:true,receiverRelease:'fixture',rollbackReference:'fixture'};
  await assert.rejects(migration.reconcile(f.owner,siteId,noProof));await assert.rejects(migration.activate(f.owner,siteId,noProof));
  await db.$executeRawUnsafe('UPDATE rssd_migrations SET "importLeaseUntil"=CURRENT_TIMESTAMP-interval \'1 second\' WHERE "orgId"=$1 AND "siteId"=$2',f.owner.orgId,siteId);
  await save('manifest.json',{...manifest,databaseSha256:'c'.repeat(64)});
  await assert.rejects(migration.import(f.owner,directory),{code:'import_plan_changed'});
  await save('manifest.json',manifest);
  const completed=await migration.import(f.owner,directory);assert.equal(completed.state,'staged');
  const evidence={...noProof,sourceDatabaseSha256:manifest.databaseSha256,editionIndexSha256:completed.editionIndexSha256,baselineSha256:manifest.baseline.sha256};
  assert.equal((await migration.activate(f.owner,siteId,evidence)).state,'active');
  release();await assert.rejects(first,{code:'import_lease_lost'});
  assert.equal((await migration.inspect(f.owner,siteId)).state,'active');
  const fresh={orgId:randomUUID(),userId:'fixture-owner',admin:true,workspaceIds:null};
  assert.equal((await migration.import(fresh,directory)).state,'staged');
  const registry=await store.registry(fresh);assert.equal(registry.workspaces.length,1);assert.equal(registry.workspaces[0].writable,false);
 }finally{await fs.promises.rm(directory,{recursive:true,force:true});}
});

test('bounded canonical reads avoid historical image amplification, read past the save limit and stay within one reply',async()=>{
 const f=await editorialFixture(),workId=randomUUID(),png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=','base64'),images=[];
 for(let i=0;i<3;i++){const bytes=Buffer.concat([png,Buffer.alloc(900*1024,i)]),manifest=mediaProtocol.imageManifest(bytes);images.push(await f.media.upload(f.ctx,{workspaceId:'research',name:'image-'+i,...manifest,data:bytes.toString('base64')}));}
 const metadata={author:'Author',date:'2026-01-01',category:'Methods',editorial:{articleId:'bounded-example'}};
 const edition={locale:'zh-CN',title:'Title',summary:'Summary',bodyMarkdown:'![current]('+images[2].url+')',metadata,media:images.map((a,i)=>({id:a.id,alt:'alt-'+i}))};
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[edition]},{publish:false});
 const read=f.media.bytes.bind(f.media);let readCount=0;f.media.bytes=async(...args)=>{readCount++;return read(...args);};
 const bounded=await f.service.api(f.ctx,'research','GET',['cloud','bounded-example'],{locale:'zh-CN',media:'referenced'});
 assert.equal(bounded.boundedMediaReads,true);assert.deepEqual(bounded.data.assets.map(a=>a.path),[images[2].manifest.path]);assert.equal(readCount,1);
 readCount=0;const legacy=await f.service.api(f.ctx,'research','GET',['cloud','bounded-example'],{locale:'zh-CN'});assert.equal(legacy.data.assets.length,3);assert.equal(readCount,3);
 const full={...edition,bodyMarkdown:images.map(a=>'![]('+a.url+')').join('\n')};
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',baseRevisions:{'zh-CN':1},editions:[full]},{publish:false});
 // 2.7 MiB of referenced images: more than a device may save, still read whole, alone or in a batch.
 readCount=0;const whole=await f.service.api(f.ctx,'research','GET',['cloud','bounded-example'],{locale:'zh-CN',media:'referenced'});assert.equal(whole.data.assets.length,3);assert.equal(readCount,3);
 readCount=0;let batch=await f.service.api(f.ctx,'research','GET',['cloud','batch','read'],{locale:'zh-CN',ids:'bounded-example',media:'referenced'});assert.equal(batch.items[0].ok,true);assert.equal(batch.items[0].detail.data.assets.length,3);
 const row=f.media.row.bind(f.media);let inflated=0;f.media.row=async(ctx,id)=>{const value=await row(ctx,id);return id===images[0].id&&inflated?{...value,manifest:{...value.manifest,bytes:inflated}}:value;};
 // A work too large for the rest of a batch is sent back to be read on its own, before any bytes are read.
 inflated=4*1024*1024;readCount=0;batch=await f.service.api(f.ctx,'research','GET',['cloud','batch','read'],{locale:'zh-CN',ids:'bounded-example',media:'referenced'});
 assert.equal(batch.items[0].ok,false);assert.deepEqual([batch.items[0].error.code,batch.items[0].error.status],['batch_response_limit',413]);assert.equal(readCount,0);
 // Past the device read limit a work is refused outright, again before any bytes are read.
 inflated=mediaProtocol.DEVICE_READ_MEDIA_BYTES;readCount=0;
 await assert.rejects(f.service.api(f.ctx,'research','GET',['cloud','bounded-example'],{locale:'zh-CN',media:'referenced'}),{code:'media_limit'});assert.equal(readCount,0);
 batch=await f.service.api(f.ctx,'research','GET',['cloud','batch','read'],{locale:'zh-CN',ids:'bounded-example',media:'referenced'});assert.equal(batch.items[0].ok,false);assert.equal(batch.items[0].error.code,'media_limit');assert.equal(readCount,0);
});

test('retired migration columns allow only their imported works to save and publish, without reopening production columns',async()=>{
 const f=await editorialFixture();
 await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const before=await f.service.detail(f.ctx,'research',f.packet.data.id),workId=before.workId;
 await db.$executeRawUnsafe('UPDATE rssd_works SET "sectionId"=\'archive\' WHERE "orgId"=$1 AND id=$2',f.owner.orgId,workId);
 const manifest={site:{id:'research-site',spaceId:'research'},compatibilitySections:[{id:'archive',name:'Historical'}]};
 await db.$executeRawUnsafe('INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary) VALUES ($1,\'research-site\',\'research\',\'active\',$2::jsonb,\'{}\')',f.owner.orgId,JSON.stringify(manifest));
 await db.$executeRawUnsafe('INSERT INTO rssd_legacy_documents ("orgId","siteId","documentId","workId",locale,"sourceHash",source) VALUES ($1,\'research-site\',\'old-document\',$2,\'zh-CN\',$3,\'{}\')',f.owner.orgId,workId,'a'.repeat(64));
 const current=await f.service.detail(f.ctx,'research',f.packet.data.id);
 const update={requestKey:randomUUID(),expectedVersion:1,expectedPublishedVersion:null,data:{...current.data,markdown:'Edited historical manuscript'}};
 const saved=await f.service.submit(f.ctx,'research',update,{intent:'draft'});assert.equal(saved.revision,2);
 const published=await f.service.submit(f.ctx,'research',{...update,requestKey:randomUUID(),expectedVersion:2},{intent:'publish'});
 assert(published.job.id);assert.equal((await f.service.detail(f.ctx,'research',f.packet.data.id)).workId,workId);
 const targets=await db.$queryRawUnsafe('SELECT "destinationId" FROM rssd_publications WHERE "orgId"=$1 AND "workId"=$2',f.owner.orgId,workId);
 assert.deepEqual(targets.map(t=>t.destinationId),['site-research-site']);
 assert.deepEqual((await store.registry(f.ctx)).workspaces[0].sections.map(s=>s.id),['methods']);
 await assert.rejects(f.service.submit(f.ctx,'research',{...update,requestKey:randomUUID(),expectedVersion:0,data:{...update.data,id:'new-in-retired-column'}},{intent:'draft'}),{status:404});
 await assert.rejects(store.workspace(db,f.ctx,'research','archive'),{status:404});
 await assert.rejects(store.workSection(db,{...f.ctx,workspaceIds:[]},'research','archive',workId),{status:403});
 await assert.rejects(store.workSection(db,f.ctx,'research','archive',randomUUID()),{status:404});
 await assert.rejects(store.workSection(db,f.ctx,'research','another-old-column',workId),{status:404});
 await db.$executeRawUnsafe('UPDATE rssd_migrations SET state=\'staged\' WHERE "orgId"=$1',f.owner.orgId);
 await assert.rejects(f.service.submit(f.ctx,'research',{...update,requestKey:randomUUID(),expectedVersion:3},{intent:'draft'}),{code:'migration_staged'});
});

test('retired imported works can claim source-bound English continuation without reopening the column',async()=>{
 for(const storeOnly of [false,true]){
  const f=await editorialFixture();
  await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
  const original=await f.service.detail(f.ctx,'research',f.packet.data.id),workId=original.workId;
  const zh=await store.edition(f.ctx,workId,'zh-CN',1);
  await db.$executeRawUnsafe('UPDATE rssd_works SET "sectionId"=\'archive\' WHERE "orgId"=$1 AND id=$2',f.owner.orgId,workId);
  const manifest={site:{id:'research-site',spaceId:'research'},compatibilitySections:[{id:'archive',name:'Historical'}]};
  await db.$executeRawUnsafe('INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary) VALUES ($1,\'research-site\',\'research\',\'active\',$2::jsonb,\'{}\')',f.owner.orgId,JSON.stringify(manifest));
  await db.$executeRawUnsafe('INSERT INTO rssd_legacy_documents ("orgId","siteId","documentId","workId",locale,"sourceHash",source) VALUES ($1,\'research-site\',\'old-document\',$2,\'zh-CN\',$3,\'{}\')',f.owner.orgId,workId,'a'.repeat(64));
  const request={workspaceId:'research',sectionId:'archive',kind:'translate',title:'English continuation',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:1},...(storeOnly?{storeOnly:true}:{})};
  await assert.rejects(store.createDemand({...f.ctx,workspaceIds:[]},request),{status:403});
  await assert.rejects(store.createDemand(f.ctx,{...request,source:{...request.source,workId:randomUUID()}}),{status:404});
  await assert.rejects(store.createDemand(f.ctx,{...request,sectionId:'unrelated'}),{status:404});
  await assert.rejects(store.createDemand(f.ctx,{...request,kind:'write',source:undefined,storeOnly:false}),{status:404});
  await assert.rejects(store.createDemand(f.ctx,{...request,kind:'update',storeOnly:false}),{status:404});
  await assert.rejects(store.createDemand(f.ctx,{...request,source:{...request.source,locale:'en'},requiredLocales:['zh-CN'],storeOnly:false}),{status:404});
  const queued=await store.createDemand(f.ctx,request);
  const claim=await store.claim(f.ctx,{demandId:queued.id,storeOnly});
  assert.equal(claim.sectionId,'archive');
  assert(claim.payload.policy.targets.every(t=>t.destinationId==='site-research-site'));
  assert.deepEqual(claim.payload.source,request.source);
  const accepted=await store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'archive',demandId:claim.id,claimToken:claim.claimToken,baseRevisions:{en:0},editions:[{locale:'en',title:'English continuation',bodyMarkdown:'Complete English translation.',translationOf:request.source}]});
  assert.equal(accepted.status,'accepted');assert.equal(accepted.publicationIds.length,storeOnly?0:1);
  assert.equal((await store.edition(f.ctx,workId,'zh-CN',1)).hash,zh.hash);
  const {RssdExistingSitePublish}=require('./existing-site-publish.cjs');
  const english=await store.edition(f.ctx,workId,'en',1),sitePublish=new RssdExistingSitePublish(store);
  const publication=await sitePublish.publish(f.ctx,{requestId:randomUUID(),workId,locale:'en',revision:english.revision,hash:english.hash,destinationId:'site-research-site'});
  assert.equal(publication.destinationId,'site-research-site');assert.equal(publication.publicationState,'queued');
  assert.equal((await store.publications(f.ctx)).length,1);
  await assert.rejects(sitePublish.publish(f.ctx,{requestId:randomUUID(),workId,locale:'en',revision:english.revision,hash:english.hash,destinationId:'external'}),{code:'unsupported_destination'});
  assert.deepEqual((await store.registry(f.ctx)).workspaces[0].sections.map(s=>s.id),['methods']);
  await assert.rejects(store.workspace(db,f.ctx,'research','archive'),{status:404});
 }
});

test('translate demands bind source hash, create once, skip existing English and keep Chinese identity',async()=>{
 const f=await fixture(),missing=randomUUID(),present=randomUUID();
 await store.submit(f.owner,{requestId:randomUUID(),workId:missing,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'待补译',bodyMarkdown:'完整的中文正文。'}]},{publish:false});
 await store.submit(f.owner,{requestId:randomUUID(),workId:present,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'已有英文',bodyMarkdown:'中文正文。'},{locale:'en',title:'Existing English',bodyMarkdown:'English body.'}]},{publish:false});
 const source=await store.edition(f.owner,missing,'zh-CN',1);
 const created=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'补英文',requiredLocales:['en','zh-CN'],source:{workId:missing,locale:'zh-CN',revision:1}});
 assert.equal(created.status,'created');assert.equal(created.kind,'translate');assert.deepEqual(created.payload.requiredLocales,['en']);assert.equal(created.payload.sourceHash,source.hash);
 const reused=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'再次创建',requiredLocales:['en'],source:{workId:missing,locale:'zh-CN',revision:1}});
 assert.equal(reused.status,'existing');assert.equal(reused.id,created.id);
 const skipped=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'跳过',requiredLocales:['en'],source:{workId:present,locale:'zh-CN',revision:1}});
 assert.equal(skipped.status,'skipped');assert.equal(skipped.reason,'locale_present');assert.equal(skipped.workId,present);
 const work=await store.work(f.owner,present);assert.equal(work.editions.some(e=>e.locale==='zh-CN'),true);assert.equal(work.editions.some(e=>e.locale==='en'),true);
 await store.submit(f.owner,{requestId:randomUUID(),workId:missing,workspaceId:'research',sectionId:'methods',baseRevisions:{'zh-CN':1},editions:[{locale:'zh-CN',title:'源文已改',bodyMarkdown:'更新后的中文正文。'}]},{publish:false});
 await assert.rejects(store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'过期源',requiredLocales:['en'],source:{workId:missing,locale:'zh-CN',revision:1}}),{code:'source_conflict'});
 await assert.rejects(store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'新源',requiredLocales:['en'],source:{workId:missing,locale:'zh-CN',revision:2}}),{code:'open_translate_conflict'});
 const still=await store.demands(f.owner);assert.equal(still.filter(row=>row.payload?.source?.workId===missing && ['queued','claimed','blocked'].includes(row.state)).length,1);
 assert.equal(still.find(row=>row.id===created.id).payload.source.revision,1);assert.equal(still.find(row=>row.id===created.id).payload.sourceHash,source.hash);
});

test('translate enqueue keeps one open task when Chinese moves from rev1 to rev2',async()=>{
 const f=await fixture(),workId=randomUUID();
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'待补译',bodyMarkdown:'完整的中文正文。'}]},{publish:false});
 const created=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'补英文',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:1}});
 assert.equal(created.status,'created');assert.equal(created.payload.source.revision,1);
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',baseRevisions:{'zh-CN':1},editions:[{locale:'zh-CN',title:'中文已改',bodyMarkdown:'更新后的中文正文。'}]},{publish:false});
 await assert.rejects(store.createDemand(f.owner,{id:randomUUID(),workspaceId:'research',sectionId:'methods',kind:'translate',title:'新绑定',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:2}}),{code:'open_translate_conflict'});
 const open=(await store.demands(f.owner)).filter(row=>row.kind==='translate'&&['queued','claimed','blocked'].includes(row.state)&&row.payload?.source?.workId===workId);
 assert.equal(open.length,1);assert.equal(open[0].id,created.id);assert.equal(open[0].payload.source.revision,1);assert.equal(open[0].payload.sourceHash,created.payload.sourceHash);
});

test('concurrent translate enqueue reuses one open task and the unique work constraint',async()=>{
 const f=await fixture(),workId=randomUUID();
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'并发源',bodyMarkdown:'完整的中文正文。'}]},{publish:false});
 const results=await Promise.allSettled(Array.from({length:8},()=>store.createDemand(f.owner,{id:randomUUID(),workspaceId:'research',sectionId:'methods',kind:'translate',title:'并发',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:1}})));
 const ok=results.filter(row=>row.status==='fulfilled').map(row=>row.value);
 assert.equal(ok.length,8);assert.equal(new Set(ok.map(row=>row.id)).size,1);
 assert.equal(ok.filter(row=>row.status==='created').length,1);ok.filter(row=>row.status!=='created').forEach(row=>assert.equal(row.status,'existing'));
 const first=ok.find(row=>row.status==='created');
 await db.$executeRawUnsafe('INSERT INTO rssd_demands ("orgId",id,"workspaceId","sectionId",kind,title,payload) VALUES ($1,$2,\'research\',\'methods\',\'translate\',\'dup\',$3::jsonb)',f.owner.orgId,randomUUID(),JSON.stringify({...first.payload,source:{...first.payload.source},requiredLocales:['en']})).then(()=>{throw Error('expected unique violation');},error=>assert.match(String(error.code||error.message),/23505|duplicate key|unique/i));
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',baseRevisions:{'zh-CN':1},editions:[{locale:'zh-CN',title:'并发后改',bodyMarkdown:'第二版中文。'}]},{publish:false});
 const moved=await Promise.allSettled(Array.from({length:6},()=>store.createDemand(f.owner,{id:randomUUID(),workspaceId:'research',sectionId:'methods',kind:'translate',title:'再绑定',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:2}})));
 moved.forEach(row=>{assert.equal(row.status,'rejected');assert.equal(row.reason.code,'open_translate_conflict');});
 const open=(await store.demands(f.owner)).filter(row=>row.kind==='translate'&&['queued','claimed','blocked'].includes(row.state)&&row.payload?.source?.workId===workId);
 assert.equal(open.length,1);assert.equal(open[0].id,first.id);assert.equal(open[0].payload.source.revision,1);
});

test('translate submit is request-idempotent, refuses source change and Chinese rewrite, and does not steal claims',async()=>{
 const f=await fixture(),workId=randomUUID(),other=await store.createWorker(f.owner,{name:'Other device',workspaceIds:['research']}),otherCtx=await store.authenticate(other.token);
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'源文',bodyMarkdown:'完整的中文正文。'}]},{publish:false});
 const demand=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'译',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:1}});
 const claim=await store.claim(f.ctx,{demandId:demand.id});
 await assert.rejects(store.claim(otherCtx,{demandId:demand.id}),{code:'claim_conflict'});
 const packet={requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',demandId:claim.id,claimToken:claim.claimToken,baseRevisions:{en:0},editions:[{locale:'en',title:'English',bodyMarkdown:'Translated body.',translationOf:{workId,locale:'zh-CN',revision:1}}]};
 await assert.rejects(store.submit(f.ctx,{...packet,requestId:randomUUID(),editions:[{locale:'zh-CN',title:'改中文',bodyMarkdown:'不应覆盖源文。'}]}),{code:'source_conflict'});
 const accepted=await store.submit(f.ctx,packet);assert.equal(accepted.status,'accepted');assert.equal(accepted.workId,workId);
 assert.deepEqual(await store.submit(f.ctx,packet),accepted);
 assert.deepEqual(await store.submissionStatus(f.ctx,packet.requestId),accepted);
 await assert.rejects(store.submit(f.ctx,{...packet,editions:[{...packet.editions[0],title:'Changed replay'}]}),{code:'request_conflict'});
 const editions=(await store.work(f.ctx,workId)).editions;
 assert.equal(editions.find(e=>e.locale==='zh-CN').revision,1);
 assert.equal(editions.find(e=>e.locale==='en').revision,1);
 const changed=randomUUID();
 await store.submit(f.owner,{requestId:randomUUID(),workId:changed,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'稍后会改',bodyMarkdown:'完整的中文正文。'}]},{publish:false});
 const stale=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'旧绑定',requiredLocales:['en'],source:{workId:changed,locale:'zh-CN',revision:1}});
 const staleClaim=await store.claim(otherCtx,{demandId:stale.id});
 await store.submit(f.owner,{requestId:randomUUID(),workId:changed,workspaceId:'research',sectionId:'methods',baseRevisions:{'zh-CN':1},editions:[{locale:'zh-CN',title:'源文已改',bodyMarkdown:'更新后的中文正文。'}]},{publish:false});
 await assert.rejects(store.submit(otherCtx,{requestId:randomUUID(),workId:changed,workspaceId:'research',sectionId:'methods',demandId:staleClaim.id,claimToken:staleClaim.claimToken,baseRevisions:{en:0},editions:[{locale:'en',title:'Stale',bodyMarkdown:'Old translation.',translationOf:{workId:changed,locale:'zh-CN',revision:1}}]}),{code:'source_conflict'});
});

test('expired claims return to the queue for a later device without letting the old token publish',async()=>{
 const f=await fixture(),other=await store.createWorker(f.owner,{name:'Successor',workspaceIds:['research']}),otherCtx=await store.authenticate(other.token);
 await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Handoff'});
 const claim=await store.claim(f.ctx);assert.ok(claim.payload.claimExpiresAt);
 await db.$executeRawUnsafe('UPDATE rssd_demands SET payload=payload || $3::jsonb WHERE "orgId"=$1 AND id=$2',f.owner.orgId,claim.id,JSON.stringify({claimExpiresAt:new Date(Date.now()-1000).toISOString()}));
 assert.equal(await store.activeClaim(f.ctx),null);
 const next=await store.claim(otherCtx,{demandId:claim.id});assert.ok(next);assert.notEqual(next.claimToken,claim.claimToken);
 await assert.rejects(store.submit(f.ctx,{...f.packet,demandId:claim.id,claimToken:claim.claimToken}),{code:'claim_revoked'});
});

// A Center whose published writing rules enable the `research` sections named in each release; those also named
// in `broken` name their skill twice, so their rules do not resolve.
async function writingRulesFixture(t){
 const root=await fs.promises.mkdtemp(path.join(require('node:os').tmpdir(),'rssd-writing-scope-'));t.after(()=>fs.promises.rm(root,{recursive:true,force:true}));
 const active=path.join(root,'active.json'),input=path.join(root,'catalog.json'),content='Synthetic writing instructions',policy='Synthetic public/private protocol';
 const release=async(version,sections,broken=[])=>{
  const body={schemaVersion:1,version,source:{repository:'scholay-rssd/rssd',commit:'a'.repeat(40),files:[{path:'contracts/fixture.cjs',sha256:'b'.repeat(64)}]},writingPolicy:{version:'fixture',instructions:policy,sha256:rules.textHash(policy)},
   skills:[{id:'fixture-skill',name:'fixture-skill',version,content,contentHash:rules.textHash(content)}],references:[{path:'fixture/images.md',content,contentHash:rules.textHash(content)}],
   workspaces:[{workspaceId:'research',siteId:'research',name:'Research',sections:sections.map(id=>({id,name:id,mode:'design',familyId:'visual',scope:'Describe the actual fixture',requiredElements:['actual object'],skillIds:broken.includes(id)?['fixture-skill','fixture-skill']:['fixture-skill'],referencePaths:['fixture/images.md'],images:{minimum:1,sourceMode:'actual-object',dataFigures:'computed-only'}}))}]};
  await fs.promises.writeFile(input,JSON.stringify({...body,hash:rules.hash(body)}));await publishWritingDefaults(input,active);
 };
 const center=new RssdStore(db,{writingDefaults:new WritingDefaults({file:active})});
 const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null};
 await center.saveWorkspace(owner,{id:'research',name:'Research',sections:['methods','tutorials'].map(id=>({id,name:id,policy:{version:1,targets:[]}}))});
 const device=async name=>center.authenticate((await center.createWorker(owner,{name,workspaceIds:['research']})).token);
 return {center,owner,release,device,demand:id=>db.$queryRawUnsafe('SELECT * FROM rssd_demands WHERE "orgId"=$1 AND id=$2',owner.orgId,id).then(rows=>rows[0])};
}

test('a write demand needs writing rules for its section; those queued before they were dropped are set aside, stop no other claim and return once they resolve',async t=>{
 const {center,owner,release,device,demand}=await writingRulesFixture(t);
 const ctx=await device('Writer'),second=await device('Second writer'),third=await device('Third writer'),fourth=await device('Fourth writer');
 const write=(sectionId,title,extra={})=>center.createDemand(owner,{workspaceId:'research',sectionId,title,...extra});
 // Without published rules no write demand can be queued, since none could be claimed.
 await assert.rejects(write('methods','Before any rules'),{status:503,code:'writing_defaults_unavailable'});
 await release('fixture.1',['methods','tutorials']);
 const stranded=await write('tutorials','Stranded tutorial',{priority:5}),withdrawn=await write('tutorials','Withdrawn tutorial',{priority:4});
 const kept=await write('tutorials','Tutorial with frozen rules',{priority:3}),writable=await write('methods','Methods article');
 // An earlier claim made before rules existed was released: it left its expiry behind and froze nothing.
 await db.$executeRawUnsafe('UPDATE rssd_demands SET payload=payload || $3::jsonb WHERE "orgId"=$1 AND id=$2',owner.orgId,stranded.id,JSON.stringify({claimExpiresAt:new Date(Date.now()-1000).toISOString()}));
 // Another was claimed under these rules and released: it keeps the rules it froze.
 const frozen=await center.writingDefaults.freeze({workspaceId:'research',sectionId:'tutorials',kind:'write',payload:{}});
 await db.$executeRawUnsafe('UPDATE rssd_demands SET payload=payload || $3::jsonb WHERE "orgId"=$1 AND id=$2',owner.orgId,kept.id,JSON.stringify({writingDefaults:frozen}));
 // A translation needs no writing rules, so its section may lack them.
 const workId=randomUUID();
 await center.submit(owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'tutorials',editions:[{locale:'zh-CN',title:'教程',bodyMarkdown:'中文正文。'}]},{publish:false});
 // The next release drops the tutorials section.
 await release('fixture.2',['methods']);
 await assert.rejects(write('tutorials','New tutorial'),error=>error.status===409&&error.code==='writing_defaults_scope'&&error.message.includes('research/tutorials')&&error.message.includes('fixture.2'));
 const translation=await center.createDemand(owner,{workspaceId:'research',sectionId:'tutorials',kind:'translate',title:'Tutorial in English',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:1}});
 assert.equal(translation.status,'created');
 // A claim that names the stranded demand says why and changes nothing.
 await assert.rejects(center.claim(ctx,{demandId:stranded.id}),{status:409,code:'writing_defaults_scope'});
 assert.equal((await demand(stranded.id)).state,'queued');
 // Any other claim sets aside, at once, every tutorial that needs the section's current rules, and takes the next demand:
 // the tutorial that froze its rules earlier keeps them.
 const claim=await center.claim(ctx);
 assert.equal(claim.id,kept.id);assert.equal(claim.payload.writingDefaults.sectionId,'tutorials');assert.equal(claim.payload.writingDefaults.version,'fixture.1');
 const aside=await demand(stranded.id);
 assert.equal(aside.state,'blocked');assert.equal(aside.workerId,null);assert.equal(aside.claimToken,null);assert.equal(aside.generation,stranded.generation+1);
 assert.equal(aside.payload.setAside,'writing_defaults_scope');assert.match(aside.payload.lastError,/research\/tutorials.*fixture\.2/);assert.equal('claimExpiresAt' in aside.payload,false);
 assert.equal((await demand(withdrawn.id)).state,'blocked');
 const audits=await db.$queryRawUnsafe(`SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action='demand.set-aside'`,owner.orgId);
 assert.equal(audits.length,1);assert.equal(audits[0].actor,'center');assert.deepEqual([...audits[0].payload.ids].sort(),[stranded.id,withdrawn.id].sort());
 assert.equal(audits[0].payload.workerId,ctx.workerId);assert.equal(audits[0].payload.code,'writing_defaults_scope');
 // From now on a claim that names one gets the reason it was set aside.
 await assert.rejects(center.claim(fourth,{demandId:stranded.id}),error=>error.status===409&&error.code==='writing_defaults_scope'&&error.message.startsWith('Demand is set aside: Section research/tutorials'));
 // Later claims pass them, and an expiry check never returns them to the queue.
 const methods=await center.claim(second);assert.equal(methods.id,writable.id);assert.equal(methods.payload.writingDefaults.version,'fixture.2');
 const translating=await center.claim(third);assert.equal(translating.id,translation.id);assert.equal(translating.payload.writingDefaults,undefined);
 assert.equal(await center.claim(fourth),null);assert.equal((await demand(stranded.id)).state,'blocked');
 // A device may withdraw one, as it may a queued demand, but not release it.
 await assert.rejects(center.changeDemand(fourth,withdrawn.id,{action:'release'}),{code:'claim_revoked'});
 const cancelled=await center.changeDemand(fourth,withdrawn.id,{action:'cancel'});
 assert.equal(cancelled.state,'cancelled');assert.equal('setAside' in cancelled.payload,false);
 // A release that lists the section with rules that do not resolve neither takes new demands there nor returns it.
 await release('fixture.3',['methods','tutorials'],['tutorials']);
 await assert.rejects(write('tutorials','Another tutorial'),error=>error.status===409&&error.code==='writing_defaults_scope'&&/research\/tutorials .*fixture\.3 do not resolve/.test(error.message));
 assert.equal(await center.claim(fourth),null);assert.equal((await demand(stranded.id)).state,'blocked');
 // Once a release resolves the section again, the next claim returns it to the queue and takes it, with no one releasing it.
 await release('fixture.4',['methods','tutorials']);
 const resumed=await center.claim(fourth);
 assert.equal(resumed.id,stranded.id);assert.equal(resumed.payload.writingDefaults.sectionId,'tutorials');assert.equal(resumed.payload.writingDefaults.version,'fixture.4');
 assert.equal('setAside' in resumed.payload,false);assert.equal(resumed.payload.lastError,null);assert.equal(resumed.generation,aside.generation+2);
 const [returned]=await db.$queryRawUnsafe(`SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action='demand.return'`,owner.orgId);
 assert.equal(returned.actor,'center');assert.deepEqual(returned.payload.ids,[stranded.id]);
});

test('a demand whose frozen writing rules no longer validate is set aside with the reason and stays aside',async t=>{
 const {center,owner,release,device,demand}=await writingRulesFixture(t),ctx=await device('Writer'),second=await device('Second writer');
 await release('fixture.1',['methods']);
 const broken=await center.createDemand(owner,{workspaceId:'research',sectionId:'methods',title:'Broken rules',priority:5}),sound=await center.createDemand(owner,{workspaceId:'research',sectionId:'methods',title:'Sound rules'});
 // Rules frozen by an earlier claim that was released, then changed so that they fail their own hash.
 const frozen=await center.writingDefaults.freeze({workspaceId:'research',sectionId:'methods',kind:'write',payload:{}});
 await db.$executeRawUnsafe('UPDATE rssd_demands SET payload=payload || $3::jsonb WHERE "orgId"=$1 AND id=$2',owner.orgId,broken.id,JSON.stringify({writingDefaults:{...frozen,instructions:'Edited after the claim'}}));
 await assert.rejects(center.claim(ctx,{demandId:broken.id}),{status:409,code:'writing_defaults_invalid'});
 assert.equal((await center.claim(ctx)).id,sound.id);
 const aside=await demand(broken.id);
 assert.equal(aside.state,'blocked');assert.equal(aside.payload.setAside,'writing_defaults_invalid');assert.match(aside.payload.lastError,/froze on an earlier claim no longer validate/);
 // A new catalog does not mend rules frozen earlier, so later claims leave it aside until the owner cancels it.
 await release('fixture.2',['methods']);
 assert.equal(await center.claim(second),null);
 await assert.rejects(center.claim(second,{demandId:broken.id}),error=>error.code==='writing_defaults_invalid'&&error.message.startsWith('Demand is set aside: '));
 assert.equal((await center.changeDemand(owner,broken.id,{action:'cancel'})).state,'cancelled');
});

// The `research` workspace with these sections, on a Center without writing rules unless `center` has them.
test('every publishing path holds an edition without frozen rules to its section rules, for what it adds',async t=>{
 const {center,owner,release}=await writingRulesFixture(t),incomplete={status:400,code:'writing_delivery_incomplete'};
 const publisher=new RssdPublisher(center,{secret:'synthetic delivery fixture secret key'}),site='site-research-site';
 await publisher.saveDestination(owner,{id:site,name:site,kind:'site',workspaceIds:['research'],config:{origin:'https://example.org',siteId:'research-site'},token:'synthetic-token-000000000000000000000000',enabled:true});
 await center.saveWorkspace(owner,{id:'research',siteId:'research-site',name:'Research',sections:['methods','tutorials'].map(id=>({id,name:id,policy:{version:2,targets:[{destinationId:site,locale:'zh-CN'},{destinationId:site,locale:'en'}]}}))},1);
 await release('fixture.1',['methods']);
 const plain='# 标题\n\n只有正文。\n',pictured='# 标题\n\n正文。\n\n![一张真实的图](https://example.org/one.png)\n\n图：一张真实的图。\n';
 const send=(on,workId,bodyMarkdown,base,options,sectionId='methods')=>on.submit(owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId,baseRevisions:{'zh-CN':base},editions:[{locale:'zh-CN',title:'标题',bodyMarkdown}]},options);
 const stored=async workId=>(await db.$queryRawUnsafe('SELECT revision FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 ORDER BY revision',owner.orgId,workId)).map(row=>row.revision);
 // A new work published without a claim is checked in full, and a refusal stores nothing.
 const fresh=randomUUID();
 await assert.rejects(send(center,fresh,plain,0),e=>e.status===400&&e.code==='writing_delivery_incomplete'&&/当前 0 张/.test(e.message));
 assert.deepEqual(await stored(fresh),[]);
 // A draft is saved unchecked, and does not count as what was published before.
 assert.equal((await send(center,fresh,plain,0,{publish:false})).status,'draft_saved');
 await assert.rejects(send(center,fresh,plain,1),incomplete);
 assert.equal((await send(center,fresh,pictured,1)).status,'accepted');
 // An edit may not take away what the published revision had; a correction that keeps it passes.
 await assert.rejects(send(center,fresh,plain,2),incomplete);
 assert.equal((await send(center,fresh,pictured.replace('正文。','改过的正文。'),2)).status,'accepted');
 assert.deepEqual(await stored(fresh),[1,2,3]);
 // A work published before there were rules keeps the problems it had, and may not gain new ones.
 const old=randomUUID();
 assert.equal((await send(new RssdStore(db),old,plain,0)).status,'accepted');
 assert.equal((await send(center,old,plain.replace('只有','改了错别字的'),1)).status,'accepted');
 await assert.rejects(send(center,old,plain+'\n![](https://example.org/new.png)\n',2),e=>e.code==='writing_delivery_incomplete'&&/缺少 alt/.test(e.message)&&!/当前 0 张/.test(e.message));
 // A section the published rules do not cover is held to nothing.
 assert.equal((await send(center,randomUUID(),plain,0,undefined,'tutorials')).status,'accepted');
 // The editorial bridge publishes through the same check, and so does publishing a saved draft.
 const media=new RssdMedia(center,{directory:fs.mkdtempSync(path.join(require('node:os').tmpdir(),'rssd-delivery-test-'))}),service=new RssdEditorial(center,media);
 publisher.media=media;service.actions=new RssdEditorialActions(center,media,publisher,service);
 const envelope=(markdown,expectedVersion)=>({requestKey:randomUUID(),expectedVersion,expectedPublishedVersion:null,data:{id:'bridge-manuscript',title:'Synthetic title',summary:'Synthetic summary',markdown,author:'Author',date:'2026-01-01',category:'Methods',sectionId:'methods',assets:[]}});
 await assert.rejects(service.submit(owner,'research',envelope('Complete body without a picture',0),{intent:'publish'}),incomplete);
 await service.submit(owner,'research',envelope('Complete body without a picture',0),{intent:'draft'});
 const action=expectedVersion=>({requestKey:randomUUID(),articleId:'bridge-manuscript',action:'publish',expectedVersion,expectedPublishedVersion:null,confirmed:true});
 await assert.rejects(service.actions.submit(owner,'research',action(1)),incomplete);
 await service.submit(owner,'research',envelope('Complete body.\n\n![A real picture](https://example.org/two.png)\n\nFigure: A real picture.\n',1),{intent:'draft'});
 await service.actions.submit(owner,'research',action(2));
});

async function sectionsFixture(sections,center=store,owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null}){
 const workspace=ids=>({id:'research',name:'Research',sections:ids.map(id=>({id,name:id,policy:{version:1,targets:[]}}))});
 if(sections)await center.saveWorkspace(owner,workspace(sections));
 // Takes sections out of the workspace whatever demands they have, as an earlier Center allowed.
 const drop=async ids=>{
  const [row]=await db.$queryRawUnsafe('SELECT payload FROM rssd_workspaces WHERE "orgId"=$1 AND id=$2',owner.orgId,'research');
  await db.$executeRawUnsafe('UPDATE rssd_workspaces SET payload=$3::jsonb WHERE "orgId"=$1 AND id=$2',owner.orgId,'research',JSON.stringify({...row.payload,sections:row.payload.sections.filter(s=>!ids.includes(s.id))}));
 };
 const device=async name=>center.authenticate((await center.createWorker(owner,{name,workspaceIds:['research']})).token);
 return {owner,workspace,drop,device,demand:id=>db.$queryRawUnsafe('SELECT * FROM rssd_demands WHERE "orgId"=$1 AND id=$2',owner.orgId,id).then(rows=>rows[0])};
}

test('a demand whose section left its workspace is set aside with the others there, stops no other claim and returns once the section is back',async()=>{
 const {owner,workspace,drop,device,demand}=await sectionsFixture(['methods','tutorials']);
 const ctx=await device('Writer'),second=await device('Second writer'),third=await device('Third writer'),fourth=await device('Fourth writer');
 const write=(sectionId,title,extra={})=>store.createDemand(owner,{workspaceId:'research',sectionId,title,...extra});
 const chinese=async()=>{const workId=randomUUID();await store.submit(owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'tutorials',editions:[{locale:'zh-CN',title:'教程',bodyMarkdown:'中文正文。'}]},{publish:false});return workId;};
 const translate=(workId,priority)=>store.createDemand(owner,{workspaceId:'research',sectionId:'tutorials',kind:'translate',title:'Tutorial in English',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:1},priority});
 const stranded=await write('tutorials','Stranded tutorial',{priority:5}),withdrawn=await write('tutorials','Withdrawn tutorial',{priority:4});
 const translation=await translate(await chinese(),3);
 // An imported work may still be continued in English in its retired section (see "retired imported works can claim…").
 const imported=await chinese();
 await db.$executeRawUnsafe(`INSERT INTO rssd_migrations ("orgId","siteId","workspaceId",state,manifest,ancillary) VALUES ($1,'research-site','research','active',$2::jsonb,'{}')`,owner.orgId,JSON.stringify({site:{id:'research-site',spaceId:'research'},compatibilitySections:[{id:'tutorials',name:'Tutorials'}]}));
 await db.$executeRawUnsafe(`INSERT INTO rssd_legacy_documents ("orgId","siteId","documentId","workId",locale,"sourceHash",source) VALUES ($1,'research-site','old-tutorial',$2,'zh-CN',$3,'{}')`,owner.orgId,imported,'a'.repeat(64));
 const continuation=await translate(imported,2),writable=await write('methods','Methods article');
 // A section of the same name in another workspace keeps its demands.
 await store.saveWorkspace(owner,{id:'other',name:'Other',sections:[{id:'tutorials',name:'Tutorials',policy:{version:1,targets:[]}}]});
 const elsewhere=await store.createDemand(owner,{workspaceId:'other',sectionId:'tutorials',title:'Other tutorial'});
 // The section cannot be removed while it has open demands; an earlier Center removed it all the same.
 await assert.rejects(store.saveWorkspace(owner,workspace(['methods']),1),{status:409,code:'section_in_use'});
 await drop(['tutorials']);
 const reason='Section research/tutorials is no longer in its Center workspace';
 // A claim that names a stranded demand says why and changes nothing.
 await assert.rejects(store.claim(ctx,{demandId:stranded.id}),error=>error.status===409&&error.code==='section_removed'&&error.message===reason);
 assert.equal((await demand(stranded.id)).state,'queued');
 // Any other claim sets aside at once every demand there that no claim could place, then the translation it reaches,
 // and takes the next demand it can place: the imported work's English continuation.
 const claim=await store.claim(ctx);
 assert.equal(claim.id,continuation.id);assert.equal(claim.sectionId,'tutorials');
 const aside=await demand(stranded.id);
 assert.equal(aside.state,'blocked');assert.equal(aside.workerId,null);assert.equal(aside.claimToken,null);assert.equal(aside.generation,stranded.generation+1);
 assert.equal(aside.payload.setAside,'section_removed');assert.equal(aside.payload.lastError,reason);
 for(const id of [withdrawn.id,translation.id])assert.equal((await demand(id)).payload.setAside,'section_removed');
 assert.equal((await demand(elsewhere.id)).state,'queued');
 const audits=(await db.$queryRawUnsafe(`SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action='demand.set-aside'`,owner.orgId))
  .map(row=>({actor:row.actor,code:row.payload.code,workerId:row.payload.workerId,ids:[...row.payload.ids].sort()})).sort((a,b)=>b.ids.length-a.ids.length);
 assert.deepEqual(audits,[{actor:'center',code:'section_removed',workerId:ctx.workerId,ids:[stranded.id,withdrawn.id].sort()},{actor:'center',code:'section_removed',workerId:ctx.workerId,ids:[translation.id]}]);
 // Later claims pass them; a claim that names one gets the reason it was set aside.
 assert.equal((await store.claim(second)).id,writable.id);
 assert.equal(await store.claim(third),null);
 await assert.rejects(store.claim(third,{demandId:stranded.id}),error=>error.status===409&&error.code==='section_removed'&&error.message==='Demand is set aside: '+reason);
 assert.equal((await store.changeDemand(third,withdrawn.id,{action:'cancel'})).state,'cancelled');
 // While the section stays out, no claim returns them or sets them aside again.
 assert.equal((await db.$queryRawUnsafe(`SELECT count(*)::int AS count FROM rssd_audit WHERE "orgId"=$1 AND action IN ('demand.set-aside','demand.return')`,owner.orgId))[0].count,2);
 // Once the section is back, the next claim returns its demands to the queue and takes one, with no one releasing them.
 await store.saveWorkspace(owner,workspace(['methods','tutorials']),1);
 const resumed=await store.claim(third);
 assert.equal(resumed.id,stranded.id);assert.equal('setAside' in resumed.payload,false);assert.equal(resumed.payload.lastError,null);assert.equal(resumed.generation,aside.generation+2);
 const [returned]=await db.$queryRawUnsafe(`SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action='demand.return'`,owner.orgId);
 assert.equal(returned.actor,'center');assert.deepEqual([...returned.payload.ids].sort(),[stranded.id,translation.id].sort());
 assert.equal((await store.claim(fourth)).id,translation.id);
});

test('a section stays in its workspace while any of its demands is open',async()=>{
 const {owner,workspace,device}=await sectionsFixture(['methods','tutorials','notes','drafts']),ctx=await device('Writer'),second=await device('Second writer');
 const write=(workspaceId,sectionId,title)=>store.createDemand(owner,{workspaceId,sectionId,title});
 const queued=await write('research','tutorials','Queued tutorial'),held=await write('research','notes','Held note'),claimed=await write('research','drafts','Claimed draft');
 const claim=await store.claim(ctx,{demandId:held.id});
 await store.changeDemand(ctx,held.id,{action:'blocked',claimToken:claim.claimToken,message:'Waiting for a source'});
 await store.claim(second,{demandId:claimed.id});
 // Demands of another workspace's section with the same name do not count.
 await store.saveWorkspace(owner,{id:'other',name:'Other',sections:[{id:'tutorials',name:'Tutorials',policy:{version:1,targets:[]}}]});
 await write('other','tutorials','Other tutorial');
 const research=async()=>(await store.registry(owner)).workspaces.find(w=>w.id==='research');
 await assert.rejects(store.saveWorkspace(owner,workspace(['methods']),1),error=>error.status===409&&error.code==='section_in_use'
  &&error.message==='A section with open demands cannot be removed; finish or cancel them first: drafts (1), notes (1), tutorials (1)');
 // A demand a device has claimed or reported blocked counts as well as a queued one, and nothing is saved.
 await store.changeDemand(owner,queued.id,{action:'cancel'});
 await assert.rejects(store.saveWorkspace(owner,workspace(['methods']),1),error=>error.code==='section_in_use'&&error.message.endsWith(': drafts (1), notes (1)'));
 assert.deepEqual((await research()).sections.map(s=>s.id),['methods','tutorials','notes','drafts']);assert.equal((await research()).revision,1);
 // Once they are closed, the sections may go.
 for(const id of [held.id,claimed.id])await store.changeDemand(owner,id,{action:'cancel'});
 const saved=await store.saveWorkspace(owner,workspace(['methods']),1);
 assert.deepEqual(saved.sections.map(s=>s.id),['methods']);assert.equal(saved.revision,2);
});

test('a demand whose section left its workspace waits for the section, whatever the writing rules say, before they are checked',async t=>{
 const {center,owner,release,device:writer,demand}=await writingRulesFixture(t),{workspace,drop}=await sectionsFixture(null,center,owner);
 const ctx=await writer('Writer'),second=await writer('Second writer');
 await release('fixture.1',['methods','tutorials']);
 const tutorial=await center.createDemand(owner,{workspaceId:'research',sectionId:'tutorials',title:'Tutorial',priority:5}),method=await center.createDemand(owner,{workspaceId:'research',sectionId:'methods',title:'Method'});
 // The catalog and the workspace both drop the section.
 await release('fixture.2',['methods']);await drop(['tutorials']);
 // The claim sets the tutorial aside because its section has gone, not for its rules, and takes the method.
 assert.equal((await center.claim(ctx)).id,method.id);
 assert.equal((await demand(tutorial.id)).payload.setAside,'section_removed');
 // Rules for the section do not bring it back while the workspace lacks it: a later claim neither returns it nor sets it aside again.
 await release('fixture.3',['methods','tutorials']);
 assert.equal(await center.claim(second),null);
 const changes=await db.$queryRawUnsafe(`SELECT action,payload->>'code' AS code FROM rssd_audit WHERE "orgId"=$1 AND action IN ('demand.set-aside','demand.return')`,owner.orgId);
 assert.deepEqual(changes.map(row=>row.action+' '+row.code),['demand.set-aside section_removed']);
 // Back in the workspace after the rules dropped it again, the tutorial returns, and the claim sets it aside for its rules.
 await release('fixture.4',['methods']);
 await center.saveWorkspace(owner,workspace(['methods','tutorials']),1);
 assert.equal(await center.claim(second),null);
 const unruled=await demand(tutorial.id);
 assert.equal(unruled.state,'blocked');assert.equal(unruled.payload.setAside,'writing_defaults_scope');assert.match(unruled.payload.lastError,/research\/tutorials.*fixture\.4/);
 // Once the rules resolve there too, it returns and is claimed.
 await release('fixture.5',['methods','tutorials']);
 const claimed=await center.claim(second);
 assert.equal(claimed.id,tutorial.id);assert.equal(claimed.payload.writingDefaults.version,'fixture.5');
});

async function storeOnlyEnglishFixture(){
 const f=await fixture();
 const publisher=new RssdPublisher(store,{secret:'fixture-only-encryption-key-not-production',fetchImpl:async()=>{throw Error('store-only dispatch must not run');}});
 await publisher.saveDestination(f.owner,{id:'site',name:'Example site',kind:'site',workspaceIds:['research'],config:{origin:'https://example.test',siteId:'demo'},token:'fixture-only-site-credential-000000000',enabled:true});
 await store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:2,targets:[{destinationId:'site',locale:'zh-CN'},{destinationId:'site',locale:'en'}]}}]},1);
 const workId=randomUUID();
 await store.submit(f.owner,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'待补译',bodyMarkdown:'完整的中文正文。'}]},{publish:false});
 const zh=await store.edition(f.owner,workId,'zh-CN',1);
 const other=await store.createWorker(f.owner,{name:'Old consumer',workspaceIds:['research']});
 return {...f,publisher,workId,zh,other,otherCtx:await store.authenticate(other.token)};
}

test('store-only translate stays on the original work with zero publications when en targets exist and dispatch ticks',async()=>{
 const f=await storeOnlyEnglishFixture();
 await assert.rejects(store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'owner',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true}),{code:'forbidden'});
 await assert.rejects(store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'write',title:'not translate',storeOnly:true}),{code:'store_only_unsupported'});
 await assert.rejects(store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'bad flag',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:'true'}),{code:'invalid_request'});
 const created=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'仅存英文',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 assert.equal(created.status,'created');assert.equal(created.payload.storeOnly,true);assert.equal(created.payload.storeOnlyWorkerId,f.ctx.workerId);assert.equal(created.payload.sourceHash,f.zh.hash);
 const reused=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'again',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 assert.equal(reused.status,'existing');assert.equal(reused.id,created.id);
 const shared=await store.createDemand(f.otherCtx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'other',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 assert.equal(shared.status,'existing');assert.equal(shared.id,created.id);
 const {RssdCoordination}=require('./coordination.cjs');
 await assert.rejects(new RssdCoordination(store).editDemand(f.ctx,created.id,{baseGeneration:created.generation,requestId:randomUUID(),changes:{storeOnly:false}}),{code:'identity_conflict'});
 const claim=await store.claim(f.ctx,{demandId:created.id,storeOnly:true});
 assert.equal(claim.payload.storeOnly,true);assert.equal(claim.payload.policy.targets.some(t=>t.locale==='en'),true);
 const packet={requestId:randomUUID(),workId:f.workId,workspaceId:'research',sectionId:'methods',demandId:claim.id,claimToken:claim.claimToken,baseRevisions:{en:0},editions:[{locale:'en',title:'English only',bodyMarkdown:'Stored English.',translationOf:{workId:f.workId,locale:'zh-CN',revision:1}}]};
 await assert.rejects(store.submit(f.ctx,{...packet,requestId:randomUUID(),editions:[{locale:'zh-CN',title:'改中文',bodyMarkdown:'不应覆盖。'}]}),{code:'source_conflict'});
 const accepted=await store.submit(f.ctx,packet);assert.equal(accepted.status,'accepted');assert.equal(accepted.storeOnly,true);assert.equal(accepted.storeOnlyWorkerId,f.ctx.workerId);assert.deepEqual(accepted.publicationIds,[]);assert.equal(accepted.demandState,'completed');assert.equal(accepted.workId,f.workId);
 assert.deepEqual(await store.submit(f.ctx,packet,{publish:false}),accepted);
 assert.deepEqual(await store.submissionStatus(f.ctx,packet.requestId),accepted);
 const work=await store.work(f.ctx,f.workId);
 assert.equal(work.editions.find(e=>e.locale==='zh-CN').revision,1);
 assert.equal(work.editions.find(e=>e.locale==='zh-CN').hash,f.zh.hash);
 assert.equal(work.editions.find(e=>e.locale==='en').revision,1);
 assert.equal((await store.publications(f.owner)).length,0);
 assert.equal(await f.publisher.tick({orgId:f.owner.orgId}),null);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS count FROM rssd_editorial_actions WHERE "orgId"=$1',f.owner.orgId))[0].count,0);
});

test('old consumers omitting storeOnly cannot claim a store-only row while default publish still enqueues',async()=>{
 const f=await storeOnlyEnglishFixture();
 const decoy=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Ordinary write',priority:10});
 const storeOnly=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'仅存英文',priority:100,requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 const stolen=await Promise.allSettled(Array.from({length:6},()=>store.claim(f.otherCtx)));
 const won=stolen.filter(row=>row.status==='fulfilled').map(row=>row.value);
 assert.equal(won.length,1);assert.equal(won[0].id,decoy.id);
 stolen.filter(row=>row.status==='rejected').forEach(row=>assert.equal(row.reason.code,'worker_busy'));
 await store.changeDemand(f.otherCtx,decoy.id,{action:'release',claimToken:won[0].claimToken});
 await assert.rejects(store.claim(f.otherCtx,{demandId:storeOnly.id}),{code:'store_only_required'});
 await assert.rejects(store.claim(f.ctx,{demandId:decoy.id,storeOnly:true}),{code:'not_store_only'});
 const mine=await store.claim(f.ctx,{demandId:storeOnly.id,storeOnly:true});
 await assert.rejects(store.claim(f.otherCtx,{demandId:storeOnly.id,storeOnly:true}),{code:'claim_conflict'});
 await store.changeDemand(f.ctx,storeOnly.id,{action:'release',claimToken:mine.claimToken});
 const ordinary=await store.claim(f.otherCtx);assert.equal(ordinary.id,decoy.id);
 const published=await store.submit(f.otherCtx,{requestId:randomUUID(),workId:randomUUID(),workspaceId:'research',sectionId:'methods',demandId:ordinary.id,claimToken:ordinary.claimToken,editions:[{locale:'en',title:'Default publish',bodyMarkdown:'Goes to policy targets.'}]});
 assert.equal(published.publicationIds.length,1);assert.equal(published.storeOnly,undefined);
});

test('store-only lease expiry returns the demand to the pool and rejects the expired token',async()=>{
 const f=await storeOnlyEnglishFixture();
 const created=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'仅存英文',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 const claim=await store.claim(f.ctx,{demandId:created.id,storeOnly:true});
 await db.$executeRawUnsafe('UPDATE rssd_demands SET payload=payload || $3::jsonb WHERE "orgId"=$1 AND id=$2',f.owner.orgId,claim.id,JSON.stringify({claimExpiresAt:new Date(Date.now()-1000).toISOString()}));
 assert.equal(await store.activeClaim(f.ctx),null);
 assert.equal(await store.claim(f.otherCtx),null);
 const recovered=await store.claim(f.otherCtx,{demandId:claim.id,storeOnly:true});
 assert.ok(recovered);assert.notEqual(recovered.claimToken,claim.claimToken);assert.equal(recovered.payload.storeOnly,true);assert.equal(recovered.payload.storeOnlyWorkerId,f.otherCtx.workerId);
 const packet={requestId:randomUUID(),workId:f.workId,workspaceId:'research',sectionId:'methods',demandId:claim.id,claimToken:claim.claimToken,baseRevisions:{en:0},editions:[{locale:'en',title:'Late',bodyMarkdown:'Expired token.',translationOf:{workId:f.workId,locale:'zh-CN',revision:1}}]};
 await assert.rejects(store.submit(f.ctx,packet),{code:'claim_revoked'});
 await assert.rejects(store.submit(f.ctx,{...packet,claimToken:recovered.claimToken,requestId:randomUUID()}),{code:'claim_revoked'});
 const accepted=await store.submit(f.otherCtx,{...packet,demandId:recovered.id,claimToken:recovered.claimToken,requestId:randomUUID()});
 assert.equal(accepted.storeOnly,true);assert.deepEqual(accepted.publicationIds,[]);assert.equal(accepted.storeOnlyWorkerId,f.otherCtx.workerId);
});

test('a queued store-only translate is open to any authorized device; only the one in progress is held',async()=>{
 const f=await storeOnlyEnglishFixture();
 const second=randomUUID();
 await store.submit(f.owner,{requestId:randomUUID(),workId:second,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'第二篇',bodyMarkdown:'完整的中文正文。'}]},{publish:false});
 const request=workId=>({workspaceId:'research',sectionId:'methods',kind:'translate',title:'仅存英文',requiredLocales:['en'],source:{workId,locale:'zh-CN',revision:1},storeOnly:true});
 const first=await store.createDemand(f.ctx,request(f.workId)),next=await store.createDemand(f.ctx,request(second));
 // The creator is busy with the first; another device skips it and takes the next one.
 const held=await store.claim(f.ctx,{storeOnly:true});assert.equal(held.id,first.id);
 const taken=await store.claim(f.otherCtx,{storeOnly:true});assert.equal(taken.id,next.id);assert.equal(taken.payload.storeOnlyWorkerId,f.otherCtx.workerId);
 const done=await store.submit(f.otherCtx,{requestId:randomUUID(),workId:second,workspaceId:'research',sectionId:'methods',demandId:taken.id,claimToken:taken.claimToken,baseRevisions:{en:0},editions:[{locale:'en',title:'Second',bodyMarkdown:'Stored English.',translationOf:{workId:second,locale:'zh-CN',revision:1}}]});
 assert.equal(done.demandState,'completed');assert.deepEqual(done.publicationIds,[]);
 // The held one is not touched by anyone else until it is released.
 await assert.rejects(store.claim(f.otherCtx,{demandId:first.id,storeOnly:true}),{code:'claim_conflict'});
 assert.equal(await store.claim(f.otherCtx,{storeOnly:true}),null);
 await store.changeDemand(f.ctx,first.id,{action:'release',claimToken:held.claimToken});
 const after=await store.claim(f.otherCtx,{storeOnly:true});assert.equal(after.id,first.id);
});

test('store-only existing reuse cannot mix omitted or false intent; side-channel writes are fenced',async()=>{
 const f=await storeOnlyEnglishFixture();
 const created=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'仅存英文',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 await assert.rejects(store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'omit',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1}}),{code:'open_translate_conflict'});
 await assert.rejects(store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'false',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:false}),{code:'open_translate_conflict'});
 const ordinaryWork=randomUUID();
 await store.submit(f.owner,{requestId:randomUUID(),workId:ordinaryWork,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'普通译',bodyMarkdown:'完整的中文正文。'}]},{publish:false});
 const ordinary=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'普通',requiredLocales:['en'],source:{workId:ordinaryWork,locale:'zh-CN',revision:1}});
 await assert.rejects(store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'upgrade',requiredLocales:['en'],source:{workId:ordinaryWork,locale:'zh-CN',revision:1},storeOnly:true}),{code:'open_translate_conflict'});
 await assert.rejects(store.createDemand(f.ctx,{id:ordinary.id,workspaceId:'research',sectionId:'methods',kind:'translate',title:'same id',requiredLocales:['en'],source:{workId:ordinaryWork,locale:'zh-CN',revision:1},storeOnly:true}),{code:'open_translate_conflict'});
 const {RssdCoordination}=require('./coordination.cjs');
 await assert.rejects(new RssdCoordination(store).editDemand(f.ctx,created.id,{baseGeneration:created.generation,requestId:randomUUID(),changes:{source:{workId:ordinaryWork,locale:'zh-CN',revision:1}}}),{code:'identity_conflict'});
 await assert.rejects(store.submit(f.ctx,{requestId:randomUUID(),workId:f.workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'en',title:'Bypass',bodyMarkdown:'Should not publish.'}]}),{code:'store_only_conflict'});
 await assert.rejects(store.submit(f.ctx,{requestId:randomUUID(),workId:f.workId,workspaceId:'research',sectionId:'methods',editions:[{locale:'en',title:'Bypass draft',bodyMarkdown:'Should not draft.'}]},{publish:false}),{code:'store_only_conflict'});
 assert.equal((await store.publications(f.owner)).length,0);
});

test('store-only receipt replay is device-bound; ordinary drafts still do not complete',async()=>{
 const f=await storeOnlyEnglishFixture();
 const created=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'仅存英文',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 const claim=await store.claim(f.ctx,{demandId:created.id,storeOnly:true});
 const packet={requestId:randomUUID(),workId:f.workId,workspaceId:'research',sectionId:'methods',demandId:claim.id,claimToken:claim.claimToken,baseRevisions:{en:0},editions:[{locale:'en',title:'English only',bodyMarkdown:'Stored English.',translationOf:{workId:f.workId,locale:'zh-CN',revision:1}}]};
 const accepted=await store.submit(f.ctx,packet,{publish:false});
 assert.equal(accepted.status,'accepted');assert.equal(accepted.demandState,'completed');assert.equal(accepted.storeOnlyWorkerId,f.ctx.workerId);
 await assert.rejects(store.submit(f.otherCtx,packet),{code:'not_found'});
 await assert.rejects(store.submit(f.otherCtx,{...packet,editions:[{...packet.editions[0],title:'Tamper'}]}),{code:'not_found'});
 await assert.rejects(store.submissionStatus(f.otherCtx,packet.requestId),{code:'not_found'});
 assert.deepEqual(await store.submissionStatus(f.ctx,packet.requestId),accepted);
 const ordinary=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Draft path'});
 const ordinaryClaim=await store.claim(f.otherCtx,{demandId:ordinary.id});
 const draft=await store.submit(f.otherCtx,{requestId:randomUUID(),workId:randomUUID(),workspaceId:'research',sectionId:'methods',demandId:ordinaryClaim.id,claimToken:ordinaryClaim.claimToken,editions:[{locale:'en',title:'Draft',bodyMarkdown:'Not published.'}]},{publish:false});
 assert.equal(draft.status,'draft_saved');assert.deepEqual(draft.publicationIds,[]);assert.equal(draft.demandState,undefined);
 assert.equal((await store.demands(f.owner)).find(row=>row.id===ordinary.id).state,'claimed');
});

test('mixed queues claim ordinary and store-only in parallel without stealing a live lease',async()=>{
 const f=await storeOnlyEnglishFixture();
 const decoy=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Ordinary write',priority:0});
 const storeOnly=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'仅存英文',priority:50,requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 const [ordinary,mine]=await Promise.all([store.claim(f.otherCtx),store.claim(f.ctx,{storeOnly:true})]);
 assert.equal(ordinary.id,decoy.id);assert.equal(mine.id,storeOnly.id);
 const idle=await store.createWorker(f.owner,{name:'Idle other',workspaceIds:['research']}),idleCtx=await store.authenticate(idle.token);
 await assert.rejects(store.claim(idleCtx,{demandId:storeOnly.id,storeOnly:true}),{code:'claim_conflict'});
 await assert.rejects(store.claim(f.otherCtx,{demandId:storeOnly.id,storeOnly:true}),{code:'worker_busy'});
 await assert.rejects(store.claim(f.ctx,{demandId:decoy.id}),{code:'worker_busy'});
 assert.equal((await store.activeClaim(f.otherCtx)).id,decoy.id);
 assert.equal((await store.activeClaim(f.ctx)).id,storeOnly.id);
});



test('a write demand may state a work type, the article a note is rewritten from and a topic key',async()=>{
 const f=await fixture();
 await store.submit(f.ctx,f.packet,{publish:false});
 const plain=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',title:'Plain demand'});
 assert.deepEqual(['workType','adaptedFrom','topicKey'].filter(key=>key in plain.payload),[]);
 const note=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',title:'Note of the original',workType:'note',adaptedFrom:{workId:f.packet.workId,revision:1},topicKey:'original'});
 assert.equal(note.payload.workType,'note');assert.deepEqual(note.payload.adaptedFrom,{workId:f.packet.workId,revision:1});assert.equal(note.payload.topicKey,'original');
 await assert.rejects(store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',title:'No such revision',workType:'note',adaptedFrom:{workId:f.packet.workId,revision:2}}),{code:'source_conflict'});
 await assert.rejects(store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',title:'No such work',workType:'note',adaptedFrom:{workId:randomUUID(),revision:1}}),{code:'source_conflict'});
 await assert.rejects(store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',title:'Unknown type',workType:'video'}),/Invalid work type/);
 const claim=await store.claim(f.ctx,{demandId:note.id});assert.equal(claim.payload.workType,'note');assert.deepEqual(claim.payload.adaptedFrom,note.payload.adaptedFrom);
 // The lead that prompted a topic is kept with the demand and reaches whoever claims it.
 const led=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Led by a hot board',lead:{provider:'tikhub',platformId:'douyin',term:'trending term',observedAt:'2026-11-19T09:00:00+08:00'}});
 assert.deepEqual(led.payload.lead,{provider:'tikhub',platformId:'douyin',term:'trending term',observedAt:'2026-11-19T01:00:00.000Z'});
 assert.deepEqual((await store.demands(f.owner,{search:'Led by a hot board'}))[0].payload.lead,led.payload.lead);
 await assert.rejects(store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Bad lead',lead:{provider:'tikhub',term:'x',observedAt:'soon'}}),/lead.observedAt/);
});

test('the demand pool narrows by section, states and work type, counts, and lists changes since an instant',async()=>{
 const f=await fixture();
 await store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}},{id:'notes',name:'Notes',policy:{version:1,targets:[]}}]},1);
 const make=(title,extra={})=>store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title,...extra});
 const a=await make('Alpha survey'),b=await make('Beta trial',{workType:'note'}),c=await make('Gamma audit',{workType:'article'});
 const d=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'notes',title:'Delta memo',workType:'note'});
 await store.changeDemand(f.owner,c.id,{action:'cancel'});
 const ids=list=>list.map(row=>row.id).sort(),sorted=(...rows)=>rows.map(row=>row.id).sort();
 assert.ok(Array.isArray(await store.demands(f.owner,{workspaceId:'research'})));
 assert.deepEqual(ids(await store.demands(f.owner,{sectionId:'methods'})),sorted(a,b,c));
 assert.deepEqual(ids(await store.demands(f.owner,{workType:'note'})),sorted(b,d));
 assert.deepEqual(ids(await store.demands(f.owner,{states:'queued,cancelled',sectionId:'methods'})),sorted(a,b,c));
 assert.deepEqual(ids(await store.demands(f.owner,{states:['cancelled']})),sorted(c));
 assert.deepEqual(ids(await store.demands(f.owner,{state:'queued',sectionId:'notes'})),sorted(d));
 const page=await store.demands(f.owner,{states:'queued',withTotal:'true',limit:'2',offset:'0'});
 assert.equal(page.total,3);assert.equal(page.items.length,2);assert.equal(page.limit,2);assert.equal(page.offset,0);
 assert.ok(page.items.every(row=>!('claimToken' in row)));
 await assert.rejects(store.demands(f.owner,{states:'queued,unknown'}),{code:'invalid_request'});
 await assert.rejects(store.demands(f.owner,{workType:'video'}),{code:'invalid_request'});
 await assert.rejects(store.demands(f.owner,{updatedSince:'yesterday'}),{code:'invalid_request'});
 // Changes since an instant come oldest change first: the cancellation of c is the newest change.
 const mark=(await db.$queryRawUnsafe('SELECT max("updatedAt") AS at FROM rssd_demands WHERE "orgId"=$1',f.owner.orgId))[0].at.toISOString();
 assert.deepEqual(await store.demands(f.owner,{updatedSince:mark}),[]);
 await new Promise(resolve=>setTimeout(resolve,5));
 const claim=await store.claim(f.ctx,{demandId:a.id});
 await new Promise(resolve=>setTimeout(resolve,5));
 await store.changeDemand(f.owner,b.id,{action:'cancel'});
 const changed=await store.demands(f.owner,{updatedSince:mark});
 assert.deepEqual(changed.map(row=>[row.id,row.state]),[[a.id,'claimed'],[b.id,'cancelled']]);
 assert.equal(claim.id,a.id);
 // A device sees only its own workspaces.
 await store.saveWorkspace(f.owner,{id:'other',name:'Other',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
 await store.createDemand(f.owner,{workspaceId:'other',sectionId:'methods',title:'Elsewhere'});
 assert.equal((await store.demands(f.ctx,{withTotal:true})).total,4);
 assert.equal((await store.demands(f.owner,{withTotal:true})).total,5);
});

test('a write demand that repeats a work or an open demand of its section is refused; a rewritten note is not',async()=>{
 const f=await fixture(),zh=title=>({locale:'zh-CN',title,bodyMarkdown:'正文。'});
 await store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:[{id:'methods',name:'每日一猫',policy:{version:1,targets:[]}},{id:'notes',name:'Notes',policy:{version:1,targets:[]}}]},1);
 const workId=randomUUID();
 await store.submit(f.ctx,{requestId:randomUUID(),workId,workspaceId:'research',sectionId:'methods',editions:[zh('缅因猫：起源、特征与饲养要点')]},{publish:false});
 const make=(ctx,title,extra={})=>store.createDemand(ctx,{workspaceId:'research',sectionId:'methods',title,...extra});
 // Same subject as a work, however the rest of the title reads, and with the section's own name in front.
 await assert.rejects(make(f.ctx,'缅因猫的来历与性格'),error=>error.code==='topic_repeat'&&error.status===409&&error.message.includes(workId)&&/same-subject/.test(error.message));
 await assert.rejects(make(f.ctx,'每日一猫｜缅因猫：温柔的巨人'),{code:'topic_repeat'});
 // A different subject with the same title template is a different topic.
 const burmese=await make(f.ctx,'缅甸猫：起源、特征与饲养要点',{topicKey:'burmese-cat'});assert.equal(burmese.status,'created');
 // The open demand now reserves its subject and its topic key.
 await assert.rejects(make(f.ctx,'缅甸猫：性格与日常照护'),error=>error.code==='topic_repeat'&&error.message.includes(burmese.id));
 await assert.rejects(make(f.ctx,'一种来自东南亚的短毛猫',{topicKey:'Burmese Cat'}),error=>error.code==='topic_repeat'&&/same-topic-key/.test(error.message));
 // Another section is another column.
 assert.equal((await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'notes',title:'缅因猫：起源、特征与饲养要点'})).status,'created');
 // A note rewritten from the article shares its subject on purpose, and does not reserve it either.
 const note=await make(f.ctx,'缅因猫：三张图看懂大猫',{workType:'note',adaptedFrom:{workId,revision:1}});assert.equal(note.status,'created');
 // A repeated identity is reported as an identity conflict, as before.
 await assert.rejects(make(f.ctx,'缅甸猫：起源、特征与饲养要点',{id:burmese.id}),{code:'identity_conflict'});
 // Only the owner may queue a repeat on purpose, and it is audited.
 await assert.rejects(make(f.ctx,'缅因猫再谈',{allowRepeat:true}),{code:'forbidden'});
 await assert.rejects(make(f.owner,'缅因猫再谈',{allowRepeat:'yes'}),{code:'invalid_request'});
 const again=await make(f.owner,'缅因猫再谈',{allowRepeat:true});assert.equal(again.status,'created');assert.equal('allowRepeat' in again.payload,false);
 assert.equal((await db.$queryRawUnsafe(`SELECT count(*)::int AS n FROM rssd_audit WHERE "orgId"=$1 AND action='demand.allow-repeat'`,f.owner.orgId))[0].n,1);
 // A withdrawn demand frees its subject.
 await store.changeDemand(f.owner,burmese.id,{action:'cancel'});
 assert.equal((await make(f.ctx,'缅甸猫：性格与日常照护')).status,'created');
 // Two devices queueing the same new subject at once: exactly one is accepted.
 const results=await Promise.allSettled([make(f.ctx,'布偶猫：性格与照护'),make(f.owner,'布偶猫的由来')]);
 assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected']);assert.equal(results.find(r=>r.status==='rejected').reason.code,'topic_repeat');
});

test('a device may withdraw an unclaimed demand of its workspace, and nothing more',async()=>{
 const f=await fixture(),other=await store.createWorker(f.owner,{name:'Second device',workspaceIds:['research']}),otherCtx=await store.authenticate(other.token);
 const queued=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Withdraw me'});
 const gone=await store.changeDemand(f.ctx,queued.id,{action:'cancel'});assert.equal(gone.state,'cancelled');assert.equal(gone.workerId,null);
 await assert.rejects(store.changeDemand(f.ctx,queued.id,{action:'cancel'}),{code:'claim_revoked'});await assert.rejects(store.changeDemand(f.owner,queued.id,{action:'cancel'}),/already closed/);
 assert.equal((await db.$queryRawUnsafe(`SELECT actor FROM rssd_audit WHERE "orgId"=$1 AND action='demand.cancel'`,f.owner.orgId)).length,1);
 // A demand another device has claimed stays with that device; only its own claim or the owner ends it.
 const held=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Held elsewhere'});
 const claim=await store.claim(otherCtx,{demandId:held.id});
 await assert.rejects(store.changeDemand(f.ctx,held.id,{action:'cancel'}),{code:'claim_revoked'});
 assert.equal((await store.changeDemand(otherCtx,held.id,{action:'cancel',claimToken:claim.claimToken})).state,'cancelled');
 // Withdrawing is not releasing: an unclaimed demand cannot be released or blocked by a device.
 const idle=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Idle demand'});
 await assert.rejects(store.changeDemand(f.ctx,idle.id,{action:'release'}),{code:'claim_revoked'});
 // Another workspace is out of reach.
 await store.saveWorkspace(f.owner,{id:'other',name:'Other',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
 const far=await store.createDemand(f.owner,{workspaceId:'other',sectionId:'methods',title:'Far away'});
 await assert.rejects(store.changeDemand(f.ctx,far.id,{action:'cancel'}),{code:'forbidden'});
});

test('a section may be signed by a persona: frozen with the claim, required on a new work, absent from the public packet',async()=>{
 const f=await fixture(),{publicContent}=require('./publication.cjs');
 const sections=persona=>[{id:'methods',name:'Methods',policy:{version:2,targets:[],...(persona?{persona}:{})}}];
 await assert.rejects(store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:sections({id:'M01',name:' Kiya'})},1),/persona.name/);
 await store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:sections({id:'M01',name:'Kiya',age:29})},1);
 const saved=(await db.$queryRawUnsafe('SELECT payload FROM rssd_workspaces WHERE "orgId"=$1 AND id=$2',f.owner.orgId,'research'))[0];
 assert.deepEqual(saved.payload.sections[0].policy.persona,{id:'M01',name:'Kiya'});
 const demand=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Signed work',requiredLocales:['en']});
 const claim=await store.claim(f.ctx,{demandId:demand.id});assert.deepEqual(claim.payload.policy.persona,{id:'M01',name:'Kiya'});
 // A later change of the section does not reach the claim.
 await store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:sections({id:'M02',name:'Gorge'})},2);
 const packet=metadata=>({requestId:randomUUID(),workId:f.packet.workId,workspaceId:'research',sectionId:'methods',demandId:claim.id,claimToken:claim.claimToken,editions:[{locale:'en',title:'Signed work',bodyMarkdown:'Body.',metadata}]});
 for(const metadata of [{},{author:'Research desk'},{author:'Kiya'},{author:'Kiya',persona:{id:'M02'}},{author:'Gorge',persona:{id:'M02'}}])
  await assert.rejects(store.submit(f.ctx,packet(metadata),{publish:false}),{code:'byline_conflict'});
 const accepted=await store.submit(f.ctx,packet({author:'Kiya',persona:{id:'M01'}}),{publish:false});assert.equal(accepted.editions[0].revision,1);
 const edition=await store.edition(f.ctx,f.packet.workId,'en',1);
 assert.equal(edition.payload.metadata.author,'Kiya');assert.deepEqual(edition.payload.metadata.persona,{id:'M01'});
 // The site receives the name only.
 const sent=publicContent(edition.payload);assert.equal(sent.metadata.author,'Kiya');assert.equal('persona' in sent.metadata,false);assert.equal(JSON.stringify(sent).includes('M01'),false);
 // A section without a persona, and a submission without a claim, are as before.
 const other=randomUUID();
 await store.saveWorkspace(f.owner,{id:'research',name:'Research',sections:sections(null)},3);
 const plain=await store.createDemand(f.owner,{workspaceId:'research',sectionId:'methods',title:'Unsigned work',requiredLocales:['en']});
 await store.changeDemand(f.ctx,claim.id,{action:'release',claimToken:claim.claimToken});
 const next=await store.claim(f.ctx,{demandId:plain.id});assert.equal('persona' in next.payload.policy,false);
 assert.equal((await store.submit(f.ctx,{requestId:randomUUID(),workId:other,workspaceId:'research',sectionId:'methods',demandId:next.id,claimToken:next.claimToken,editions:[{locale:'en',title:'Unsigned work',bodyMarkdown:'Body.',metadata:{author:'Research desk'}}]},{publish:false})).editions[0].revision,1);
});

test('a space read is reused while nothing it depends on changed, and read afresh after any change',async()=>{
 const f=await editorialFixture();
 await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const db=f.service.store.db,original=db.$queryRawUnsafe,whole=[];
 db.$queryRawUnsafe=function(sql,...args){if(/JOIN LATERAL\s*\(SELECT DISTINCT ON \(locale\)/.test(sql))whole.push(1);return original.call(this,sql,...args);};
 try{
  const first=await f.service.entries(f.ctx,'research'),again=await f.service.entries(f.ctx,'research');
  assert.equal(whole.length,1,'the second read reuses the first');
  assert.deepEqual(again,first);assert.notEqual(again,first,'each caller gets its own copy');
  again[0].title='changed by a caller';assert.notEqual((await f.service.entries(f.ctx,'research'))[0].title,'changed by a caller');
  // A new revision changes the fingerprint.
  const detail=await f.service.detail(f.ctx,'research','synthetic-manuscript');
  await f.service.submit(f.ctx,'research',{requestKey:randomUUID(),expectedVersion:detail.version,expectedPublishedVersion:null,data:{...detail.data,markdown:detail.data.markdown+' more'}},{intent:'draft'});
  const after=await f.service.entries(f.ctx,'research');
  assert.equal(after.find(row=>row.articleId==='synthetic-manuscript').revision,2);
  // So does a publication changing state, which entries() reads as the published version.
  const reads=whole.length;await f.service.entries(f.ctx,'research');assert.equal(whole.length,reads);
  await db.$executeRawUnsafe(`INSERT INTO rssd_publications ("orgId",id,"workId","workspaceId",locale,revision,"destinationId",state,payload,receipt) SELECT "orgId",$2,"workId",'research',locale,2,'site-research-site','published','{}'::jsonb,'{}'::jsonb FROM rssd_editions WHERE "orgId"=$1 AND revision=2 LIMIT 1`,f.ctx.orgId,randomUUID());
  assert.equal((await f.service.entries(f.ctx,'research')).find(row=>row.articleId==='synthetic-manuscript').publishedVersion,2);
  assert.equal(whole.length,reads+1);
 }finally{db.$queryRawUnsafe=original;}
});

test('a space read leaves out the writing notebook, which the edition keeps',async()=>{
 const f=await editorialFixture();
 await f.service.submit(f.ctx,'research',f.packet,{intent:'draft'});
 const db=f.service.store.db,notebook={version:2,blocks:[{id:'p1',type:'paragraph',text:'A long private draft.'}],internalNotes:{writing:'A private note.'}};
 await db.$executeRawUnsafe(`UPDATE rssd_editions SET payload=jsonb_set(payload,'{metadata,notebook}',$2::jsonb) WHERE "orgId"=$1`,f.ctx.orgId,JSON.stringify(notebook));
 await db.$executeRawUnsafe(`INSERT INTO rssd_publications ("orgId",id,"workId","workspaceId",locale,revision,"destinationId",state,payload,receipt) SELECT "orgId",$2,"workId",'research',locale,1,'site-research-site','published','{}'::jsonb,'{}'::jsonb FROM rssd_editions WHERE "orgId"=$1 AND revision=1 LIMIT 1`,f.ctx.orgId,randomUUID());
 const [stored]=await db.$queryRawUnsafe(`SELECT payload->'metadata' AS metadata FROM rssd_editions WHERE "orgId"=$1 AND revision=1 LIMIT 1`,f.ctx.orgId);
 assert.deepEqual(stored.metadata.notebook,notebook,'the edition keeps its notebook');
 const {notebook:_,...rest}=stored.metadata;assert.ok(Object.keys(rest).length,'the edition has other metadata to keep');
 const row=(await f.service.entries(f.ctx,'research')).find(r=>r.articleId==='synthetic-manuscript');
 assert.equal(row.publishedVersion,1);
 assert.deepEqual(row.metadata,rest,'everything but the notebook');
 assert.deepEqual(row.publishedMetadata,rest);
 // The cached copy handed to the next reader has none either.
 assert.equal('notebook' in (await f.service.entries(f.ctx,'research')).find(r=>r.articleId==='synthetic-manuscript').metadata,false);
});

test('owner store-only ownership transfer persists request receipts, preserves editions, and fails closed',async()=>{
 const f=await storeOnlyEnglishFixture();
 const successor=await store.createWorker(f.owner,{name:'Mac Cursor',workspaceIds:['research']});
 const successorCtx=await store.authenticate(successor.token);
 await store.saveWorkspace(f.owner,{id:'other',name:'Other',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]},0);
 const noAccess=await store.createWorker(f.owner,{name:'NoAccess',workspaceIds:['other']});
 const revoked=await store.createWorker(f.owner,{name:'Revoked',workspaceIds:['research']});
 await store.revokeWorker(f.owner,revoked.id);

 const editionsBefore=await db.$queryRawUnsafe(
  'SELECT locale,revision,hash FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 ORDER BY locale,revision',
  f.owner.orgId,f.workId);
 const pubsBefore=(await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_publications WHERE "orgId"=$1',f.owner.orgId))[0].n;

 const created=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'移交英文',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 assert.equal(created.payload.storeOnlyWorkerId,f.ctx.workerId);
 const requestId=randomUUID();
 const baseInput={expectedGeneration:created.generation,expectedStoreOnlyWorkerId:f.ctx.workerId,toWorkerId:successor.id};

 await assert.rejects(store.transferStoreOnlyOwnership(f.ctx,created.id,{requestId,...baseInput}),{code:'forbidden'});
 await assert.rejects(store.transferStoreOnlyOwnership(f.owner,created.id,{requestId:randomUUID(),...baseInput,expectedGeneration:created.generation+9}),{code:'revision_conflict'});
 await assert.rejects(store.transferStoreOnlyOwnership(f.owner,created.id,{requestId:randomUUID(),...baseInput,expectedStoreOnlyWorkerId:successor.id,toWorkerId:f.ctx.workerId}),{code:'ownership_conflict'});
 await assert.rejects(store.transferStoreOnlyOwnership(f.owner,created.id,{requestId:randomUUID(),...baseInput,toWorkerId:noAccess.id}),{code:'forbidden'});
 await assert.rejects(store.transferStoreOnlyOwnership(f.owner,created.id,{requestId:randomUUID(),...baseInput,toWorkerId:revoked.id}),{code:'not_found'});

 const transferred=await store.transferStoreOnlyOwnership(f.owner,created.id,{requestId,...baseInput});
 assert.equal(transferred.status,'transferred');
 assert.equal(transferred.replay,false);
 assert.equal(transferred.demand.payload.storeOnlyWorkerId,successor.id);
 assert.equal(transferred.demand.payload.sourceHash,f.zh.hash);
 assert.equal(transferred.demand.title,'移交英文');
 assert.equal(transferred.liveOwnership.storeOnlyWorkerId,successor.id);
 assert.equal(transferred.liveOwnership.generation,created.generation+1);

 const again=await store.transferStoreOnlyOwnership(f.owner,created.id,{requestId,...baseInput});
 assert.equal(again.status,'existing');
 assert.equal(again.replay,true);
 assert.equal(again.demand.payload.storeOnlyWorkerId,successor.id);
 assert.equal(again.liveOwnership.storeOnlyWorkerId,successor.id);

 await assert.rejects(store.transferStoreOnlyOwnership(f.owner,created.id,{
  requestId,...baseInput,toWorkerId:noAccess.id,
 }),{code:'request_conflict'});

 // A later handoff must not let a stale request replay re-transfer or claim current ownership.
 const secondId=randomUUID();
 const second=await store.transferStoreOnlyOwnership(f.owner,created.id,{
  requestId:secondId,
  expectedGeneration:transferred.demand.generation,
  expectedStoreOnlyWorkerId:successor.id,
  toWorkerId:f.ctx.workerId,
 });
 assert.equal(second.status,'transferred');
 assert.equal(second.demand.payload.storeOnlyWorkerId,f.ctx.workerId);
 const staleReplay=await store.transferStoreOnlyOwnership(f.owner,created.id,{requestId,...baseInput});
 assert.equal(staleReplay.status,'existing');
 assert.equal(staleReplay.replay,true);
 assert.equal(staleReplay.demand.payload.storeOnlyWorkerId,successor.id,'historical receipt stays frozen');
 assert.equal(staleReplay.liveOwnership.storeOnlyWorkerId,f.ctx.workerId,'live ownership reports the current owner');
 assert.notEqual(staleReplay.demand.payload.storeOnlyWorkerId,staleReplay.liveOwnership.storeOnlyWorkerId);

 // Ownership of a queued store-only translate is only a preference: any authorized device may claim it.
 const borrowed=await store.claim(successorCtx,{demandId:created.id,storeOnly:true});
 assert.equal(borrowed.payload.storeOnlyWorkerId,successor.id);
 await store.changeDemand(successorCtx,created.id,{action:'release',claimToken:borrowed.claimToken});
 const claim=await store.claim(f.ctx,{demandId:created.id,storeOnly:true});
 assert.equal(claim.payload.storeOnlyWorkerId,f.ctx.workerId);
 await assert.rejects(store.transferStoreOnlyOwnership(f.owner,created.id,{
  requestId:randomUUID(),expectedGeneration:claim.generation,expectedStoreOnlyWorkerId:f.ctx.workerId,toWorkerId:successor.id,
 }),{code:'claim_conflict'});
 await store.changeDemand(f.ctx,created.id,{action:'release',claimToken:claim.claimToken});

 const editionsAfter=await db.$queryRawUnsafe(
  'SELECT locale,revision,hash FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 ORDER BY locale,revision',
  f.owner.orgId,f.workId);
 assert.deepEqual(editionsAfter,editionsBefore);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_publications WHERE "orgId"=$1',f.owner.orgId))[0].n,pubsBefore);
 const audits=await db.$queryRawUnsafe(`SELECT payload FROM rssd_audit WHERE "orgId"=$1 AND action='demand.transfer_store_only' ORDER BY "createdAt"`,f.owner.orgId);
 assert.equal(audits.length,2);
 assert.equal(audits[0].payload.requestId,requestId);
 assert.equal(audits[1].payload.requestId,secondId);
});

async function oneDemand(orgId,id){
 return (await db.$queryRawUnsafe('SELECT * FROM rssd_demands WHERE "orgId"=$1 AND id=$2',orgId,id))[0];
}

/**
 * Test-only wrapper around the real pg adapter: pause after the real demand
 * FOR UPDATE / SKIP LOCKED SELECT, or after an empty transfer-receipt lookup,
 * returns inside the live claim/transfer transaction.
 * No production hooks and no forged SQL.
 */
function withDemandLockBarrier(kind,timeoutMs=5000){
 let releaseGate=()=>{};
 let released=false;
 const gate=new Promise(resolve=>{releaseGate=()=>{released=true;resolve();};});
 let resolveSeen,rejectSeen;
 const seen=new Promise((resolve,reject)=>{resolveSeen=resolve;rejectSeen=reject;});
 const timer=setTimeout(()=>rejectSeen(new Error('timed out waiting for demand lock barrier')),timeoutMs);
 let fired=false;
 const originalDb=store.db;
 const matches=(sql)=>{
  if(kind==='claim')return /FROM\s+rssd_demands[\s\S]*FOR UPDATE SKIP LOCKED/i.test(sql);
  if(kind==='transfer')return /FROM\s+rssd_demands[\s\S]*FOR UPDATE/i.test(sql)&&!/SKIP LOCKED/i.test(sql);
  // Pause after the pre-insert receipt lookup returns empty so the test can plant a
  // committed conflicting row and exercise INSERT ... ON CONFLICT DO NOTHING.
  if(kind==='transfer-receipt-lookup')return /FROM\s+rssd_store_only_transfers\b/i.test(sql)&&!/INSERT/i.test(sql);
  return false;
 };
 const shouldPause=(sql,result)=>{
  if(!matches(sql)||!Array.isArray(result))return false;
  if(kind==='transfer-receipt-lookup')return result.length===0;
  return result.length>0;
 };
 const wrapClient=(client)=>({
  ...client,
  $queryRawUnsafe:async(sql,...args)=>{
   const result=await client.$queryRawUnsafe(sql,...args);
   if(!fired&&shouldPause(sql,result)){
    fired=true;
    clearTimeout(timer);
    resolveSeen({kind,id:result[0]?.id||null,sql,args});
    await gate;
   }
   return result;
  },
  $executeRawUnsafe:(...args)=>client.$executeRawUnsafe(...args),
 });
 store.db={
  ...originalDb,
  $transaction:async(fn,...rest)=>originalDb.$transaction(async tx=>fn(wrapClient(tx)),...rest),
 };
 return {
  seen,
  release:()=>{releaseGate();},
  clear:()=>{
   clearTimeout(timer);
   store.db=originalDb;
   if(!released)releaseGate();
  },
 };
}

test('in-transaction barrier: real claim holds the row so waiting transfer loses with claim_conflict',async()=>{
 const f=await storeOnlyEnglishFixture();
 const successor=await store.createWorker(f.owner,{name:'BarrierTransferLoser',workspaceIds:['research']});
 const created=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'真领取屏障',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 const barrier=withDemandLockBarrier('claim');
 try{
  const claimPromise=store.claim(f.ctx,{demandId:created.id,storeOnly:true});
  const locked=await barrier.seen;
  assert.equal(locked.kind,'claim');
  assert.equal(locked.id,created.id);
  const transferPromise=store.transferStoreOnlyOwnership(f.owner,created.id,{
   requestId:randomUUID(),expectedGeneration:created.generation,expectedStoreOnlyWorkerId:f.ctx.workerId,toWorkerId:successor.id,
  });
  await new Promise(resolve=>setTimeout(resolve,30));
  barrier.release();
  const claim=await claimPromise;
  assert.equal(claim.state,'claimed');
  await assert.rejects(transferPromise,{code:'claim_conflict'});
  assert.equal((await oneDemand(f.owner.orgId,created.id)).payload.sourceHash,f.zh.hash);
 }finally{barrier.clear();}
});

test('in-transaction barrier: real transfer holds the row so creator claim loses',async()=>{
 const f=await storeOnlyEnglishFixture();
 const successor=await store.createWorker(f.owner,{name:'BarrierClaimLoser',workspaceIds:['research']});
 const successorCtx=await store.authenticate(successor.token);
 const created=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'真移交屏障',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 const barrier=withDemandLockBarrier('transfer');
 try{
  const transferPromise=store.transferStoreOnlyOwnership(f.owner,created.id,{
   requestId:randomUUID(),expectedGeneration:created.generation,expectedStoreOnlyWorkerId:f.ctx.workerId,toWorkerId:successor.id,
  });
  const locked=await barrier.seen;
  assert.equal(locked.kind,'transfer');
  assert.equal(locked.id,created.id);
  const claimPromise=store.claim(f.ctx,{demandId:created.id,storeOnly:true});
  await new Promise(resolve=>setTimeout(resolve,30));
  barrier.release();
  const transferred=await transferPromise;
  assert.equal(transferred.status,'transferred');
  const claimResult=await Promise.allSettled([claimPromise]).then(rows=>rows[0]);
  const creatorBlocked=claimResult.status==='rejected'
   || (claimResult.status==='fulfilled'&&claimResult.value==null);
  assert.equal(creatorBlocked,true);
  assert.equal((await store.claim(successorCtx,{demandId:created.id,storeOnly:true})).payload.storeOnlyWorkerId,successor.id);
  assert.equal((await oneDemand(f.owner.orgId,created.id)).payload.sourceHash,f.zh.hash);
 }finally{barrier.clear();}
});

test('concurrent transfers reusing one requestId across two demands return clean request_conflict',async()=>{
 const f=await storeOnlyEnglishFixture();
 const successor=await store.createWorker(f.owner,{name:'SharedRequestTarget',workspaceIds:['research']});
 const work2=randomUUID();
 await store.submit(f.owner,{requestId:randomUUID(),workId:work2,workspaceId:'research',sectionId:'methods',editions:[{locale:'zh-CN',title:'第二待补译',bodyMarkdown:'另一篇中文正文。'}]},{publish:false});
 const zh2=await store.edition(f.owner,work2,'zh-CN',1);
 const first=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'共享请求甲',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 const second=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'共享请求乙',requiredLocales:['en'],source:{workId:work2,locale:'zh-CN',revision:1},storeOnly:true});
 const sharedRequestId=randomUUID();
 const editionsBefore=await db.$queryRawUnsafe(
  'SELECT locale,revision,hash FROM rssd_editions WHERE "orgId"=$1 AND "workId"=ANY($2::text[]) ORDER BY "workId",locale,revision',
  f.owner.orgId,[f.workId,work2]);
 const pubsBefore=(await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_publications WHERE "orgId"=$1',f.owner.orgId))[0].n;
 const barrier=withDemandLockBarrier('transfer');
 try{
  const held=store.transferStoreOnlyOwnership(f.owner,first.id,{
   requestId:sharedRequestId,expectedGeneration:first.generation,expectedStoreOnlyWorkerId:f.ctx.workerId,toWorkerId:successor.id,
  });
  const locked=await barrier.seen;
  assert.equal(locked.id,first.id);
  const competing=store.transferStoreOnlyOwnership(f.owner,second.id,{
   requestId:sharedRequestId,expectedGeneration:second.generation,expectedStoreOnlyWorkerId:f.ctx.workerId,toWorkerId:successor.id,
  });
  await new Promise(resolve=>setTimeout(resolve,30));
  barrier.release();
  const winner=await held;
  assert.equal(winner.status,'transferred');
  assert.equal(winner.demand.payload.storeOnlyWorkerId,successor.id);
  await assert.rejects(competing,{code:'request_conflict',status:409});
  assert.equal((await oneDemand(f.owner.orgId,first.id)).payload.storeOnlyWorkerId,successor.id);
  assert.equal((await oneDemand(f.owner.orgId,second.id)).payload.storeOnlyWorkerId,f.ctx.workerId);
  assert.equal((await oneDemand(f.owner.orgId,first.id)).payload.sourceHash,f.zh.hash);
  assert.equal((await oneDemand(f.owner.orgId,second.id)).payload.sourceHash,zh2.hash);
  assert.deepEqual(await db.$queryRawUnsafe(
   'SELECT locale,revision,hash FROM rssd_editions WHERE "orgId"=$1 AND "workId"=ANY($2::text[]) ORDER BY "workId",locale,revision',
   f.owner.orgId,[f.workId,work2]),editionsBefore);
  assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_publications WHERE "orgId"=$1',f.owner.orgId))[0].n,pubsBefore);
 }finally{barrier.clear();}
});

test('transfer INSERT ON CONFLICT DO NOTHING fallback returns request_conflict and rolls back demand update',async()=>{
 const f=await storeOnlyEnglishFixture();
 const successor=await store.createWorker(f.owner,{name:'OnConflictTarget',workspaceIds:['research']});
 const created=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'冲突回落',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 const requestId=randomUUID();
 const foreignDemandId=randomUUID();
 const editionsBefore=await db.$queryRawUnsafe(
  'SELECT locale,revision,hash FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 ORDER BY locale,revision',
  f.owner.orgId,f.workId);
 const pubsBefore=(await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_publications WHERE "orgId"=$1',f.owner.orgId))[0].n;
 const draftsBefore=(await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_staged_drafts WHERE "orgId"=$1',f.owner.orgId))[0].n;
 const demandsBefore=await db.$queryRawUnsafe(
  'SELECT id,state,generation,payload FROM rssd_demands WHERE "orgId"=$1 ORDER BY id',f.owner.orgId);
 const barrier=withDemandLockBarrier('transfer-receipt-lookup');
 try{
  const transferPromise=store.transferStoreOnlyOwnership(f.owner,created.id,{
   requestId,expectedGeneration:created.generation,expectedStoreOnlyWorkerId:f.ctx.workerId,toWorkerId:successor.id,
  });
  const locked=await barrier.seen;
  assert.equal(locked.kind,'transfer-receipt-lookup');
  assert.equal(locked.args[1],requestId);
  // Plant a committed conflicting receipt while the transfer TX still holds the
  // requestId advisory lock but has already passed its empty prior lookup.
  await db.$executeRawUnsafe(
   `INSERT INTO rssd_store_only_transfers ("orgId","requestId","demandId","payloadHash",result)
    VALUES ($1,$2,$3,$4,$5::jsonb)`,
   f.owner.orgId,requestId,foreignDemandId,'f'.repeat(64),
   JSON.stringify({status:'transferred',replay:false,demand:{id:foreignDemandId},liveOwnership:{demandId:foreignDemandId}}));
  barrier.release();
  await assert.rejects(transferPromise,{code:'request_conflict',status:409});
  const after=await oneDemand(f.owner.orgId,created.id);
  assert.equal(after.payload.storeOnlyWorkerId,f.ctx.workerId,'ownership update must roll back');
  assert.equal(after.generation,created.generation);
  assert.equal(after.state,'queued');
  assert.equal(after.payload.sourceHash,f.zh.hash);
  assert.deepEqual(await db.$queryRawUnsafe(
   'SELECT locale,revision,hash FROM rssd_editions WHERE "orgId"=$1 AND "workId"=$2 ORDER BY locale,revision',
   f.owner.orgId,f.workId),editionsBefore);
  assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_publications WHERE "orgId"=$1',f.owner.orgId))[0].n,pubsBefore);
  assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_staged_drafts WHERE "orgId"=$1',f.owner.orgId))[0].n,draftsBefore);
  const demandsAfter=await db.$queryRawUnsafe(
   'SELECT id,state,generation,payload FROM rssd_demands WHERE "orgId"=$1 ORDER BY id',f.owner.orgId);
  assert.deepEqual(demandsAfter,demandsBefore);
  const planted=await db.$queryRawUnsafe(
   'SELECT "demandId","payloadHash" FROM rssd_store_only_transfers WHERE "orgId"=$1 AND "requestId"=$2',
   f.owner.orgId,requestId);
  assert.equal(planted.length,1);
  assert.equal(planted[0].demandId,foreignDemandId);
 }finally{barrier.clear();}
});

test('a claim and a store-only transfer racing for one demand take effect one after the other (supplemental schedule coverage)',async()=>{
 // The creator claims its store-only translate while the owner transfers it to another device. When they overlap,
 // whichever locks the row first wins and the other gives way. A transfer that commits before the claim reaches the
 // row leaves the demand queued, and the claim then takes it, as any authorized device may claim a queued store-only
 // translate: the two take effect one after the other, the order `serial` forces.
 const race=async(name,serial)=>{
  const f=await storeOnlyEnglishFixture();
  const successor=await store.createWorker(f.owner,{name,workspaceIds:['research']});
  const successorCtx=await store.authenticate(successor.token);
  const created=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'竞态移交',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
  const requestId=randomUUID();
  const claim=()=>store.claim(f.ctx,{demandId:created.id,storeOnly:true});
  const transfer=()=>store.transferStoreOnlyOwnership(f.owner,created.id,{
   requestId,
   expectedGeneration:created.generation,
   expectedStoreOnlyWorkerId:f.ctx.workerId,
   toWorkerId:successor.id,
  });
  let claimResult,transferResult;
  if(serial){[transferResult]=await Promise.allSettled([transfer()]);[claimResult]=await Promise.allSettled([claim()]);}
  else [claimResult,transferResult]=await Promise.allSettled([claim(),transfer()]);
  const claimWon=claimResult.status==='fulfilled'&&claimResult.value&&claimResult.value.state==='claimed';
  const transferWon=transferResult.status==='fulfilled'&&transferResult.value.status==='transferred';
  assert.equal(claimWon||transferWon,true,'claim or transfer wins');
  const row=await oneDemand(f.owner.orgId,created.id);
  assert.equal(row.payload.sourceHash,f.zh.hash);
  if(claimWon&&transferWon){
   // Not both at once: the claim took the row the transfer left.
   assert.equal(claimResult.value.generation,transferResult.value.demand.generation+1);
   assert.equal(claimResult.value.payload.lastTransferRequestId,requestId);
   assert.equal(row.workerId,f.ctx.workerId);
   assert.equal(row.payload.storeOnlyWorkerId,f.ctx.workerId);
   return 'transferThenClaim';
  }
  if(claimWon){
   assert.equal(transferResult.status,'rejected');
   assert.equal(transferResult.reason?.code,'claim_conflict');
   return 'claimFirst';
  }
  const creatorBlocked=claimResult.status==='rejected'
   || (claimResult.status==='fulfilled'&&claimResult.value==null);
  assert.equal(creatorBlocked,true);
  assert.equal((await store.claim(successorCtx,{demandId:created.id,storeOnly:true})).payload.storeOnlyWorkerId,successor.id);
  return 'transferFirst';
 };
 assert.equal(await race('Mac serial',true),'transferThenClaim');
 const outcomes={claimFirst:0,transferFirst:0,transferThenClaim:0};
 for(let i=0;i<24;i++)outcomes[await race('Mac '+i,false)]++;
 assert.equal(outcomes.claimFirst+outcomes.transferFirst+outcomes.transferThenClaim,24);
});

test('overview advertises store-only ownershipTransfer without breaking storeOnlyTranslate v1',async()=>{
 const f=await fixture();
 const {RssdCoordination,supportsStoreOnlyTranslate,supportsStoreOnlyOwnershipTransfer}=require('./coordination.cjs');
 const overview=await new RssdCoordination(store).overview(f.owner);
 assert.equal(supportsStoreOnlyTranslate(overview),true);
 assert.equal(supportsStoreOnlyOwnershipTransfer(overview),true);
 assert.equal(overview.contracts.storeOnlyTranslate.ownershipTransfer.version,1);
 assert.ok(overview.contracts.storeOnlyTranslate.ownershipTransfer.guarantees.includes('queuedCompareAndSwap'));
 assert.ok(overview.contracts.storeOnlyTranslate.ownershipTransfer.guarantees.includes('persistentRequestReceipt'));
 assert.ok(overview.contracts.existingEnglishSitePublish.headCompare.guarantees.includes('englishHeadRevision'));
});

test('existing-site publish optional expectedHeadRevision CAS fails closed when English head moves',async()=>{
 const f=await storeOnlyEnglishFixture();
 await f.publisher.saveDestination(f.owner,{id:'site-demo',name:'Demo site',kind:'site',workspaceIds:['research'],config:{origin:'https://example.test',siteId:'demo'},token:'fixture-only-site-credential-000000001',enabled:true});
 await store.saveWorkspace(f.owner,{id:'research',siteId:'demo',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:3,targets:[{destinationId:'site-demo',locale:'zh-CN'},{destinationId:'site-demo',locale:'en'}]}}]},2);
 const {RssdExistingSitePublish}=require('./existing-site-publish.cjs');
 const sitePublish=new RssdExistingSitePublish(store);
 const created=await store.createDemand(f.ctx,{workspaceId:'research',sectionId:'methods',kind:'translate',title:'仅存后发站',requiredLocales:['en'],source:{workId:f.workId,locale:'zh-CN',revision:1},storeOnly:true});
 const claim=await store.claim(f.ctx,{demandId:created.id,storeOnly:true});
 const packet={requestId:randomUUID(),workId:f.workId,workspaceId:'research',sectionId:'methods',demandId:claim.id,claimToken:claim.claimToken,baseRevisions:{en:0},editions:[{locale:'en',title:'Stored English',bodyMarkdown:'Center-only English body.',translationOf:{workId:f.workId,locale:'zh-CN',revision:1}}]};
 const accepted=await store.submit(f.ctx,packet);
 assert.deepEqual(accepted.publicationIds,[]);
 const en1=await store.edition(f.ctx,f.workId,'en',1);
 const zhBefore=await store.edition(f.ctx,f.workId,'zh-CN',1);
 await assert.rejects(sitePublish.publish(f.ctx,{requestId:randomUUID(),workId:f.workId,locale:'en',revision:1,hash:en1.hash,destinationId:'site-demo',expectedHeadRevision:9}),{code:'revision_conflict'});
 const published=await sitePublish.publish(f.ctx,{requestId:randomUUID(),workId:f.workId,locale:'en',revision:1,hash:en1.hash,destinationId:'site-demo',expectedHeadRevision:1});
 assert.equal(published.status,'created');
 assert.equal(published.englishHeadRevision,1);
 await store.submit(f.owner,{requestId:randomUUID(),workId:f.workId,workspaceId:'research',sectionId:'methods',baseRevisions:{en:1},editions:[{locale:'en',title:'Newer private English',bodyMarkdown:'Must not be implied by stale head publish.'}]},{publish:false});
 await assert.rejects(sitePublish.publish(f.ctx,{requestId:randomUUID(),workId:f.workId,locale:'en',revision:1,hash:en1.hash,destinationId:'site-demo',expectedHeadRevision:1}),{code:'revision_conflict'});
 const en2=await store.edition(f.ctx,f.workId,'en',2);
 const headPublish=await sitePublish.publish(f.ctx,{requestId:randomUUID(),workId:f.workId,locale:'en',revision:2,hash:en2.hash,destinationId:'site-demo',expectedHeadRevision:2});
 assert.equal(headPublish.status,'created');
 assert.equal(headPublish.englishHeadRevision,2);
 assert.equal((await store.edition(f.ctx,f.workId,'zh-CN',1)).hash,zhBefore.hash);
 assert.equal((await db.$queryRawUnsafe('SELECT count(*)::int AS n FROM rssd_publications WHERE "orgId"=$1 AND "workId"=$2 AND "destinationId"=$3',f.owner.orgId,f.workId,'site-demo'))[0].n,2);
 assert.doesNotMatch(JSON.stringify(headPublish),/Must not be implied|完整的中文正文/);
});
