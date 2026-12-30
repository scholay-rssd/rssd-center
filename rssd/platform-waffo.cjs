'use strict';
// Waffo Pancake, the payment platform a site may sell its membership through, and whose prompt scan a site's AI
// may ask first. Everything the Center knows of that platform's wire is in this file: how a request to it is
// signed, how a checkout is opened, how a prompt is scanned, how a webhook is verified and what its events mean
// for a membership. site-payments.cjs decides what to do with them and never reads the platform's own fields.
// Written from the platform's public documentation (docs.waffo.ai) and tested against fakes only: nothing here
// has met the platform itself. What is still to be confirmed with a test-mode store:
//  1. The canonical string of a signed request takes the path without the host and without a query, and the body
//     exactly as sent.
//  2. Whether `chargeback.*` events always carry `data.paymentId`. Where one does not, the payment is looked for
//     by `data.orderId`.
//  3. The wire spelling of a chargeback's `status`. The platform passes it through from the payment channel and
//     calls it an open string; RESTORED is read from the names its dashboard shows.
//  4. That `data.orderMetadata` comes back with the values of the checkout's `metadata` as strings, unchanged.
//  5. What `scan-prompt` answers in test mode, and whether its limit of 100 calls a minute is one for the merchant
//     or one for each key.
//  6. readPayment: the documentation shows `payment(id:)` with the fields asked for here but for `createdAt`,
//     which it shows on the list of payments. It gives no single query for an order's `metadata`, and names no
//     values of `refundStatus`. So the order is asked for through `onetimeOrders` with a filter on its id, which
//     is a guess, in a call of its own that may fail without harm, and a `refundStatus` that is anything but
//     empty or `none` is read as refunded.
//  7. That the top-level `timestamp` of a webhook is the time the event was made and stays the same when the
//     platform sends the event again. The documentation says so where it speaks of subscriptions.
const {createHash,createPrivateKey,createPublicKey,sign,verify}=require('node:crypto');

const API='https://api.waffo.ai';
const CHECKOUT_PATH='/v1/actions/checkout/create-session',SCAN_PATH='/v1/actions/verification/scan-prompt',GRAPHQL_PATH='/v1/graphql';
// One-time products may be priced in these.
const CURRENCIES=['USD','EUR','GBP','HKD','JPY','CNY'];
// The Center's name for the platform's two environments, and the platform's own in a webhook's `mode`.
const MODES={test:'test',live:'prod'};
// How old a webhook's signature may be, and how far ahead of the Center's clock. A retry carries the signature of
// the first delivery, and the platform's last one comes half an hour after it. A day lets through what was sent
// again by hand or held up on the way. An event is acted on once however often it comes (site-payments.cjs keeps
// every one it has seen), so the age of a signature is a second guard and not the one that stops a replay.
const WEBHOOK_WINDOW_MS=24*3600000,WEBHOOK_AHEAD_MS=5*60000;
// The longest prompt one scan takes.
const SCAN_CHARS=10000;
// A chargeback that ended for the merchant: the money is back, and so is what it had paid for.
const RESTORED=/^(won|withdrawn|settled)$/i;

class WaffoError extends Error{constructor(message,{status=0,retryAfter=null}={}){super(message);this.name='WaffoError';this.status=status;this.retryAfter=retryAfter;}}

// A key as the owner pastes it, PEM. Each gives back the PEM it will be kept as, or throws.
function privateKey(pem){
 let key;try{key=createPrivateKey(String(pem).trim());}catch{throw new WaffoError('Not a private key in PEM form');}
 if(key.asymmetricKeyType!=='rsa')throw new WaffoError('The API key is an RSA private key');
 return key.export({type:'pkcs8',format:'pem'});
}
function publicKey(pem){
 const text=String(pem).trim();
 // A private key would verify as well. It does not belong in this field.
 if(/PRIVATE KEY/.test(text))throw new WaffoError('This is a private key: the webhook key is the platform\'s public key');
 let key;try{key=createPublicKey(text);}catch{throw new WaffoError('Not a public key in PEM form');}
 if(key.asymmetricKeyType!=='rsa')throw new WaffoError('The webhook key is an RSA public key');
 return key.export({type:'spki',format:'pem'});
}

// The headers of a signed request. `at` is the time in milliseconds.
function signed(method,path,body,{merchantId,apiKey},at){
 const timestamp=String(Math.floor(at/1000)),canonical=[method,path,timestamp,createHash('sha256').update(body).digest('base64')].join('\n');
 return {'X-Merchant-Id':merchantId,'X-Timestamp':timestamp,'X-Signature':sign('sha256',Buffer.from(canonical),apiKey).toString('base64')};
}
// One call. Answers {status, data, retryAfter}; throws WaffoError where no answer came or it cannot be read.
async function call(fetchImpl,credentials,path,input,{signal,now=Date.now,base=API}={}){
 const body=JSON.stringify(input);
 let response,text;
 try{
  response=await fetchImpl(base+path,{method:'POST',redirect:'error',signal,headers:{'content-type':'application/json',accept:'application/json',...signed('POST',path,body,credentials,now())},body});
  text=(await response.text()).slice(0,65536);
 }catch(error){throw new WaffoError(error?.name==='AbortError'||error?.name==='TimeoutError'?'The platform did not answer in time':'The platform could not be reached');}
 let value=null;try{value=JSON.parse(text);}catch{}
 const seconds=Number(response.headers?.get?.('retry-after'));
 return {status:response.status,data:value&&typeof value==='object'&&value.data&&typeof value.data==='object'?value.data:null,retryAfter:Number.isFinite(seconds)&&seconds>0?Math.min(seconds,3600):null};
}

// Opens a checkout for one product. `metadata` comes back with the order in every webhook about it; `externalId`
// names the order on our side. Nothing of the buyer goes into the address the buyer is sent to.
async function createCheckout(fetchImpl,credentials,{productId,currency,successUrl,metadata,externalId,language,expiresInSeconds},options){
 const {status,data}=await call(fetchImpl,credentials,CHECKOUT_PATH,{productId,currency,metadata,orderMerchantExternalId:externalId,
  ...(successUrl?{successUrl}:{}),...(language?{language}:{}),...(expiresInSeconds?{expiresInSeconds}:{})},options);
 let url;try{url=new URL(data?.checkoutUrl);}catch{}
 if(status<200||status>299||!url||url.protocol!=='https:'||typeof data.sessionId!=='string')throw new WaffoError('The platform opened no checkout',{status});
 const expires=Date.parse(data.expiresAt);
 return {sessionId:data.sessionId.slice(0,200),checkoutUrl:url.href,expiresAt:Number.isFinite(expires)?new Date(expires).toISOString():null};
}

// Asks the platform whether a prompt may go to a model. `prompt` is at most SCAN_CHARS long and not blank. The
// answer is {action, reasonCode, requestId}: `action` is allow, review or block, or 'unavailable' where the
// platform gave no verdict (it was busy, slow, away, or its answer could not be read).
async function scanPrompt(fetchImpl,credentials,{prompt,locale},options){
 let answer;
 try{answer=await call(fetchImpl,credentials,SCAN_PATH,{prompt,...(locale?{locale}:{})},options);}
 catch{return {action:'unavailable',reasonCode:'unreachable',requestId:null,retryAfter:null,retryable:true};}
 const {status,data,retryAfter}=answer,word=value=>typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,80}$/.test(value)?value:null;
 if(status>=200&&status<=299&&['allow','review','block'].includes(data?.action))return {action:data.action,reasonCode:word(data.reasonCode)??'unknown',requestId:word(data.requestId),retryAfter:null,retryable:false};
 // A 4xx is not asked again; a 5xx may be.
 return {action:'unavailable',reasonCode:status===429?'rate_limited':'http_'+status,requestId:null,retryAfter,retryable:status>=500};
}

// Whether a webhook's body is the platform's: the signature header against the body as it arrived, byte for byte,
// with the public key of the environment the endpoint is for. Says why not.
function verifyWebhook(header,rawBody,key,now){
 const parts=Object.fromEntries(String(header??'').split(',').map(part=>{const at=part.indexOf('=');return at<1?['','']:[part.slice(0,at).trim(),part.slice(at+1).trim()];}));
 if(!/^\d{10,16}$/.test(parts.t||'')||!/^[A-Za-z0-9+/]{16,2048}={0,2}$/.test(parts.v1||''))return {ok:false,reason:'signature_missing'};
 if(!Buffer.isBuffer(rawBody))return {ok:false,reason:'body_missing'};
 let good=false;
 try{good=verify('sha256',Buffer.concat([Buffer.from(parts.t+'.'),rawBody]),key,Buffer.from(parts.v1,'base64'));}catch{}
 if(!good)return {ok:false,reason:'signature_invalid'};
 if(now-Number(parts.t)>WEBHOOK_WINDOW_MS||Number(parts.t)-now>WEBHOOK_AHEAD_MS)return {ok:false,reason:'signature_expired'};
 return {ok:true,signedAt:Number(parts.t)};
}

const text=(value,max=200)=>typeof value==='string'&&value.length>0&&value.length<=max&&!/[\x00-\x1f\x7f]/.test(value)?value:null;
const time=value=>{const at=typeof value==='string'?Date.parse(value):NaN;return Number.isFinite(at)?at:null;};
// What a verified webhook says, in the Center's words, or null for a body that is no event. `kind`:
//  paid      a one-time order was paid for
//  refunded  a refund of a payment went through, in part or whole
//  disputed  a chargeback was filed against a payment, or is still open
//  restored  a chargeback ended for the merchant
//  other     everything else, complaints (`dispute.*`) among them: they move no money
// `eventAt` is when the platform made the event, which is what puts two events of one chargeback in order.
// `dedupeId` is what an event is known by among those of its type, the same however often it is sent. It is the
// platform's `eventId`, but for `chargeback.filed`: that one's id is the case's, and a case that enters its second
// cycle is filed again under the same id, so the time of the event is part of it.
function parseEvent(rawBody){
 let value;try{value=JSON.parse(rawBody.toString('utf8'));}catch{return null;}
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const type=text(value.eventType,80),eventId=text(value.eventId,200),storeId=text(value.storeId,100),mode=Object.keys(MODES).find(name=>MODES[name]===value.mode)||null;
 if(!type||!eventId||!storeId||!mode)return null;
 const data=value.data&&typeof value.data==='object'&&!Array.isArray(value.data)?value.data:{},meta=data.orderMetadata&&typeof data.orderMetadata==='object'?data.orderMetadata:{};
 const status=text(data.chargeback?.status,80);
 const kind=type==='order.completed'?'paid':type==='refund.succeeded'?'refunded':type==='chargeback.filed'?'disputed':type==='chargeback.updated'?(status&&RESTORED.test(status)?'restored':'disputed'):'other';
 return {type,eventId,storeId,mode,kind,paymentId:text(data.paymentId),orderId:text(data.orderId),externalId:text(data.orderMerchantExternalId),
  metadata:Object.fromEntries(Object.entries(meta).filter(([key,item])=>key.length<=40&&text(String(item??''))).map(([key,item])=>[key,String(item)])),
  currency:text(data.currency,8),amount:text(type.startsWith('refund.')?data.refundedAmount:data.chargedAmount,40),
  at:time(data.paymentTimestamp)??time(value.timestamp),eventAt:time(value.timestamp),detail:status,
  dedupeId:type==='chargeback.filed'&&time(value.timestamp)!==null?eventId+'@'+new Date(time(value.timestamp)).toISOString():eventId};
}

// What the platform itself says of one payment, for putting right what a lost webhook left wrong. `status` is
// 'paid', 'refunded' or 'other' (not paid for, or not known to this merchant in this environment). `metadata` is
// the order's, as a webhook would have carried it, or null where the platform did not give it. A chargeback
// cannot be read this way.
async function readPayment(fetchImpl,credentials,{paymentId,storeId},options){
 const first=await call(fetchImpl,credentials,GRAPHQL_PATH,{query:'query($paymentId: String!) { payment(id: $paymentId) { id orderId status refundStatus orderMerchantExternalId snapshotAmountDetails { total currency } createdAt } }',variables:{paymentId}},options);
 if(first.status<200||first.status>299)throw new WaffoError('The platform did not answer for the payment',{status:first.status});
 const found=first.data?.payment;
 if(!found||typeof found!=='object'||found.id!==paymentId)return {paymentId,status:'other',orderId:null,externalId:null,currency:null,amount:null,at:null,metadata:null};
 const orderId=text(found.orderId),refund=text(found.refundStatus,80);
 let metadata=null;
 if(orderId&&storeId){
  try{
   const second=await call(fetchImpl,credentials,GRAPHQL_PATH,{query:'query($storeId: String!, $orderId: String!) { onetimeOrders(storeId: $storeId, filter: { id: { eq: $orderId } }, limit: 1) { id metadata } }',variables:{storeId,orderId}},options);
   const order=Array.isArray(second.data?.onetimeOrders)?second.data.onetimeOrders.find(item=>item?.id===orderId):null;
   let meta=order?.metadata;if(typeof meta==='string'){try{meta=JSON.parse(meta);}catch{meta=null;}}
   if(meta&&typeof meta==='object'&&!Array.isArray(meta))metadata=Object.fromEntries(Object.entries(meta).filter(([key,item])=>key.length<=40&&text(String(item??''))).map(([key,item])=>[key,String(item)]));
  }catch{}
 }
 const total=found.snapshotAmountDetails?.total;
 return {paymentId,orderId,externalId:text(found.orderMerchantExternalId),status:found.status!=='succeeded'?'other':refund&&!/^(none|not_refunded)$/i.test(refund)?'refunded':'paid',
  currency:text(found.snapshotAmountDetails?.currency,8),amount:text(typeof total==='number'?String(total):total,40),at:time(found.createdAt),metadata};
}

module.exports={API,CHECKOUT_PATH,SCAN_PATH,GRAPHQL_PATH,CURRENCIES,MODES,WEBHOOK_WINDOW_MS,WEBHOOK_AHEAD_MS,SCAN_CHARS,readPayment,WaffoError,privateKey,publicKey,signed,createCheckout,scanPrompt,verifyWebhook,parseEvent};
