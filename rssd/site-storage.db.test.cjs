'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {open,setup,beside,ahead,prompt,refused,newSite,device,bytes,PASSWORD,MINUTE,HOUR,DAY}=require('./site-clients.test.fixture.cjs');
const {settings}=require('./site-storage.cjs');
let base;
before(async()=>{base=await open();});
after(async()=>{if(base)await base.close();});
const start=options=>setup(base.db,base.store,options);
const rows=(sql,...values)=>base.db.$queryRawUnsafe(sql,...values);
const iso=value=>new Date(value).toISOString();
const put=(collection,id,from,size=16)=>({collection,id,base:from,ciphertext:bytes(size)});
const gone=(collection,id,from)=>({collection,id,base:from,deleted:true});
// An account with two signed-in clients on a site, a member unless told otherwise.
async function pair(f,site,{member=true}={}){
 const user=await site.browser(),mac=await user.signIn(),phone=await user.signIn();if(member)await user.member();
 return {user,mac,phone};
}
const standing=async user=>(await rows('SELECT epoch,rev::integer AS rev,"purgedRev"::integer AS "purgedRev",objects,tombstones,bytes::integer AS bytes,"lapsedAt" FROM rssd_storage_accounts WHERE "accountId"=$1',user.accountId))[0]||null;
// Time passes in steps a sign-in survives: its access token lasts an hour, its refresh token ninety days.
async function pass(f,ms,...clients){
 for(let left=ms;left>0;left-=30*DAY){f.advance(Math.min(left,30*DAY));for(const client of clients)await client.refresh();}
}

test('an object is stored as bytes with a version, handed out by cursor, and counted',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone}=await pair(f,site),first=bytes(100),second=bytes(50);
 const limits={objects:5000,bytes:33554432,objectBytes:262144};
 assert.deepEqual(await mac.status(),{epoch:1,cursor:'0',objects:0,bytes:0,writable:true,deleteAt:null,limits});
 assert.deepEqual(await mac.changes(),{epoch:1,cursor:'0',more:false,changes:[]});
 // Asking changes nothing: an account that has stored nothing has no row.
 assert.equal(await standing(user),null);
 const told=f.seen.length;
 assert.deepEqual(await mac.write([{collection:'settings',id:'main',base:0,ciphertext:first},{collection:'phrases',id:'p-1',base:0,ciphertext:second}]),
  {epoch:1,results:[{collection:'settings',id:'main',version:1},{collection:'phrases',id:'p-1',version:1}]});
 // The account's streams were told once for the call.
 assert.deepEqual(f.seen.slice(told),[user.accountId]);
 assert.deepEqual(await phone.status(),{epoch:1,cursor:'2',objects:2,bytes:150,writable:true,deleteAt:null,limits});
 const at=iso(f.now());
 assert.deepEqual(await phone.changes(),{epoch:1,cursor:'2',more:false,changes:[
  {collection:'settings',id:'main',version:1,deleted:false,ciphertext:first,updatedAt:at},{collection:'phrases',id:'p-1',version:1,deleted:false,ciphertext:second,updatedAt:at}]});
 // A write made from the current version is the next one. What changed since a cursor is handed out as it is now, once.
 f.advance(MINUTE);const third=bytes(70);
 assert.deepEqual(await phone.write([{collection:'settings',id:'main',base:1,ciphertext:third}]),{epoch:1,results:[{collection:'settings',id:'main',version:2}]});
 assert.deepEqual(await mac.changes({after:'2'}),{epoch:1,cursor:'3',more:false,changes:[{collection:'settings',id:'main',version:2,deleted:false,ciphertext:third,updatedAt:iso(f.now())}]});
 assert.deepEqual((await mac.changes({after:'0'})).changes.map(item=>[item.id,item.version]),[['p-1',1],['main',2]]);
 assert.deepEqual(await mac.changes({after:'3'}),{epoch:1,cursor:'3',more:false,changes:[]});
 assert.deepEqual([(await mac.status()).objects,(await mac.status()).bytes],[2,120]);
 // What is stored: the site, the account, the two names, the version, the change number, the size, the time and the bytes.
 const stored=await rows('SELECT * FROM rssd_storage_objects WHERE "accountId"=$1 ORDER BY rev',user.accountId);
 assert.deepEqual(Object.keys(stored[0]).sort(),['accountId','ciphertext','collection','deleted','objectId','rev','siteId','size','updatedAt','version']);
 assert.deepEqual(stored.map(row=>[row.collection,row.objectId,Number(row.version),Number(row.rev),row.size]),[['phrases','p-1',1,2,50],['settings','main',2,3,70]]);
 // Another account on the same site sees nothing of it, and neither does this account on another site.
 const other=await pair(f,site);assert.deepEqual(await other.mac.changes(),{epoch:1,cursor:'0',more:false,changes:[]});
 const sister=await f.site(),there=await (await sister.browser(user.email)).signIn();
 assert.deepEqual(await there.changes(),{epoch:1,cursor:'0',more:false,changes:[]});
 // No trail is written for an object.
 assert.deepEqual(await rows(`SELECT action FROM rssd_audit WHERE "orgId"=$1 AND action LIKE 'storage%'`,f.owner.orgId),[]);
});

test('a write made from a version that is no longer current is refused with the object as it is now',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone}=await pair(f,site),theirs=bytes(30),mine=bytes(20);
 await mac.write([{collection:'settings',id:'main',base:0,ciphertext:theirs}]);
 const at=iso(f.now());f.advance(MINUTE);
 const told=f.seen.length;
 // The first entry lost to the other device, the second names a version of an object that is not there, the third is new.
 assert.deepEqual(await phone.write([{collection:'settings',id:'main',base:0,ciphertext:mine},{collection:'settings',id:'none',base:1,ciphertext:mine},{collection:'settings',id:'fresh',base:0,ciphertext:mine}]),
  {epoch:1,results:[
   {collection:'settings',id:'main',error:'storage_conflict',current:{version:1,deleted:false,ciphertext:theirs,updatedAt:at}},
   {collection:'settings',id:'none',error:'storage_conflict',current:{version:0,deleted:false,ciphertext:null,updatedAt:null}},
   {collection:'settings',id:'fresh',version:1}]});
 assert.equal(f.seen.length-told,1);
 // The client merges and writes again from the version it was given.
 assert.deepEqual((await phone.write([{collection:'settings',id:'main',base:1,ciphertext:mine}])).results,[{collection:'settings',id:'main',version:2}]);
 // A version from the future is no better than one from the past.
 assert.equal((await mac.write([put('settings','main',3)])).results[0].error,'storage_conflict');
 // A call in which nothing was accepted moves no cursor and tells nobody.
 const before=f.seen.length,cursor=(await mac.status()).cursor;
 await mac.write([put('settings','main',0),put('settings','fresh',0)]);
 assert.equal(f.seen.length,before);assert.equal((await mac.status()).cursor,cursor);
});

test('what refusals carry of the objects stays within about 2 MiB: beyond that they only say so',async()=>{
 const f=await start(),site=await f.site({storageSettings:{maxObjectBytes:1048576}}),{mac,phone}=await pair(f,site);
 for(const [id,size] of [['a',1048576],['b',1048576],['s',10]])await mac.write([put('c',id,0,size)]);
 // Two objects of 1 MiB fill the answer. The small one has no room after them, nor has the first when it is named again.
 // An object that is not there, or is deleted, has no bytes and is always told.
 await mac.write([put('c','gone',0)]);await mac.write([gone('c','gone',1)]);
 const {results}=await phone.write([put('c','a',0),put('c','b',0),put('c','s',0),put('c','a',0),put('c','none',3),put('c','gone',1),put('c','new',0)]);
 assert.deepEqual(results.map(item=>item.error||item.version),[...Array(6).fill('storage_conflict'),1]);
 assert.deepEqual(results.slice(0,2).map(item=>[item.current.version,item.current.ciphertext.length]),[[1,1398102],[1,1398102]]);
 assert.deepEqual(results.slice(2,4),[{collection:'c',id:'s',error:'storage_conflict'},{collection:'c',id:'a',error:'storage_conflict'}]);
 assert.deepEqual(results.slice(4,6).map(item=>[item.current.version,item.current.deleted,item.current.ciphertext]),[[0,false,null],[2,true,null]]);
});

test('deleting leaves a tombstone with the next version, and writing over it goes on from there',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone}=await pair(f,site);
 await mac.write([put('phrases','a',0,40),put('phrases','b',0,60)]);f.advance(MINUTE);
 assert.deepEqual(await mac.write([gone('phrases','a',1)]),{epoch:1,results:[{collection:'phrases',id:'a',version:2}]});
 const at=iso(f.now());
 assert.deepEqual([(await mac.status()).objects,(await mac.status()).bytes],[1,60]);
 // The other device learns of the deletion: the tombstone has no bytes.
 assert.deepEqual(await phone.changes({after:'2'}),{epoch:1,cursor:'3',more:false,changes:[{collection:'phrases',id:'a',version:2,deleted:true,ciphertext:null,updatedAt:at}]});
 assert.deepEqual((await rows('SELECT size,ciphertext,deleted FROM rssd_storage_objects WHERE "accountId"=$1 AND "objectId"=$2',user.accountId,'a'))[0],{size:0,ciphertext:null,deleted:true});
 // A device that still holds version 1 is told what became of it.
 assert.deepEqual((await phone.write([put('phrases','a',1)])).results,[{collection:'phrases',id:'a',error:'storage_conflict',current:{version:2,deleted:true,ciphertext:null,updatedAt:at}}]);
 assert.deepEqual((await phone.write([gone('phrases','a',1)])).results[0].error,'storage_conflict');
 // Deleting what is already deleted, or was never there, changes nothing and is not an error.
 assert.deepEqual(await phone.write([gone('phrases','a',2),gone('phrases','never',0),{collection:'phrases',id:'never2',base:0,deleted:true,ciphertext:null}]),
  {epoch:1,results:[{collection:'phrases',id:'a',version:2},{collection:'phrases',id:'never',version:0},{collection:'phrases',id:'never2',version:0}]});
 assert.equal((await rows('SELECT count(*)::integer AS n FROM rssd_storage_objects WHERE "accountId"=$1',user.accountId))[0].n,2);
 // Writing over a tombstone takes its version as the one it was made from.
 assert.equal((await mac.write([put('phrases','a',0)])).results[0].error,'storage_conflict');
 const back=bytes(25);
 assert.deepEqual((await mac.write([{collection:'phrases',id:'a',base:2,deleted:false,ciphertext:back}])).results,[{collection:'phrases',id:'a',version:3}]);
 assert.deepEqual((await phone.changes({after:'3'})).changes.map(item=>[item.id,item.version,item.deleted,item.ciphertext]),[['a',3,false,back]]);
 assert.deepEqual(await standing(user),{epoch:1,rev:4,purgedRev:0,objects:2,tombstones:0,bytes:85,lapsedAt:null});
});

test('what a client sends is checked: the request as a whole, and each entry on its own',async()=>{
 const f=await start(),site=await f.site(),{user,mac}=await pair(f,site),good=()=>put('settings','k',0);
 const call=body=>f.storage.write(site.siteId,mac.headers(),body);
 for(const body of [null,[],'x',{},{epoch:1},{writes:[good()]},{epoch:0,writes:[good()]},{epoch:'1',writes:[good()]},{epoch:1.5,writes:[good()]},{epoch:1,writes:[]},{epoch:1,writes:'x'},{epoch:1,writes:{}},
  {epoch:1,writes:Array(101).fill(0).map((_,index)=>put('settings','k'+index,0))},{epoch:1,writes:[good()],more:1}])await refused(call(body),'storage_invalid_request',400);
 assert.equal(await standing(user),null);
 // An entry that is not well formed is refused on its own, and the ones beside it are taken.
 const bad=[null,'x',[],{},{id:'k',base:0,ciphertext:'AAAA'},{collection:'settings',base:0,ciphertext:'AAAA'},{...good(),collection:'Settings'},{...good(),collection:'.hidden'},{...good(),collection:'a'.repeat(65)},{...good(),collection:''},{...good(),collection:5},
  {...good(),id:''},{...good(),id:'a/b'},{...good(),id:'a b'},{...good(),id:'a'.repeat(129)},{...good(),id:7},{...good(),base:-1},{...good(),base:1.5},{...good(),base:'0'},{...good(),base:undefined},{...good(),more:1},
  {...good(),deleted:'yes'},{...good(),deleted:1},{...good(),ciphertext:''},{...good(),ciphertext:'AA=='},{...good(),ciphertext:'a+b/'},{...good(),ciphertext:'AAAAA'},{...good(),ciphertext:5},{collection:'settings',id:'k',base:0},
  {collection:'settings',id:'k',base:0,deleted:false},{collection:'settings',id:'k',base:0,deleted:true,ciphertext:'AAAA'}];
 const answer=await mac.write([...bad,put('settings','ok',0)]);
 assert.deepEqual(answer.results.slice(0,-1).map(item=>item.error),bad.map(()=>'storage_invalid'));
 // An entry whose two names were readable is answered with them.
 assert.deepEqual(answer.results[0],{error:'storage_invalid'});assert.deepEqual(answer.results[16],{collection:'settings',id:'k',error:'storage_invalid'});
 assert.deepEqual(answer.results.at(-1),{collection:'settings',id:'ok',version:1});assert.equal((await mac.status()).cursor,'1');
 // The longest names, and a hundred entries in one call.
 const long=await mac.write([put('a'.repeat(64),'A'.repeat(128),0),put('0.a_b-c','a.b_c~d-E',0)]);
 assert.deepEqual(long.results.map(item=>item.version),[1,1]);
 assert.equal((await mac.write(Array(100).fill(0).map((_,index)=>put('bulk','k'+index,0,4)))).results.filter(item=>item.version===1).length,100);
 // What a client asks for is checked too.
 for(const query of [{after:'x'},{after:'-1'},{after:'1.5'},{after:'01'},{after:''},{after:'1-'},{after:'1-0'},{after:'1-2-3'},{after:['1']},{limit:'0'},{limit:'201'},{limit:'x'},{epoch:'0'},{epoch:'x'},{collection:'Bad'},{collection:''},{collection:['a']}])
  await refused(mac.changes(query),'storage_invalid_request',400);
 for(const body of [null,{},{epoch:0},{epoch:'1'},{epoch:1,more:1}])await refused(f.storage.reset(site.siteId,mac.headers(),body),'storage_invalid_request',400);
 assert.equal((await mac.status()).epoch,1);
});

test('an object has a largest size, and an account so many objects and so many bytes',async()=>{
 const f=await start(),site=await f.site({storageSettings:{maxObjectBytes:1024,maxObjects:3,maxBytes:2048}}),{user,mac}=await pair(f,site);
 assert.deepEqual((await mac.status()).limits,{objects:3,bytes:2048,objectBytes:1024});
 // The size is that of the bytes, not of their text.
 assert.deepEqual((await mac.write([put('c','a',0,1025),put('c','a',0,1024),put('c','b',0,1024)])).results.map(item=>item.error||item.version),['storage_too_large',1,1]);
 // The bytes are used up: nothing larger goes in, and what makes nothing larger still does.
 assert.deepEqual((await mac.write([put('c','x',0,1),put('c','a',1,1024),put('c','b',1,1000)])).results.map(item=>item.error||item.version),['storage_full',2,2]);
 assert.deepEqual((await mac.write([put('c','x',0,24),put('c','y',0,1)])).results.map(item=>item.error||item.version),[1,'storage_full']);
 assert.deepEqual(await standing(user),{epoch:1,rev:5,purgedRev:0,objects:3,tombstones:0,bytes:2048,lapsedAt:null});
 // Three objects: a fourth is refused whatever its size. Deleting is never refused, and makes room.
 await mac.write([put('c','a',2,600),put('c','b',2,600)]);
 assert.deepEqual((await mac.write([put('c','y',0,1)])).results[0].error,'storage_full');
 assert.deepEqual((await mac.write([gone('c','x',1),put('c','y',0,1)])).results.map(item=>item.error||item.version),[2,1]);
 // A tombstone is not counted among the objects, and writing over it counts as a new one.
 assert.equal((await mac.write([put('c','x',2,1)])).results[0].error,'storage_full');
 // The owner lowers the limits under what an account holds: it loses nothing, changes what it has, and adds nothing.
 await f.storage.save(f.owner,site.siteId,{settings:{maxObjects:1,maxObjectBytes:1024,maxBytes:1024}});
 assert.deepEqual([(await mac.status()).objects,(await mac.status()).bytes],[3,1201]);
 assert.deepEqual((await mac.write([put('c','a',3,600),put('c','a',4,601),put('c','z',0,1),gone('c','b',3)])).results.map(item=>item.error||item.version),[4,'storage_full','storage_full',4]);
 assert.deepEqual([(await mac.status()).objects,(await mac.status()).bytes],[2,601]);
});

test('changes are handed out in pieces, by number and by size, and by collection',async()=>{
 const f=await start(),site=await f.site({storageSettings:{maxObjectBytes:1048576}}),{mac,phone}=await pair(f,site);
 await mac.write([put('phrases','a',0),put('settings','s',0),put('phrases','b',0),put('phrases','c',0),put('settings','t',0)]);
 const one=await phone.changes({limit:'2'});
 assert.deepEqual([one.cursor,one.more,one.changes.map(item=>item.id)],['2',true,['a','s']]);
 const two=await phone.changes({limit:'2',after:one.cursor});
 assert.deepEqual([two.cursor,two.more,two.changes.map(item=>item.id)],['4',true,['b','c']]);
 const three=await phone.changes({limit:'2',after:two.cursor});
 assert.deepEqual([three.cursor,three.more,three.changes.map(item=>item.id)],['5',false,['t']]);
 assert.equal((await phone.changes({limit:'200'})).changes.length,5);
 // One collection: the cursor is where the account stands once nothing more of that collection waits.
 const phrases=await phone.changes({collection:'phrases',limit:'2'});
 assert.deepEqual([phrases.cursor,phrases.more,phrases.changes.map(item=>item.id)],['3',true,['a','b']]);
 const rest=await phone.changes({collection:'phrases',after:'3'});
 assert.deepEqual([rest.cursor,rest.more,rest.changes.map(item=>item.id)],['5',false,['c']]);
 assert.deepEqual((await phone.changes({collection:'nothing'})),{epoch:1,cursor:'5',more:false,changes:[]});
 // About 2 MiB an answer: the third of three 1 MiB objects waits for the next call.
 for(const id of ['x','y','z'])await mac.write([put('large',id,0,1048576)]);
 const heavy=await phone.changes({collection:'large'});
 assert.deepEqual([heavy.cursor,heavy.more,heavy.changes.map(item=>item.id)],['7',true,['x','y']]);
 const last=await phone.changes({collection:'large',after:'7'});
 assert.deepEqual([last.cursor,last.more,last.changes.map(item=>item.id)],['8',false,['z']]);
});

test('an answer reads no more bytes than it hands out',async()=>{
 const f=await start(),site=await f.site({storageSettings:{maxObjectBytes:1048576}}),{mac,phone}=await pair(f,site);
 for(let index=0;index<6;index++)await mac.write([put('c','o'+index,0,1048576)]);
 let read=0;const plain=base.db.$queryRawUnsafe;
 base.db.$queryRawUnsafe=async(...args)=>{const found=await plain.apply(base.db,args);for(const row of found)read+=(row.ciphertext||'').length;return found;};
 try{assert.equal((await phone.changes()).changes.length,2);}finally{base.db.$queryRawUnsafe=plain;}
 assert.equal(read,2*1398102);
});

test('a list is of one moment, whatever another device does meanwhile',async()=>{
 const f=await start(),site=await f.site(),{mac,phone}=await pair(f,site),wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 f.services.take=async()=>1;
 // One device empties the storage while the other asks for the whole list. The list has all three objects, or the
 // answer names the new epoch: an empty list under the old one would tell the client that everything was deleted.
 let answers=0;
 for(let epoch=1;epoch<=40;epoch++){
  await mac.write([put('c','a',0),put('c','b',0),put('c','d',0)],epoch);
  await Promise.all([(async()=>{await wait(Math.random()*4);await mac.reset(epoch);})(),...Array.from({length:6},async()=>{
   await wait(Math.random()*14);
   const list=await phone.changes({epoch:String(epoch)}).catch(error=>{assert.equal(error.code,'storage_epoch_changed');return null;});
   if(list){answers++;assert.deepEqual([list.epoch,list.changes.length],[epoch,3]);}
  })]);
 }
 assert(answers>0);
});

test('reset empties the account\'s storage and moves the epoch on, and the other devices are told so',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone}=await pair(f,site);
 await mac.write([put('settings','main',0,40),put('phrases','a',0,60)]);await mac.write([gone('phrases','a',1)]);
 const told=f.seen.length;
 // The epoch the client holds must be the Center's.
 await refused(mac.reset(2),'storage_epoch_changed',409,error=>assert.deepEqual(error.detail,{epoch:1}));
 assert.deepEqual(await mac.reset(1),{epoch:2,cursor:'4'});
 assert.deepEqual(f.seen.slice(told),[user.accountId]);
 assert.deepEqual(await standing(user),{epoch:2,rev:4,purgedRev:4,objects:0,tombstones:0,bytes:0,lapsedAt:null});
 assert.deepEqual(await rows('SELECT "objectId" FROM rssd_storage_objects WHERE "accountId"=$1',user.accountId),[]);
 assert.deepEqual([(await phone.status()).epoch,(await phone.status()).cursor,(await phone.status()).objects],[2,'4',0]);
 // The other device still holds the old epoch: nothing it sends from there is taken, and it is told the new one.
 await refused(phone.write([put('settings','main',1)],1),'storage_epoch_changed',409,error=>assert.deepEqual(error.detail,{epoch:2}));
 await refused(phone.changes({after:'3',epoch:'1'}),'storage_epoch_changed',409,error=>assert.deepEqual(error.detail,{epoch:2}));
 await refused(phone.reset(1),'storage_epoch_changed',409);
 // A cursor from before, shown without its epoch, is no longer good.
 await refused(phone.changes({after:'3'}),'storage_cursor_expired',410,error=>assert.deepEqual(error.detail,{epoch:2}));
 assert.deepEqual(await phone.changes({after:'0',epoch:'2'}),{epoch:2,cursor:'4',more:false,changes:[]});
 assert.deepEqual(await phone.changes({after:'4'}),{epoch:2,cursor:'4',more:false,changes:[]});
 // Versions start again: nothing of the old objects is left to conflict with.
 assert.deepEqual(await phone.write([put('settings','main',0)],2),{epoch:2,results:[{collection:'settings',id:'main',version:1}]});
 // The trail has the reset, with how much went and nothing of what it was.
 const trail=await rows(`SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action='storage.reset'`,f.owner.orgId);
 assert.deepEqual(trail,[{actor:'account:'+user.accountId,payload:{accountId:user.accountId,siteId:site.siteId,clientId:'ime',objects:1,bytes:40}}]);
 // Emptying needs no membership.
 await user.endMembership();
 assert.deepEqual(await mac.reset(2),{epoch:3,cursor:'6'});
 // An account asks for it five times an hour, the two calls that named the wrong epoch included.
 assert.deepEqual(await mac.reset(3),{epoch:4,cursor:'7'});
 await refused(mac.reset(4),'storage_rate_limited',429);
 f.advance(HOUR);await mac.refresh();assert.deepEqual(await mac.reset(4),{epoch:5,cursor:'8'});
 // An account that never stored anything can empty its storage too.
 const fresh=await pair(f,site,{member:false});assert.deepEqual(await fresh.mac.reset(1),{epoch:2,cursor:'1'});
});

test('writing is a member\'s; a former member reads what it stored until the site\'s time is up',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone}=await pair(f,site,{member:false});
 await refused(mac.write([put('settings','main',0)]),'storage_membership_required',403);
 // Reading needs no membership. An account that stores nothing has nothing to lose.
 assert.deepEqual([(await mac.status()).writable,(await mac.status()).deleteAt],[false,null]);assert.deepEqual((await mac.changes()).changes,[]);
 await user.member(iso(f.now()+DAY));
 await mac.write([put('settings','main',0,40),put('phrases','a',0,60)]);await mac.write([gone('phrases','a',1)]);
 assert.deepEqual([(await mac.status()).writable,(await mac.status()).deleteAt],[true,null]);
 // The membership runs out. The time starts when the Center first sees the account so, here at a call of its own.
 await pass(f,DAY+1,mac,phone);
 await refused(mac.write([put('settings','main',1)]),'storage_membership_required',403);
 const seen=f.now(),deleteAt=iso(seen+90*DAY);
 assert.deepEqual([(await mac.status()).writable,(await mac.status()).deleteAt],[false,deleteAt]);
 assert.equal(iso((await standing(user)).lapsedAt),iso(seen));
 // Until then it reads as before, on every device.
 await pass(f,10*DAY,mac,phone);
 assert.equal((await phone.status()).deleteAt,deleteAt);
 assert.deepEqual((await phone.changes()).changes.map(item=>[item.id,item.deleted]),[['main',false],['a',true]]);
 await f.storage.sweep();assert.equal((await standing(user)).objects,1);
 // A member again before the time is up loses nothing, and the time no longer runs.
 await user.member();
 assert.deepEqual([(await mac.status()).writable,(await mac.status()).deleteAt],[true,null]);assert.equal((await standing(user)).lapsedAt,null);
 assert.deepEqual((await mac.write([put('settings','main',1,50)])).results,[{collection:'settings',id:'main',version:2}]);
 // A membership on another site of the pool is not one here.
 await user.endMembership();
 const sister=await f.site();await f.accounts.setMembership(f.owner,user.accountId,{siteId:sister.siteId,until:null});
 await refused(mac.write([put('settings','main',2)]),'storage_membership_required',403);
 // This time nothing of the account calls: the timer notes it within the hour.
 assert.equal((await standing(user)).lapsedAt,null);
 f.advance(HOUR);const noted=f.now();await f.storage.sweep();
 assert.equal(iso((await standing(user)).lapsedAt),iso(noted));
 // One day short of the ninety, everything is still there.
 await pass(f,89*DAY,mac,phone);await f.storage.sweep();
 assert.deepEqual([(await mac.status()).objects,(await mac.status()).deleteAt],[1,iso(noted+90*DAY)]);
 // After it the timer empties the storage as a reset does, and says so in the trail.
 const told=f.seen.length;
 await pass(f,DAY,mac,phone);await f.storage.sweep();
 assert.deepEqual(await standing(user),{epoch:2,rev:5,purgedRev:5,objects:0,tombstones:0,bytes:0,lapsedAt:null});
 assert(f.seen.slice(told).includes(user.accountId));
 assert.deepEqual(await mac.status(),{epoch:2,cursor:'5',objects:0,bytes:0,writable:false,deleteAt:null,limits:{objects:5000,bytes:33554432,objectBytes:262144}});
 await refused(phone.changes({after:'4',epoch:'1'}),'storage_epoch_changed',409);
 const trail=await rows(`SELECT actor,payload FROM rssd_audit WHERE "orgId"=$1 AND action='storage.lapsed' AND payload->>'accountId'=$2`,f.owner.orgId,user.accountId);
 assert.deepEqual(trail,[{actor:'timer',payload:{accountId:user.accountId,siteId:site.siteId,objects:1,bytes:50}}]);
 // Emptied once: the timer finds nothing more to do for it.
 f.advance(HOUR);await f.storage.sweep();assert.equal((await standing(user)).epoch,2);
});

test('the owner chooses how long a former member\'s storage is kept, down to not at all',async()=>{
 const f=await start(),site=await f.site({storageSettings:{keepLapsedDays:0}}),{user,mac}=await pair(f,site),kept=await pair(f,site);
 await mac.write([put('settings','main',0,40)]);await kept.mac.write([put('settings','main',0,40)]);
 await f.storage.sweep();assert.equal((await standing(user)).objects,1);
 await user.endMembership();
 // At a call of its own the account is told that it goes now, and the timer's next pass deletes it.
 assert.equal((await mac.status()).deleteAt,iso(f.now()));
 f.advance(HOUR);await mac.refresh();await f.storage.sweep();
 assert.deepEqual([(await standing(user)).epoch,(await standing(user)).objects],[2,0]);
 // A member's storage is left alone.
 assert.deepEqual([(await standing(kept.user)).epoch,(await standing(kept.user)).objects,(await standing(kept.user)).lapsedAt],[1,1,null]);
 // The timer does its work at most once an hour.
 await kept.user.endMembership();await f.storage.sweep();assert.equal((await standing(kept.user)).objects,1);
 f.advance(HOUR);await f.storage.sweep();assert.equal((await standing(kept.user)).objects,0);
});

test('a tombstone is kept ninety days; a cursor older than one that is gone has to start over',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone}=await pair(f,site);
 await mac.write([put('phrases','a',0),put('phrases','b',0),put('phrases','c',0)]);
 await mac.write([gone('phrases','a',1)]);
 await pass(f,10*DAY,mac,phone);await mac.write([gone('phrases','b',1)]);
 assert.deepEqual([(await standing(user)).tombstones,(await standing(user)).purgedRev],[2,0]);
 // Eighty-nine days after the first deletion both are still told.
 await pass(f,79*DAY,mac,phone);await f.storage.sweep();
 assert.deepEqual((await phone.changes({after:'3'})).changes.map(item=>[item.id,item.deleted]),[['a',true],['b',true]]);
 // Past ninety the first is cleared away: a device that was away since before it cannot learn of the deletion from here.
 await pass(f,2*DAY,mac,phone);await f.storage.sweep();
 assert.deepEqual([(await standing(user)).tombstones,(await standing(user)).purgedRev],[1,4]);
 await refused(phone.changes({after:'3'}),'storage_cursor_expired',410,error=>assert.deepEqual(error.detail,{epoch:1}));
 // A cursor that had seen the deletion goes on, and so does a full list, which no longer has the object.
 assert.deepEqual((await phone.changes({after:'4'})).changes.map(item=>[item.id,item.deleted]),[['b',true]]);
 assert.deepEqual((await phone.changes({after:'0'})).changes.map(item=>[item.id,item.deleted]),[['c',false],['b',true]]);
 // The object's name is free again, from version 0.
 assert.deepEqual((await mac.write([put('phrases','a',0)])).results,[{collection:'phrases',id:'a',version:1}]);
});

test('after a restore, what BACKUP.md has run in the database lets no device pass over a change, and signs everyone out',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone}=await pair(f,site);
 for(const base of [0,1,2])await mac.write([put('settings','main',base)]);
 const seen=(await phone.changes()).cursor;assert.equal(seen,'3');
 // The database is as it was after the first write, and then the statements of the document are run in it.
 await rows('UPDATE rssd_storage_objects SET version=1,rev=1 WHERE "accountId"=$1',user.accountId);await rows('UPDATE rssd_storage_accounts SET rev=1 WHERE "accountId"=$1',user.accountId);
 const statements=/Before the restored[^]*?```sql\n([^]*?)```/.exec(fs.readFileSync(path.join(__dirname,'BACKUP.md'),'utf8'))[1].split(';').map(text=>text.trim()).filter(Boolean);assert.equal(statements.length,2);
 for(const sql of statements)await rows(sql);
 await refused(mac.status(),'account_token_invalid',401);
 // Another device writes. The one that was ahead hears of it from where it stands, once both are signed in again.
 await user.again(PASSWORD);const back=await user.signIn(),other=await user.signIn();
 await back.write([put('phrases','a',0)]);
 const next=await other.changes({after:seen});assert.deepEqual([next.more,next.changes.map(item=>[item.id,item.version])],[false,[['a',1]]]);
});

test('a list of several answers goes on to its end, though a deletion behind it was cleared away before it began',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone}=await pair(f,site),one=query=>phone.changes({limit:'1',...query});
 await mac.write([put('p','a',0),put('p','b',0),put('p','c',0),put('p','d',0)]);await mac.write([gone('p','d',1)]);
 await pass(f,91*DAY,mac,phone);await f.storage.sweep();assert.equal((await standing(user)).purgedRev,5);
 // Every answer but the last ends below that deletion, number 5. The list was begun after it was gone.
 const pages=[];for(let after='0';;){const page=await one({after});pages.push(page);after=page.cursor;if(!page.more)break;}
 assert.deepEqual(pages.map(page=>[page.changes.map(item=>item.id),page.cursor]),[[['a'],'1-5'],[['b'],'2-5'],[['c'],'5']]);
 // A place that a client reached before the deletion says nothing of the kind, and may have missed it.
 await refused(one({after:'2'}),'storage_cursor_expired',410);
 // What is cleared away while the list is being read may be an object it has given: that list starts over.
 await mac.write([gone('p','a',1)]);await pass(f,91*DAY,mac,phone);await f.storage.sweep();assert.equal((await standing(user)).purgedRev,6);
 await refused(one({after:pages[0].cursor}),'storage_cursor_expired',410,error=>assert.deepEqual(error.detail,{epoch:1}));
 const again=await one();assert.deepEqual([again.changes.map(item=>item.id),again.cursor],[['b'],'2-6']);
 // And one that was begun before the storage was emptied is over with it.
 await mac.reset(1);await refused(one({after:again.cursor}),'storage_cursor_expired',410,error=>assert.deepEqual(error.detail,{epoch:2}));
});

test('an account keeps at most as many tombstones as objects: beyond that the oldest go early',async()=>{
 const f=await start(),site=await f.site({storageSettings:{maxObjects:2}}),{user,mac,phone}=await pair(f,site);
 await mac.write([put('p','a',0),put('p','b',0)]);await mac.write([gone('p','a',1),gone('p','b',1)]);
 await mac.write([put('p','c',0),put('p','d',0)]);
 assert.deepEqual([(await standing(user)).tombstones,(await standing(user)).purgedRev],[2,0]);
 // The third tombstone pushes out the oldest one, the deletion numbered 3.
 await mac.write([gone('p','c',1)]);
 assert.deepEqual(await standing(user),{epoch:1,rev:7,purgedRev:3,objects:1,tombstones:2,bytes:16,lapsedAt:null});
 assert.deepEqual((await phone.changes()).changes.map(item=>[item.id,item.deleted]),[['b',true],['d',false],['c',true]]);
 await refused(phone.changes({after:'2'}),'storage_cursor_expired',410);
 assert.deepEqual((await phone.changes({after:'3'})).changes.map(item=>item.id),['b','d','c']);
});

test('writes are counted for the account, and questions for the sign-in',async()=>{
 const f=await start(),site=await f.site({storageSettings:{writesPerMinute:3}}),{mac,phone}=await pair(f,site);
 await mac.write([put('c','a',0)]);await phone.write([put('c','b',0)]);await mac.write([put('c','a',0)]);
 await refused(phone.write([put('c','d',0)]),'storage_rate_limited',429);await refused(mac.write([put('c','d',0)]),'storage_rate_limited',429);
 f.advance(MINUTE);assert.equal((await phone.write([put('c','d',0)])).results[0].version,1);
 // Another account has its own.
 const other=await pair(f,site);for(let index=0;index<3;index++)await other.mac.write([put('c','k'+index,0)]);
 // Every call counts: one that may not write, or whose body is not well formed, has its three as well, and then waits.
 const plain=await pair(f,site,{member:false});
 await refused(plain.mac.write([put('c','a',0)]),'storage_membership_required',403);await refused(plain.mac.write([]),'storage_invalid_request',400);await refused(plain.phone.write([put('c','a',0)]),'storage_membership_required',403);
 await refused(plain.mac.write([put('c','a',0)]),'storage_rate_limited',429);
 // status and changes together, 120 a minute for one sign-in.
 for(let index=0;index<60;index++){await mac.status();await mac.changes({limit:'1'});}
 await refused(mac.status(),'storage_rate_limited',429);await refused(mac.changes(),'storage_rate_limited',429);
 assert.equal((await phone.status()).objects,3);
});

test('the writes of one account wait for each other and not in the way of anybody else',async()=>{
 const f=await start(),site=await f.site(),{user,mac}=await pair(f,site),other=await pair(f,await f.site({pool:'others'}));
 // Somebody holds the account, so its writes cannot go on. There are more of them than the pool has connections.
 const held=await beside(base.pool);
 try{
  await held.query('SELECT id FROM rssd_accounts WHERE id=$1 FOR UPDATE',user.accountId);
  const writes=Promise.all(Array.from({length:12},(_,index)=>mac.write([put('c','k'+index,0)])));
  await held.blocked();await new Promise(resolve=>setTimeout(resolve,200));
  assert.equal(await prompt(other.mac.status()),true);
  await held.end();
  assert.deepEqual((await writes).map(answer=>answer.results[0].version),Array(12).fill(1));
 }finally{await held.end();}
 assert.deepEqual([(await standing(user)).rev,(await standing(user)).objects],[12,12]);
 // One that fails holds nobody up, and nothing is kept of those that are done.
 const order=[],turn=(name,fails)=>f.services.inTurn('k',async()=>{order.push(name+' begins');await new Promise(resolve=>setTimeout(resolve,5));order.push(name+' ends');if(fails)throw Error(name);return name;});
 assert.deepEqual((await Promise.allSettled([turn('one'),turn('two',true),turn('three')])).map(result=>result.value||result.reason.message),['one','two','three']);
 assert.deepEqual(order,['one begins','one ends','two begins','two ends','three begins','three ends']);
 assert.equal(f.services.turns.size,0);
});

test('the timer and what goes on meanwhile: a write to the same objects, a membership that is granted',async()=>{
 const f=await start(),site=await f.site({storageSettings:{keepLapsedDays:0}}),{user,mac,phone}=await pair(f,site);
 await mac.write([put('p','a',0),put('p','b',0)]);await mac.write([gone('p','a',1)]);await pass(f,91*DAY,mac,phone);
 // A write holds the account's standing and comes to the tombstone next. The timer waits for it and holds nothing it needs.
 let held=await beside(base.pool);
 try{
  await held.query('SELECT epoch FROM rssd_storage_accounts WHERE "accountId"=$1 FOR UPDATE',user.accountId);
  const swept=f.storage.sweep();await held.blocked();
  await held.query('UPDATE rssd_storage_objects SET version=version WHERE "accountId"=$1',user.accountId);
  await held.end('COMMIT');await swept;
 }finally{await held.end();}
 assert.deepEqual([(await standing(user)).tombstones,(await standing(user)).purgedRev],[0,3]);
 // The membership is over and nothing is kept for it. The owner grants another just as the timer comes to the account.
 await user.endMembership();f.advance(HOUR);await mac.refresh();held=await beside(base.pool);
 try{
  await held.query('SELECT id FROM rssd_accounts WHERE id=$1 FOR UPDATE',user.accountId);
  const swept=f.storage.sweep();await held.blocked();
  await held.query(`INSERT INTO rssd_account_memberships ("siteId","accountId",plan) VALUES ($1,$2,'member')`,site.siteId,user.accountId);
  await held.end('COMMIT');await swept;
 }finally{await held.end();}
 assert.deepEqual([(await mac.status()).objects,(await mac.status()).writable,(await mac.status()).deleteAt],[1,true,null]);
});

test('an account whose clearing fails does not keep the others from theirs',async()=>{
 const f=await start(),site=await f.site(),pairs=[await pair(f,site),await pair(f,site),await pair(f,site)],mine=pairs.map(({user})=>user.accountId);
 for(const {mac} of pairs){await mac.write([put('p','a',0)]);await mac.write([gone('p','a',1)]);}
 f.advance(91*DAY);let failing;
 f.storage.hold=(db,siteId,accountId)=>{if(mine.includes(accountId)&&(failing??=accountId)===accountId)throw Error('not this one');return Object.getPrototypeOf(f.storage).hold.call(f.storage,db,siteId,accountId);};
 const kept=async()=>{const out=[];for(const {user} of pairs)if((await standing(user)).tombstones)out.push(user.accountId);return out;};
 // The backend's timer logs that something failed, and everybody else's are cleared.
 await assert.rejects(f.storage.sweep(),/not this one/);assert.deepEqual(await kept(),[failing]);
 delete f.storage.hold;f.advance(HOUR);await f.storage.sweep();assert.deepEqual(await kept(),[]);
});

test('storage is for a client\'s sign-in on a site that has it switched on',async()=>{
 const f=await start(),site=await f.site(),{user,mac}=await pair(f,site),body={epoch:1,writes:[put('c','a',0)]};
 const call=headers=>f.storage.write(site.siteId,headers,body);
 await refused(call(site.proxy()),'account_token_invalid',401);
 await refused(call({...site.proxy(),authorization:'Bearer rssd_at_'+'x'.repeat(43)}),'account_token_invalid',401);
 // The browser's session is not a client's sign-in: pages do not call these routes.
 await refused(f.storage.status(site.siteId,user.headers),'account_token_invalid',401);
 await refused(call({authorization:mac.headers().authorization,'x-rssd-client-ip':'203.0.113.7'}),'service_unavailable',403);
 await refused(call({...mac.headers(),'x-rssd-site-token':'rssd_site_wrong'}),'service_unavailable',403);
 // A sign-in needs no registered device for it.
 assert.equal((await mac.write(body.writes)).results[0].version,1);
 // A token is good on its own site only.
 const sister=await f.site();await refused(f.storage.status(sister.siteId,{...sister.proxy(),authorization:mac.headers().authorization}),'account_token_invalid',401);
 // A site without the service has none, and switching it off keeps what is stored for when it is on again.
 const plain=await f.site({storage:false}),there=await (await plain.browser()).signIn();
 await refused(there.status(),'service_unavailable',403);
 await f.storage.save(f.owner,site.siteId,{enabled:false});await refused(mac.status(),'service_unavailable',403);
 await f.storage.save(f.owner,site.siteId,{enabled:true});assert.equal((await mac.status()).objects,1);
});

test('an account that is deleted leaves nothing, and a write that was on its way stores nothing',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone}=await pair(f,site);
 await mac.write([put('settings','main',0),put('phrases','a',0)]);await mac.write([gone('phrases','a',1)]);
 // The call had passed the check of its token when the account was deleted.
 const passed=await f.storage.caller(site.siteId,phone.headers());
 await f.accounts.deleteAccount(site.siteId,mac.headers(),{},{password:PASSWORD});
 assert.equal(await standing(user),null);assert.deepEqual(await rows('SELECT "objectId" FROM rssd_storage_objects WHERE "accountId"=$1',user.accountId),[]);
 await refused(phone.status(),'account_token_invalid',401);
 const caller=f.storage.caller;f.storage.caller=async()=>passed;
 try{
  await refused(f.storage.write(site.siteId,phone.headers(),{epoch:1,writes:[put('settings','late',0)]}),'account_token_invalid',401);
  await refused(f.storage.reset(site.siteId,phone.headers(),{epoch:1}),'account_token_invalid',401);
 }finally{f.storage.caller=caller;}
 assert.equal(await standing(user),null);assert.deepEqual(await rows('SELECT "objectId" FROM rssd_storage_objects WHERE "accountId"=$1',user.accountId),[]);
});

test('a device that was removed neither writes nor empties the storage with what it had asked before',async()=>{
 const f=await start(),site=await f.site(),{user,mac,phone}=await pair(f,site),a=device(),b=device({platform:'ios'});
 await mac.register(a.record(1));await phone.register(b.record(1));await mac.write([put('settings','main',0)]);
 const over=call=>refused(call,'account_token_invalid',401),calls=client=>[over(client.write([put('settings','late',0)])),over(client.reset())];
 // The phone's calls had passed the look at their token and wait for their turn when the phone is removed.
 const turn=ahead(f.services,'storage:'+site.siteId+':'+user.accountId),late=calls(phone);await turn.waiting(2);
 assert.deepEqual(await mac.remove(b.id),{removed:true});await turn.end();await Promise.all(late);
 // The same when it is their turn while the sign-in is being ended.
 const pad=await user.signIn(),held=await beside(base.pool);
 try{
  await held.query('SELECT id FROM rssd_accounts WHERE id=$1 FOR UPDATE',user.accountId);
  const asked=calls(pad);await held.blocked();
  await held.query('UPDATE rssd_account_sessions SET "revokedAt"=CURRENT_TIMESTAMP WHERE id=$1',await pad.sessionId());
  await held.end('COMMIT');await Promise.all(asked);
 }finally{await held.end();}
 assert.deepEqual((await mac.changes()).changes.map(item=>item.id),['main']);assert.equal((await mac.status()).epoch,1);
});

test('the owner switches storage on for a site that has accounts, sets its limits and sees what it holds',async()=>{
 const f=await start(),site=await f.site({storage:false});
 const saved=await f.storage.save(f.owner,site.siteId,{workspaceId:'research',enabled:true,settings:{maxObjects:100}});
 assert.deepEqual(saved,{siteId:site.siteId,service:'storage',workspaceId:'research',enabled:true,settings:{maxObjectBytes:262144,maxObjects:100,maxBytes:33554432,keepLapsedDays:90,writesPerMinute:60}});
 // A setting left out stays as it was, and so does the switch.
 assert.deepEqual((await f.storage.save(f.owner,site.siteId,{settings:{keepLapsedDays:30}})).settings,{...saved.settings,keepLapsedDays:30});
 assert.equal((await f.storage.save(f.owner,site.siteId,{})).enabled,true);
 for(const bad of [{maxObjectBytes:1023},{maxObjectBytes:2097153},{maxObjects:0},{maxObjects:100001},{maxBytes:1023},{keepLapsedDays:-1},{keepLapsedDays:3651},{keepLapsedDays:1.5},{keepLapsedDays:'90'},{writesPerMinute:0},{writesPerMinute:601},{unknown:1},
  {maxObjectBytes:4096,maxBytes:2048}])await refused(f.storage.save(f.owner,site.siteId,{settings:bad}),'invalid_request',400);
 assert.throws(()=>settings([]),{code:'invalid_request'});
 // What the overview says of the site: accounts that store something, their objects and bytes. Tombstones are not counted.
 const one=await pair(f,site),two=await pair(f,site),none=await pair(f,site);
 await one.mac.write([put('c','a',0,100),put('c','b',0,50)]);await one.mac.write([gone('c','b',1)]);await two.mac.write([put('c','a',0,30)]);
 await none.mac.write([put('c','a',0,10)]);await none.mac.write([gone('c','a',1)]);
 const shown=(await f.storage.overview(f.owner)).get(site.siteId);
 assert.deepEqual(shown,{workspaceId:'research',enabled:true,settings:{...saved.settings,keepLapsedDays:30},accounts:2,objects:2,bytes:130});
 // Objects are an account's: a site without the account service cannot have storage on.
 const bare=newSite();await f.services.saveAccess(f.owner,bare,{home:'https://bare.example',timezone:'UTC'});
 await refused(f.storage.save(f.owner,bare,{workspaceId:'research',enabled:true}),'site_account_required',409);
 assert.equal((await f.storage.save(f.owner,bare,{workspaceId:'research',enabled:false})).enabled,false);
 assert.deepEqual((await f.storage.overview(f.owner)).get(bare),{workspaceId:'research',enabled:false,settings:{maxObjectBytes:262144,maxObjects:5000,maxBytes:33554432,keepLapsedDays:90,writesPerMinute:60},accounts:0,objects:0,bytes:0});
 // Only the owner, and only of the organization the site belongs to.
 await assert.rejects(f.storage.save({...f.owner,admin:false},site.siteId,{enabled:false}));await assert.rejects(f.storage.overview({...f.owner,admin:false}));
 const stranger=await start();assert.equal((await stranger.storage.overview(stranger.owner)).has(site.siteId),false);
 await refused(stranger.storage.save(stranger.owner,site.siteId,{workspaceId:'research',enabled:false}),'site_access_required',409);
});
