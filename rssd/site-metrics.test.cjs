const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const m=require('./site-metrics.cjs');
const NOW=Date.parse('2026-12-03T00:30:00Z'); // 08:30 in Asia/Shanghai, local day 2026-12-03

async function fixture(t,{ga4=true,clarity=true,mode=0o600}={}){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rssd-site-metrics-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const {privateKey,publicKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
 const keyFile=path.join(directory,'ga4.json'),tokenFile=path.join(directory,'clarity.token'),file=path.join(directory,'config.json');
 await fs.writeFile(keyFile,JSON.stringify({client_email:'reader@example.iam.gserviceaccount.com',private_key:privateKey.export({type:'pkcs8',format:'pem'}),token_uri:'https://oauth2.googleapis.com/token'}),{mode:0o600});
 await fs.writeFile(tokenFile,'clarity-secret-token\n',{mode:0o600});
 await fs.writeFile(file,JSON.stringify({orgId:'owner-org',sites:[{siteId:'today',origin:'https://today.example.com'},{siteId:'pig',origin:'https://www.pig.example',aliases:['pig.example']}],
  ...(ga4?{ga4:{propertyId:'123456',keyFile}}:{}),...(clarity?{clarity:{tokenFile}}:{})}),{mode});
 return {directory,file,keyFile,tokenFile,publicKey};
}
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});

test('configuration must be private and validates sites',async t=>{
 const f=await fixture(t,{mode:0o644});
 if(process.platform!=='win32')await assert.rejects(m.configuration(f.file),/private/);
 await fs.chmod(f.file,0o600);
 const config=await m.configuration(f.file);
 assert.equal(config.timezone,'Asia/Shanghai');assert.equal(config.runAfterHour,6);
 assert.deepEqual(config.sites[1].hosts,['www.pig.example','pig.example']);
 assert.equal(await m.configuration(''),null);
});

test('paths are normalized and unknown hosts are kept small',async t=>{
 const config=await m.configuration((await fixture(t)).file),index=m.siteIndex(config);
 assert.deepEqual(m.locate(index,'today.example.com','/news/abc'),{siteId:'today',path:'/news/abc/'});
 assert.deepEqual(m.locate(index,'PIG.example','/a//b/?x=1'),{siteId:'pig',path:'/a/b/'});
 assert.deepEqual(m.locate(index,'today.example.com','/feed.xml'),{siteId:'today',path:'/feed.xml'});
 assert.deepEqual(m.locateUrl(index,'https://spam.example/x'),{siteId:'unknown',path:'*'});
 assert.deepEqual(m.locateUrl(index,'not a url'),{siteId:'unknown',path:'*'});
});

test('GA4 signs a service-account assertion and collects three reports with paging',async t=>{
 const f=await fixture(t),config=await m.configuration(f.file),calls=[];
 const fetchImpl=async(url,options)=>{
  calls.push({url,options});
  if(url==='https://oauth2.googleapis.com/token'){
   const assertion=new URLSearchParams(options.body).get('assertion'),[h,c,s]=assertion.split('.');
   assert(crypto.verify('RSA-SHA256',Buffer.from(h+'.'+c),f.publicKey,Buffer.from(s,'base64url')));
   const claims=JSON.parse(Buffer.from(c,'base64url'));assert.equal(claims.scope,'https://www.googleapis.com/auth/analytics.readonly');assert.equal(claims.exp-claims.iat,3600);
   return json({access_token:'ga-token'});
  }
  assert.match(url,/properties\/123456:runReport$/);assert.equal(options.headers.authorization,'Bearer ga-token');
  const body=JSON.parse(options.body),dims=body.dimensions.map(d=>d.name).join(',');
  assert.deepEqual(body.dateRanges,[{startDate:'2026-11-30',endDate:'2026-12-02'}]);
  const metricValues=v=>[v,1,1,30,1].map(value=>({value:String(value)}));
  const headers={dimensionHeaders:body.dimensions,metricHeaders:body.metrics};
  if(dims==='date,hostName,pagePath'){
   if(body.offset===0)return json({...headers,rowCount:3,rows:[
    {dimensionValues:[{value:'20261202'},{value:'today.example.com'},{value:'/news/a'}],metricValues:metricValues(5)},
    {dimensionValues:[{value:'20261202'},{value:'today.example.com'},{value:'/news/a/'}],metricValues:metricValues(2)}]});
   return json({...headers,rowCount:3,rows:[{dimensionValues:[{value:'20261202'},{value:'spam.example'},{value:'/x'}],metricValues:metricValues(9)}]});
  }
  if(dims==='date,hostName')return json({...headers,rowCount:2,rows:[
   {dimensionValues:[{value:'20261202'},{value:'today.example.com'}],metricValues:metricValues(7)},
   {dimensionValues:[{value:'20261202'},{value:'spam.example'}],metricValues:metricValues(9)}],propertyQuota:{tokensPerDay:{consumed:5,remaining:199995}}});
  return json({...headers,rowCount:1,rows:[{dimensionValues:[{value:'20261202'},{value:'today.example.com'},{value:'Organic Search'}],metricValues:metricValues(7)}]});
 };
 const result=await m.collectGa4(config,{fetchImpl,now:NOW});
 // The first page of 2 rows of 3 forces a second request.
 assert.equal(calls.filter(c=>c.url.includes('runReport')).length,4);
 assert.equal(result.windowEnd,'2026-12-02');assert.equal(result.truncated,false);assert.equal(result.quota.requests,3);
 const page=result.rows.find(r=>r.path==='/news/a/');assert.equal(page.metrics.screenPageViews,7);assert.equal(page.siteId,'today');
 assert(!result.rows.some(r=>r.siteId==='unknown'&&r.path!=='*'));
 assert.equal(result.rows.find(r=>r.siteId==='unknown').metrics.screenPageViews,9);
 assert.equal(result.rows.find(r=>r.segment==='channel=Organic Search').metrics.sessions,1);
});

test('provider failures never expose bodies or tokens',async t=>{
 const config=await m.configuration((await fixture(t)).file);
 const fetchImpl=async()=>json({error:{status:'PERMISSION_DENIED',message:'user secret@example.com token ga-token'}},403);
 await assert.rejects(m.collectGa4(config,{fetchImpl,now:NOW}),error=>{assert.equal(error.message,'GA4 sign-in failed (HTTP 403 PERMISSION_DENIED)');return true;});
});

test('Clarity collects URL and URL x Device, files under yesterday and flags truncation',async t=>{
 const config=await m.configuration((await fixture(t)).file),urls=[];
 const rows=n=>Array.from({length:n},(_,i)=>({Url:`https://today.example.com/p${i}`,totalSessionCount:'2'}));
 const fetchImpl=async(url,options)=>{
  urls.push(url);assert.equal(options.headers.authorization,'Bearer clarity-secret-token');
  const query=new URL(url).searchParams;assert.equal(query.get('numOfDays'),'1');
  if(!query.get('dimension2'))return json([{metricName:'Traffic',information:[{Url:'https://today.example.com/a',totalSessionCount:'3',distantUserCount:'2'},{Url:'https://today.example.com/a/',totalSessionCount:'1',distantUserCount:'1'}]},
   {metricName:'Scroll Depth',information:[{Url:'https://today.example.com/a',averageScrollDepth:61.5}]}]);
  return json([{metricName:'Traffic',information:rows(1000).map(r=>({...r,Device:'Mobile'}))}]);
 };
 const result=await m.collectClarity(config,{fetchImpl,now:NOW});
 assert.equal(urls.length,2);assert.equal(result.windowEnd,'2026-12-02');assert.equal(result.truncated,true);assert.equal(result.quota.requests,2);
 const page=result.rows.find(r=>r.path==='/a/'&&r.segment==='');
 assert.equal(page.metrics.Traffic.totalSessionCount,4);assert.equal(page.metrics.ScrollDepth.averageScrollDepth,61.5);assert.equal(page.metrics.windowDays,1);
 assert(result.rows.some(r=>r.segment==='device=Mobile'));
 await assert.rejects(m.collectClarity(config,{fetchImpl,now:NOW,requestsLeft:1}),/budget/);
 await assert.rejects(m.collectClarity(config,{fetchImpl,now:NOW,numOfDays:4}),/numOfDays/);
});

test('scheduling waits for runAfterHour, respects the Clarity budget and fills gaps',async t=>{
 const config=await m.configuration((await fixture(t)).file);
 const client=state=>({query:async(sql,params)=>{assert.match(sql,/WHERE "orgId"=\$1/);assert.equal(params[0],'owner-org');return {rows:state};}});
 assert.deepEqual(await m.due(client([]),config,Date.parse('2026-12-02T21:00:00Z')),[]); // 05:00 local
 assert.deepEqual(await m.due(client([]),config,NOW),[{source:'ga4'},{source:'clarity',numOfDays:1,requestsLeft:7}]);
 assert.deepEqual(await m.due(client([{source:'ga4',lastEnd:'2026-12-02',failures:0,requests:3},{source:'clarity',lastEnd:'2026-11-29',failures:0,requests:0}]),config,NOW),[{source:'clarity',numOfDays:3,requestsLeft:7}]);
 assert.deepEqual(await m.due(client([{source:'ga4',lastEnd:'2026-12-01',failures:3,requests:0},{source:'clarity',lastEnd:'2026-12-01',failures:2,requests:6}]),config,NOW),[]);
});

test('a window is replaced in one transaction and failures are recorded without secrets',async t=>{
 const config=await m.configuration((await fixture(t)).file),sql=[];
 const client={query:async(text,params=[])=>{sql.push([text.split(' ').slice(0,2).join(' '),params]);return {rows:[]};}};
 const rows=Array.from({length:501},(_,i)=>({day:'2026-12-02',siteId:'today',path:'/p'+i+'/',segment:'',metrics:{screenPageViews:i}}));
 const ok=await m.recordedRun(client,config,'ga4',{windowStart:'2026-11-30',windowEnd:'2026-12-02'},async()=>({source:'ga4',windowStart:'2026-11-30',windowEnd:'2026-12-02',rows,truncated:false,quota:{requests:3}}));
 assert.deepEqual(ok,{state:'succeeded',rows:501});
 assert.deepEqual(sql.map(s=>s[0]),['INSERT INTO','BEGIN','SELECT pg_advisory_xact_lock(hashtextextended(\'rssd-site-metrics:\'||$1,0))','DELETE FROM','INSERT INTO','INSERT INTO','COMMIT','UPDATE rssd_site_metrics_runs'].map(s=>s.split(' ').slice(0,2).join(' ')));
 sql.length=0;
 const failed=await m.recordedRun(client,config,'clarity',{windowStart:'2026-12-02',windowEnd:'2026-12-02'},async()=>{const e=Error('Clarity export failed (HTTP 429)');e.requests=1;throw e;});
 assert.equal(failed.state,'failed');const update=sql.at(-1);assert.equal(update[1][2],'failed');assert.equal(update[1][6],'Clarity export failed (HTTP 429)');
 assert(!JSON.stringify(sql).includes('clarity-secret-token'));
});

test('reads are owner-only, organization-scoped and summarize sites and pages',async t=>{
 const f=await fixture(t),reader=new m.RssdSiteMetrics({configFile:f.file,now:()=>NOW});
 const queries=[];
 const store={db:{$queryRawUnsafe:async(sql,org,...rest)=>{
  queries.push(sql);assert.equal(org,'owner-org');assert.match(sql,/"orgId"=\$1/);
  if(sql.includes('FROM rssd_site_metrics_runs t'))return [{source:'ga4',lastState:'succeeded',lastRunAt:new Date(NOW-3600000),lastSuccessAt:new Date(NOW-3600000),lastWindowEnd:'2026-12-02',truncated:false}];
  if(sql.includes("path='*' AND segment=''"))return [
   {siteId:'today',day:'2026-12-02',metrics:{screenPageViews:70,sessions:20,activeUsers:14,userEngagementDuration:700}},
   {siteId:'today',day:'2026-11-20',metrics:{screenPageViews:35,sessions:10,activeUsers:7,userEngagementDuration:70}},
   {siteId:'unknown',day:'2026-12-01',metrics:{screenPageViews:4}}];
  if(sql.includes('GROUP BY path ORDER BY views'))return [{path:'/news/a/',views:50,users:10,engagement:400}];
  if(sql.includes("segment LIKE 'channel=%'"))return [{channel:'Organic Search',sessions:12,users:9,views:30}];
  if(sql.includes("source='clarity'"))return [{path:'/news/a/',scrollDepth:61.6}];
  if(sql.includes('FROM rssd_publications p'))return [{workId:'w1',locale:'zh',url:'https://today.example.com/news/a',title:'标题'}];
  throw Error('unexpected query');
 }}};
 await assert.rejects(reader.overview(store,{admin:false,orgId:'owner-org'}),{status:403});assert.equal(queries.length,0);
 assert.deepEqual(await reader.overview(store,{admin:true,orgId:'other-org'}),{configured:false,sites:[]});
 await assert.rejects(reader.overview(store,{admin:true,orgId:'owner-org'},{days:'5'}),{status:400});
 const overview=await reader.overview(store,{admin:true,orgId:'owner-org'},{days:'7'});
 assert.deepEqual(overview.range,{days:7,start:'2026-11-26',end:'2026-12-02',previousStart:'2026-11-19',previousEnd:'2026-11-25'});
 const today=overview.sites.find(s=>s.siteId==='today');
 assert.deepEqual(today.current,{views:70,sessions:20,usersPerDay:2,engagementPerUser:50});assert.equal(today.previous.views,35);
 assert.equal(today.trend.length,7);assert.equal(today.trend.at(-1).views,70);assert.equal(overview.unknownViews,4);
 assert.equal(overview.freshness.ga4.state,'healthy');assert.equal(overview.freshness.clarity.state,'waiting');
 const site=await reader.site(store,{admin:true,orgId:'owner-org'},'today',{days:'28'});
 assert.deepEqual(site.pages[0],{path:'/news/a/',url:'https://today.example.com/news/a/',views:50,users:10,engagementPerUser:40,scrollDepth:62,work:{workId:'w1',locale:'zh',title:'标题'}});
 assert.equal(site.channels[0].channel,'Organic Search');
 await assert.rejects(reader.site(store,{admin:true,orgId:'owner-org'},'nope'),{status:404});
});

test('health reports not_configured without queries and stale archives after the limit',async t=>{
 const f=await fixture(t);
 assert.deepEqual(await m.siteMetricsHealth({db:{$queryRawUnsafe:async()=>{throw Error('no query expected');}}},{admin:true,orgId:'owner-org'},{configFile:''}),{ga4:{state:'not_configured'},clarity:{state:'not_configured'}});
 const store={db:{$queryRawUnsafe:async()=>[{source:'clarity',lastState:'succeeded',lastRunAt:new Date(NOW-40*3600000),lastSuccessAt:new Date(NOW-40*3600000),truncated:false}]}};
 const value=await m.siteMetricsHealth(store,{admin:true,orgId:'owner-org'},{configFile:f.file,now:NOW});
 assert.equal(value.clarity.state,'stale');assert.equal(value.ga4.state,'waiting');
});
