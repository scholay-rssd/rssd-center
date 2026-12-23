const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{pathToFileURL}=require('node:url');
const {labelsPlan,slotAfter,dueAfter,collectDue,runPasses,planBudget}=require('./labels-schedule.cjs');
const {RssdLabels}=require('./labels.cjs');
const at=value=>Date.parse(value),WINDOW=4*3600000;
const PLATFORMS=['bilibili','douyin','kuaishou','xiaohongshu','weibo','toutiao','zhihu'];

// A real ledger and the vendored collector; only the provider is a fixture, so
// the reservations, windows and budget are the ones the Center runs with.
async function ledger(t){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rssd-labels-plan-'));
 const store=await import('./legacy-labels/labels-store.mjs'),{LABEL_ENDPOINTS}=await import('./legacy-labels/labels-provider.mjs'),{createLabelsCollector}=await import('./legacy-labels/labels-collector.mjs');
 const database=path.join(directory,'labels.sqlite'),db=store.openLabelsStore(database);
 t.after(async()=>{db.close();await fs.rm(directory,{recursive:true,force:true});});
 const state={clock:0},now=()=>state.clock;
 const provider={asked:[],quoted:[],failing:new Set(),noQuote:new Set(),onCollect:null,
  async validateEndpoint(endpoint){provider.quoted.push(endpoint.platformId);if(provider.noQuote.has(endpoint.platformId))throw Error('fixture price change');},
  async collect(endpoint){
   provider.asked.push(endpoint.platformId);provider.onCollect?.(endpoint);
   if(provider.failing.has(endpoint.platformId))throw Error('fixture failure');
   return {period:null,rows:[{term:'fixture '+endpoint.platformId,kind:'热搜词',rank:1,metric:null,url:null}]};
  }};
 const collector=createLabelsCollector({db,provider,clock:now});
 const pass=(plan,options={})=>collectDue({db,store,collector,endpoints:LABEL_ENDPOINTS,plan,now,...options});
 const due=()=>Object.fromEntries(db.prepare('SELECT id,next_due FROM label_platforms').all().map(row=>[row.id,row.next_due==null?null:new Date(row.next_due).toISOString()]));
 return {directory,database,db,store,collector,endpoints:LABEL_ENDPOINTS,provider,state,pass,due};
}
async function board(directory,database,settings,now){
 const configFile=path.join(directory,'labels.json');
 await fs.writeFile(configFile,JSON.stringify({orgId:'fixture-org',database,collectionEnabled:false,...settings}),{mode:0o600});
 const service=new RssdLabels({configFile,now});
 try{return await service.feed({orgId:'fixture-org',admin:true});}finally{service.close();}
}

test('a plan reads Beijing times of day, one per ledger window, and a monthly limit within the ledger',()=>{
 assert.deepEqual(labelsPlan({collectAt:['15:00','09:00'],monthLimitMicros:1500000}),{times:['09:00','15:00'],offsets:[3600000,25200000],limitMicros:1500000});
 // Without settings the Center keeps the ledger's own rhythm and ceiling.
 assert.deepEqual(labelsPlan({}),{times:['00:00','04:00','08:00','12:00','16:00','20:00'],offsets:[0,4,8,12,16,20].map(hour=>hour*3600000),limitMicros:5000000});
 for(const collectAt of [[],'09:00',['9:00'],['24:00'],['09:60'],[900],['09:00','11:00'],['09:00','09:00'],Array(7).fill('09:00'),null])assert.throws(()=>labelsPlan({collectAt}),/collectAt/);
 for(const monthLimitMicros of [0,-1,1.5,'1500000',5000001,null])assert.throws(()=>labelsPlan({monthLimitMicros}),/monthLimitMicros/);
});

test('a request covers the planned time in its own window, and the next is the first planned time after that window',()=>{
 const plan=labelsPlan({collectAt:['09:00','15:00']});
 assert.equal(slotAfter(at('2026-12-07T00:00:50Z'),plan),at('2026-12-07T01:00:00Z'));
 assert.equal(slotAfter(at('2026-12-07T01:00:00Z'),plan),at('2026-12-07T07:00:00Z'));
 assert.equal(slotAfter(at('2026-12-31T23:30:00Z'),plan),at('2027-01-01T01:00:00Z'));
 // Asked at 08:00 Beijing: that covers 09:00 in the same window, so 15:00 is next.
 assert.equal(dueAfter(at('2026-12-07T00:00:50Z'),plan),at('2026-12-07T07:00:00Z'));
 assert.equal(dueAfter(at('2026-12-07T01:00:20Z'),plan),at('2026-12-07T07:00:00Z'));
 // A catch-up at 12:30 Beijing covers 15:00 in its window; 09:00 the next day is next.
 assert.equal(dueAfter(at('2026-12-07T04:30:00Z'),plan),at('2026-12-08T01:00:00Z'));
 assert.equal(dueAfter(at('2026-12-07T07:00:20Z'),plan),at('2026-12-08T01:00:00Z'));
 assert.equal(dueAfter(at('2026-12-07T08:00:50Z'),plan),at('2026-12-08T01:00:00Z'));
 // Checked against a walk minute by minute: always a planned time, never inside
 // the used window, the first such time, and the ledger's own rule for the default plan.
 const minuteOfDay=moment=>Math.floor((moment+8*3600000)%86400000/60000);
 for(const collectAt of [['09:00','15:00'],['09:00','13:00','17:00','21:00','01:00','05:00'],['07:59'],['00:00','23:59'],undefined]){
  const plan=labelsPlan({collectAt}),planned=new Set(plan.times.map(time=>Number(time.slice(0,2))*60+Number(time.slice(3))));
  for(let attempt=at('2026-12-30T00:00:00Z');attempt<at('2027-01-02T00:00:00Z');attempt+=7*60000+13000){
   const end=(Math.floor(attempt/WINDOW)+1)*WINDOW;let walk=end;while(!planned.has(minuteOfDay(walk)))walk+=60000;
   assert.equal(dueAfter(attempt,plan),walk);
   if(!collectAt)assert.equal(walk,end);
  }
 }
});

test('switching from every four hours to 09:00 and 15:00 asks only at those times, and a catch-up once',async t=>{
 const {state,pass,provider,due}=await ledger(t);provider.failing.add('kuaishou');
 const every=labelsPlan({}),twice=labelsPlan({collectAt:['09:00','15:00']});
 const step=async(time,plan)=>{state.clock=at(time);const before=provider.asked.length;await pass(plan);return provider.asked.length-before;};
 // The original rhythm: every platform at the start of a window, due again at its end.
 assert.equal(await step('2026-12-07T00:00:50Z',every),7);
 assert.equal(await step('2026-12-07T00:01:50Z',every),0);
 // Switched over mid-morning: the 08:00 request covered 09:00, so 15:00 is next.
 assert.equal(await step('2026-12-07T02:21:00Z',twice),0);
 assert.deepEqual(new Set(Object.values(due())),new Set(['2026-12-07T07:00:00.000Z']));
 assert.equal(await step('2026-12-07T04:00:30Z',twice),0);
 assert.equal(await step('2026-12-07T07:00:30Z',twice),7);
 // From then on 09:00 and 15:00 only; an unconfirmed request waits for the next time too.
 for(const time of ['2026-12-07T08:00:30Z','2026-12-07T12:00:30Z','2026-12-08T00:59:00Z'])assert.equal(await step(time,twice),0);
 assert.equal(await step('2026-12-08T01:00:30Z',twice),7);
 assert.equal(await step('2026-12-08T01:05:00Z',twice),0);
 assert.equal(await step('2026-12-08T07:00:30Z',twice),7);
 assert.deepEqual(new Set(Object.values(due())),new Set(['2026-12-09T01:00:00.000Z']));
 // Stopped over 09:00 and back at 11:00: asked once at once, and 15:00 still comes.
 assert.equal(await step('2026-12-09T03:00:00Z',twice),7);
 assert.equal(await step('2026-12-09T07:00:30Z',twice),7);
 // Stopped for two days and back at 13:00: asked once, which covers 15:00 in the same window.
 assert.equal(await step('2026-12-11T05:00:00Z',twice),7);
 assert.equal(await step('2026-12-11T07:00:30Z',twice),0);
 assert.deepEqual(new Set(Object.values(due())),new Set(['2026-12-12T01:00:00.000Z']));
});

test('a handoff after the old 16:00 cycle moves the ledger\'s 20:00 on to 09:00 the next day',async t=>{
 const {state,pass,due}=await ledger(t);
 state.clock=at('2026-12-07T08:00:50Z');assert.equal((await pass(labelsPlan({}))).length,7);
 state.clock=at('2026-12-07T12:00:30Z');assert.deepEqual(await pass(labelsPlan({collectAt:['09:00','15:00']})),[]);
 assert.deepEqual(new Set(Object.values(due())),new Set(['2026-12-08T01:00:00.000Z']));
});

test('the monthly limit counts reservations and holds a platform back, without a request, until a planned time',async t=>{
 const {directory,database,state,pass,provider,due}=await ledger(t);provider.failing.add('kuaishou');provider.failing.add('xiaohongshu');
 const settings={collectAt:['09:00','15:00'],monthLimitMicros:39500},plan=labelsPlan(settings);
 for(const time of ['2026-12-07T01:00:30Z','2026-12-07T07:00:30Z']){state.clock=at(time);assert.equal((await pass(plan)).length,7);}
 // 33,000 of 39,500 used, 22,000 of it only reserved by unconfirmed requests: 6,500 left.
 state.clock=at('2026-12-08T01:00:30Z');provider.asked.length=0;provider.quoted.length=0;
 assert.deepEqual((await pass(plan)).filter(result=>result.status==='budget_exhausted').map(result=>result.platformId),['xiaohongshu']);
 assert(!provider.quoted.includes('xiaohongshu'));
 // zhihu's 1,000 fits the last 1,000 exactly and is still asked.
 assert.deepEqual(provider.asked,['bilibili','douyin','kuaishou','weibo','toutiao','zhihu']);
 // The held platform is looked at again at the next planned time, not every minute.
 assert.equal(due().xiaohongshu,'2026-12-08T07:00:00.000Z');
 state.clock=at('2026-12-08T01:01:30Z');assert.deepEqual(await pass(plan),[]);
 const feed=await board(directory,database,settings,()=>state.clock);
 assert.deepEqual(feed.budget,{month:'2026-12',currency:'USD',limitMicros:39500,spentMicros:16500,reservedMicros:23000,remainingMicros:0,blocked:true});
 const platforms=Object.fromEntries(feed.platforms.map(platform=>[platform.id,platform]));
 assert.equal(platforms.xiaohongshu.status,'budget_exhausted');assert.equal(platforms.xiaohongshu.nextDueAt,'2026-12-08T07:00:00.000Z');
 assert.equal(platforms.bilibili.nextDueAt,'2026-12-08T07:00:00.000Z');
 assert.equal(feed.collection.message,'每天 09:00、15:00（北京时间）采集');
 // At 15:00 nothing fits: every platform is held, each reported once, none asked.
 state.clock=at('2026-12-08T07:00:30Z');provider.asked.length=0;
 assert.deepEqual((await pass(plan)).map(result=>result.status),Array(6).fill('budget_exhausted'));assert.deepEqual(provider.asked,[]);
 // A raised limit waits for the next planned time, and so does the new month at midnight.
 state.clock=at('2026-12-08T12:00:00Z');assert.deepEqual(await pass(labelsPlan({...settings,monthLimitMicros:100000})),[]);
 state.clock=at('2026-12-31T07:00:30Z');assert.deepEqual(await pass(plan),[]);
 state.clock=at('2026-12-31T16:00:30Z');assert.deepEqual(await pass(plan),[]);assert.deepEqual(provider.asked,[]);
 state.clock=at('2027-01-01T01:00:30Z');assert.equal((await pass(plan)).length,7);assert.deepEqual([...provider.asked].sort(),[...PLATFORMS].sort());
});

test('a held platform follows an edited plan to its next planned time',async t=>{
 const {state,pass,provider,due}=await ledger(t);
 // After the 09:00 cycle the 20,000 limit leaves room at 15:00 only for the cheapest platforms.
 const tight=labelsPlan({collectAt:['09:00','15:00'],monthLimitMicros:20000});
 state.clock=at('2026-12-07T01:00:30Z');assert.equal((await pass(tight)).length,7);
 state.clock=at('2026-12-07T07:00:30Z');
 assert.deepEqual((await pass(tight)).filter(result=>result.status==='budget_exhausted').map(result=>result.platformId),['xiaohongshu','weibo','toutiao','zhihu']);
 assert.equal(due().zhihu,'2026-12-08T01:00:00.000Z');
 // At 16:00 the owner adds 21:00 and raises the limit: the held platforms come at 21:00 with the rest.
 const wider=labelsPlan({collectAt:['09:00','15:00','21:00'],monthLimitMicros:1500000});
 state.clock=at('2026-12-07T08:00:00Z');assert.deepEqual(await pass(wider),[]);
 assert.deepEqual(new Set(Object.values(due())),new Set(['2026-12-07T13:00:00.000Z']));
 state.clock=at('2026-12-07T13:00:30Z');provider.asked.length=0;
 assert.equal((await pass(wider)).length,7);assert.deepEqual([...provider.asked].sort(),[...PLATFORMS].sort());
});

test('the board never shows less than nothing left',()=>{
 const live={month:'2026-12',currency:'USD',limitMicros:5000000,spentMicros:27500,reservedMicros:55000,remainingMicros:4917500,blocked:false};
 assert.deepEqual(planBudget(live,labelsPlan({monthLimitMicros:50000})),{...live,limitMicros:50000,remainingMicros:0,blocked:true});
 assert.equal(planBudget(live,labelsPlan({})),live);
});

test('a failed price check reserves nothing and is tried again fifteen minutes later, not every minute, also after an earlier request',async t=>{
 const {state,pass,provider,due}=await ledger(t);provider.noQuote.add('zhihu');
 const plan=labelsPlan({collectAt:['09:00','15:00']}),retry=new Map();
 state.clock=at('2026-12-07T01:00:30Z');
 assert.equal((await pass(plan,{retry})).find(result=>result.platformId==='zhihu').status,'price_unavailable');assert.equal(provider.asked.length,6);
 // The board's next update is the retry, not a time already past.
 assert.equal(due().zhihu,'2026-12-07T01:15:30.000Z');
 for(const time of ['2026-12-07T01:01:30Z','2026-12-07T01:15:00Z']){state.clock=at(time);assert.deepEqual(await pass(plan,{retry}),[]);}
 assert.equal(provider.quoted.filter(id=>id==='zhihu').length,1);
 provider.noQuote.clear();state.clock=at('2026-12-07T01:16:00Z');
 assert.deepEqual(await pass(plan,{retry}),[{platformId:'zhihu',status:'success'}]);
 assert.equal(due().zhihu,'2026-12-07T07:00:00.000Z');
 // At 15:00 it fails again: the retry comes next, not the planned time just past.
 provider.noQuote.add('zhihu');state.clock=at('2026-12-07T07:00:30Z');
 assert.equal((await pass(plan,{retry})).length,7);assert.equal(due().zhihu,'2026-12-07T07:15:30.000Z');
 state.clock=at('2026-12-07T07:01:30Z');assert.deepEqual(await pass(plan,{retry}),[]);
 assert.equal(provider.quoted.filter(id=>id==='zhihu').length,3);
});

test('stopping waits for the platform being asked and leaves the rest due',async t=>{
 const {state,pass,provider}=await ledger(t),plan=labelsPlan({collectAt:['09:00','15:00']}),stop=new AbortController();
 provider.onCollect=()=>stop.abort();state.clock=at('2026-12-07T01:00:30Z');
 assert.deepEqual(await pass(plan,{signal:stop.signal}),[{platformId:'bilibili',status:'success'}]);
 provider.onCollect=null;
 assert.equal((await pass(plan)).length,6);assert.equal(provider.asked.filter(id=>id==='bilibili').length,1);
});

test('the loop remembers a failed price check across passes, logs a pass that did something, and ends when collection is off',{timeout:10000},async t=>{
 const {db,store,collector,endpoints,provider,state,pass}=await ledger(t);
 // Every platform was asked at 15:00 the day before, so only the loop's memory holds zhihu's retry.
 state.clock=at('2026-12-06T07:00:30Z');assert.equal((await pass(labelsPlan({collectAt:['09:00','15:00']}))).length,7);
 provider.asked.length=0;provider.quoted.length=0;provider.noQuote.add('zhihu');
 const config={orgId:'fixture-org',database:'fixture',collectionEnabled:true,collectAt:['09:00','15:00']},lines=[];let reads=0;
 const loop=settings=>runPasses({db,store,collector,endpoints,config,signal:new AbortController().signal,tickMs:1,log:line=>lines.push(line),now:()=>state.clock,
  readConfig:async()=>{state.clock=at('2026-12-07T01:00:30Z')+reads*60000;return ++reads===4?{...config,collectionEnabled:false}:{...config,...settings};}});
 await loop({});
 // Three passes, a minute apart: zhihu's price was checked once, the others asked once.
 assert.equal(reads,4);assert.equal(provider.quoted.filter(id=>id==='zhihu').length,1);assert.equal(provider.asked.length,6);
 assert.deepEqual(lines,['Labels collection: 7 platforms due, 6 updated, 0 unconfirmed, 1 failed the price check, 0 held by the monthly limit']);
 // A plan it cannot follow ends the loop with an error before anyone is asked.
 reads=0;provider.asked.length=0;
 await assert.rejects(loop({collectAt:['09:00','10:00']}),/collectAt/);assert.deepEqual(provider.asked,[]);
});

test('a plan the worker cannot follow stops the board as well',async t=>{
 const {directory,database}=await ledger(t);
 for(const settings of [{collectAt:['09:00','10:00']},{monthLimitMicros:6000000}])await assert.rejects(board(directory,database,settings),/collectAt|monthLimitMicros/);
});

test('the worker process follows its configuration, contacts the provider only for a due platform, and stops at once',{timeout:30000},async t=>{
 const {directory,database,db}=await ledger(t);
 // Every platform but zhihu was asked a minute ago; zhihu never was, so it alone is due.
 const recent=Date.now()-60000,plan=labelsPlan({collectAt:['09:00','15:00']});
 for(const id of PLATFORMS.filter(id=>id!=='zhihu'))db.prepare("UPDATE label_platforms SET last_attempt=?,next_due=?,status='ready' WHERE id=?").run(recent,(Math.floor(recent/WINDOW)+1)*WINDOW,id);
 const tokenFile=path.join(directory,'token'),configFile=path.join(directory,'labels.json'),guard=path.join(directory,'no-network.mjs');
 await fs.writeFile(tokenFile,'fixture-token',{mode:0o600});
 await fs.writeFile(configFile,JSON.stringify({orgId:'fixture-org',database,collectionEnabled:true,tokenFile,collectAt:['09:00','15:00'],monthLimitMicros:1500000}),{mode:0o600});
 await fs.writeFile(guard,"globalThis.fetch=async()=>{process.stdout.write('network attempted\\n');throw Error('fixture: no network');};");
 const child=spawn(process.execPath,['--no-warnings','--import',pathToFileURL(guard).href,path.join(__dirname,'labels-worker.cjs')],{env:{...process.env,RSSD_LABELS_CONFIG:configFile},stdio:['ignore','pipe','pipe']});
 t.after(()=>child.kill('SIGKILL'));
 let output='';child.stdout.on('data',chunk=>{output+=chunk;});child.stderr.on('data',chunk=>{output+=chunk;});
 const exited=new Promise(resolve=>child.on('exit',code=>resolve(code)));
 for(const started=Date.now();!output.includes('Labels collection:');await new Promise(resolve=>setTimeout(resolve,50)))if(Date.now()-started>20000)assert.fail('The worker reported no pass: '+output);
 assert.match(output,/Labels collection: 1 platform due, 0 updated, 0 unconfirmed, 1 failed the price check, 0 held by the monthly limit/);
 assert.equal(output.split('network attempted').length-1,1);
 const stopping=Date.now();child.kill('SIGTERM');assert.equal(await exited,0);assert(Date.now()-stopping<5000);
 const rows=Object.fromEntries(db.prepare('SELECT id,status,next_due FROM label_platforms').all().map(row=>[row.id,row]));
 for(const id of PLATFORMS.filter(id=>id!=='zhihu'))assert.equal(rows[id].next_due,dueAfter(recent,plan));
 assert.equal(rows.zhihu.status,'error');
 assert.equal(db.prepare('SELECT count(*) AS n FROM label_requests').get().n,0);
 assert.equal(JSON.parse(db.prepare("SELECT value FROM label_meta WHERE key='worker'").get().value).message,'每天 09:00、15:00（北京时间）采集');
});

test('a pass that throws is noted in the ledger and tried again after a minute, then longer, without asking the provider more often',async t=>{
 const {db,store,collector,endpoints,provider,state}=await ledger(t);
 const config={orgId:'fixture-org',database:'fixture',collectionEnabled:true},waits=[],stop=new AbortController();
 state.clock=at('2026-12-07T00:00:30Z');let passes=0;
 // The ledger is away for the first two passes, then answers.
 const flaky={...store,recoverLabelRequests:(...args)=>{if(++passes<=2)throw Object.assign(Error('unable to open database file /config/rssd/labels.sqlite'),{code:'ERR_SQLITE_ERROR'});return store.recoverLabelRequests(...args);}};
 await runPasses({db,store:flaky,collector,endpoints,config,readConfig:async()=>config,signal:stop.signal,now:()=>state.clock,log:()=>{},
  sleep:async ms=>{waits.push(ms);if(waits.length===2){const note=JSON.parse(db.prepare("SELECT value FROM label_meta WHERE key='worker'").get().value);assert.equal(note.message,'采集出错（ERR_SQLITE_ERROR），稍后重试');assert(!JSON.stringify(note).includes('/config'));}
   if(waits.length>=4)stop.abort();}});
 assert.deepEqual(waits,[60000,120000,60000,60000]);assert.equal(passes,4);
 // Every platform was asked once, by the first pass that got through; the next pass found none due.
 assert.equal(provider.asked.length,endpoints.length);
 assert.match(JSON.parse(db.prepare("SELECT value FROM label_meta WHERE key='worker'").get().value).message,/^每天 /);
});
