'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict');
const {open,setup,beside,prompt,refused,device,bytes,messageId,PASSWORD,MINUTE,HOUR,DAY}=require('./site-clients.test.fixture.cjs');
let base;
before(async()=>{base=await open();});
after(async()=>{if(base)await base.close();});
const start=options=>setup(base.db,base.store,options);
const rows=(sql,...values)=>base.db.$queryRawUnsafe(sql,...values);
const ids=list=>list.map(item=>item.deviceId);
const trail=async(f,action)=>(await rows('SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action=$2 ORDER BY "createdAt",id',f.owner.orgId,action));

test('a client registers the device its sign-in runs on, and the account\'s other devices on the site see it',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),phone=await user.signIn();
 const a=device({platform:'macos',name:'书房的电脑'}),b=device({platform:'ios',name:'我的 iPhone',inboxRelay:'wss://relay.example/v1'});
 const registered=await mac.register(a.record(1));
 assert.deepEqual(registered,{deviceId:a.id,signedRecord:a.record(1),platform:'macos',name:'书房的电脑',registeredAt:new Date(f.now()).toISOString(),lastSeenAt:new Date(f.now()).toISOString(),current:true});
 await phone.register(b.record(3));
 // Each sees its own first, and the record of the other as it was registered.
 assert.deepEqual((await mac.devices()).map(item=>[item.deviceId,item.current,item.signedRecord]),[[a.id,true,a.record(1)],[b.id,false,b.record(3)]]);
 assert.deepEqual((await phone.devices()).map(item=>[item.deviceId,item.current,item.platform,item.name]),[[b.id,true,'ios','我的 iPhone'],[a.id,false,'macos','书房的电脑']]);
 // A sign-in that has registered nothing still sees the others, none of them its own.
 const third=await user.signIn();assert.deepEqual((await third.devices()).map(item=>item.current),[false,false]);
 // Another account sees none of it, and neither does the same account on a second site of the pool.
 assert.deepEqual(await (await (await site.browser()).signIn()).devices(),[]);
 const sister=await f.site(),there=await (await sister.browser(user.email)).signIn();
 assert.equal(there.accountId,user.accountId);assert.deepEqual(await there.devices(),[]);
 // The same device may be registered there too, by a sign-in of that site.
 assert.equal((await there.register(a.record(1))).current,true);assert.deepEqual(ids(await mac.devices()),[a.id,b.id]);
 // The trail says which device and where, and holds nothing of the record itself.
 const logged=await trail(f,'account.device-register');
 assert.deepEqual(logged.map(row=>row.payload),[{accountId:user.accountId,poolId:'readers',siteId:site.siteId,clientId:'ime',deviceId:a.id,platform:'macos'},
  {accountId:user.accountId,poolId:'readers',siteId:site.siteId,clientId:'ime',deviceId:b.id,platform:'ios'},{accountId:user.accountId,poolId:'readers',siteId:sister.siteId,clientId:'ime',deviceId:a.id,platform:'macos'}]);
 assert(logged.every(row=>row.actor==='account:'+user.accountId));
 // Everyone with a stream open was told each time.
 assert.deepEqual(f.seen.filter(id=>id===user.accountId).length,3);
});

test('only a client\'s own token registers, lists or removes, and what it sends is checked',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),a=device();
 const call=(headers,body)=>f.devices.register(site.siteId,headers,body);
 await refused(call(site.proxy(),{signedRecord:a.record(1)}),'account_token_invalid',401);
 await refused(call({...site.proxy(),authorization:'Bearer rssd_at_'+'x'.repeat(43)},{signedRecord:a.record(1)}),'account_token_invalid',401);
 // The browser's session cookie is not a client's sign-in.
 await refused(f.devices.list(site.siteId,{...user.headers},user.cookies),'account_token_invalid',401);
 await refused(call({authorization:mac.headers().authorization,'x-rssd-client-ip':'203.0.113.7'},{signedRecord:a.record(1)}),'service_unavailable',403);
 for(const body of [null,[],'x',{},{signedRecord:a.record(1),deviceId:a.id}])await refused(call(mac.headers(),body),body&&typeof body==='object'&&!Array.isArray(body)&&!('deviceId' in body)?'account_device_invalid':'account_invalid_request',400);
 for(const bad of ['',a.record(1)+'=',a.record(1).slice(0,-4),a.record(1,{platform:'web'}),a.record(1,{name:''}),a.record(1,{inboxRelay:'http://relay.example'}),5])await refused(call(mac.headers(),{signedRecord:bad}),'account_device_invalid',400);
 for(const body of [null,{},{deviceId:5},{deviceId:'short'},{deviceId:a.id.toUpperCase()},{deviceId:a.id,more:1}])await refused(f.devices.remove(site.siteId,mac.headers(),body),'account_invalid_request',400);
 assert.deepEqual(await mac.devices(),[]);
 // Where the account service is off, so are its devices.
 await f.accounts.save(f.owner,site.siteId,{enabled:false});
 await refused(mac.devices(),'service_unavailable',403);
});

test('a record replaces the one before it only with a higher number',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),a=device({name:'旧名字'});
 const first=await mac.register(a.record(5));
 // The same record again is a call repeated: nothing changes and nobody is told.
 const told=f.seen.length;f.advance(30*MINUTE);
 assert.deepEqual(await mac.register(a.record(5)),{...first,lastSeenAt:new Date(f.now()).toISOString()});assert.equal(f.seen.length,told);
 // The same number over other content, and any lower number, are refused with the number the Center holds.
 const stale=error=>assert.deepEqual(error.detail,{seq:'5'});
 await refused(mac.register(a.record(5,{name:'新名字'})),'account_device_stale',409,stale);
 await refused(mac.register(a.record(4,{name:'新名字'})),'account_device_stale',409,stale);
 await refused(mac.register(a.record(0)),'account_device_stale',409,stale);
 assert.equal((await mac.devices())[0].name,'旧名字');
 // A higher number replaces it. The device is the same one: registered when it first was.
 const next=await mac.register(a.record(6,{name:'新名字',platform:'linux'}));
 assert.deepEqual([next.name,next.platform,next.signedRecord,next.registeredAt,next.current],['新名字','linux',a.record(6,{name:'新名字',platform:'linux'}),first.registeredAt,true]);
 assert.deepEqual((await rows('SELECT seq::text AS seq,name FROM rssd_account_devices WHERE "siteId"=$1 AND "deviceId"=$2',site.siteId,a.id))[0],{seq:'6',name:'新名字'});
 // The largest number a record can carry is kept whole.
 const top=((1n<<63n)-1n).toString();
 await mac.register(a.record(top));await refused(mac.register(a.record(6)),'account_device_stale',409,error=>assert.deepEqual(error.detail,{seq:top}));
 // A sign-in is one device: another key is another device, which signs in for itself.
 await refused(mac.register(device().record(1)),'account_device_bound',409);
 assert.equal((await trail(f,'account.device-register')).length,1);
});

test('a device that signs in again takes its place with a newer record, and the earlier sign-in ends',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),before=await user.signIn(),sender=await user.signIn(),a=device(),b=device();
 await before.register(a.record(5));await sender.register(b.record(1));await user.member();
 const sent=await sender.send({to:a.id,id:messageId(),ciphertext:bytes(100)});assert.equal(sent.stored,true);
 // The device lost its tokens and signed in afresh. A copy of the record it had registered does not let anyone in:
 // only the key can sign a higher number.
 const again=await user.signIn();
 await refused(again.register(a.record(5)),'account_device_stale',409,error=>assert.deepEqual(error.detail,{seq:'5'}));
 await refused(again.register(a.record(4)),'account_device_stale',409);
 assert.deepEqual(ids(await before.devices()),[a.id,b.id]);
 const taken=await again.register(a.record(6));
 assert.equal(taken.current,true);assert.equal(taken.deviceId,a.id);
 // The earlier sign-in is over, for its access token and for its refresh token.
 await refused(before.devices(),'account_token_invalid',401);await refused(before.refresh(),'account_grant_invalid',400);
 assert.deepEqual((await again.devices()).map(item=>[item.deviceId,item.current]),[[a.id,true],[b.id,false]]);
 // What waited for the device still waits for it.
 assert.deepEqual((await again.inbox()).envelopes.map(item=>item.id),[sent.id]);
 assert.deepEqual((await trail(f,'account.device-register')).map(row=>row.payload.takenOver||false),[false,false,true]);
 // A device of one account is nothing to another: the same key registers there as a device of its own.
 const stranger=await (await site.browser()).signIn();
 assert.equal((await stranger.register(a.record(1))).current,true);
 assert.deepEqual(ids(await again.devices()),[a.id,b.id]);assert.deepEqual(ids(await stranger.devices()),[a.id]);
});

test('removing a device ends its sign-in and deletes what waited for it',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),phone=await user.signIn(),pad=await user.signIn();
 const a=device(),b=device({platform:'ios'}),c=device({platform:'android'});
 await mac.register(a.record(1));await phone.register(b.record(1));await pad.register(c.record(1));await user.member();
 await mac.send({to:b.id,id:messageId(),ciphertext:bytes(64)});await pad.send({to:b.id,id:messageId(),ciphertext:bytes(64)});
 const kept=await phone.send({to:c.id,id:messageId(),ciphertext:bytes(64)});
 const count=async()=>(await rows('SELECT count(*)::integer AS n FROM rssd_relay_envelopes WHERE "siteId"=$1',site.siteId))[0].n;
 assert.equal(await count(),3);
 // A device of another account is not this account's to remove, and one that is not there is not an error.
 const stranger=await (await site.browser()).signIn(),theirs=device();await stranger.register(theirs.record(1));
 assert.deepEqual(await mac.remove(theirs.id),{removed:false});assert.deepEqual(await stranger.remove(b.id),{removed:false});
 assert.deepEqual(ids(await stranger.devices()),[theirs.id]);assert.equal(await count(),3);
 // The phone is removed from the computer.
 assert.deepEqual(await mac.remove(b.id),{removed:true});
 await refused(phone.devices(),'account_token_invalid',401);await refused(phone.refresh(),'account_grant_invalid');
 assert.deepEqual(ids(await mac.devices()),[a.id,c.id]);
 // What waited for it is gone. What it had sent to a device that is still there stays.
 assert.equal(await count(),1);assert.deepEqual((await pad.inbox()).envelopes.map(item=>item.id),[kept.id]);
 await refused(mac.send({to:b.id,id:messageId(),ciphertext:bytes(8)}),'relay_recipient_unknown',404);
 assert.deepEqual(await mac.remove(b.id),{removed:false});
 // A device removes itself the same way: that is signing out and taking the device off the list at once.
 assert.deepEqual(await pad.remove(c.id),{removed:true});
 await refused(pad.devices(),'account_token_invalid',401);assert.equal(await count(),0);
 assert.deepEqual((await trail(f,'account.device-remove')).map(row=>[row.payload.deviceId,row.payload.platform,row.payload.own]),[[b.id,'ios',false],[c.id,'android',true]]);
});

test('a call that a removal overtakes changes nothing, and one that comes before it is answered',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),phone=await user.signIn(),a=device(),b=device({platform:'ios'});
 await mac.register(a.record(1));await phone.register(b.record(1));
 // The phone asks for the computer to be removed, and is itself removed while its call waits for the account.
 const held=await beside(base.pool);
 try{
  await held.query('SELECT id FROM rssd_accounts WHERE id=$1 FOR UPDATE',user.accountId);
  const asked=refused(phone.remove(a.id),'account_token_invalid',401);await held.blocked();
  await held.query('UPDATE rssd_account_sessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE id=$1',await phone.sessionId());
  await held.end('COMMIT');await asked;
 }finally{await held.end();}
 assert.deepEqual(ids(await mac.devices()),[a.id]);assert.deepEqual(await rows('SELECT "deviceId" FROM rssd_account_removed_devices WHERE "accountId"=$1',user.accountId),[]);
 // A device is removed right after it was registered: the call that registered it answers with what it registered.
 const pad=await user.signIn(),c=device({platform:'android'}),audit=f.accounts.audit;
 f.accounts.audit=async(...args)=>{f.accounts.audit=audit;await mac.remove(c.id);return audit.apply(f.accounts,args);};
 assert.equal((await pad.register(c.record(1))).deviceId,c.id);assert.deepEqual(ids(await mac.devices()),[a.id]);
 // The first call with a new pair of tokens waits for the sign-in's row, and the sign-in ends before the call has it.
 const later=await user.signIn(),ending=await beside(base.pool);await later.refresh();
 try{
  await ending.query('UPDATE rssd_account_sessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE id=$1',await later.sessionId());
  const used=refused(later.devices(),'account_token_invalid',401);await ending.blocked();
  await ending.end('COMMIT');await used;
 }finally{await ending.end();}
});

test('a client that signs out while it registers leaves no device behind',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),b=device({platform:'ios'});
 const left=()=>rows('SELECT "deviceId" FROM rssd_account_devices WHERE "accountId"=$1',user.accountId);
 // The sign-in is just ending: the registration waits for that and is refused.
 const mac=await user.signIn(),ending=await beside(base.pool);
 try{
  await ending.query('UPDATE rssd_account_sessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE id=$1',await mac.sessionId());
  const asked=refused(mac.register(device().record(1)),'account_token_invalid',401);await ending.blocked();
  await ending.end('COMMIT');await asked;
 }finally{await ending.end();}
 assert.deepEqual(await left(),[]);
 // The registration has looked at the sign-in and stops at a device it has to clear away. Signing out waits for it.
 const old=await user.signIn(),phone=await user.signIn(),a=device();await old.register(a.record(1));
 await rows('UPDATE rssd_account_sessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE id=$1',await old.sessionId());
 const held=await beside(base.pool);
 try{
  await held.query('SELECT "deviceId" FROM rssd_account_devices WHERE "accountId"=$1 FOR UPDATE',user.accountId);
  const registered=phone.register(b.record(1));await held.blocked();
  const out=phone.signOut();assert.equal(await prompt(out,200),false);
  await held.end();assert.equal((await registered).deviceId,b.id);await out;
 }finally{await held.end();}
 assert.deepEqual(await left(),[]);await refused(phone.devices(),'account_token_invalid',401);
});

test('deleting an account and a refresh at the same moment wait for each other, and nothing of the sign-in is left',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),phone=await user.signIn();
 // The phone lost an answer, so a pair of its tokens is on offer beside the newest.
 const first=phone.tokens.refreshToken;await phone.refreshWith(first);await phone.refresh();
 const id=await phone.sessionId(),held=await beside(base.pool);
 try{
  // The refresh has the first claim to the sign-in, the deletion the next.
  await held.query('SELECT id FROM rssd_account_sessions WHERE id=$1 FOR UPDATE',id);
  const refreshed=phone.refresh();await held.blocked();
  const deleted=f.accounts.deleteAccount(site.siteId,mac.headers(),{},{password:PASSWORD});assert.equal(await prompt(deleted,500),false);
  await held.end();assert.match((await refreshed).refreshToken,/^rssd_rt_/);assert.equal((await deleted).body.deleted,true);
 }finally{await held.end();}
 assert.deepEqual(await rows('SELECT hash FROM rssd_account_spent_tokens WHERE "sessionId"=$1',id),[]);
 await refused(phone.refresh(),'account_grant_invalid',400);
});

test('what the site services hold of an account goes with its row, though the Center that deletes it does not know their tables',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),phone=await user.signIn(),a=device(),b=device({platform:'ios'}),c=device();
 await user.member();await mac.register(a.record(1));await phone.register(b.record(1));await mac.remove(c.id);
 await mac.send({to:b.id,id:messageId(),ciphertext:bytes(8)});await mac.write([{collection:'settings',id:'main',base:0,ciphertext:bytes(8)}]);
 await f.accounts.agreed(site.siteId,user.accountId,'2',new Date(f.now()).toISOString());
 await f.accounts.improve(site.siteId,mac.headers(),{},{agree:false});
 await rows(`INSERT INTO rssd_ai_reviews ("siteId",at,subject,"accountId","callerKind",model,question,answer) VALUES ($1,CURRENT_TIMESTAMP,'x',$2,'account','fast','','')`,site.siteId,user.accountId);
 // Every table with an account in it that this row is enough for, and one row of each.
 const tables=(await rows(`SELECT c.conrelid::regclass::text AS name FROM pg_constraint c WHERE c.contype='f' AND c.confrelid='rssd_accounts'::regclass AND c.confdeltype='c' ORDER BY 1`)).map(row=>row.name);
 assert.deepEqual(tables,['rssd_account_devices','rssd_account_improve_off','rssd_account_notices','rssd_account_removed_devices','rssd_ai_reviews','rssd_relay_envelopes','rssd_storage_accounts','rssd_storage_objects']);
 const held=async()=>{const out=[];for(const table of tables)out.push((await rows(`SELECT count(*)::integer AS n FROM ${table} WHERE "accountId"=$1`,user.accountId))[0].n);return out;};
 assert.deepEqual(await held(),[2,1,1,1,1,1,1,1]);
 await rows('DELETE FROM rssd_accounts WHERE id=$1',user.accountId);assert.deepEqual(await held(),[0,0,0,0,0,0,0,0]);
});

test('a removed device does not come back under its key, and the sign-in that tried registers with new ones',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),phone=await user.signIn(),a=device(),b=device({platform:'ios'});
 const listed=async(siteId=site.siteId)=>(await rows('SELECT "deviceId" FROM rssd_account_removed_devices WHERE "siteId"=$1 AND "accountId"=$2 ORDER BY "deviceId"',siteId,user.accountId)).map(row=>row.deviceId);
 await mac.register(a.record(1));await phone.register(b.record(1));await mac.remove(b.id);
 // The user signs in on the phone again. Its key is refused whatever it signs; the sign-in is not used up, and takes the phone's next key.
 const again=await user.signIn(),fresh=device({platform:'ios'}),said=f.seen.length;
 for(const seq of [1,2,900])await refused(again.register(b.record(seq)),'account_device_removed',409);
 assert.deepEqual((await again.devices()).map(item=>[item.deviceId,item.current]),[[a.id,false]]);assert.equal(f.seen.length,said);
 assert.equal((await again.register(fresh.record(1))).current,true);assert.deepEqual(ids(await mac.devices()),[a.id,fresh.id]);
 // A sign-in that has a device of its own is told the same about the removed key.
 await refused(mac.register(b.record(5)),'account_device_removed',409);
 // It is one account's list on one site: another account, and this account on another site, take the key.
 const stranger=await (await site.browser()).signIn();assert.equal((await stranger.register(b.record(1))).current,true);
 const sister=await f.site(),there=await (await sister.browser(user.email)).signIn();assert.equal((await there.register(b.record(1))).current,true);
 await there.remove(device().id);assert.equal((await listed(sister.siteId)).length,1);
 // Only `devices/remove` puts a device there. One that signed out comes back, and so does one whose password was changed or whose time ran out.
 const c=device(),out=await user.signIn();await out.register(c.record(1));await out.signOut();
 const back=await user.signIn();assert.equal((await back.register(c.record(1))).current,true);
 await user.password(PASSWORD,PASSWORD+'!');
 assert.deepEqual(await listed(),[b.id]);
 // A device that is not here just now, because its sign-in had ended, is remembered all the same.
 const next=await user.signIn(),d=device();f.advance(1);
 assert.deepEqual(await next.remove(c.id),{removed:false});await refused(next.register(c.record(9)),'account_device_removed',409);
 await next.register(d.record(1));
 // Two hundred are kept, the newest. The first ones may register again.
 const many=[];
 for(let index=0;index<199;index++){if(index%30===0){f.advance(HOUR+1);await next.refresh();}f.advance(1);const gone=device().id;many.push(gone);await next.remove(gone);}
 assert.equal((await listed()).length,200);assert.deepEqual(await listed(),[c.id,...many].sort());
 const last=await user.signIn();assert.equal((await last.register(b.record(1))).current,true);
 // The list goes with the account, on every site of the pool.
 await f.accounts.deleteAccount(site.siteId,last.headers(),{},{password:PASSWORD+'!'});
 assert.deepEqual([await listed(),await listed(sister.siteId)],[[],[]]);
});

test('a removed device can tell that it was removed, for as long as its token would have lasted',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),phone=await user.signIn(),lost=await user.signIn(),a=device(),b=device({platform:'ios'}),c=device();
 await mac.register(a.record(1));await phone.register(b.record(1));await lost.register(c.record(1));
 const why=async(client,token)=>{let reason;await refused(client.refreshWith(token),'account_grant_invalid',400,error=>{reason=error.detail?.reason||null;});return reason;};
 // The phone has refreshed before: a token it used up says the same. The other's last answer was lost, so it holds the one before.
 const used=phone.tokens.refreshToken;await phone.refresh();await phone.devices();
 const held=lost.tokens.refreshToken;await lost.refresh();
 const session=await phone.sessionId();
 await mac.remove(b.id);await mac.remove(c.id);
 await refused(phone.devices(),'account_token_invalid',401);
 assert.equal(await why(phone,phone.tokens.refreshToken),'device_removed');assert.equal(await why(phone,used),'device_removed');
 assert.equal(await why(lost,held),'device_removed');assert.equal(await why(lost,lost.tokens.refreshToken),'device_removed');
 // Nothing was replayed: the sign-in had already ended. What is kept of it says when, and no longer what the device is called.
 assert.deepEqual(await trail(f,'account.client-token-replayed'),[]);
 const kept=async()=>(await rows('SELECT "endReason" AS reason,"revokedAt" IS NOT NULL AS ended,"deviceName" AS name FROM rssd_account_sessions WHERE id=$1',session))[0];
 assert.deepEqual(await kept(),{reason:'device_removed',ended:true,name:null});
 // Any other end of a sign-in gives no reason.
 const out=await user.signIn();await out.signOut();assert.equal(await why(out,out.tokens.refreshToken),null);
 // It outlives the clearing at the account's next sign-ins, takes none of its twenty places, and is not counted as live.
 for(let index=0;index<20;index++){if(index===15)f.advance(HOUR);f.advance(MINUTE);await user.signIn();}
 assert.equal(await why(phone,phone.tokens.refreshToken),'device_removed');
 assert.equal((await rows('SELECT count(*)::integer AS n FROM rssd_account_sessions WHERE "accountId"=$1 AND "revokedAt" IS NULL',user.accountId))[0].n,20);
 assert.equal((await f.accounts.find(f.owner,{email:user.email})).accounts[0].sessions,20);
 // Ninety days after the token was given the client is told no more than that it is no good, and the next sign-in clears the row.
 f.advance(90*DAY);assert.equal(await why(phone,phone.tokens.refreshToken),null);
 await site.browser(user.email);assert.equal(await kept(),undefined);
});

test('the answer names the account, the same for each of its devices and for no other account',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),phone=await user.signIn(),a=device();
 const {account,devices}=await mac.list();
 assert.match(account,/^[0-9a-f]{32}$/);assert.deepEqual(devices,[]);
 // Told before a device is registered and after, on every device, and by a sign-in made much later with another password.
 await mac.register(a.record(1));assert.equal((await mac.list()).account,account);assert.equal((await phone.list()).account,account);
 await user.password(PASSWORD,PASSWORD+'!');f.advance(100*DAY);await user.again(PASSWORD+'!');
 assert.equal((await (await user.signIn()).list()).account,account);
 // Another account has another, on the same site; and so has this one on another site of the pool.
 const stranger=await (await site.browser()).signIn();assert.notEqual((await stranger.list()).account,account);
 // It is none of the Center's own numbers, and holds no part of the address.
 for(const known of [user.accountId,user.accountId.replace(/-/g,''),user.email.split('@')[0]])assert.equal(account.includes(known),false);
});

test('a device goes with its sign-in, however the sign-in ends',async()=>{
 const f=await start(),site=await f.site();
 // Each case: an account with two devices, an envelope waiting for the first, and one way for the first one's sign-in to end.
 const scene=async()=>{
  const user=await site.browser(),one=await user.signIn(),two=await user.signIn(),a=device(),b=device();
  await one.register(a.record(1));await two.register(b.record(1));await user.member();
  await two.send({to:a.id,id:messageId(),ciphertext:bytes(32)});await one.send({to:b.id,id:messageId(),ciphertext:bytes(32)});
  return {user,one,two,a,b};
 };
 const left=async accountId=>({devices:(await rows('SELECT "deviceId" FROM rssd_account_devices WHERE "accountId"=$1',accountId)).length,envelopes:(await rows('SELECT seq FROM rssd_relay_envelopes WHERE "accountId"=$1',accountId)).length});

 // The client signs out: its own device goes, and what waited for it. The other device and its inbox stay.
 let s=await scene();
 await s.one.signOut();
 assert.deepEqual(await left(s.user.accountId),{devices:1,envelopes:1});assert.deepEqual(ids(await s.two.devices()),[s.b.id]);
 assert.equal((await s.two.inbox()).envelopes.length,1);

 // A refresh token that is used up ends that sign-in when it is shown again, except in the first two minutes.
 s=await scene();
 const spent=s.one.tokens.refreshToken;await s.one.refresh();await s.one.devices();
 const again=()=>f.accounts.token(site.siteId,site.proxy('198.51.100.77'),{grantType:'refresh_token',refreshToken:spent,clientId:'ime'});
 await refused(again(),'account_rate_limited',429);assert.deepEqual(await left(s.user.accountId),{devices:2,envelopes:2});
 f.advance(2*MINUTE);await refused(again(),'account_grant_invalid');
 assert.deepEqual(await left(s.user.accountId),{devices:1,envelopes:1});

 // The password is changed on the site: every client signs in again, so every device is gone.
 s=await scene();
 await f.accounts.changePassword(site.siteId,s.user.headers,s.user.cookies,{current:PASSWORD,password:'another long password'});
 assert.deepEqual(await left(s.user.accountId),{devices:0,envelopes:0});await refused(s.two.devices(),'account_token_invalid',401);

 // The owner signs the account out everywhere, or disables it.
 s=await scene();await f.accounts.revoke(f.owner,s.user.accountId);assert.deepEqual(await left(s.user.accountId),{devices:0,envelopes:0});
 s=await scene();await f.accounts.setStatus(f.owner,s.user.accountId,{status:'disabled'});assert.deepEqual(await left(s.user.accountId),{devices:0,envelopes:0});

 // The account is deleted, from the client.
 s=await scene();
 await f.accounts.deleteAccount(site.siteId,s.one.headers(),{},{password:PASSWORD});
 assert.deepEqual(await left(s.user.accountId),{devices:0,envelopes:0});
 assert.deepEqual(await rows('SELECT id FROM rssd_accounts WHERE id=$1',s.user.accountId),[]);

 // The client is taken off the site's list: its sign-ins end at their next refresh.
 s=await scene();
 await f.accounts.save(f.owner,site.siteId,{settings:{clients:[{id:'other',name:'另一个',redirectUris:['other://sign-in']}]}});
 await refused(s.one.refresh(),'account_grant_invalid');
 assert.deepEqual(await left(s.user.accountId),{devices:1,envelopes:1});
});

test('a sign-in that runs out of time, or makes way for newer ones, takes its device with it',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),one=await user.signIn(),two=await user.signIn(),a=device(),b=device();
 await one.register(a.record(1));await two.register(b.record(1));await user.member();
 await two.send({to:a.id,id:messageId(),ciphertext:bytes(32)});const lapsed=await one.sessionId();
 // Ninety days without a refresh: the sign-in is over. Until the timer has been by, the row is still there,
 // but it is no device of the account: nobody lists it and nothing is sent to it.
 f.advance(60*DAY);await two.refresh();f.advance(31*DAY);await two.refresh();
 assert.deepEqual(ids(await two.devices()),[b.id]);
 await refused(two.send({to:a.id,id:messageId(),ciphertext:bytes(32)}),'relay_recipient_unknown',404);
 assert.equal((await rows('SELECT 1 FROM rssd_account_devices WHERE "accountId"=$1',user.accountId)).length,2);
 // The timer clears every site's at once, so other tests' leftovers go with this one's. The name the client gave for
 // a sign-in goes with it, and so does one left by a sign-in that had ended before ending cleared it.
 const told=f.seen.length,named=async who=>(await rows('SELECT "deviceName" AS name FROM rssd_account_sessions WHERE id=$1',who))[0].name;
 const web=(await rows(`SELECT id FROM rssd_account_sessions WHERE "accountId"=$1 AND kind='web'`,user.accountId))[0].id;
 await rows('UPDATE rssd_account_sessions SET "deviceName"=$2 WHERE "accountId"=$1',user.accountId,'书房的电脑');
 await rows('UPDATE rssd_account_sessions SET expires=$2,"revokedAt"=CURRENT_TIMESTAMP WHERE id=$1',web,f.now()+DAY);
 assert((await f.devices.sweep())>=1);await f.relay.sweep();
 assert.equal(await named(lapsed),null);assert.equal(await named(web),null);assert.equal(await named(await two.sessionId()),'书房的电脑');
 assert.deepEqual(await rows('SELECT "deviceId" FROM rssd_account_devices WHERE "accountId"=$1',user.accountId),[{deviceId:b.id}]);
 assert.deepEqual(await rows('SELECT seq FROM rssd_relay_envelopes WHERE "accountId"=$1',user.accountId),[]);
 assert(f.seen.slice(told).includes(user.accountId));assert.equal(await f.devices.sweep(),0);
 // The key registers again with a new sign-in. An account keeps twenty sign-ins, the browser's included: the one
 // used least recently makes way, with its device.
 const later=await site.browser(user.email),back=await later.signIn();await back.register(a.record(1));
 f.advance(2*HOUR);await two.refresh();
 for(let index=0;index<18;index++){f.advance(MINUTE);await later.signIn();}
 // `back` was the one used longest ago.
 await refused(back.devices(),'account_token_invalid',401);
 assert.deepEqual(await rows('SELECT "deviceId" FROM rssd_account_devices WHERE "accountId"=$1',user.accountId),[{deviceId:b.id}]);
 assert.deepEqual(ids(await two.devices()),[b.id]);
});

test('last seen follows the sign-in\'s use, to within five minutes',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),phone=await user.signIn(),a=device(),b=device();
 const began=f.now();await mac.register(a.record(1));await phone.register(b.record(1));
 const seen=async who=>Object.fromEntries((await who.devices()).map(item=>[item.deviceId,Date.parse(item.lastSeenAt)]));
 f.advance(4*MINUTE);assert.deepEqual(await seen(mac),{[a.id]:began,[b.id]:began});
 // Any call of a client's counts, also at the relay and at storage.
 f.advance(2*MINUTE);await mac.status();
 assert.deepEqual(await seen(phone),{[a.id]:began+6*MINUTE,[b.id]:began+6*MINUTE});
 f.advance(10*MINUTE);await phone.inbox();
 assert.deepEqual(await seen(phone),{[a.id]:began+6*MINUTE,[b.id]:began+16*MINUTE});
 // The device used last comes first among the others.
 const third=await user.signIn();
 assert.deepEqual(ids(await third.devices()),[b.id,a.id]);
});

test('registrations and removals are counted',async()=>{
 const f=await start(),site=await f.site(),user=await site.browser(),mac=await user.signIn(),a=device();
 for(let seq=1;seq<=60;seq++)await mac.register(a.record(seq));
 await refused(mac.register(a.record(61)),'account_rate_limited',429);
 f.advance(HOUR+1);await mac.refresh();assert.equal((await mac.register(a.record(61))).deviceId,a.id);
 // Removals are counted for the account, whichever of its sign-ins asks.
 const other=await user.signIn();
 for(let index=0;index<15;index++){await mac.remove(device().id);await other.remove(device().id);}
 await refused(mac.remove(a.id),'account_rate_limited',429);await refused(other.remove(a.id),'account_rate_limited',429);
 assert.deepEqual(ids(await mac.devices()),[a.id]);
});
