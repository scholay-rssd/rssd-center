'use strict';
// What the tests of a client's services share (site-devices, site-relay, site-storage, site-events): a
// database, an organization with sites, clients that have signed their user in, and device records signed
// with keys made for the test. Needs a dedicated rssd_*test Postgres database, as the other database tests do.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{randomUUID,generateKeyPairSync,sign,randomBytes}=require('node:crypto');
const {RssdStore}=require('./store.cjs'),{SiteServices}=require('./site-services.cjs'),{SiteAccounts,challengeOf,plansWith}=require('./site-accounts.cjs');
const {SiteDevices,deviceIdOf}=require('./site-devices.cjs'),{SiteRelay}=require('./site-relay.cjs'),{SiteStorage}=require('./site-storage.cjs'),{SiteEvents}=require('./site-events.cjs');

const SECRET='test encryption key '.repeat(3),NOW=Date.parse('2026-12-14T04:00:00Z'),HOME='https://site.example',PASSWORD='correct horse battery';
const CLIENT={id:'ime',name:'输入法',redirectUris:['xsime://sign-in']},VERIFIER='v'.repeat(43);
const MINUTE=60000,HOUR=3600000,DAY=86400000;

// The database, opened once for a test file: call from its `before`, and close() from its `after`.
async function open(){
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('Tests require a dedicated rssd_*test database');
 const {Pool}=require('pg'),pool=new Pool({...config,max:8});
 const on=client=>({$queryRawUnsafe:async(sql,...values)=>(await client.query(sql,values)).rows,$executeRawUnsafe:async(sql,...values)=>(await client.query(sql,values)).rowCount});
 const db={...on(pool),$transaction:async fn=>{const client=await pool.connect();try{await client.query('BEGIN');const result=await fn(on(client));await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}}};
 for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(s=>s.trim()))await db.$executeRawUnsafe(sql);
 return {pool,db,store:new RssdStore(db),close:()=>pool.end()};
}

const refused=(promise,code,status,check)=>assert.rejects(promise,error=>{assert.equal(error.code,code,error.message);if(status)assert.equal(error.status,status);if(check)check(error);return true;});
const newSite=()=>'s'+randomUUID().replace(/-/g,'').slice(0,20);
const address=()=>'reader-'+randomUUID().slice(0,8)+'@mail.example';
// Opaque bytes as a client sends them: base64url without padding.
const bytes=size=>randomBytes(size).toString('base64url');
const messageId=()=>randomBytes(16).toString('base64url');

// A device: its two keys, and records signed with the first. `encoding` lets a test sign something that is not a record.
function device({platform='macos',name='书房的电脑',inboxRelay=''}={}){
 const {publicKey,privateKey}=generateKeyPairSync('ed25519'),signPub=publicKey.export({type:'spki',format:'der'}).subarray(12),kexPub=randomBytes(32);
 const text=value=>{const body=Buffer.from(value,'utf8'),size=Buffer.alloc(2);size.writeUInt16BE(body.length);return Buffer.concat([size,body]);};
 const encode=(seq,fields={})=>{
  const number=Buffer.alloc(8);number.writeBigUInt64BE(BigInt(seq));
  return Buffer.concat([Buffer.from([fields.version??1]),signPub,kexPub,number,text(fields.platform??platform),text(fields.name??name),text(fields.inboxRelay??inboxRelay)]);
 };
 const signed=encoding=>Buffer.concat([encoding,sign(null,Buffer.concat([Buffer.from('xsime-device-record-v1\0'),encoding]),privateKey)]);
 return {id:deviceIdOf(signPub),signPub,encode,signed,record:(seq=1,fields)=>signed(encode(seq,fields)).toString('base64url')};
}

// One organization. `site()` registers a site with its account service on and one client; `signIn()` gives a
// client's sign-in on it: the tokens and every call that client makes.
async function setup(db,store,{heartbeatMs=25000,maxStreams=300}={}){
 const owner={orgId:randomUUID(),userId:'owner',admin:true,workspaceIds:null};
 let now=NOW;
 await store.saveWorkspace(owner,{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[]}}]});
 const services=new SiteServices(store,{secret:SECRET,now:()=>now});
 // What the backend wires: every module tells the streams what changed. A test can wait for those looks to finish.
 const pokes=[],seen=[];let events;
 const changed=accountId=>{seen.push(accountId);pokes.push(events.poke(accountId));};
 const accounts=new SiteAccounts(store,services,{changed}),devices=new SiteDevices(store,services,accounts,{changed});
 const relay=new SiteRelay(store,services,{accounts,devices,arrived:changed}),storage=new SiteStorage(store,services,{accounts,changed,plans:()=>plansWith('sync')});
 events=new SiteEvents(store,services,accounts,{heartbeatMs,maxStreams,timer:false});
 const settled=async()=>{while(pokes.length)await pokes.shift();};
 // Each browser has a network address of its own: a site lets one address register only a few accounts an hour.
 let serial=0;const nextAddress=()=>'198.18.'+(Math.floor(serial/250)%250)+'.'+(1+serial++%250);
 const site=async({pool='readers',relay:relayOn=true,storage:storageOn=true,relaySettings={},storageSettings={},clients=[CLIENT]}={})=>{
  const siteId=newSite(),access=await services.saveAccess(owner,siteId,{home:HOME,timezone:'Asia/Shanghai'});
  await accounts.save(owner,siteId,{workspaceId:'research',enabled:true,settings:{pool,registration:true,clients}});
  if(relayOn)await relay.save(owner,siteId,{workspaceId:'research',enabled:true,settings:relaySettings});
  if(storageOn)await storage.save(owner,siteId,{workspaceId:'research',enabled:true,settings:storageSettings});
  const proxy=(ip='203.0.113.7')=>({'x-rssd-site-token':access.token,'x-rssd-client-ip':ip});
  // A browser page of the site, signed in to an account: what a client's sign-in goes through.
  const browser=async(email=address())=>{
   const from=nextAddress(),opened=await accounts.session(siteId,proxy(from),{}),cookies={[opened.cookie.name]:opened.cookie.value},headers={...proxy(from),origin:HOME,'x-rssd-csrf':opened.body.csrf};
   const keep=result=>{if(result.sessionCookie)cookies[result.sessionCookie.name]=result.sessionCookie.value;return result;};
   const exists=await db.$queryRawUnsafe('SELECT id FROM rssd_accounts WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3',owner.orgId,pool,email);
   keep(exists.length?await accounts.signIn(siteId,headers,cookies,{email,password:PASSWORD}):await accounts.register(siteId,headers,cookies,{email,password:PASSWORD}));
   const accountId=(await db.$queryRawUnsafe('SELECT id FROM rssd_accounts WHERE "orgId"=$1 AND "poolId"=$2 AND email=$3',owner.orgId,pool,email))[0].id;
   // A client's sign-in of this account: its tokens, and its calls with the access token.
   const signIn=async({ip='198.51.100.77',clientId=CLIENT.id}={})=>{
    const granted=await accounts.authorize(siteId,headers,cookies,{clientId,redirectUri:'xsime://sign-in',codeChallenge:challengeOf(VERIFIER),codeChallengeMethod:'S256',state:'state-0123456789'});
    const code=new URL(granted.body.callback).searchParams.get('code');
    let tokens=(await accounts.token(siteId,proxy(ip),{grantType:'authorization_code',code,codeVerifier:VERIFIER,clientId,redirectUri:'xsime://sign-in'})).body;
    const call=()=>({...proxy(ip),authorization:'Bearer '+tokens.accessToken});
    const sessionId=async()=>(await db.$queryRawUnsafe('SELECT id FROM rssd_account_sessions WHERE "accessHash"=$1',require('./protocol.cjs').hash(tokens.accessToken)))[0]?.id;
    return {accountId,siteId,headers:call,sessionId,get tokens(){return tokens;},
     refresh:async()=>{tokens=(await accounts.token(siteId,proxy(ip),{grantType:'refresh_token',refreshToken:tokens.refreshToken,clientId})).body;return tokens;},
     refreshWith:async refreshToken=>(await accounts.token(siteId,proxy(ip),{grantType:'refresh_token',refreshToken,clientId})).body,
     signOut:()=>accounts.tokenRevoke(siteId,proxy(ip),{refreshToken:tokens.refreshToken}),
     register:async signedRecord=>(await devices.register(siteId,call(),{signedRecord})).body.device,
     list:async()=>(await devices.list(siteId,call())).body,
     devices:async()=>(await devices.list(siteId,call())).body.devices,
     remove:async deviceId=>(await devices.remove(siteId,call(),{deviceId})).body,
     send:async body=>(await relay.send(siteId,call(),body)).body,
     inbox:async query=>(await relay.inbox(siteId,call(),query)).body,
     ack:async receipts=>(await relay.ack(siteId,call(),{receipts})).body,
     status:async()=>(await storage.status(siteId,call())).body,
     changes:async query=>(await storage.changes(siteId,call(),query)).body,
     write:async(writes,epoch=1)=>(await storage.write(siteId,call(),{epoch,writes})).body,
     reset:async(epoch=1)=>(await storage.reset(siteId,call(),{epoch})).body,
     listen:options=>events.open(siteId,call(),options)};
   };
   return {email,accountId,cookies,headers,signIn,
    // The page changes the password, or signs in again, and keeps the session it is given.
    password:async(current,password)=>keep(await accounts.changePassword(siteId,headers,cookies,{current,password})),
    again:async password=>keep(await accounts.signIn(siteId,headers,cookies,{email,password})),
    member:(until=null)=>accounts.setMembership(owner,accountId,{siteId,until}),
    endMembership:()=>accounts.endMembership(owner,accountId,{siteId})};
  };
  return {siteId,access,proxy,browser};
 };
 return {owner,services,accounts,devices,relay,storage,events,site,settled,seen,now:()=>now,advance:ms=>{now+=ms;}};
}

// A transaction of somebody else's, to force an order on calls that need its rows: `blocked(n)` resolves once
// `n` connections wait for it. Call `end` in any case, or the pool never closes.
async function beside(pool){
 const client=await pool.connect();await client.query('BEGIN');let open=true;
 const query=async(sql,...values)=>(await client.query(sql,values)).rows;
 return {query,
  blocked:async(n=1)=>{
   for(let tries=0;tries<300;tries++){
    if((await query('SELECT count(DISTINCT pid)::integer AS n FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))'))[0].n>=n)return;
    await new Promise(resolve=>setTimeout(resolve,10));
   }
   throw Error('Nobody waits for this transaction');
  },
  end:async(how='ROLLBACK')=>{if(!open)return;open=false;await client.query(how);client.release();}};
}
// Takes a key's turn (SiteServices.inTurn), so that calls which have come as far as that wait behind it: `waiting(n)`
// resolves once `n` of them do, and `end` lets them go on.
function ahead(services,key){
 const inTurn=services.inTurn.bind(services);let go,behind=0;
 const mine=inTurn(key,()=>new Promise(resolve=>{go=resolve;}));
 services.inTurn=(name,work)=>{if(name===key)behind++;return inTurn(name,work);};
 return {waiting:async(n=1)=>{for(let tries=0;behind<n;tries++){if(tries===300)throw Error('Nobody waits for this turn');await new Promise(resolve=>setTimeout(resolve,10));}},
  end:async()=>{delete services.inTurn;go();await mine;}};
}
// Whether a call answers within a time that is ample unless it waits for somebody.
const prompt=(promise,ms=3000)=>{let timer;return Promise.race([promise.then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]).finally(()=>clearTimeout(timer));};

// What a stream has sent so far, as [event, data] pairs. It reads without waiting: an event is in the queue as soon as it was pushed.
function drain(stream){
 const out=[];
 for(const chunk of stream.queue.splice(0)){const [,event,data]=/^event: (.*)\ndata: (.*)\n\n$/.exec(chunk.toString('utf8'));out.push([event,JSON.parse(data)]);}
 return out;
}
module.exports={open,setup,beside,ahead,prompt,refused,newSite,address,bytes,messageId,device,drain,CLIENT,SECRET,PASSWORD,NOW,MINUTE,HOUR,DAY};
