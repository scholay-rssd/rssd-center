'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const {open,setup,refused,NOW,DAY,HOUR}=require('./site-clients.test.fixture.cjs'),{SiteRecords}=require('./site-records.cjs');
let base;before(async()=>{base=await open();});after(async()=>{if(base)await base.close();});
const rows=(sql,...args)=>base.db.$queryRawUnsafe(sql,...args);

// An organization with one site, what is on record of it, and rows written as of some days ago.
async function start(){
 const f=await setup(base.db,base.store),{siteId}=await f.site(),records=new SiteRecords(base.store,f.services),{orgId}=f.owner;
 await rows('DELETE FROM rssd_audit WHERE "orgId"=$1',orgId);
 const day=ago=>new Date(f.now()-ago*DAY).toISOString().slice(0,10);
 return {...f,siteId,records,day,
  audit:(action,ago)=>rows('INSERT INTO rssd_audit ("orgId",id,actor,action,payload,"createdAt") VALUES ($1,$2,$3,$4,$5::jsonb,$6::timestamptz)',orgId,randomUUID(),'account:x',action,'{}',new Date(f.now()-ago*DAY).toISOString()),
  count:ago=>rows('INSERT INTO rssd_ai_usage ("siteId",day,subject,"signedIn",model,"ownKey",requests) VALUES ($1,$2,$3,true,$4,false,1)',siteId,day(ago),randomUUID(),'fast'),
  actions:async()=>(await rows('SELECT action FROM rssd_audit WHERE "orgId"=$1 ORDER BY "createdAt",action',orgId)).map(row=>row.action),
  days:async()=>(await rows('SELECT day FROM rssd_ai_usage WHERE "siteId"=$1 ORDER BY day',siteId)).map(row=>row.day)};
}

// What an organization whose sites keep no compliance records has of those (site-compliance.db.test.cjs has the others).
const none={refusals:{count:0,oldest:null},calls:{count:0,oldest:null},counted:100000};

test('until the owner sets a period, nothing on record is deleted, however old',async()=>{
 const f=await start();await f.audit('account.sign-in',2000);await f.count(2000);
 assert.deepEqual(await f.records.overview(f.owner),{days:null,suggested:190,least:30,audit:{count:1,oldest:new Date(NOW-2000*DAY).toISOString()},usage:{count:1,oldest:f.day(2000)},...none});
 await f.records.sweep();f.advance(2*HOUR);await f.records.sweep();
 assert.deepEqual(await f.actions(),['account.sign-in']);assert.deepEqual(await f.days(),[f.day(2000)]);
 // An organization with nothing on record.
 const empty=await start();assert.deepEqual(await empty.records.overview(empty.owner),{days:null,suggested:190,least:30,audit:{count:0,oldest:null},usage:{count:0,oldest:null},...none});
});

test('with a period, what is older goes, and only what the site services recorded',async()=>{
 const f=await start(),other=await start();
 for(const each of [f,other]){
  await each.audit('account.register',191);await each.audit('storage.reset',191);await each.audit('account.sign-in',189);
  // Editorial work is on record in the same table, and the Center reads it back.
  await each.audit('work.submit',2000);await each.audit('mcp.accounts',2000);await each.audit('accounting.export',2000);
  await each.count(191);await each.count(190);await each.count(1);
 }
 const kept=['accounting.export','mcp.accounts','work.submit','account.sign-in'];
 assert.equal((await f.records.save(f.owner,{days:190})).days,190);await f.records.sweep();
 assert.deepEqual(await f.actions(),kept);assert.deepEqual(await f.days(),[f.day(190),f.day(1)]);
 const seen=await f.records.overview(f.owner);assert.equal(seen.days,190);assert.equal(seen.audit.count,1);assert.deepEqual(seen.usage,{count:2,oldest:f.day(190)});
 // The other organization set none.
 assert.equal((await other.actions()).length,6);assert.equal((await other.days()).length,3);
 // It looks once an hour, and again at once when the period changes.
 await f.audit('account.revoke',300);f.advance(HOUR-1);await f.records.sweep();assert((await f.actions()).includes('account.revoke'));
 f.advance(1);await f.records.sweep();assert.deepEqual(await f.actions(),kept);
 await f.records.save(f.owner,{days:30});await f.records.sweep();assert(!(await f.actions()).includes('account.sign-in'));assert.deepEqual(await f.days(),[new Date(NOW-DAY).toISOString().slice(0,10)]);
 // Taken back, nothing more is deleted.
 assert.equal((await f.records.save(f.owner,{days:null})).days,null);await f.audit('account.revoke',300);f.advance(2*HOUR);await f.records.sweep();
 assert((await f.actions()).includes('account.revoke'));
});

test('there can be very many calls, and they are counted only so far',async()=>{
 const f=await start(),add=(from,to)=>rows(`INSERT INTO rssd_ai_calls ("siteId",at,subject,"callerKind",ip,model,"ownKey",outcome,ms) SELECT $1,$2::timestamptz+make_interval(secs=>i),'x','visitor','203.0.113.7','fast',false,'answered',1 FROM generate_series($3::integer,$4::integer) i`,
  f.siteId,new Date(NOW-DAY).toISOString(),from,to),calls=async()=>(await f.records.overview(f.owner)).calls,oldest=new Date(NOW-DAY).toISOString();
 await add(0,9);assert.deepEqual(await calls(),{count:10,oldest});await add(10,100009);assert.deepEqual(await calls(),{count:100000,oldest});
});

test('only the owner sets the period, and it is a whole number of days from 30 to 3650',async()=>{
 const f=await start();
 for(const input of [undefined,null,[],{},{days:'190'},{days:29},{days:3651},{days:190.5},{days:0}])await assert.rejects(async()=>f.records.save(f.owner,input),{status:400});
 for(const days of [30,3650])assert.equal((await f.records.save(f.owner,{days})).days,days);
 const editor={orgId:f.owner.orgId,userId:'editor',admin:false,workspaceIds:['research']};
 await refused(f.records.overview(editor),'forbidden',403);await refused(f.records.save(editor,{days:190}),'forbidden',403);
 assert.equal((await f.records.overview(f.owner)).days,3650);
});
