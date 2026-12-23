'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const {open,setup,beside,prompt,refused,device,drain,bytes,messageId,PASSWORD,MINUTE,HOUR,DAY}=require('./site-clients.test.fixture.cjs');
const {SiteDevices}=require('./site-devices.cjs'),{SiteRelay}=require('./site-relay.cjs'),{SiteStorage}=require('./site-storage.cjs'),{SiteEvents}=require('./site-events.cjs');
let base;
before(async()=>{base=await open();});
after(async()=>{if(base)await base.close();});
const start=options=>setup(base.db,base.store,options);
const rows=(sql,...values)=>base.db.$queryRawUnsafe(sql,...values);
const put=(collection,id,from)=>({collection,id,base:from,ciphertext:bytes(16)});
// An account that is a member, with two devices on a site.
async function pair(f,site){
 const user=await site.browser(),mac=await user.signIn(),phone=await user.signIn(),a=device({platform:'macos'}),b=device({platform:'ios'});
 await mac.register(a.record(1));await phone.register(b.record(1));await user.member();
 return {user,mac,phone,a,b};
}
// A client's stream, with what it was told at the connection read away.
const listening=async client=>{const {stream}=await client.listen();drain(stream);return stream;};
// What a stream was sent once every look that a change started has finished.
const heard=async(f,stream)=>{await f.settled();return drain(stream);};

test('a stream opens with where things stand',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone,b}=await pair(f,site);
 const opened=await phone.listen();
 assert.deepEqual([opened.status,opened.contentType],[200,'text/event-stream; charset=utf-8']);
 assert.deepEqual(drain(opened.stream),[['ready',{relay:{waiting:false},storage:{epoch:1,cursor:'0'},heartbeat:25}]]);
 // Things move while the client is away: at the next connection it is told so, and fetches what it lacks.
 f.events.close();
 await mac.send({to:b.id,id:messageId(),ciphertext:bytes(8)});await mac.write([put('settings','main',0),put('settings','more',0)]);
 assert.deepEqual(drain((await phone.listen()).stream),[['ready',{relay:{waiting:true},storage:{epoch:1,cursor:'2'},heartbeat:25}]]);
 // Nothing waits for the device that sent it.
 assert.deepEqual(drain((await mac.listen()).stream),[['ready',{relay:{waiting:false},storage:{epoch:1,cursor:'2'},heartbeat:25}]]);
 // A sign-in with no device has no inbox.
 const bare=await user.signIn();
 assert.deepEqual(drain((await bare.listen()).stream),[['ready',{relay:null,storage:{epoch:1,cursor:'2'},heartbeat:25}]]);
 // An envelope that is past its time does not wait any more.
 f.advance(8*DAY);await phone.refresh();
 assert.deepEqual(drain((await phone.listen()).stream)[0][1].relay,{waiting:false});
 // A site without the relay and without storage says so, and the heartbeat is the Center's own.
 const slow=await start({heartbeatMs:40000}),plain=await slow.site({relay:false,storage:false}),there=await (await plain.browser()).signIn();
 await there.register(device().record(1));
 assert.deepEqual(drain((await there.listen()).stream),[['ready',{relay:null,storage:null,heartbeat:40}]]);
});

test('an envelope, a change in storage and a change among the devices are announced, each without its content',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone,a,b}=await pair(f,site),other=await pair(f,site);
 const sister=await f.site(),there=await (await sister.browser(user.email)).signIn();await there.register(device().record(1));
 const onMac=await listening(mac),onPhone=await listening(phone),onOther=await listening(other.phone),onSister=await listening(there);
 const said=[];const told=async stream=>{await f.settled();said.push(Buffer.concat(stream.queue).toString('utf8'));return drain(stream);};
 // An envelope: its device is told, and nobody else.
 const body=bytes(64),id=messageId();
 await mac.send({to:b.id,id,ciphertext:body});
 assert.deepEqual(await told(onPhone),[['relay',{waiting:true}]]);assert.deepEqual(await told(onMac),[]);
 // A repeat stores nothing and says nothing. Another envelope is another notice, fetched or not.
 await mac.send({to:b.id,id,ciphertext:body});assert.deepEqual(await told(onPhone),[]);
 await mac.send({to:b.id,id:messageId(),ciphertext:body});assert.deepEqual(await told(onPhone),[['relay',{waiting:true}]]);
 await phone.ack((await phone.inbox()).envelopes.map(item=>item.receipt));assert.deepEqual(await told(onPhone),[]);
 await mac.send({to:b.id,id:messageId(),ciphertext:body});assert.deepEqual(await told(onPhone),[['relay',{waiting:true}]]);
 // A write: every device of the account hears where its storage stands now, the writer too.
 await mac.write([put('settings','main',0),put('phrases','p-1',0)]);
 assert.deepEqual(await told(onPhone),[['storage',{epoch:1,cursor:'2'}]]);assert.deepEqual(await told(onMac),[['storage',{epoch:1,cursor:'2'}]]);
 // A call in which nothing was accepted says nothing.
 await phone.write([put('settings','main',0)]);assert.deepEqual(await told(onMac),[]);
 // Emptying it is told as the new epoch.
 await phone.reset(1);
 assert.deepEqual(await told(onMac),[['storage',{epoch:2,cursor:'3'}]]);assert.deepEqual(await told(onPhone),[['storage',{epoch:2,cursor:'3'}]]);
 // A device is registered, replaces its record, is removed: the others hear that the list changed.
 const pad=await user.signIn(),c=device({platform:'android',name:'平板'});await told(onMac);await told(onPhone);
 await pad.register(c.record(1));
 assert.deepEqual(await told(onMac),[['devices',{}]]);assert.deepEqual(await told(onPhone),[['devices',{}]]);
 f.advance(MINUTE);await mac.register(a.record(2,{name:'书房的新电脑'}));
 assert.deepEqual(await told(onPhone),[['devices',{}]]);assert.deepEqual(await told(onMac),[['devices',{}]]);
 // The same record again changes nothing and says nothing.
 await mac.register(a.record(2,{name:'书房的新电脑'}));assert.deepEqual(await told(onPhone),[]);
 f.advance(MINUTE);assert.deepEqual(await mac.remove(c.id),{removed:true});
 assert.deepEqual(await told(onPhone),[['devices',{}]]);assert.deepEqual(await told(onMac),[['devices',{}]]);
 // None of it reached another account, or this account on another site.
 assert.deepEqual(await told(onOther),[]);assert.deepEqual(await told(onSister),[]);
 // And nothing that was said names a device, a message or an object, or carries a byte of them.
 const all=said.join('');
 for(const secret of [body,id,a.id,b.id,c.id,'settings','p-1','平板',user.accountId])assert.equal(all.includes(secret),false);
});

test('a stream ends with its sign-in, however that ends, and not with its access token',async()=>{
 const f=await start(),site=await f.site();
 // Removed from another device: the removed one is told so and its stream closed. The other hears that the list changed.
 let s=await pair(f,site),onMac=await listening(s.mac),onPhone=await listening(s.phone);
 await s.mac.remove(s.b.id);
 assert.deepEqual(await heard(f,onPhone),[['end',{reason:'device_removed'}]]);assert.equal(onPhone.open,false);
 assert.deepEqual(await heard(f,onMac),[['devices',{}]]);assert.equal(onMac.open,true);
 // The client signs out.
 await s.mac.signOut();
 assert.deepEqual(await heard(f,onMac),[['end',{reason:'signed_out'}]]);assert.equal(f.events.streams.size,0);
 // A device that removes itself hears the same as one removed by another. Its removal reaches a stream also when the
 // notice of it was lost, at the next heartbeat.
 s=await pair(f,site);onMac=await listening(s.mac);onPhone=await listening(s.phone);
 await s.phone.remove(s.b.id);assert.deepEqual(await heard(f,onPhone),[['end',{reason:'device_removed'}]]);await heard(f,onMac);
 await new SiteDevices(base.store,f.services,f.accounts).remove(site.siteId,s.mac.headers(),{deviceId:s.a.id});
 assert.deepEqual(await heard(f,onMac),[]);await f.events.tick();assert.deepEqual(drain(onMac),[['end',{reason:'device_removed'}]]);
 // The same device signs in again and registers: the earlier sign-in is taken over, which is not a removal.
 s=await pair(f,site);onMac=await listening(s.mac);
 await (await s.user.signIn()).register(s.a.record(2));assert.deepEqual(await heard(f,onMac),[['end',{reason:'signed_out'}]]);
 // The password is changed: every sign-in of the account ends.
 s=await pair(f,site);onMac=await listening(s.mac);onPhone=await listening(s.phone);
 await f.accounts.changePassword(site.siteId,s.user.headers,s.user.cookies,{current:PASSWORD,password:'another long password'});
 assert.deepEqual(await heard(f,onMac),[['end',{reason:'signed_out'}]]);assert.deepEqual(await heard(f,onPhone),[['end',{reason:'signed_out'}]]);
 // The owner disables the account.
 s=await pair(f,site);onMac=await listening(s.mac);
 await f.accounts.setStatus(f.owner,s.user.accountId,{status:'disabled'});
 assert.deepEqual(await heard(f,onMac),[['end',{reason:'signed_out'}]]);
 // The account is deleted.
 s=await pair(f,site);onMac=await listening(s.mac);onPhone=await listening(s.phone);
 await f.accounts.deleteAccount(site.siteId,s.mac.headers(),{},{password:PASSWORD});
 assert.deepEqual(await heard(f,onPhone),[['end',{reason:'signed_out'}]]);assert.deepEqual(await heard(f,onMac),[['end',{reason:'signed_out'}]]);
 assert.equal(f.events.streams.size,0);

 // An access token lasts an hour and the stream outlives it, refreshed or not.
 s=await pair(f,site);onMac=await listening(s.mac);onPhone=await listening(s.phone);
 f.advance(HOUR+MINUTE);await f.events.tick();
 assert.deepEqual(drain(onMac),[['ping',{}]]);assert.deepEqual(drain(onPhone),[['ping',{}]]);
 await refused(s.mac.devices(),'account_token_invalid',401);await s.mac.refresh();await f.events.tick();
 assert.deepEqual(drain(onMac),[['ping',{}]]);
 // A sign-in that runs out, ninety days after its last refresh, ends at the next heartbeat: nothing else would say so.
 f.advance(89*DAY);await f.events.tick();
 assert.deepEqual(drain(onMac),[['ping',{}]]);assert.deepEqual(drain(onPhone).at(-1),['ping',{}]);
 // The phone never refreshed: its ninety days are over an hour before the computer's. The computer hears that the list changed.
 f.advance(DAY-30*MINUTE);await f.events.tick();
 assert.deepEqual(drain(onPhone),[['end',{reason:'signed_out'}]]);assert.deepEqual(drain(onMac),[['devices',{}],['ping',{}]]);
 f.advance(HOUR);await f.events.tick();
 assert.deepEqual(drain(onMac),[['end',{reason:'signed_out'}]]);assert.equal(f.events.streams.size,0);
 // The site switches its accounts off: the sign-in is as it was, and the stream ends for another reason.
 s=await pair(f,site);onMac=await listening(s.mac);
 await f.accounts.save(f.owner,site.siteId,{enabled:false});await f.events.tick();
 assert.deepEqual(drain(onMac),[['end',{reason:'unavailable'}]]);assert.equal(f.events.streams.size,0);
 await refused(s.mac.listen(),'service_unavailable',403);
 await f.accounts.save(f.owner,site.siteId,{enabled:true});assert.deepEqual(drain((await s.mac.listen()).stream).map(([event])=>event),['ready']);
});

test('the heartbeat says that the connection is alive, and makes up for a notice that was lost',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone,b}=await pair(f,site),onMac=await listening(mac),onPhone=await listening(phone);
 await f.events.tick();
 assert.deepEqual(drain(onMac),[['ping',{}]]);assert.deepEqual(drain(onPhone),[['ping',{}]]);
 // Another process of the Center took the envelope and the write: nothing here was told.
 const elsewhere={relay:new SiteRelay(base.store,f.services,{accounts:f.accounts,devices:f.devices}),storage:new SiteStorage(base.store,f.services,{accounts:f.accounts})};
 await elsewhere.relay.send(site.siteId,mac.headers(),{to:b.id,id:messageId(),ciphertext:bytes(8)});
 await elsewhere.storage.write(site.siteId,mac.headers(),{epoch:1,writes:[put('settings','main',0)]});
 assert.deepEqual(await heard(f,onPhone),[]);
 await f.events.tick();
 assert.deepEqual(drain(onPhone),[['relay',{waiting:true}],['storage',{epoch:1,cursor:'1'}],['ping',{}]]);
 assert.deepEqual(drain(onMac),[['storage',{epoch:1,cursor:'1'}],['ping',{}]]);
 // Told once: the next heartbeat has nothing to add.
 await f.events.tick();assert.deepEqual(drain(onPhone),[['ping',{}]]);
 // A sign-in that holds its stream is in use: its last seen follows the heartbeat, to within five minutes.
 const seenAt=async client=>new Date((await rows('SELECT "lastSeenAt" FROM rssd_account_sessions WHERE id=$1',await client.sessionId()))[0].lastSeenAt).getTime();
 const idle=await user.signIn(),was=await seenAt(idle),before=await seenAt(mac);
 f.advance(4*MINUTE);await f.events.tick();assert.equal(await seenAt(mac),before);
 f.advance(2*MINUTE);await f.events.tick();
 assert.equal(await seenAt(mac),f.now());assert.equal(await seenAt(phone),f.now());assert.equal(await seenAt(idle),was);
 // With nobody listening the heartbeat asks nothing.
 drain(onMac);f.events.close();assert.equal(f.events.streams.size,0);await f.events.tick();
 assert.deepEqual(drain(onMac),[]);assert.equal(onMac.open,false);
});

test('a heartbeat waits for nobody, and the next one waits for it',async()=>{
 const f=await start(),site=await f.site(),{mac,phone}=await pair(f,site),onMac=await listening(mac);await listening(phone);
 const seenAt=async client=>new Date((await rows('SELECT "lastSeenAt" FROM rssd_account_sessions WHERE id=$1',await client.sessionId()))[0].lastSeenAt).getTime();
 // Somebody holds one of the sign-ins, as a password change does with all of them. Its last seen is left for next time.
 f.advance(6*MINUTE);const was=await seenAt(mac),held=await beside(base.pool);
 try{
  await held.query('SELECT id FROM rssd_account_sessions WHERE id=$1 FOR UPDATE',await mac.sessionId());
  const beat=f.events.tick();assert.equal(await prompt(beat),true);assert.deepEqual(drain(onMac),[['ping',{}]]);
 }finally{await held.end();}
 assert.deepEqual([await seenAt(mac),await seenAt(phone)],[was,f.now()]);
 await f.events.tick();assert.equal(await seenAt(mac),f.now());
 // Where the database is slower than the interval, one heartbeat is under way at a time.
 const events=new SiteEvents(base.store,f.services,f.accounts,{heartbeatMs:10});let running=0,most=0,beats=0;
 await events.open(site.siteId,mac.headers());
 events.tick=async()=>{beats++;most=Math.max(most,++running);await new Promise(resolve=>setTimeout(resolve,35));running--;if(beats===2)throw Error('the database is away');};
 try{for(let tries=0;beats<4&&tries<300;tries++)await new Promise(resolve=>setTimeout(resolve,10));}finally{events.close();}
 assert.equal(most,1);assert(beats>=4);
});

test('one stream for a sign-in, and so many on the whole Center',async()=>{
 const f=await start({maxStreams:2}),site=await f.site(),{user,mac,phone}=await pair(f,site),third=await user.signIn();
 const first=(await mac.listen()).stream;drain(first);
 // The same sign-in connects again: the earlier stream is told, and closed.
 const second=(await mac.listen()).stream;
 assert.deepEqual(drain(first),[['end',{reason:'replaced'}]]);assert.equal(first.open,false);
 assert.deepEqual(drain(second).map(([event])=>event),['ready']);assert.equal(f.events.streams.size,1);
 // The Center is at its limit: a sign-in that has no stream waits, one that has one may still replace it.
 const onPhone=(await phone.listen()).stream;
 await refused(third.listen(),'account_events_busy',503);
 assert.equal((await mac.listen()).stream.open,true);assert.equal(f.events.streams.size,2);
 // The client goes away: its place is free.
 const leaving=new AbortController(),held=(await phone.listen({signal:leaving.signal})).stream;
 assert.deepEqual(drain(onPhone).at(-1),['end',{reason:'replaced'}]);
 leaving.abort();assert.equal(held.open,false);assert.equal(f.events.streams.size,1);
 assert.equal((await third.listen()).stream.open,true);
 // One that had left before it was answered takes no place.
 f.events.close();
 const left=(await phone.listen({signal:AbortSignal.abort()})).stream;assert.equal(left.open,false);assert.equal(f.events.streams.size,0);
 // A sign-in connects twenty times a minute.
 const wide=await start(),there=await wide.site(),client=await (await there.browser()).signIn();
 for(let index=0;index<20;index++)await client.listen();
 await refused(client.listen(),'account_rate_limited',429);
 wide.advance(MINUTE);assert.equal((await client.listen()).stream.open,true);
});

test('only a client\'s sign-in opens a stream',async()=>{
 const f=await start(),site=await f.site(),{user,mac}=await pair(f,site);
 const call=headers=>f.events.open(site.siteId,headers);
 await refused(call(site.proxy()),'account_token_invalid',401);
 await refused(call({...site.proxy(),authorization:'Bearer rssd_at_'+'x'.repeat(43)}),'account_token_invalid',401);
 await refused(call({...site.proxy(),authorization:'Bearer '+mac.tokens.refreshToken}),'account_token_invalid',401);
 // The browser's session is not a client's sign-in.
 await refused(call(user.headers),'account_token_invalid',401);
 await refused(call({authorization:mac.headers().authorization,'x-rssd-client-ip':'203.0.113.7'}),'service_unavailable',403);
 await refused(call({...mac.headers(),'x-rssd-site-token':'rssd_site_wrong'}),'service_unavailable',403);
 // A token is good on its own site only.
 const sister=await f.site();await refused(f.events.open(sister.siteId,{...sister.proxy(),authorization:mac.headers().authorization}),'account_token_invalid',401);
 assert.equal(f.events.streams.size,0);
 // A sign-in that has ended opens none.
 await mac.signOut();await refused(mac.listen(),'account_token_invalid',401);
});

test('what is written out is one event after another; a client that reads nothing is let go',async()=>{
 const f=await start(),site=await f.site(),{mac,phone,b}=await pair(f,site);
 const {stream}=await phone.listen(),written=[];
 const reading=(async()=>{for await(const chunk of stream)written.push(chunk.toString('utf8'));})();
 await mac.send({to:b.id,id:messageId(),ciphertext:bytes(8)});await f.settled();await f.events.tick();
 // The backend stops: the stream closes, and what was written before stays written.
 f.events.close();await reading;
 assert.deepEqual(written,['event: ready\ndata: {"relay":{"waiting":false},"storage":{"epoch":1,"cursor":"0"},"heartbeat":25}\n\n','event: relay\ndata: {"waiting":true}\n\n','event: ping\ndata: {}\n\n']);
 // Two hundred events wait unread: the stream is closed, and the client connects again when it is back.
 const stuck=(await phone.listen()).stream;let cut=0;stuck.cut=()=>{cut++;};
 for(let index=0;index<199;index++)stuck.push('ping',{});
 assert.equal(stuck.open,true);assert.equal(f.events.streams.size,1);assert.equal(cut,0);
 // One more, and whoever writes it out is asked to close the connection.
 await f.events.tick();
 assert.equal(stuck.open,false);assert.equal(cut,1);await f.events.tick();assert.equal(f.events.streams.size,0);assert.equal(cut,1);
});
