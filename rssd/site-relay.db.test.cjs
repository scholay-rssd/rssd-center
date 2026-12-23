'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const {open,setup,beside,ahead,refused,newSite,device,bytes,messageId,SECRET,MINUTE,HOUR,DAY}=require('./site-clients.test.fixture.cjs');
const {SiteServices}=require('./site-services.cjs'),{SiteRelay,settings}=require('./site-relay.cjs');
let base;
before(async()=>{base=await open();});
after(async()=>{if(base)await base.close();});
const start=options=>setup(base.db,base.store,options);
const rows=(sql,...values)=>base.db.$queryRawUnsafe(sql,...values);
const iso=value=>new Date(value).toISOString();
// An account with two devices on a site, a member unless told otherwise.
async function pair(f,site,{member=true}={}){
 const user=await site.browser(),mac=await user.signIn(),phone=await user.signIn(),a=device({platform:'macos'}),b=device({platform:'ios'});
 await mac.register(a.record(1));await phone.register(b.record(1));if(member)await user.member();
 return {user,mac,phone,a,b};
}

test('an envelope waits for its device, is handed out until acknowledged, and is deleted at once when it is',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone,a,b}=await pair(f,site);
 const first=bytes(300),second=bytes(64*1024),ids=[messageId(),messageId()];
 const sent=await mac.send({to:b.id,id:ids[0],ciphertext:first});
 assert.deepEqual(sent,{id:ids[0],stored:true,expiresAt:iso(f.now()+7*DAY)});
 f.advance(MINUTE);await mac.send({to:b.id,id:ids[1],ciphertext:second});
 // The receiving device was told at once, both times.
 assert.equal(f.seen.filter(id=>id===user.accountId).length,2+2);
 const inbox=await phone.inbox();
 assert.equal(inbox.more,false);
 assert.deepEqual(inbox.envelopes.map(({receipt,...rest})=>rest),[
  {id:ids[0],from:a.id,sentAt:iso(f.now()-MINUTE),expiresAt:iso(f.now()-MINUTE+7*DAY),ciphertext:first},
  {id:ids[1],from:a.id,sentAt:iso(f.now()),expiresAt:iso(f.now()+7*DAY),ciphertext:second}]);
 for(const item of inbox.envelopes)assert.match(item.receipt,/^[1-9][0-9]*$/);
 // Nothing of it is the sender's to fetch, and asking again returns the same.
 assert.deepEqual(await mac.inbox(),{envelopes:[],more:false});assert.deepEqual(await phone.inbox(),inbox);
 // What is stored is the site, the account, the two devices, the number, the size, the times and the bytes.
 const stored=await rows('SELECT * FROM rssd_relay_envelopes WHERE "accountId"=$1 ORDER BY seq',user.accountId);
 assert.deepEqual(Object.keys(stored[0]).sort(),['accountId','ciphertext','createdAt','expires','fromDeviceId','messageId','seq','siteId','size','toDeviceId']);
 assert.deepEqual([stored[0].size,stored[1].size],[300,64*1024]);
 // Acknowledging deletes. A receipt that is another device's, or was acknowledged before, is passed over.
 assert.deepEqual(await mac.ack([inbox.envelopes[0].receipt]),{deleted:0});
 assert.deepEqual(await phone.ack([inbox.envelopes[0].receipt,'999999999999']),{deleted:1});
 assert.deepEqual((await phone.inbox()).envelopes.map(item=>item.id),[ids[1]]);
 assert.deepEqual(await phone.ack(inbox.envelopes.map(item=>item.receipt)),{deleted:1});
 assert.deepEqual(await phone.inbox(),{envelopes:[],more:false});
 assert.deepEqual(await rows('SELECT seq FROM rssd_relay_envelopes WHERE "accountId"=$1',user.accountId),[]);
 // No trail is written for an envelope.
 assert.deepEqual(await rows(`SELECT action FROM rssd_audit WHERE "orgId"=$1 AND action LIKE 'relay%'`,f.owner.orgId),[]);
});

test('what waits is in an unlogged table, so that no dump holds it, and its numbers are not lost with it',async()=>{
 const kind=async name=>(await rows('SELECT relpersistence AS kind FROM pg_class WHERE oid=to_regclass($1)',name))[0]?.kind;
 // The other one holds the copies for security review (site-compliance.cjs). Anything else in an unlogged table would be
 // missing from the backups (rssd/backup.py) without anyone having said so.
 assert.deepEqual(await rows(`SELECT relname AS name FROM pg_class WHERE relkind='r' AND relpersistence='u' AND relname LIKE 'rssd%' AND relnamespace='public'::regnamespace ORDER BY relname`),[{name:'rssd_ai_reviews'},{name:'rssd_relay_envelopes'}]);
 assert.equal(await kind('rssd_relay_receipts'),'p');
});

test('a repeat of a waiting envelope is counted once; after it was acknowledged its number is forgotten',async()=>{
 const f=await start(),site=await f.site({relaySettings:{sendsPerMinute:3}}),{mac,phone,a,b}=await pair(f,site),id=messageId(),body=bytes(40);
 const first=await mac.send({to:b.id,id,ciphertext:body,expiresAt:iso(f.now()+DAY)});
 assert.deepEqual(first,{id,stored:true,expiresAt:iso(f.now()+DAY)});
 // The same number again, whatever else it says: nothing is stored, and the answer is the first one's.
 f.advance(1000);
 for(const again of [{to:b.id,id,ciphertext:body},{to:b.id,id,ciphertext:bytes(900),expiresAt:iso(f.now()+3*DAY)},{to:a.id,id,ciphertext:body}])
  assert.deepEqual(await mac.send(again),{id,stored:false,expiresAt:first.expiresAt});
 assert.deepEqual((await phone.inbox()).envelopes.map(item=>[item.id,item.ciphertext]),[[id,body]]);assert.deepEqual((await mac.inbox()).envelopes,[]);
 // Repeats took nothing from the allowance: two more are stored, the fourth in the minute is refused.
 await mac.send({to:b.id,id:messageId(),ciphertext:body});await mac.send({to:b.id,id:messageId(),ciphertext:body});
 await refused(mac.send({to:b.id,id:messageId(),ciphertext:body}),'relay_rate_limited',429);
 // The number belongs to the sending device: the same one from another device is another envelope.
 f.advance(MINUTE);assert.equal((await phone.send({to:a.id,id,ciphertext:body})).stored,true);
 // Once acknowledged, nothing is kept: a late repeat is stored as a new envelope, which the receiver drops by its number.
 await phone.ack((await phone.inbox()).envelopes.map(item=>item.receipt));
 f.advance(MINUTE);
 assert.equal((await mac.send({to:b.id,id,ciphertext:body})).stored,true);
 // One that waited past its time makes way too.
 const short=messageId();
 await mac.send({to:b.id,id:short,ciphertext:body,expiresAt:iso(f.now()+1000)});f.advance(MINUTE);
 assert.deepEqual(await mac.send({to:b.id,id:short,ciphertext:body}),{id:short,stored:true,expiresAt:iso(f.now()+7*DAY)});
});

test('an envelope goes only to a device the same account has on the same site',async()=>{
 const f=await start(),site=await f.site(),{user,mac,a,b}=await pair(f,site),other=await pair(f,site);
 const sister=await f.site(),there=await (await sister.browser(user.email)).signIn(),c=device();
 await there.register(c.record(1));await f.accounts.setMembership(f.owner,user.accountId,{siteId:sister.siteId,until:null});
 const body={id:messageId(),ciphertext:bytes(16)};
 // Another account's device, the account's own device on another site, a device nobody has.
 for(const to of [other.a.id,c.id,device().id])await refused(mac.send({...body,to}),'relay_recipient_unknown',404);
 await refused(there.send({...body,to:a.id}),'relay_recipient_unknown',404);
 assert.deepEqual(await rows('SELECT seq FROM rssd_relay_envelopes WHERE "accountId" IN ($1,$2)',user.accountId,other.user.accountId),[]);
 // A device may send to itself, and each site keeps its own.
 assert.equal((await mac.send({...body,to:a.id})).stored,true);assert.equal((await there.send({...body,to:c.id})).stored,true);
 assert.deepEqual((await mac.inbox()).envelopes.map(item=>item.from),[a.id]);assert.deepEqual((await there.inbox()).envelopes.map(item=>item.from),[c.id]);
 // Refused sends took nothing from the allowance, and told nobody.
 assert.equal(f.seen.filter(id=>id===other.user.accountId).length,2);
});

test('a device that is just signing in again is still there to be sent to',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone,b}=await pair(f,site),again=await user.signIn(),held=await beside(base.pool);
 try{
  // What `register` does when the device comes back under another sign-in, stopped before it is done.
  await held.query('SELECT id FROM rssd_accounts WHERE id=$1 FOR UPDATE',user.accountId);
  await held.query('UPDATE rssd_account_devices SET "sessionId"=$1 WHERE "accountId"=$2 AND "deviceId"=$3',await again.sessionId(),user.accountId,b.id);
  const sent=mac.send({to:b.id,id:messageId(),ciphertext:bytes(8)});await held.blocked();
  await held.query('UPDATE rssd_account_sessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE id=$1',await phone.sessionId());
  await held.end('COMMIT');
  assert.equal((await sent).stored,true);
 }finally{await held.end();}
 assert.equal((await again.inbox()).envelopes.length,1);
});

test('a device that was removed sends nothing with what it had asked before',async()=>{
 const f=await start(),site=await f.site({relaySettings:{sendsPerMinute:1}}),{user,mac,phone,a,b}=await pair(f,site),ask=client=>refused(client.send({to:a.id,id:messageId(),ciphertext:bytes(8)}),'account_token_invalid',401);
 // The phone's call had passed the look at its token and waits for its turn when the phone is removed.
 const turn=ahead(f.services,'relay:'+site.siteId+':'+user.accountId),late=ask(phone);await turn.waiting();
 assert.deepEqual(await mac.remove(b.id),{removed:true});await turn.end();await late;
 // The same when it is its turn while the sign-in is being ended.
 const pad=await user.signIn(),held=await beside(base.pool);await pad.register(device({platform:'ios'}).record(1));
 try{
  await held.query('SELECT id FROM rssd_accounts WHERE id=$1 FOR UPDATE',user.accountId);
  const asked=ask(pad);await held.blocked();
  await held.query('UPDATE rssd_account_sessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE id=$1',await pad.sessionId());
  await held.end('COMMIT');await asked;
 }finally{await held.end();}
 assert.deepEqual((await mac.inbox()).envelopes,[]);
 // Neither is counted among those the account has sent: the one it may send in this minute is still there for another device.
 const tablet=await user.signIn();await tablet.register(device({platform:'android'}).record(1));
 const sent=await tablet.send({to:a.id,id:messageId(),ciphertext:bytes(8)});assert.deepEqual((await mac.inbox()).envelopes.map(item=>item.id),[sent.id]);
});

test('sending is a member\'s; a device still receives what was stored once the membership is over',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone,a,b}=await pair(f,site,{member:false}),body=()=>({to:b.id,id:messageId(),ciphertext:bytes(16)});
 await refused(mac.send(body()),'relay_membership_required',403);
 // Fetching and acknowledging need no membership.
 assert.deepEqual(await phone.inbox(),{envelopes:[],more:false});
 await user.member(iso(f.now()+DAY));
 const sent=await mac.send(body());assert.equal(sent.stored,true);
 // The membership runs out: no more is sent, and what waits is still fetched and acknowledged until it expires.
 f.advance(DAY+1);await mac.refresh();await phone.refresh();
 await refused(mac.send(body()),'relay_membership_required',403);
 const waiting=(await phone.inbox()).envelopes;assert.deepEqual(waiting.map(item=>item.id),[sent.id]);
 f.advance(6*DAY);await phone.refresh();
 assert.deepEqual(await phone.inbox(),{envelopes:[],more:false});assert.deepEqual(await phone.ack([waiting[0].receipt]),{deleted:1});
 // A membership on another site of the pool is not one here.
 const sister=await f.site();await f.accounts.setMembership(f.owner,user.accountId,{siteId:sister.siteId,until:null});
 await mac.refresh();await refused(mac.send(body()),'relay_membership_required',403);
});

test('a sign-in sends and fetches only once it has registered its device, and only with a client\'s token',async()=>{
 const f=await start(),site=await f.site(),{user,mac,b}=await pair(f,site),bare=await user.signIn(),body={to:b.id,id:messageId(),ciphertext:bytes(16)};
 await refused(bare.send(body),'relay_device_required',409);await refused(bare.inbox(),'relay_device_required',409);await refused(bare.ack(['1']),'relay_device_required',409);
 const call=headers=>f.relay.send(site.siteId,headers,body);
 await refused(call(site.proxy()),'account_token_invalid',401);
 await refused(call({...site.proxy(),authorization:'Bearer rssd_at_'+'x'.repeat(43)}),'account_token_invalid',401);
 // The browser's session is not a client's sign-in, even on the site's own page.
 await refused(f.relay.inbox(site.siteId,user.headers,{}),'account_token_invalid',401);
 await refused(call({authorization:mac.headers().authorization,'x-rssd-client-ip':'203.0.113.7'}),'service_unavailable',403);
 await refused(call({...mac.headers(),'x-rssd-site-token':'rssd_site_wrong'}),'service_unavailable',403);
 // A site that has not switched the relay on has none, whatever its accounts are.
 const plain=await f.site({relay:false}),there=await (await plain.browser()).signIn();
 await refused(there.inbox(),'service_unavailable',403);
 await f.relay.save(f.owner,site.siteId,{enabled:false});await refused(mac.inbox(),'service_unavailable',403);
});

test('what a client sends is checked, and an envelope has a largest size',async()=>{
 const f=await start(),site=await f.site({relaySettings:{maxEnvelopeBytes:2048}}),{mac,phone,b}=await pair(f,site),good=()=>({to:b.id,id:messageId(),ciphertext:bytes(16)});
 for(const body of [null,[],'x',{},{...good(),more:1},{...good(),to:5},{...good(),to:'short'},{...good(),to:b.id.toUpperCase()},{...good(),id:'short'},{...good(),id:'a'.repeat(65)},{...good(),id:'has space in it!!'},{...good(),id:5},
  {...good(),ciphertext:''},{...good(),ciphertext:'AA=='},{...good(),ciphertext:'a+b/'},{...good(),ciphertext:'AAAAA'},{...good(),ciphertext:5},{...good(),ciphertext:undefined},
  {...good(),expiresAt:'tomorrow'},{...good(),expiresAt:f.now()+DAY},{...good(),expiresAt:'2026-12-20'},{...good(),expiresAt:'2026-12-20T00:00:00'},{...good(),expiresAt:iso(f.now())},{...good(),expiresAt:iso(f.now()-DAY)},{...good(),expiresAt:null}])
  await refused(mac.send(body),'relay_invalid_request',400);
 // The size is that of the bytes, not of their text.
 assert.equal((await mac.send({...good(),ciphertext:bytes(2048)})).stored,true);
 await refused(mac.send({...good(),ciphertext:bytes(2049)}),'relay_too_large',413);
 // Times are read with their zone and brought down to the longest an envelope waits.
 assert.equal((await mac.send({...good(),expiresAt:'2026-12-14T13:00:00+08:00'})).expiresAt,'2026-12-14T05:00:00.000Z');
 assert.equal((await mac.send({...good(),expiresAt:'2027-06-01T00:00:00Z'})).expiresAt,iso(f.now()+7*DAY));
 for(const query of [{limit:'0'},{limit:'51'},{limit:'x'},{limit:'1.5'},{limit:''}])await refused(phone.inbox(query),'relay_invalid_request',400);
 for(const receipts of [undefined,[],'1',[1],['01'],['-1'],['1 '],['x'],Array(201).fill('1')])await refused(phone.ack(receipts),'relay_invalid_request',400);
 await refused(f.relay.ack(site.siteId,phone.headers(),{receipts:['1'],more:1}),'relay_invalid_request',400);
 assert.deepEqual(await phone.ack(Array(200).fill('1')),{deleted:0});
});

test('a device\'s inbox holds so many envelopes and so many bytes, and an answer so much of it',async()=>{
 const f=await start(),site=await f.site({relaySettings:{inboxEnvelopes:5,inboxBytes:4096,maxEnvelopeBytes:2048,sendsPerMinute:600}}),{mac,phone,a,b}=await pair(f,site);
 const send=(size,to=b.id)=>mac.send({to,id:messageId(),ciphertext:bytes(size)});
 // By bytes: 2048 + 2048 fill it; one byte more waits for the device to fetch.
 await send(2048);await send(2048);await refused(send(1),'relay_inbox_full',409);
 // Another device's inbox is its own.
 assert.equal((await send(1,a.id)).stored,true);
 const waiting=(await phone.inbox()).envelopes;await phone.ack([waiting[0].receipt]);
 // By number: five wait, the sixth is refused, and a refused send takes nothing from the allowance.
 for(let index=0;index<4;index++)await send(10);
 await refused(send(10),'relay_inbox_full',409);
 assert.equal((await rows('SELECT count(*)::integer AS n FROM rssd_relay_envelopes WHERE "toDeviceId"=$1',b.id))[0].n,5);
 // An envelope past its time no longer takes room.
 await phone.ack((await phone.inbox()).envelopes.map(item=>item.receipt));
 for(let index=0;index<5;index++)await mac.send({to:b.id,id:messageId(),ciphertext:bytes(10),expiresAt:iso(f.now()+HOUR)});
 await refused(send(10),'relay_inbox_full',409);f.advance(HOUR);await mac.refresh();await phone.refresh();
 assert.equal((await send(10)).stored,true);assert.equal((await phone.inbox()).envelopes.length,1);
 // The owner's page counts what waits and what it weighs.
 const shown=(await f.relay.overview(f.owner)).get(site.siteId);
 assert.deepEqual([shown.enabled,shown.workspaceId,shown.waiting,shown.bytes],[true,'research',2,11]);
 assert.deepEqual(shown.settings,{maxEnvelopeBytes:2048,inboxEnvelopes:5,inboxBytes:4096,keepDays:7,sendsPerMinute:600,sendsPerDay:2000});

 // An answer: as many as asked for, oldest first, and `more` while others wait.
 const wide=await f.site({relaySettings:{sendsPerMinute:600,maxEnvelopeBytes:262144,inboxBytes:8388608}}),big=await pair(f,wide);
 for(let index=0;index<25;index++)await big.mac.send({to:big.b.id,id:messageId(),ciphertext:bytes(8)});
 const page=await big.phone.inbox();assert.equal(page.envelopes.length,20);assert.equal(page.more,true);
 assert.deepEqual(page.envelopes.map(item=>BigInt(item.receipt)),[...page.envelopes.map(item=>BigInt(item.receipt))].sort((x,y)=>x<y?-1:1));
 assert.deepEqual([(await big.phone.inbox({limit:'50'})).envelopes.length,(await big.phone.inbox({limit:'50'})).more],[25,false]);
 assert.deepEqual([(await big.phone.inbox({limit:'1'})).envelopes.length,(await big.phone.inbox({limit:'1'})).more],[1,true]);
 await big.phone.ack((await big.phone.inbox({limit:'50'})).envelopes.map(item=>item.receipt));
 // About 1 MiB an answer: the fifth of five 256 KiB envelopes waits for the next call. One envelope always goes.
 for(let index=0;index<5;index++)await big.mac.send({to:big.b.id,id:messageId(),ciphertext:bytes(262144)});
 const heavy=await big.phone.inbox();assert.equal(heavy.envelopes.length,4);assert.equal(heavy.more,true);
 await big.phone.ack(heavy.envelopes.map(item=>item.receipt));
 const rest=await big.phone.inbox();assert.equal(rest.envelopes.length,1);assert.equal(rest.more,false);
});

test('a device that leaves envelopes where they are reads on behind them',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone,b}=await pair(f,site),sent=[];
 const send=async()=>{const id=messageId();await mac.send({to:b.id,id,ciphertext:bytes(8)});sent.push(id);};
 for(let index=0;index<5;index++)await send();
 const names=answer=>answer.envelopes.map(item=>item.id);
 const first=await phone.inbox({limit:'2'});assert.deepEqual(names(first),sent.slice(0,2));assert.equal(first.more,true);
 // It takes none of the first two, and still reaches the rest, page by page.
 const second=await phone.inbox({limit:'2',after:first.envelopes[1].receipt});assert.deepEqual(names(second),sent.slice(2,4));assert.equal(second.more,true);
 const third=await phone.inbox({limit:'2',after:second.envelopes[1].receipt});assert.deepEqual(names(third),sent.slice(4));assert.equal(third.more,false);
 assert.deepEqual(await phone.inbox({after:third.envelopes[0].receipt}),{envelopes:[],more:false});
 // What it took is acknowledged and gone; what it left is there at the next round, which starts without `after`.
 await phone.ack([...second.envelopes,...third.envelopes].map(item=>item.receipt));assert.deepEqual(names(await phone.inbox()),sent.slice(0,2));
 // A receipt stays a place to read on from after it was acknowledged, and what arrives later is behind every earlier one.
 await send();assert.deepEqual(names(await phone.inbox({after:third.envelopes[0].receipt})),sent.slice(5));
 // One that names no envelope of this device is a number like any other: it opens nothing.
 const other=await pair(f,site);assert.deepEqual(await other.phone.inbox({after:'1'}),{envelopes:[],more:false});
 assert.deepEqual(names(await phone.inbox({after:'999999999999999999'})),[]);
 for(const after of ['','0','-1','01','1.5','1e3','x','1'.repeat(19),['1','2']])await refused(phone.inbox({after}),'relay_invalid_request',400);
});

test('two devices send to one at the same moment: reading on behind a receipt passes neither',async()=>{
 const f=await start(),site=await f.site({relaySettings:{sendsPerMinute:600}}),{user,mac,phone,b}=await pair(f,site);
 const tablet=await user.signIn();await tablet.register(device({platform:'ios'}).record(1));
 // The two come to different processes of the Center, as while one takes over from another: only the database keeps them apart.
 const other=new SiteServices(base.store,{secret:SECRET,now:f.now}),elsewhere=store=>new SiteRelay(store,other,{accounts:f.accounts,devices:f.devices});
 // The mac's envelope has its receipt and is not to be seen yet: its transaction is held open after the INSERT.
 let written,finish;const inserted=new Promise(resolve=>{written=resolve;}),held=new Promise(resolve=>{finish=resolve;});
 const slow=elsewhere({db:base.db,transaction:fn=>base.store.transaction(async db=>{const done=await fn(db);written();await held;return done;})});
 const ids=[messageId(),messageId()],early=slow.send(site.siteId,mac.headers(),{to:b.id,id:ids[0],ciphertext:bytes(8)});await inserted;
 // The tablet's, begun after it, waits for it. If it did not, the phone would be given a higher receipt first,
 // read on behind that one and never meet the mac's.
 let there=false;const late=tablet.send({to:b.id,id:ids[1],ciphertext:bytes(8)}).then(answer=>{there=true;return answer;});
 await new Promise(resolve=>setTimeout(resolve,300));
 try{assert.equal(there,false);assert.deepEqual(await phone.inbox(),{envelopes:[],more:false});}finally{finish();}
 assert.equal((await early).body.stored,true);assert.equal((await late).stored,true);
 const first=await phone.inbox({limit:'1'}),second=await phone.inbox({after:first.envelopes[0].receipt});
 assert.deepEqual([...first.envelopes,...second.envelopes].map(item=>item.id),ids);

 // The same without a hand on it: each sends thirty at once while the phone reads on behind what it was given.
 const relays=[[elsewhere(base.store),mac],[f.relay,tablet]],sent=[],seen=[];let after=second.envelopes[0].receipt,sending=true,asked=0;
 const reading=(async()=>{
  for(;;){
   // The last look begins after the last envelope was stored.
   const last=!sending;if(++asked%100===0)f.advance(MINUTE);
   const page=await phone.inbox({limit:'50',after});
   for(const item of page.envelopes){seen.push(item.id);after=item.receipt;}
   if(last&&!page.more)return;
  }
 })();
 await Promise.all(relays.flatMap(([relay,from])=>Array.from({length:30},async()=>{const id=messageId();assert.equal((await relay.send(site.siteId,from.headers(),{to:b.id,id,ciphertext:bytes(8)})).body.stored,true);sent.push(id);})));
 sending=false;await reading;
 assert.equal(sent.length,60);assert.deepEqual([...seen].sort(),[...sent].sort());
});

test('every call to send counts for its sign-in, so one that is always refused has to wait too',async()=>{
 const f=await start(),site=await f.site({relaySettings:{sendsPerMinute:2}}),{user,mac,phone,a,b}=await pair(f,site,{member:false});
 const send=(from,body)=>from.send({to:b.id,id:messageId(),ciphertext:bytes(8),...body}),times=async(n,call)=>{for(let index=0;index<n;index++)await call();};
 // Not a member; a device that is not there; a body that is not well formed: 119 calls that store nothing.
 await times(40,()=>refused(send(mac),'relay_membership_required',403));await user.member();
 const nobody=device().id;await times(40,()=>refused(send(mac,{to:nobody}),'relay_recipient_unknown',404));
 await times(39,()=>refused(send(mac,{ciphertext:''}),'relay_invalid_request',400));
 // The 120th is good and is stored. The next has to wait, whatever it is.
 assert.equal((await send(mac)).stored,true);
 await refused(send(mac),'relay_rate_limited',429);await refused(send(mac,{ciphertext:''}),'relay_rate_limited',429);
 // That count is the sign-in's own. The account may store two a minute and has stored one, so its phone stores the other.
 assert.equal((await send(phone,{to:a.id})).stored,true);await refused(send(phone,{to:a.id}),'relay_rate_limited',429);
 f.advance(MINUTE);assert.equal((await send(mac)).stored,true);
});

test('sends are counted for the account, by the minute and by the site\'s day; fetches for the device',async()=>{
 const f=await start(),site=await f.site({relaySettings:{sendsPerMinute:4,sendsPerDay:6}}),{mac,phone,a,b}=await pair(f,site);
 const send=(from,to)=>from.send({to,id:messageId(),ciphertext:bytes(8)});
 // The minute is the account's, whichever device sends.
 await send(mac,b.id);await send(mac,b.id);await send(phone,a.id);await send(phone,a.id);
 await refused(send(mac,b.id),'relay_rate_limited',429);await refused(send(phone,a.id),'relay_rate_limited',429);
 f.advance(MINUTE);await send(mac,b.id);await send(mac,b.id);
 // Six in the day; the seventh waits for the site's next day (Asia/Shanghai: 16:00 UTC).
 f.advance(MINUTE);await refused(send(mac,b.id),'relay_rate_limited',429);
 f.advance(12*HOUR);await mac.refresh();await phone.refresh();
 assert.equal((await send(mac,b.id)).stored,true);
 // Another account has its own.
 const other=await pair(f,site);for(let index=0;index<4;index++)await send(other.mac,other.b.id);
 // A device asks for its inbox 120 times a minute.
 for(let index=0;index<119;index++)await phone.inbox({limit:'1'});
 assert.equal((await phone.inbox({limit:'1'})).envelopes.length,1);await refused(phone.inbox(),'relay_rate_limited',429);
 assert.equal((await mac.inbox()).envelopes.length,2);
 for(let index=0;index<120;index++)await phone.ack(['1']);
 await refused(phone.ack(['1']),'relay_rate_limited',429);
});

test('the timer deletes what nobody fetched in time, and what was left without a device',async()=>{
 const f=await start(),site=await f.site({relaySettings:{keepDays:2}}),{user,mac,phone,a,b}=await pair(f,site);
 const kept=await mac.send({to:b.id,id:messageId(),ciphertext:bytes(8)});
 assert.equal(kept.expiresAt,iso(f.now()+2*DAY));
 await mac.send({to:b.id,id:messageId(),ciphertext:bytes(8),expiresAt:iso(f.now()+HOUR)});
 const count=async()=>(await rows('SELECT count(*)::integer AS n FROM rssd_relay_envelopes WHERE "accountId"=$1',user.accountId))[0].n;
 await f.relay.sweep();assert.equal(await count(),2);
 f.advance(HOUR);await f.relay.sweep();assert.equal(await count(),1);
 f.advance(2*DAY);await f.relay.sweep();assert.equal(await count(),0);
 // An envelope whose device is gone without it, as after a crash between the two deletions, goes at the next pass.
 await mac.refresh();const orphan=await mac.send({to:b.id,id:messageId(),ciphertext:bytes(8)});assert.equal(orphan.stored,true);
 await base.db.$executeRawUnsafe('DELETE FROM rssd_account_devices WHERE "accountId"=$1 AND "deviceId"=$2',user.accountId,b.id);
 assert.equal(await count(),1);await f.relay.sweep();assert.equal(await count(),0);
});

test('the owner switches the relay on for a site that has accounts, and its settings are checked',async()=>{
 const f=await start(),site=await f.site({relay:false});
 const saved=await f.relay.save(f.owner,site.siteId,{workspaceId:'research',enabled:true,settings:{keepDays:3}});
 assert.deepEqual(saved,{siteId:site.siteId,service:'relay',workspaceId:'research',enabled:true,settings:{maxEnvelopeBytes:98304,inboxEnvelopes:200,inboxBytes:8388608,keepDays:3,sendsPerMinute:60,sendsPerDay:2000}});
 // A setting left out stays as it was; the switch too.
 assert.deepEqual((await f.relay.save(f.owner,site.siteId,{settings:{sendsPerDay:10}})).settings,{...saved.settings,sendsPerDay:10});
 assert.equal((await f.relay.save(f.owner,site.siteId,{})).enabled,true);
 for(const bad of [{keepDays:0},{keepDays:8},{keepDays:1.5},{keepDays:'3'},{maxEnvelopeBytes:1023},{maxEnvelopeBytes:262145},{inboxEnvelopes:0},{sendsPerMinute:0},{sendsPerDay:100001},{unknown:1},{maxEnvelopeBytes:4096,inboxBytes:2048}])
  await refused(f.relay.save(f.owner,site.siteId,{settings:bad}),'invalid_request',400);
 assert.throws(()=>settings([]),{code:'invalid_request'});
 // Envelopes pass between the devices of an account: a site without the account service cannot have the relay on.
 const bare=newSite();await f.services.saveAccess(f.owner,bare,{home:'https://bare.example',timezone:'UTC'});
 await refused(f.relay.save(f.owner,bare,{workspaceId:'research',enabled:true}),'site_account_required',409);
 assert.equal((await f.relay.save(f.owner,bare,{workspaceId:'research',enabled:false})).enabled,false);
 await f.accounts.save(f.owner,site.siteId,{enabled:false});await refused(f.relay.save(f.owner,site.siteId,{enabled:true}),'site_account_required',409);
 // Only the owner, and only of the organization the site belongs to.
 await assert.rejects(f.relay.save({...f.owner,admin:false},site.siteId,{enabled:false}));await assert.rejects(f.relay.overview({...f.owner,admin:false}));
 const stranger=await start();assert.equal((await stranger.relay.overview(stranger.owner)).has(site.siteId),false);
 await refused(stranger.relay.save(stranger.owner,site.siteId,{workspaceId:'research',enabled:true}),'site_account_required',409);
 await refused(stranger.relay.save(stranger.owner,site.siteId,{workspaceId:'research',enabled:false}),'site_access_required',409);
});

test('a membership entitles to the relay and to sync only where the site has them',async()=>{
 const f=await start(),both=await f.site(),none=await f.site({relay:false,storage:false}),onlyRelay=await f.site({storage:false});
 const user=await both.browser(),entitled=async site=>{
  const client=await (await site.browser(user.email)).signIn();await f.accounts.setMembership(f.owner,user.accountId,{siteId:site.siteId,until:null});
  await client.refresh();return [client.tokens.account.membership.entitlements,(await f.accounts.me(site.siteId,client.headers())).body.account.membership.entitlements];
 };
 assert.deepEqual(await entitled(both),[['ai','relay','sync'],['ai','relay','sync']]);
 assert.deepEqual(await entitled(none),[['ai'],['ai']]);
 assert.deepEqual(await entitled(onlyRelay),[['ai','relay'],['ai','relay']]);
 // Switched off, a service is no longer among them.
 await f.storage.save(f.owner,both.siteId,{enabled:false});
 const again=await (await both.browser(user.email)).signIn();assert.deepEqual(again.tokens.account.membership.entitlements,['ai','relay']);
});
