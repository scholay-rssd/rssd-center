'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{generateKeyPairSync,sign,randomBytes}=require('node:crypto');
const {LinuxdoPlatform,PlatformAuthError,verifyRequest,publicKey,keyId,TOKEN_TYPE}=require('./platform-linuxdo.cjs');

const HOME='https://site.example',PATH='/api/ai/platform/linuxdo/chat',APP='0195f3a0-0000-7000-8000-000000000001',NOW=1797912000;
const b64=value=>Buffer.from(typeof value==='string'?value:JSON.stringify(value)).toString('base64url');
// A forum: a P-256 key pair, the key set it publishes, and tokens signed the way the forum signs them.
function forum(){
 const {publicKey:pub,privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),jwk=pub.export({format:'jwk'}),kid=keyId(pub);
 const token=(claims={},header={})=>{
  const head=b64({alg:'ES256',typ:TOKEN_TYPE,kid,...header});
  const body=b64({iss:'https://linux.do',aud:HOME,sub:'12345',trust_level:2,app_id:APP,version:'1.0.0',channel:'production',scopes:['network.request'],
   iat:NOW-10,nbf:NOW-10,exp:NOW+600,jti:randomBytes(16).toString('hex'),htm:'POST',htu:HOME+PATH,query_keys:[],...claims});
  return 'Bearer '+head+'.'+body+'.'+sign('sha256',Buffer.from(head+'.'+body),{key:privateKey,dsaEncoding:'ieee-p1363'}).toString('base64url');
 };
 return {pub,jwk,kid,token,keys:new Map([[kid,pub]]),jwks:{keys:[{...jwk,alg:'ES256',use:'sig',kid}]}};
}
const check=(f,authorization,extra={})=>verifyRequest({authorization,keys:f.keys,issuer:'https://linux.do',audience:HOME,appId:APP,method:'POST',url:HOME+PATH,now:NOW,...extra});
const refused=fn=>assert.throws(fn,error=>error instanceof PlatformAuthError&&error.message==='Invalid platform request');

test('a token the forum signed for this site, application and endpoint names its user',()=>{
 const f=forum();
 assert.deepEqual(check(f,f.token()),{subject:'12345',channel:'production',version:'1.0.0',trustLevel:2,expires:NOW+600});
 // Older issuers leave the trust level out; it is not made up.
 assert.equal(check(f,f.token({trust_level:undefined})).trustLevel,null);
});

test('every claim is checked, and every failure reads the same',()=>{
 const f=forum();
 for(const claims of [{iss:'https://linux.do/'},{iss:'https://other.example'},{aud:'https://other.example'},{aud:HOME+'/'},{app_id:'0195f3a0-0000-7000-8000-000000000002'},
  {sub:'0'},{sub:12345},{sub:'12a'},{sub:'1'.repeat(21)},{trust_level:5},{trust_level:'2'},{trust_level:1.5},{version:''},{version:'-1'},
  {scopes:['network.websocket']},{scopes:['network.request','network.websocket']},{scopes:'network.request'},
  {exp:NOW},{exp:NOW-1},{iat:NOW-10,exp:NOW+900},{iat:NOW+6,nbf:NOW+6,exp:NOW+60},{nbf:NOW-9},{nbf:NOW-20},{iat:1.5},{exp:'soon'},
  {jti:'short'},{jti:'has space in it!!!'},{htm:'GET'},{htu:HOME+'/api/ai/chat'},{htu:'https://other.example'+PATH},{htu:'http://site.example'+PATH},
  {htu:HOME+PATH+'?mini_app_token=x'},{htu:HOME+'/api/ai/platform/../platform/linuxdo/chat'},{htu:HOME+PATH+'#x'},{query_keys:'none'},{query_keys:['mini_app_token']},{query_keys:['a','a']},
  {channel:'sandbox'},{channel:'staging'}])refused(()=>check(f,f.token(claims)));
 for(const header of [{alg:'none'},{alg:'HS256'},{typ:'JWT'},{jku:'https://other.example/keys'},{jwk:f.jwk},{x5u:'https://other.example'},{crit:['x']},{kid:'0'.repeat(64)},{kid:undefined}])refused(()=>check(f,f.token({},header)));
 for(const authorization of [undefined,'','Bearer','Bearer a.b','Bearer a.b.c.d','bearer '+f.token().slice(7),f.token().slice(7),f.token()+'=',f.token().replace(/.$/,'!')])refused(()=>check(f,authorization));
 // The request itself must be the reviewed one.
 for(const extra of [{method:'GET'},{url:HOME+'/api/ai/chat'},{url:HOME+PATH+'?x=1'},{url:'https://other.example'+PATH},{audience:'https://other.example'},{appId:'other'},{issuer:'https://other.example'},{now:NOW+601}])refused(()=>check(f,f.token(),extra));
});

test('a signature from another key, or over other claims, is refused',()=>{
 const f=forum(),other=forum();
 refused(()=>check(f,other.token()));
 // Another key that claims the trusted key's id.
 refused(()=>check(f,other.token({},{kid:f.kid})));
 const [head,body,signature]=f.token().slice(7).split('.'),forged=b64({...JSON.parse(Buffer.from(body,'base64url')),sub:'1'});
 refused(()=>check(f,'Bearer '+head+'.'+forged+'.'+signature));
 // A key the caller has not seen says so, so the caller may fetch the forum's keys once more.
 assert.throws(()=>check(f,other.token()),error=>error.reason==='unknown-key');
});

test('the sandbox channel is let in only where it is switched on',()=>{
 const f=forum(),token=f.token({channel:'sandbox'});
 refused(()=>check(f,token));
 assert.equal(check(f,token,{channels:['production','sandbox']}).channel,'sandbox');
 assert.equal(check(f,f.token(),{channels:['production','sandbox']}).channel,'production');
});

test('only declared query keys may follow the reviewed address',()=>{
 const f=forum();
 refused(()=>check(f,f.token(),{url:HOME+PATH+'?room=1'}));
 assert.equal(check(f,f.token({query_keys:['room']}),{url:HOME+PATH+'?room=1'}).subject,'12345');
 refused(()=>check(f,f.token({query_keys:['room']}),{url:HOME+PATH+'?room=1&room=2'}));
 refused(()=>check(f,f.token({query_keys:['room']}),{url:HOME+PATH+'?other=1'}));
});

test('only a P-256 public key is trusted',()=>{
 const f=forum(),{privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
 assert.equal(keyId(publicKey(f.jwk)),f.kid);
 assert.throws(()=>publicKey(privateKey.export({format:'jwk'})),PlatformAuthError);
 assert.throws(()=>publicKey(generateKeyPairSync('ec',{namedCurve:'secp384r1'}).publicKey.export({format:'jwk'})),PlatformAuthError);
 assert.throws(()=>publicKey({kty:'RSA',n:'x',e:'AQAB'}),PlatformAuthError);
 assert.throws(()=>publicKey(null),PlatformAuthError);
});

// A platform whose key set and clock the test moves.
function platform(first,options={}){
 const state={forum:first,now:NOW*1000,calls:[],down:false};
 const fetchImpl=async(url,init)=>{state.calls.push({url,redirect:init.redirect});if(state.down)throw Error('unreachable');return new Response(JSON.stringify(state.forum.jwks),{headers:{'content-type':'application/json'}});};
 const linuxdo=new LinuxdoPlatform({fetchImpl,now:()=>state.now,...options});
 const ask=(authorization,settings={})=>linuxdo.identify({authorization,home:HOME,path:PATH,settings:{appId:APP,sandbox:false,...settings}});
 return {state,linuxdo,ask};
}
const failed=(promise,code,status)=>assert.rejects(promise,error=>error.code===code&&error.status===status);

test('the forum\'s keys come from its fixed address and are kept',async()=>{
 const f=forum(),{state,ask}=platform(f);
 assert.deepEqual(await ask(f.token()),{platform:'linuxdo',subject:'12345',channel:'production',version:'1.0.0',trustLevel:2});
 await ask(f.token());await ask(f.token({sub:'7'}));
 assert.deepEqual(state.calls,[{url:'https://linux.do/mini-app-api/jwks',redirect:'error'}]);
 // A token cannot point at keys of its own.
 const other=forum();
 await failed(ask(other.token({iss:'https://other.example'},{jku:'https://other.example/keys'})),'platform_auth_failed',401);
 assert(state.calls.every(call=>call.url==='https://linux.do/mini-app-api/jwks'));
 // The keys are fetched again after their time.
 state.now+=6*3600000+1;await ask(f.token({iat:NOW+21600,nbf:NOW+21600,exp:NOW+21800}));assert.equal(state.calls.length,2);
});

test('an unknown key is looked up once, then not again for a while',async()=>{
 const f=forum(),{state,ask}=platform(f),stranger=forum();
 await ask(f.token());assert.equal(state.calls.length,1);
 // Inside the wait after a download, a stranger's token costs nothing.
 for(let i=0;i<5;i++)await failed(ask(stranger.token()),'platform_auth_failed',401);
 assert.equal(state.calls.length,1);
 state.now+=60000;
 await Promise.all([1,2,3].map(()=>failed(ask(stranger.token()),'platform_auth_failed',401)));
 assert.equal(state.calls.length,2);
 // A bad token that names no unknown key never causes a download.
 state.now+=60000;await failed(ask(f.token({aud:'https://other.example'})),'platform_auth_failed',401);assert.equal(state.calls.length,2);
});

test('a rotated key works at once, and the old one until its tokens have expired',async()=>{
 const old=forum(),{state,ask}=platform(old),next=forum();
 await ask(old.token());
 state.forum=next;state.now+=60000;
 assert.equal((await ask(next.token({sub:'9',iat:NOW+50,nbf:NOW+50,exp:NOW+600}))).subject,'9');
 assert.equal((await ask(old.token())).subject,'12345');
 // An hour on, the old key is forgotten.
 state.now+=3600000;const later=NOW+3660;
 await ask(next.token({iat:later,nbf:later,exp:later+60}));
 state.now+=60000;
 await failed(ask(old.token({iat:later,nbf:later,exp:later+600})),'platform_auth_failed',401);
});

test('without the forum\'s keys nothing is let through, and with them an outage is ridden out',async()=>{
 const f=forum(),{state,ask}=platform(f);
 state.down=true;
 await failed(ask(f.token()),'platform_auth_unavailable',503);
 state.down=false;state.now+=60000;
 assert.equal((await ask(f.token())).subject,'12345');
 state.down=true;state.now+=7*3600000;const later=NOW+25260;
 assert.equal((await ask(f.token({iat:later,nbf:later,exp:later+600}))).subject,'12345');
});

test('a key set that is not one is not trusted',async()=>{
 const f=forum(),{privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
 for(const jwks of [{keys:[]},{keys:[privateKey.export({format:'jwk'})]},{keys:'none'},{},{keys:Array(9).fill(f.jwk)}]){
  const {ask}=platform({...f,jwks});
  await failed(ask(f.token()),'platform_auth_unavailable',503);
 }
});
