'use strict';
// linux.do as an outside platform: who a request or a sign-in belongs to there.
// This file is the only place that knows linux.do; the AI relay and the account
// service see a platform id and a user id. Design: docs/app-platform-callers.md
// in the rssd repository.
//
// Mini apps. A linux.do mini app calls a site's reviewed endpoint from the
// forum's pages, and the forum adds `Authorization: Bearer <JWT>` that it signed.
// verifyRequest is a port of verifyPlatformRequest in @discourse-mini-app/sdk
// 0.4.0 (server.mjs, linux-do/mapp-developer-guide at 44141fb): compare the two
// when the SDK changes. Every failure is the same error, whichever check it was.
const {createHash,createPublicKey,verify}=require('node:crypto');
const p=require('./protocol.cjs');

const ID='linuxdo',ISSUER='https://linux.do',JWKS_PATH='/mini-app-api/jwks',TOKEN_TYPE='mini-app-access+jwt';
const SCOPES=['network.request','network.websocket'],CHANNELS=['production','sandbox'],METHODS=['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'];

class PlatformAuthError extends Error{constructor(reason='invalid'){super('Invalid platform request');this.code='INVALID_PLATFORM_REQUEST';this.reason=reason;}}
const bad=reason=>{throw new PlatformAuthError(reason);};

// Canonical unpadded base64url only: what decodes must encode back to the same text.
function decode(text){
 if(typeof text!=='string'||!/^[A-Za-z0-9_-]+$/.test(text))bad();
 const bytes=Buffer.from(text,'base64url');if(bytes.toString('base64url')!==text)bad();
 return bytes;
}
const json=text=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(decode(text)));

// A trusted verification key is a P-256 public key. Anything carrying a private part is refused.
function publicKey(jwk){
 if(!jwk||typeof jwk!=='object'||Array.isArray(jwk)||Object.hasOwn(jwk,'d')||jwk.kty!=='EC'||jwk.crv!=='P-256')bad();
 let key;try{key=createPublicKey({key:{kty:'EC',crv:'P-256',x:jwk.x,y:jwk.y},format:'jwk'});}catch{bad();}
 if(key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1')bad();
 return key;
}
// A token names its key by the SHA-256 of the key's SPKI encoding; the Center works it out itself.
const keyId=key=>createHash('sha256').update(key.export({type:'spki',format:'der'})).digest('hex');

function parseUrl(value){
 const text=typeof value==='string'?value:value instanceof URL?value.href:bad();
 if(text.length>16384||/[^\x21-\x7e]|\\|#/.test(text)||/%(?![0-9a-f]{2})/i.test(text))bad();
 const parsed=new URL(text);
 if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.port!==''&&(Number(parsed.port)<1||Number(parsed.port)>65535))bad();
 const mark=text.indexOf('?'),rawPath=text.match(/^https:\/\/[^/?#]*([^?#]*)/i)?.[1];
 // A path the parser would rewrite (dot segments, characters it escapes) is not the reviewed path.
 if(rawPath===undefined||(rawPath||'/')!==parsed.pathname)bad();
 return {parsed,query:mark<0?'':text.slice(mark+1)};
}
// The token is for one reviewed endpoint: same origin and path as the request, and
// only declared keys after the endpoint's fixed query.
function matchEndpoint(htu,queryKeys,url,audience){
 if(typeof htu!=='string'||htu.length>16384)bad();
 const reviewed=parseUrl(htu),actual=parseUrl(url);
 if(reviewed.parsed.searchParams.has('mini_app_token')||reviewed.parsed.origin!==audience||actual.parsed.origin!==reviewed.parsed.origin||actual.parsed.pathname!==reviewed.parsed.pathname)bad();
 if(!Array.isArray(queryKeys))bad();
 const declared=new Set();
 for(const key of queryKeys){
  if(typeof key!=='string'||!/^[A-Za-z0-9_.-]{1,64}$/.test(key)||key==='mini_app_token'||declared.has(key)||reviewed.parsed.searchParams.has(key))bad();
  declared.add(key);
 }
 let extra='';
 if(actual.query!==reviewed.query){
  if(reviewed.query&&!actual.query.startsWith(reviewed.query+'&'))bad();
  extra=reviewed.query?actual.query.slice(reviewed.query.length+1):actual.query;
  if(!extra)bad();
 }
 const params=new URLSearchParams(extra);
 if(params.toString()!==extra)bad();
 const seen=new Set();
 for(const [key] of params){if(!declared.has(key)||seen.has(key))bad();seen.add(key);}
}

// keys: Map of key id to KeyObject, every one already trusted. channels: the ones this site lets in.
// url: the request as the forum saw it, built from trusted configuration and never from Host or forwarding headers.
function verifyRequest({authorization,keys,issuer,audience,appId,channels=['production'],scope='network.request',method,url,now}){
 try{
  if(typeof authorization!=='string'||authorization.length>131079||!authorization.startsWith('Bearer ')||typeof issuer!=='string'||typeof audience!=='string'||typeof appId!=='string'
   ||!SCOPES.includes(scope)||!Array.isArray(channels)||!channels.length||channels.some(channel=>!CHANNELS.includes(channel))||!METHODS.includes(method))bad();
  const parts=authorization.slice(7).split('.');if(parts.length!==3)bad();
  const header=json(parts[0]),claims=json(parts[1]);
  if(!header||header.alg!=='ES256'||header.typ!==TOKEN_TYPE||header.jku||header.jwk||header.x5u||header.crit)bad();
  const key=typeof header.kid==='string'?keys.get(header.kid):undefined;
  // The caller may fetch the forum's keys once more before giving up on a key it has not seen.
  if(!key)bad('unknown-key');
  const signature=decode(parts[2]);
  if(signature.length!==64||!verify('sha256',Buffer.from(parts[0]+'.'+parts[1]),{key,dsaEncoding:'ieee-p1363'},signature))bad();
  const time=Math.floor(now??Date.now()/1000),c=claims;
  if(!c||c.iss!==issuer||c.aud!==audience||c.app_id!==appId||!channels.includes(c.channel)
   ||typeof c.sub!=='string'||!/^[1-9][0-9]{0,19}$/.test(c.sub)
   ||Object.hasOwn(c,'trust_level')&&(typeof c.trust_level!=='number'||!Number.isInteger(c.trust_level)||c.trust_level<0||c.trust_level>4)
   ||typeof c.version!=='string'||!/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(c.version)
   ||!Array.isArray(c.scopes)||c.scopes.length!==1||c.scopes[0]!==scope
   ||![c.iat,c.nbf,c.exp,time].every(Number.isSafeInteger)||c.exp<=c.iat||c.exp-c.iat>900||c.iat>time+5||c.nbf>time+5||c.nbf>c.iat||c.iat-c.nbf>5||c.exp<=time
   ||typeof c.jti!=='string'||!/^[A-Za-z0-9_-]{16,128}$/.test(c.jti)||c.htm!==method||typeof c.htu!=='string')bad();
  matchEndpoint(c.htu,c.query_keys,url,audience);
  return {subject:c.sub,channel:c.channel,version:c.version,trustLevel:Object.hasOwn(c,'trust_level')?c.trust_level:null,expires:c.exp};
 }catch(error){throw error instanceof PlatformAuthError?error:new PlatformAuthError();}
}

// The forum's verification keys, fetched from its fixed address and kept in memory.
// Nothing in a token chooses where keys come from.
class LinuxdoPlatform{
 constructor({fetchImpl=fetch,now=Date.now,issuer=ISSUER,refreshMs=6*3600000,cooldownMs=60000,keepMs=3600000,timeoutMs=5000}={}){
  this.id=ID;this.fetch=fetchImpl;this.now=now;this.issuer=issuer;this.refreshMs=refreshMs;this.cooldownMs=cooldownMs;this.keepMs=keepMs;this.timeoutMs=timeoutMs;
  this.keys=new Map();this.fetchedAt=null;this.attemptedAt=null;this.loading=null;
 }
 async download(){
  const response=await this.fetch(this.issuer+JWKS_PATH,{headers:{accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(this.timeoutMs)});
  if(!response.ok)throw Error('The forum answered '+response.status);
  const text=await response.text();if(text.length>65536)throw Error('The key set is too large');
  const list=JSON.parse(text)?.keys;
  if(!Array.isArray(list)||!list.length||list.length>8)throw Error('Invalid key set');
  return list.map(publicKey);
 }
 // One download at a time, whoever asks. A key the forum no longer lists is kept for a while,
 // so tokens signed just before a rotation still work until they expire.
 refresh(){
  this.loading??=(async()=>{
   const at=this.now();this.attemptedAt=at;
   try{
    const fresh=new Map((await this.download()).map(key=>[keyId(key),{key,goneAt:null}]));
    for(const [id,entry] of this.keys)if(!fresh.has(id)){const goneAt=entry.goneAt??at;if(at-goneAt<this.keepMs)fresh.set(id,{key:entry.key,goneAt});}
    this.keys=fresh;this.fetchedAt=at;return true;
   }catch{return false;}finally{this.loading=null;}
  })();
  return this.loading;
 }
 async trusted({unknown=false}={}){
  const at=this.now(),stale=this.fetchedAt===null||at-this.fetchedAt>this.refreshMs,cool=this.attemptedAt===null||at-this.attemptedAt>=this.cooldownMs;
  // A bad token must not send every request to the forum: after a try, wait before the next.
  if((stale||unknown)&&cool)await this.refresh();
  // Without any trusted key a request cannot be judged, and it is never let through unjudged.
  if(!this.keys.size)p.fail('暂时无法校验授权，请稍后再试',503,'platform_auth_unavailable');
  // A key the forum dropped is forgotten once its last tokens have expired, whether or not a download came since.
  return new Map([...this.keys].filter(([,entry])=>entry.goneAt===null||this.now()-entry.goneAt<this.keepMs).map(([id,entry])=>[id,entry.key]));
 }
 // settings: the site's {appId, sandbox}. home: the site's registered origin, which is the token's audience.
 // path: the fixed site path of the route that was called.
 async identify({authorization,home,path,method='POST',settings}){
  const input={authorization,issuer:this.issuer,audience:home,appId:settings.appId,channels:settings.sandbox?CHANNELS:['production'],method,url:home+path,now:Math.floor(this.now()/1000)};
  const refuse=()=>p.fail('授权校验没有通过，请刷新页面后再试',401,'platform_auth_failed');
  let identity;
  try{identity=verifyRequest({...input,keys:await this.trusted()});}
  catch(error){
   if(!(error instanceof PlatformAuthError))throw error;
   if(error.reason!=='unknown-key')refuse();
   try{identity=verifyRequest({...input,keys:await this.trusted({unknown:true})});}
   catch(again){if(again instanceof PlatformAuthError)refuse();throw again;}
  }
  return {platform:ID,subject:identity.subject,channel:identity.channel,version:identity.version,trustLevel:identity.trustLevel};
 }
}

// Sign-in ("用 LINUX DO 登录"): LINUX DO Connect, the forum's OAuth service.
// CHECKED against Connect's public discovery document
// (https://connect.linux.do/.well-known/openid-configuration, read 2026-12-22):
//  - the three addresses below (authorization, token and userinfo endpoints);
//  - the token endpoint takes the application's id and secret as HTTP Basic
//    (client_secret_basic), and the only response type is `code`;
//  - `username` and `active` are among the claims it names.
// And against the application form in Connect: one application has one callback
// address, so each site registers its own.
// STILL ASSUMED, from two open integrations (new-api oauth/linuxdo.go, wr.do
// auth.config.ts) and not from Connect's own documentation, which sits behind a
// challenge page. Change them here only:
//  - the token answer is JSON with `access_token`;
//  - the user answer has a numeric `id`, and that number is the forum's user id
//    (the discovery document names `sub`, not `id`; whether they are the same
//    value, and the same as a mini-app token's `sub`, is not known);
//  - a request with no `scope` is granted (the scopes it names are openid,
//    profile and email);
//  - `state` comes back unchanged on the callback.
// Choices: the visitor is read from the user call over TLS, not from an id_token,
// so there is no second key set to fetch and no dependence on the shape of `sub`.
// PKCE (S256 is supported) is not used: the application has a secret and `state`
// is bound to the browser. `active: false` refuses the sign-in; `silenced` and
// `trust_level` are not read, as this version does not tell forum users apart
// by standing (an application's minimum level is set in Connect itself).
// Not used: refresh tokens, revocation; the access token is dropped after one call.
const CONNECT=Object.freeze({authorize:'https://connect.linux.do/oauth2/authorize',token:'https://connect.linux.do/oauth2/token',user:'https://connect.linux.do/api/user'});
const CONNECT_FIELDS=Object.freeze({id:'id',name:'username',active:'active'});
const MAX_ANSWER=65536;

class LinuxdoConnect{
 constructor({fetchImpl=fetch,timeoutMs=8000,endpoints=CONNECT}={}){this.id=ID;this.name='LINUX DO';this.fetch=fetchImpl;this.timeoutMs=timeoutMs;this.endpoints=endpoints;}
 // Where the visitor's browser goes to agree.
 authorizeUrl({clientId,redirectUri,state}){
  const url=new URL(this.endpoints.authorize);
  url.searchParams.set('response_type','code');url.searchParams.set('client_id',clientId);url.searchParams.set('redirect_uri',redirectUri);url.searchParams.set('state',state);
  return url.toString();
 }
 // One JSON answer from the platform: never a redirect followed, never more than MAX_ANSWER, never longer than the timeout.
 async ask(url,init){
  const unavailable=()=>p.fail('暂时连不上 LINUX DO，请稍后再试',503,'account_identity_unavailable');
  let response,text;
  try{
   response=await this.fetch(url,{...init,redirect:'manual',signal:AbortSignal.timeout(this.timeoutMs)});
   if(response.status>=500||response.status===429)unavailable();
   text=await response.text();
  }catch(error){if(error instanceof p.ProtocolError)throw error;unavailable();}
  // The code was not good, the application's secret is wrong, or the platform changed its interface.
  const refused=()=>p.fail('LINUX DO 登录没有完成，请再试一次',502,'account_identity_failed');
  if(response.status!==200||text.length>MAX_ANSWER)refused();
  try{const body=JSON.parse(text);if(!body||typeof body!=='object'||Array.isArray(body))refused();return body;}catch(error){if(error instanceof p.ProtocolError)throw error;refused();}
 }
 // Trades the code for who the visitor is on the platform. The access token is used once and not kept.
 async profile({clientId,clientSecret,code,redirectUri}){
  const granted=await this.ask(this.endpoints.token,{method:'POST',
   headers:{authorization:'Basic '+Buffer.from(clientId+':'+clientSecret).toString('base64'),'content-type':'application/x-www-form-urlencoded',accept:'application/json'},
   body:new URLSearchParams({grant_type:'authorization_code',code,redirect_uri:redirectUri}).toString()});
  const token=granted.access_token;
  if(typeof token!=='string'||!/^[\x21-\x7e]{1,4096}$/.test(token))p.fail('LINUX DO 登录没有完成，请再试一次',502,'account_identity_failed');
  const user=await this.ask(this.endpoints.user,{method:'GET',headers:{authorization:'Bearer '+token,accept:'application/json'}});
  const id=user[CONNECT_FIELDS.id],subject=typeof id==='number'&&Number.isSafeInteger(id)?String(id):id;
  if(typeof subject!=='string'||!/^[1-9][0-9]{0,19}$/.test(subject))p.fail('LINUX DO 登录没有完成，请再试一次',502,'account_identity_failed');
  const name=user[CONNECT_FIELDS.name],label=typeof name==='string'&&name.trim()?name.replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,100):subject;
  // Only an explicit false refuses: a missing field is the platform's interface having changed, not the user's state.
  return {subject,label:label||subject,active:user[CONNECT_FIELDS.active]!==false};
 }
}

module.exports={LinuxdoPlatform,LinuxdoConnect,PlatformAuthError,verifyRequest,publicKey,keyId,ID,ISSUER,JWKS_PATH,TOKEN_TYPE,CONNECT};
