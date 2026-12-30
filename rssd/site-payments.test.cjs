'use strict';
// What needs no database: the payment platform's wire (platform-waffo.cjs) against keys made for the test and a
// stand-in for its servers, and the reckoning of a membership's settings and periods (site-payments.cjs).
const {test}=require('node:test'),assert=require('node:assert/strict'),{generateKeyPairSync,createHash,verify,sign}=require('node:crypto');
const waffo=require('./platform-waffo.cjs');
const {membershipSettings,sealPaymentSecrets,hasPaymentSecrets,later,paidUntil,MEMBERSHIP}=require('./site-payments.cjs');

const pair=()=>generateKeyPairSync('rsa',{modulusLength:2048}),pem=key=>key.export({type:key.type==='private'?'pkcs8':'spki',format:'pem'});
const merchant=pair(),platform=pair(),NOW=Date.parse('2026-12-14T04:00:00Z');
const credentials={merchantId:'MER_fixture0001',apiKey:merchant.privateKey};
const json=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
const refuses=(work,code)=>assert.throws(work,error=>{assert.equal(error.code,code,error.message);return true;});
// A webhook as the platform sends it: the bytes, and the header that signs them.
function delivery(value,{at=NOW,key=platform.privateKey}={}){
 const rawBody=Buffer.from(typeof value==='string'?value:JSON.stringify(value)),t=String(at);
 return {rawBody,header:'t='+t+',v1='+sign('sha256',Buffer.concat([Buffer.from(t+'.'),rawBody]),key).toString('base64')};
}

test('a request is signed over its method, path, time and body, with the merchant\'s key',()=>{
 const body=JSON.stringify({productId:'PROD_fixture'}),headers=waffo.signed('POST',waffo.CHECKOUT_PATH,body,credentials,NOW+999);
 assert.deepEqual(Object.keys(headers),['X-Merchant-Id','X-Timestamp','X-Signature']);
 assert.equal(headers['X-Merchant-Id'],'MER_fixture0001');assert.equal(headers['X-Timestamp'],String(NOW/1000));
 const canonical=['POST','/v1/actions/checkout/create-session',String(NOW/1000),createHash('sha256').update(body).digest('base64')].join('\n');
 assert(verify('sha256',Buffer.from(canonical),merchant.publicKey,Buffer.from(headers['X-Signature'],'base64')));
 // Another body does not carry the same signature.
 assert.notEqual(waffo.signed('POST',waffo.CHECKOUT_PATH,body+' ',credentials,NOW)['X-Signature'],headers['X-Signature']);
});

test('a checkout names the product, the order and its metadata, and nothing of the buyer',async()=>{
 const calls=[],fetchImpl=async(url,init)=>{calls.push({url,init});return json({data:{sessionId:'cs_fixture',checkoutUrl:'https://checkout.waffo.example/cs_fixture',expiresAt:'2026-12-15T04:00:00.000Z',checkoutVersion:2}});};
 const opened=await waffo.createCheckout(fetchImpl,credentials,{productId:'PROD_month',currency:'USD',successUrl:'https://site.example/account/',metadata:{rssd_account:'a1'},externalId:'rssd-1',language:'zh-Hans'},{now:()=>NOW});
 assert.deepEqual(opened,{sessionId:'cs_fixture',checkoutUrl:'https://checkout.waffo.example/cs_fixture',expiresAt:'2026-12-15T04:00:00.000Z'});
 const [{url,init}]=calls;
 assert.equal(url,'https://api.waffo.ai/v1/actions/checkout/create-session');assert.equal(init.method,'POST');assert.equal(init.redirect,'error');
 assert.deepEqual(JSON.parse(init.body),{productId:'PROD_month',currency:'USD',metadata:{rssd_account:'a1'},orderMerchantExternalId:'rssd-1',successUrl:'https://site.example/account/',language:'zh-Hans'});
 assert.equal(init.headers['X-Timestamp'],String(NOW/1000));
 // No checkout: the platform said no, answered something else, or gave an address that is not https.
 for(const answer of [()=>json({data:null,errors:[{message:'Invalid signature',layer:'gateway'}]},401),()=>json({data:{sessionId:'cs_1',checkoutUrl:'http://checkout.waffo.example/'}}),()=>new Response('<html>',{status:200}),()=>json({data:{checkoutUrl:'https://checkout.waffo.example/x'}})])
  await assert.rejects(waffo.createCheckout(async()=>answer(),credentials,{productId:'PROD_month',currency:'USD',metadata:{},externalId:'rssd-2'},{now:()=>NOW}),{name:'WaffoError',message:'The platform opened no checkout'});
 await assert.rejects(waffo.createCheckout(async()=>{throw new TypeError('fetch failed');},credentials,{productId:'PROD_month',currency:'USD',metadata:{},externalId:'rssd-3'},{now:()=>NOW}),{name:'WaffoError',message:'The platform could not be reached'});
});

test('a prompt scan gives the platform\'s verdict, or says that none was had',async()=>{
 const sent=[],scan=(answer,input={prompt:'问'})=>waffo.scanPrompt(async(url,init)=>{sent.push({url,body:JSON.parse(init.body)});return answer();},credentials,input,{now:()=>NOW});
 const verdict=(action,reasonCode)=>()=>json({data:{action,reasonCode,matchedCategories:[],requestId:'REQ_fixture01',semanticStatus:'skipped'}});
 assert.deepEqual(await scan(verdict('allow','allowed')),{action:'allow',reasonCode:'allowed',requestId:'REQ_fixture01',retryAfter:null,retryable:false});
 assert.deepEqual(sent[0],{url:'https://api.waffo.ai/v1/actions/verification/scan-prompt',body:{prompt:'问'}});
 assert.equal((await scan(verdict('block','restricted_content'))).action,'block');
 assert.deepEqual([(await scan(verdict('review','service_degraded'))).action,(await scan(verdict('review','service_degraded'))).reasonCode],['review','service_degraded']);
 // Busy: not to be asked again at once. Broken: it may be.
 assert.deepEqual(await scan(()=>json({data:null,errors:[{message:'Too many requests'}]},429,{'retry-after':'17'})),{action:'unavailable',reasonCode:'rate_limited',requestId:null,retryAfter:17,retryable:false});
 assert.deepEqual(await scan(()=>json({data:null},503)),{action:'unavailable',reasonCode:'http_503',requestId:null,retryAfter:null,retryable:true});
 assert.deepEqual(await scan(()=>json({data:null},400)),{action:'unavailable',reasonCode:'http_400',requestId:null,retryAfter:null,retryable:false});
 assert.deepEqual(await scan(()=>{throw new TypeError('fetch failed');}),{action:'unavailable',reasonCode:'unreachable',requestId:null,retryAfter:null,retryable:true});
 // A verdict it does not know is no verdict.
 assert.equal((await scan(verdict('maybe','allowed'))).action,'unavailable');
 assert.equal((await scan(()=>new Response('ok'))).action,'unavailable');
});

test('a webhook is the platform\'s only with its signature over the exact bytes, and not for ever',()=>{
 const {rawBody,header}=delivery({eventType:'order.completed'}),key=platform.publicKey;
 assert.deepEqual(waffo.verifyWebhook(header,rawBody,key,NOW+1000),{ok:true,signedAt:NOW});
 // A retry carries the first delivery's header, the last one half an hour later.
 assert.equal(waffo.verifyWebhook(header,rawBody,key,NOW+31*60000).ok,true);
 // One that was held up or sent again by hand is taken for a day, and no longer. The Center's clock may be five
 // minutes behind the platform's.
 assert.equal(waffo.verifyWebhook(header,rawBody,key,NOW+24*3600000).ok,true);
 assert.deepEqual(waffo.verifyWebhook(header,rawBody,key,NOW+24*3600000+1),{ok:false,reason:'signature_expired'});
 assert.equal(waffo.verifyWebhook(header,rawBody,key,NOW-5*60000).ok,true);
 assert.deepEqual(waffo.verifyWebhook(header,rawBody,key,NOW-5*60000-1),{ok:false,reason:'signature_expired'});
 // One byte more, another time, another key, or somebody else's signature.
 assert.deepEqual(waffo.verifyWebhook(header,Buffer.concat([rawBody,Buffer.from(' ')]),key,NOW),{ok:false,reason:'signature_invalid'});
 assert.deepEqual(waffo.verifyWebhook(header.replace('t='+NOW,'t='+(NOW+1)),rawBody,key,NOW),{ok:false,reason:'signature_invalid'});
 assert.deepEqual(waffo.verifyWebhook(header,rawBody,pair().publicKey,NOW),{ok:false,reason:'signature_invalid'});
 assert.deepEqual(waffo.verifyWebhook(delivery({eventType:'order.completed'},{key:merchant.privateKey}).header,rawBody,key,NOW),{ok:false,reason:'signature_invalid'});
 for(const bad of [undefined,'','v1=abc','t=1,v1=','t='+NOW,'garbage',['t='+NOW]])assert.deepEqual(waffo.verifyWebhook(bad,rawBody,key,NOW),{ok:false,reason:'signature_missing'});
 // The body as a parser left it is not the bytes that were signed.
 assert.deepEqual(waffo.verifyWebhook(header,JSON.parse(rawBody),key,NOW),{ok:false,reason:'body_missing'});
});

test('an event is read as what it means for a membership',()=>{
 const envelope=(eventType,eventId,data,more={})=>Buffer.from(JSON.stringify({id:eventId,timestamp:'2026-12-14T03:59:59.000Z',eventType,eventId,storeId:'STO_fixture',storeName:'Fixture',mode:'prod',data,...more}));
 const paid=waffo.parseEvent(envelope('order.completed','PAY_1',{orderId:'ORD_1',paymentId:'PAY_1',buyerEmail:'buyer@mail.example',currency:'USD',chargedAmount:'4.99',paymentTimestamp:'2026-12-14T03:58:00.412Z',
  orderMerchantExternalId:'rssd-1',orderMetadata:{rssd_site:'s1',rssd_account:'a1',rssd_plan:'month',nested:{no:1},n:7}}));
 assert.deepEqual(paid,{type:'order.completed',eventId:'PAY_1',storeId:'STO_fixture',mode:'live',kind:'paid',paymentId:'PAY_1',orderId:'ORD_1',externalId:'rssd-1',
  metadata:{rssd_site:'s1',rssd_account:'a1',rssd_plan:'month',nested:'[object Object]',n:'7'},currency:'USD',amount:'4.99',at:Date.parse('2026-12-14T03:58:00.412Z'),eventAt:Date.parse('2026-12-14T03:59:59.000Z'),detail:null,dedupeId:'PAY_1'});
 // Nothing of the buyer is taken from it.
 assert(!JSON.stringify(paid).includes('mail.example'));
 const refund=waffo.parseEvent(envelope('refund.succeeded','REF_1',{orderId:'ORD_1',paymentId:'PAY_1',refundedAmount:'2.00',originalChargedAmount:'4.99',currency:'USD'},{mode:'test'}));
 assert.deepEqual([refund.kind,refund.mode,refund.paymentId,refund.amount],['refunded','test','PAY_1','2.00']);
 const chargeback=status=>waffo.parseEvent(envelope('chargeback.updated','CHB_1-2026',{orderId:'ORD_1',paymentId:'PAY_1',chargeback:{chargebackId:'CHB_1',status}}));
 assert.deepEqual([waffo.parseEvent(envelope('chargeback.filed','CHB_1',{paymentId:'PAY_1',chargeback:{status:'Needs response'}})).kind,chargeback('Under review').kind,chargeback('Lost').kind,chargeback(undefined).kind],['disputed','disputed','disputed','disputed']);
 assert.deepEqual([chargeback('Won').kind,chargeback('WITHDRAWN').kind,chargeback('settled').kind,chargeback('Won').detail],['restored','restored','restored','Won']);
 // What an event is known by is the platform's id of it, the same at every delivery. A chargeback is filed under
 // the id of its case, and filed again under that id when the case enters its second cycle: the time the event
 // was made tells the two apart, and a second delivery of either has the same time.
 const filing=timestamp=>waffo.parseEvent(envelope('chargeback.filed','CHB_1',{paymentId:'PAY_1',chargeback:{status:'Needs response'}},{timestamp}));
 assert.deepEqual([chargeback('Won').dedupeId,refund.dedupeId,filing('2026-12-14T03:59:59.000Z').dedupeId,filing('2026-12-20T08:00:00.000Z').dedupeId,filing(undefined).dedupeId,filing('2026-12-20T08:00:00.000Z').eventAt],
  ['CHB_1-2026','REF_1','CHB_1@2026-12-14T03:59:59.000Z','CHB_1@2026-12-20T08:00:00.000Z','CHB_1',Date.parse('2026-12-20T08:00:00.000Z')]);
 // A complaint, a failed refund and what is not about money change nothing.
 for(const type of ['dispute.created','dispute.updated','dispute.message_received','refund.failed','checkout.completed','subscription.activated','store.domain_changed'])assert.equal(waffo.parseEvent(envelope(type,'X_1',{paymentId:'PAY_1'})).kind,'other',type);
 // No event at all.
 for(const bad of ['','[]','null','{"eventType":"order.completed"}',JSON.stringify({eventType:'order.completed',eventId:'PAY_1',storeId:'STO_fixture',mode:'staging',data:{}}),'{"eventType":'])assert.equal(waffo.parseEvent(Buffer.from(bad)),null,bad);
});

test('keys are RSA keys in PEM, each in its own field',()=>{
 assert.match(waffo.privateKey(pem(merchant.privateKey)),/^-----BEGIN PRIVATE KEY-----/);
 assert.match(waffo.privateKey(merchant.privateKey.export({type:'pkcs1',format:'pem'})),/^-----BEGIN PRIVATE KEY-----/);
 assert.match(waffo.publicKey(pem(platform.publicKey)),/^-----BEGIN PUBLIC KEY-----/);
 const curve=generateKeyPairSync('ed25519');
 assert.throws(()=>waffo.privateKey(pem(curve.privateKey)),/RSA private key/);assert.throws(()=>waffo.publicKey(pem(curve.publicKey)),/RSA public key/);
 assert.throws(()=>waffo.privateKey('sk_live_not_a_key'),/Not a private key/);assert.throws(()=>waffo.privateKey(pem(platform.publicKey)),/Not a private key/);
 assert.throws(()=>waffo.publicKey(pem(merchant.privateKey)),/This is a private key/);assert.throws(()=>waffo.publicKey('whsec_not_a_key'),/Not a public key/);
});

test('one month or one year later is the same day of the calendar, or the month\'s last',()=>{
 const at=text=>Date.parse(text),told=(from,period)=>new Date(later(at(from),period)).toISOString();
 assert.equal(told('2026-12-14T04:00:00.000Z','month'),'2027-01-14T04:00:00.000Z');
 assert.equal(told('2026-12-14T04:00:00.000Z','year'),'2027-12-14T04:00:00.000Z');
 assert.equal(told('2027-01-31T23:59:59.999Z','month'),'2027-02-28T23:59:59.999Z');
 assert.equal(told('2028-01-31T00:00:00.000Z','month'),'2028-02-29T00:00:00.000Z');
 assert.equal(told('2027-03-31T12:00:00.000Z','month'),'2027-04-30T12:00:00.000Z');
 assert.equal(told('2028-02-29T12:00:00.000Z','year'),'2029-02-28T12:00:00.000Z');
});

test('payments add up in the order they were made: each from where the last ended, or from its own time',()=>{
 const at=text=>Date.parse(text),until=payments=>{const end=paidUntil(payments.map(([paidAt,period])=>({paidAt:at(paidAt),period})));return end===null?null:new Date(end).toISOString();};
 assert.equal(until([]),null);
 assert.equal(until([['2026-12-14T04:00:00Z','month']]),'2027-01-14T04:00:00.000Z');
 // Bought again while it runs: a month and a year, whichever was first.
 assert.equal(until([['2026-12-14T04:00:00Z','month'],['2026-12-20T00:00:00Z','year']]),'2028-01-14T04:00:00.000Z');
 assert.equal(until([['2026-12-20T00:00:00Z','year'],['2026-12-14T04:00:00Z','month']]),'2028-01-14T04:00:00.000Z');
 // Bought again after it ran out: from the day it was bought.
 assert.equal(until([['2026-12-14T04:00:00Z','month'],['2027-03-01T00:00:00Z','month']]),'2027-04-01T00:00:00.000Z');
 // One taken out, as a refund does: the others close up.
 assert.equal(until([['2026-12-20T00:00:00Z','year']]),'2027-12-20T00:00:00.000Z');
});

test('a site\'s membership settings start as the Center was before them, and are checked',()=>{
 assert.deepEqual(membershipSettings(undefined,undefined),{gate:true,trialDays:0,waffo:{enabled:false,mode:'test',merchantId:null,storeId:null,currency:'USD',successUrl:null,plans:[]}});
 assert.deepEqual(membershipSettings(undefined,undefined),MEMBERSHIP);
 const plans=[{id:'month',productId:'PROD_month01',period:'month'},{id:'year',productId:'PROD_year001',period:'year'}];
 const set=membershipSettings({gate:false,trialDays:14,waffo:{enabled:true,mode:'live',merchantId:'MER_fixture0001',storeId:'STO_fixture0001',currency:'CNY',successUrl:'https://site.example/account/?paid=1',plans}},undefined);
 assert.deepEqual(set,{gate:false,trialDays:14,waffo:{enabled:true,mode:'live',merchantId:'MER_fixture0001',storeId:'STO_fixture0001',currency:'CNY',successUrl:'https://site.example/account/?paid=1',plans}});
 // What is left out stays.
 assert.deepEqual(membershipSettings({trialDays:7},set),{...set,trialDays:7});
 assert.deepEqual(membershipSettings({waffo:{enabled:false}},set).waffo,{...set.waffo,enabled:false});
 for(const bad of [{gate:'yes'},{trialDays:-1},{trialDays:91},{trialDays:1.5},{price:5},{waffo:{mode:'prod'}},{waffo:{currency:'BTC'}},{waffo:{secret:'x'}},{waffo:{successUrl:'http://site.example/'}},{waffo:{successUrl:'https://user:pass@site.example/'}},
  {waffo:{plans:[{id:'Month',productId:'PROD_month01',period:'month'}]}},{waffo:{plans:[{id:'month',productId:'PROD_month01',period:'week'}]}},{waffo:{plans:[{id:'month',productId:'PROD_month01',period:'month',price:'4.99'}]}},
  {waffo:{plans:[plans[0],plans[0]]}},{waffo:{plans:Array.from({length:9},(_,n)=>({id:'p'+n,productId:'PROD_month01',period:'month'}))}},{waffo:{merchantId:'a b c d'}}])refuses(()=>membershipSettings(bad,undefined),'invalid_request');
 // Selling needs to know where.
 for(const missing of ['merchantId','storeId'])refuses(()=>membershipSettings({waffo:{[missing]:null}},set),'membership_purchase_incomplete');
 refuses(()=>membershipSettings({waffo:{plans:[]}},set),'membership_purchase_incomplete');
});

test('the platform\'s keys are sealed for their site and environment, and only said to be there',()=>{
 const sealed=[],cipher={seal:(value,context)=>{sealed.push({value,context});return 'sealed:'+sealed.length;}};
 const first=sealPaymentSecrets(cipher,'org1','site1',{waffo:{test:{apiKey:pem(merchant.privateKey),webhookKey:pem(platform.publicKey)}}});
 assert.deepEqual(first,{waffo:{test:{apiKey:'sealed:1',webhookKey:'sealed:2'},live:{}}});
 assert.deepEqual(sealed.map(item=>item.context),['site-payment:org1:site1:waffo:test:apiKey','site-payment:org1:site1:waffo:test:webhookKey']);
 assert.deepEqual(hasPaymentSecrets(first),{waffo:{test:{apiKey:true,webhookKey:true},live:{apiKey:false,webhookKey:false}}});
 assert.deepEqual(hasPaymentSecrets(undefined),{waffo:{test:{apiKey:false,webhookKey:false},live:{apiKey:false,webhookKey:false}}});
 // One more key leaves the others as they are, and nothing given changes nothing.
 assert.deepEqual(sealPaymentSecrets(cipher,'org1','site1',{waffo:{live:{webhookKey:pem(platform.publicKey)}}},first),{waffo:{test:{apiKey:'sealed:1',webhookKey:'sealed:2'},live:{webhookKey:'sealed:3'}}});
 assert.deepEqual(sealPaymentSecrets(cipher,'org1','site1',undefined,first),first);
 for(const bad of [{stripe:{}},{waffo:{prod:{}}},{waffo:{test:{secret:'x'}}},{waffo:{test:{apiKey:'sk_test_1234567890'}}},{waffo:{test:{apiKey:pem(platform.publicKey)}}},{waffo:{test:{webhookKey:pem(merchant.privateKey)}}},{waffo:{test:{apiKey:7}}},{waffo:'x'}])
  refuses(()=>sealPaymentSecrets(cipher,'org1','site1',bad),'invalid_request');
});

test('a payment is read from the platform as paid, refunded or neither, with the order\'s own word of whom it was for',async()=>{
 const sent=[],payment=(more={})=>({id:'PAY_1',orderId:'ORD_1',status:'succeeded',refundStatus:null,orderMerchantExternalId:'rssd-1',snapshotAmountDetails:{total:'4.99',currency:'USD'},createdAt:'2026-12-11T04:00:00.000Z',...more});
 const read=(found,orders=()=>json({data:{onetimeOrders:[{id:'ORD_1',metadata:{rssd_site:'s1',rssd_account:'a1',rssd_plan:'month',n:7}}]}}))=>waffo.readPayment(async(url,init)=>{
  const body=JSON.parse(init.body);sent.push({url,body,headers:init.headers});return body.query.includes('payment(id:')?json({data:{payment:found}}):orders();},credentials,{paymentId:'PAY_1',storeId:'STO_fixture'},{now:()=>NOW});
 assert.deepEqual(await read(payment()),{paymentId:'PAY_1',orderId:'ORD_1',externalId:'rssd-1',status:'paid',currency:'USD',amount:'4.99',at:Date.parse('2026-12-11T04:00:00.000Z'),metadata:{rssd_site:'s1',rssd_account:'a1',rssd_plan:'month',n:'7'}});
 // Two questions, each signed as every call is, to the one address the platform reads at.
 assert.deepEqual(sent.map(call=>[call.url,call.body.variables,call.headers['X-Merchant-Id']]),[['https://api.waffo.ai/v1/graphql',{paymentId:'PAY_1'},'MER_fixture0001'],['https://api.waffo.ai/v1/graphql',{storeId:'STO_fixture',orderId:'ORD_1'},'MER_fixture0001']]);
 const canonical=['POST','/v1/graphql',String(NOW/1000),createHash('sha256').update(JSON.stringify(sent[0].body)).digest('base64')].join('\n');
 assert(verify('sha256',Buffer.from(canonical),merchant.publicKey,Buffer.from(sent[0].headers['X-Signature'],'base64')));
 // Money that went back, in part or whole, is a refund. The words for none are none.
 assert.deepEqual([(await read(payment({refundStatus:'full'}))).status,(await read(payment({refundStatus:'partial'}))).status,(await read(payment({refundStatus:'none'}))).status],['refunded','refunded','paid']);
 // Not paid for, another payment than was asked for, or none: neither.
 for(const found of [payment({status:'pending'}),payment({id:'PAY_2'}),null])assert.equal((await read(found)).status,'other');
 // The order's metadata as text, another order, no answer or a refusal: the payment is still read, without it.
 assert.deepEqual((await read(payment(),()=>json({data:{onetimeOrders:[{id:'ORD_1',metadata:'{"rssd_account":"a1"}'}]}}))).metadata,{rssd_account:'a1'});
 for(const orders of [()=>json({data:{onetimeOrders:[{id:'ORD_2',metadata:{rssd_account:'a2'}}]}}),()=>json({data:null,errors:[{message:'Unknown argument'}]},400),()=>{throw new TypeError('fetch failed');},()=>json({data:{onetimeOrders:[{id:'ORD_1',metadata:'not json'}]}})])
  assert.deepEqual([(await read(payment(),orders)).status,(await read(payment(),orders)).metadata],['paid',null]);
 // The platform does not answer for the payment itself: that is said, and nothing is made of it.
 await assert.rejects(waffo.readPayment(async()=>json({data:null},503),credentials,{paymentId:'PAY_1',storeId:'STO_fixture'},{now:()=>NOW}),{name:'WaffoError',status:503});
 await assert.rejects(waffo.readPayment(async()=>{throw new TypeError('fetch failed');},credentials,{paymentId:'PAY_1',storeId:'STO_fixture'},{now:()=>NOW}),{name:'WaffoError',message:'The platform could not be reached'});
});
