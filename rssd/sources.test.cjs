'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI. Every feed here is made up.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {Pool}=require('pg'),{RssdSources,reduce}=require('./sources.cjs');
let pool,sources;
before(async()=>{
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('Tests require a dedicated rssd_*test database');
 pool=new Pool({...config,max:4});
 for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await pool.query(sql);
 sources=new RssdSources({db:{$queryRawUnsafe:async(sql,...v)=>(await pool.query(sql,v)).rows,$executeRawUnsafe:async(sql,...v)=>(await pool.query(sql,v)).rowCount}});
});
after(async()=>{if(pool)await pool.end();});

const feed=(id,extra={})=>({id,url:`https://example.com/${id}.xml`,siteUrl:'https://example.com/',title:'Fixture '+id,folderId:'news',sourceType:'rss',customTitle:null,refreshIntervalMin:180,
 autoTranslate:false,openMode:'reader',archived:false,connectorId:null,...extra});
const catalogue=(feeds=[feed('alpha'),feed('beta',{customTitle:'Renamed beta',folderId:null,refreshIntervalMin:null})])=>({version:1,
 connectors:[{id:'local',localOrigin:'http://127.0.0.1:8765',originEnv:'TODAY_RSS_LOCAL_ORIGIN'}],
 workspaces:[{spaceId:'research',siteId:'research-site',name:'研究站',folders:[{id:'news',name:'新闻',position:0,parentId:null},{id:'deep',name:'深度',position:1,parentId:'news'}],feeds},
  {spaceId:'pets',siteId:'pets',name:'萌宠',folders:[],feeds:[feed('alpha',{folderId:null,sourceType:'podcast',connectorId:'local'})]}]});
const owner=()=>({admin:true,orgId:'org-'+randomUUID(),userId:'owner-user'});
const refused=(input,message)=>assert.throws(()=>reduce(input),error=>error.status===400&&message.test(error.message));

test('a catalogue is reduced to what the board shows',()=>{
 const reduced=reduce(catalogue());
 assert.deepEqual(Object.keys(reduced),['version','spaces']);
 assert.deepEqual(reduced.spaces.map(space=>[space.spaceId,space.siteId,space.name,space.folders.length,space.feeds.length]),[['research','research-site','研究站',2,2],['pets','pets','萌宠',0,1]]);
 assert.deepEqual(reduced.spaces[0].folders[1],{id:'deep',name:'深度',parentId:'news'});
 assert.deepEqual(reduced.spaces[0].feeds[0],{id:'alpha',url:'https://example.com/alpha.xml',siteUrl:'https://example.com/',title:'Fixture alpha',folderId:'news',sourceType:'rss',refreshIntervalMin:180,archived:false,connectorId:null});
 // A reader's own title wins, and a missing site address is simply absent.
 assert.equal(reduced.spaces[0].feeds[1].title,'Renamed beta');
 assert.equal(reduce(catalogue([feed('gamma',{siteUrl:''})])).spaces[0].feeds[0].siteUrl,null);
 assert.equal(reduce(catalogue([feed('gamma',{title:'',customTitle:null})])).spaces[0].feeds[0].title,'https://example.com/gamma.xml');
 assert.equal(reduce(catalogue([feed('gamma',{title:' Kept  title\n',customTitle:'  '})])).spaces[0].feeds[0].title,'Kept title');
 assert.deepEqual([reduced.spaces[1].feeds[0].sourceType,reduced.spaces[1].feeds[0].connectorId],['podcast','local']);
});

test('a catalogue with one unusable entry is refused whole',()=>{
 refused({...catalogue(),version:2},/Unsupported source catalogue/);refused(null,/Unsupported source catalogue/);
 refused({version:1,workspaces:[]},/no workspace/);refused({version:1,workspaces:{}},/Invalid workspaces/);
 refused(catalogue([feed('alpha',{url:'ftp://example.com/feed'})]),/Feed alpha of workspace research has no usable address/);
 refused(catalogue([feed('alpha',{url:'https://user:secret@example.com/feed'})]),/no usable address/);
 refused(catalogue([feed('alpha',{folderId:'missing'})]),/names a folder that is not listed/);
 refused(catalogue([feed('alpha'),feed('alpha')]),/feed of workspace research is listed twice/);
 refused(catalogue([feed('alpha',{refreshIntervalMin:0})]),/invalid refresh interval/);
 refused(catalogue([feed('bad id')]),/Invalid feed id/);
 const twice=catalogue();twice.workspaces[1].spaceId='research';refused(twice,/workspace is listed twice/);
 const orphan=catalogue();orphan.workspaces[0].folders[1].parentId='gone';refused(orphan,/parent that is not listed/);
 // The refusal names the feed by its ID, never by its address.
 try{reduce(catalogue([feed('alpha',{url:'https://user:secret@example.com/feed'})]));}catch(error){assert(!error.message.includes('secret'));}
});

test('the owner replaces the catalogue; the same file again changes nothing',async()=>{
 const ctx=owner();
 assert.deepEqual(await sources.board(ctx),{uploaded:false,spaces:[]});
 const first=await sources.save(ctx,catalogue());
 assert.deepEqual([first.changed,first.spaces,first.feeds],[true,2,3]);assert.match(first.hash,/^[0-9a-f]{64}$/);
 const board=await sources.board(ctx);
 assert.equal(board.uploaded,true);assert.equal(board.hash,first.hash);assert(!Number.isNaN(Date.parse(board.uploadedAt)));
 assert.deepEqual(board.spaces,reduce(catalogue()).spaces);
 assert.equal((await sources.save(ctx,catalogue())).changed,false);
 const second=await sources.save(ctx,catalogue([feed('alpha')]));
 assert.deepEqual([second.changed,second.feeds],[true,2]);assert.equal((await sources.board(ctx)).spaces[0].feeds.length,1);
 // A refused upload leaves the stored catalogue as it was.
 await assert.rejects(sources.save(ctx,catalogue([feed('alpha',{url:'nope'})])),{status:400});
 assert.equal((await sources.board(ctx)).hash,second.hash);
 const {rows}=await pool.query('SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action=\'sources.catalog.save\' ORDER BY "createdAt"',[ctx.orgId]);
 assert.deepEqual(rows.map(row=>[row.actor,row.payload.feeds,row.payload.previous]),[['owner-user',3,null],['owner-user',2,first.hash]]);
});

test('only the owner reads or writes, and one organization never sees another',async()=>{
 const ctx=owner();await sources.save(ctx,catalogue());
 assert.deepEqual(await sources.board(owner()),{uploaded:false,spaces:[]});
 const device={admin:false,orgId:ctx.orgId,workerId:'device'};
 await assert.rejects(sources.board(device),{status:403});await assert.rejects(sources.save(device,catalogue()),{status:403});
});
