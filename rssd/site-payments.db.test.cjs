'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI. The payment platform is a
// double: its servers are a function, and its webhooks are signed with a key made here. No real key, store or buyer is in it.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),{generateKeyPairSync,sign,randomUUID}=require('node:crypto');
const {open,setup,refused,device,bytes,messageId,MINUTE,HOUR,DAY}=require('./site-clients.test.fixture.cjs');
const {SitePayments}=require('./site-payments.cjs'),{SiteAi,REFUSED}=require('./site-ai.cjs'),{SiteRecords}=require('./site-records.cjs'),{SiteCompliance}=require('./site-compliance.cjs');
let base;before(async()=>{base=await open();});after(async()=>{if(base)await base.close();});
const rows=(sql,...values)=>base.db.$queryRawUnsafe(sql,...values);
const iso=value=>new Date(value).toISOString();
const pair=()=>generateKeyPairSync('rsa',{modulusLength:2048}),pem=key=>key.export({type:key.type==='private'?'pkcs8':'spki',format:'pem'});
// Made once: making an RSA key takes a moment.
const merchant=pair(),platform=pair(),stranger=pair();
const PLANS=[{id:'month',productId:'PROD_month01',period:'month'},{id:'year',productId:'PROD_year001',period:'year'}],STORE='STO_fixture0001';
const json=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
const write=(id=randomUUID())=>[{collection:'settings',id,base:0,ciphertext:bytes(64)}];

// A site that sells its membership through the platform's test environment, and the platform as the site meets it.
async function start({membership={},mode='test',sell=true}={}){
 const f=await setup(base.db,base.store),site=await f.site(),{siteId}=site,asked=[];let reply=null,serial=0;
 const fetchImpl=async(url,init)=>{
  const call={url,headers:init.headers,body:JSON.parse(init.body),signal:init.signal};asked.push(call);
  if(reply)return reply(call);
  return json({data:{sessionId:'cs_'+(++serial),checkoutUrl:'https://checkout.waffo.example/cs_'+serial,expiresAt:iso(f.now()+DAY)}});
 };
 const payments=new SitePayments(base.store,f.services,f.accounts,{fetchImpl,scanMs:400,log:{error(){}}});
 const save=(settings,more={})=>f.accounts.save(f.owner,siteId,{settings:{membership:settings},...more});
 const keys={apiKey:pem(merchant.privateKey),webhookKey:pem(platform.publicKey)};
 if(sell)await save({waffo:{enabled:true,mode,merchantId:'MER_fixture0001',storeId:STORE,currency:'USD',plans:PLANS},...membership},{paymentSecrets:{waffo:{[mode]:keys}}});
 else if(Object.keys(membership).length)await save(membership);
 // A webhook as the platform sends it. `at` is when it was signed.
 const deliver=async(eventType,eventId,data,{at=f.now(),key=platform.privateKey,storeId=STORE,eventMode=mode,to=siteId,raw}={})=>{
  const rawBody=Buffer.from(raw??JSON.stringify({id:eventId,timestamp:iso(at),eventType,eventId,storeId,storeName:'Fixture',mode:eventMode==='live'?'prod':'test',data})),t=String(at);
  return payments.webhook(to,'t='+t+',v1='+sign('sha256',Buffer.concat([Buffer.from(t+'.'),rawBody]),key).toString('base64'),rawBody);
 };
 // The platform says an order of the account was paid for, as a checkout of ours would have it.
 const pay=(user,paymentId,plan='month',{paidAt=f.now(),...more}={})=>deliver('order.completed',paymentId,{orderId:'ORD_'+paymentId,paymentId,orderStatus:'completed',buyerEmail:'buyer@mail.example',currency:'USD',chargedAmount:plan==='year'?'39.00':'4.99',
  paymentTimestamp:iso(paidAt),orderMetadata:{rssd_site:siteId,rssd_account:user.accountId,rssd_plan:plan,rssd_period:PLANS.find(item=>item.id===plan).period}},more);
 const refund=(paymentId,refundId='REF_'+paymentId,more)=>deliver('refund.succeeded',refundId,{orderId:'ORD_'+paymentId,paymentId,refundedAmount:'4.99',originalChargedAmount:'4.99',currency:'USD'},more);
 const chargeback=(type,paymentId,status,eventId)=>deliver('chargeback.'+type,eventId,{orderId:'ORD_'+paymentId,paymentId,chargeback:{chargebackId:'CHB_'+paymentId,status,lifeCycle:'FIRST_CYCLE'}});
 const told=async user=>(await f.accounts.session(siteId,user.headers,user.cookies)).body.account;
 return {...f,here:site,siteId,payments,asked,save,keys,deliver,pay,refund,chargeback,told,membership:async user=>(await told(user)).membership,trial:async user=>(await payments.offer(siteId,user.headers,user.cookies)).body.trialAvailable,reply:value=>{reply=value;},
  periods:user=>rows('SELECT source,until FROM rssd_account_membership_periods WHERE "siteId"=$1 AND "accountId"=$2 ORDER BY source',siteId,user.accountId),
  paid:()=>rows('SELECT "paymentId","accountId",plan,period,status,mode FROM rssd_membership_payments WHERE "siteId"=$1 ORDER BY "createdAt","paymentId"',siteId),
  events:()=>rows('SELECT "eventType","eventId",outcome FROM rssd_payment_events WHERE "siteId"=$1 ORDER BY "receivedAt","eventId"',siteId),
  trail:async action=>(await rows('SELECT actor,action,payload FROM rssd_audit WHERE "orgId"=$1 AND action LIKE $2 ORDER BY "createdAt",id',f.owner.orgId,action))};
}
// An account with two devices, signed in on both.
async function pairOf(f,user){
 const mac=await user.signIn(),phone=await user.signIn(),a=device({platform:'macos'}),b=device({platform:'ios'});
 await mac.register(a.record(1));await phone.register(b.record(1));
 return {mac,phone,a,b,send:()=>mac.send({to:b.id,id:messageId(),ciphertext:bytes(64)})};
}

test('a membership is every source that has not run out, until the latest of them',async()=>{
 const f=await start(),user=await f.here.browser(),now=f.now();
 assert.equal(await f.membership(user),null);assert.equal(await f.trial(user),false);
 // The owner's grant alone reads as it always did, with its source beside it.
 await user.member(iso(now+10*DAY));
 assert.deepEqual(await f.membership(user),{plan:'member',until:iso(now+10*DAY),entitlements:['ai','relay','sync'],sources:[{source:'grant',until:iso(now+10*DAY)}],trial:false});
 // A purchase beside it: a month from the day it was paid, which is later than the grant.
 assert.deepEqual(await f.pay(user,'PAY_1'),{status:200,body:{received:true,outcome:'paid'}});
 const month=iso(Date.UTC(2027,0,14,4));
 assert.deepEqual(await f.membership(user),{plan:'member',until:month,entitlements:['ai','relay','sync'],sources:[{source:'grant',until:iso(now+10*DAY)},{source:'waffo',until:month}],trial:false});
 // The grant runs out: the purchase stands. A client is told the same.
 f.advance(11*DAY);
 assert.deepEqual(await f.membership(user),{plan:'member',until:month,entitlements:['ai','relay','sync'],sources:[{source:'waffo',until:month}],trial:false});
 const client=await user.signIn();assert.deepEqual((await f.accounts.me(f.siteId,client.headers())).body.account.membership,await f.membership(user));
 // The owner ends the grant: nothing of the purchase goes with it, and the old route says what it always said.
 assert.deepEqual(await user.endMembership(),{id:user.accountId,siteId:f.siteId,ended:true});
 assert.deepEqual((await f.membership(user)).sources,[{source:'waffo',until:month}]);
 // And when the purchase runs out too, there is none.
 f.advance(21*DAY);assert.equal(await f.membership(user),null);
 // A source is one site's: the sister site of the pool knows nothing of it.
 const sister=await f.site(),there=await sister.browser(user.email);
 await f.pay(user,'PAY_2');assert.notEqual(await f.membership(user),null);
 assert.equal((await f.accounts.session(sister.siteId,there.headers,there.cookies)).body.account.membership,null);
});

test('a grant for good and a purchase stand side by side, and the membership does not run out',async()=>{
 const f=await start(),user=await f.here.browser();
 await f.pay(user,'PAY_1','year');await user.member(null);
 const year=iso(Date.UTC(2027,11,14,4));
 assert.deepEqual(await f.membership(user),{plan:'member',until:null,entitlements:['ai','relay','sync'],sources:[{source:'grant',until:null},{source:'waffo',until:year}],trial:false});
 // Nothing more is sold to it: time on top of for ever adds nothing.
 await refused(f.payments.checkout(f.siteId,user.headers,user.cookies,{plan:'month'}),'membership_lifetime',409);
 assert.equal(f.asked.length,0);
 // A payment that comes all the same is kept, and counts on the day the grant is taken back.
 await f.pay(user,'PAY_2');
 const more=iso(Date.UTC(2028,0,14,4));
 assert.deepEqual((await f.membership(user)).sources,[{source:'grant',until:null},{source:'waffo',until:more}]);
 await user.endMembership();
 assert.deepEqual(await f.membership(user),{plan:'member',until:more,entitlements:['ai','relay','sync'],sources:[{source:'waffo',until:more}],trial:false});
 // The owner's list of an account names each source and each payment, and no address of a buyer.
 const [found]=(await f.accounts.find(f.owner,{id:user.accountId})).accounts;
 assert.deepEqual(found.periods.map(({siteId,source,until,live})=>({siteId,source,until,live})),[{siteId:f.siteId,source:'waffo',until:more,live:true}]);
 assert.deepEqual(found.payments.map(({paymentId,plan,period,status,mode,amount})=>({paymentId,plan,period,status,mode,amount})).sort((a,b)=>a.paymentId.localeCompare(b.paymentId)),
  [{paymentId:'PAY_1',plan:'year',period:'year',status:'paid',mode:'test',amount:'39.00'},{paymentId:'PAY_2',plan:'month',period:'month',status:'paid',mode:'test',amount:'4.99'}]);
 assert(!JSON.stringify(await rows('SELECT * FROM rssd_membership_payments WHERE "siteId"=$1',f.siteId)).includes('buyer@'));
 assert.deepEqual((await f.accounts.overview(f.owner)).memberSources.filter(row=>row.siteId===f.siteId),[{siteId:f.siteId,source:'waffo',count:1}]);
});

test('a pass bought again adds to where the last one ends, or starts anew once that is over',async()=>{
 const f=await start(),user=await f.here.browser(),until=async()=>(await f.periods(user)).map(row=>iso(row.until));
 await f.pay(user,'PAY_1','month');assert.deepEqual(await until(),[iso(Date.UTC(2027,0,14,4))]);
 // Six days later, a year on top: from the end of the month, not from that day.
 f.advance(6*DAY);await f.pay(user,'PAY_2','year');assert.deepEqual(await until(),[iso(Date.UTC(2028,0,14,4))]);
 f.advance(DAY);await f.pay(user,'PAY_3','month');assert.deepEqual(await until(),[iso(Date.UTC(2028,1,14,4))]);
 assert.deepEqual((await f.trail('account.membership-payment')).map(row=>[row.actor,row.payload.paymentId,row.payload.plan,row.payload.until,row.payload.mode]),
  [['waffo','PAY_1','month',iso(Date.UTC(2027,0,14,4)),'test'],['waffo','PAY_2','year',iso(Date.UTC(2028,0,14,4)),'test'],['waffo','PAY_3','month',iso(Date.UTC(2028,1,14,4)),'test']]);
 // Another account, whose month ran out long ago: the next one runs from the day it is paid.
 const other=await f.here.browser();
 await f.pay(other,'PAY_4','month');f.advance(45*DAY);assert.equal(await f.membership(other),null);
 await f.pay(other,'PAY_5','month');
 const paidAt=new Date(f.now()),end=iso(Date.UTC(paidAt.getUTCFullYear(),paidAt.getUTCMonth()+1,paidAt.getUTCDate(),4));
 assert.deepEqual((await f.membership(other)).sources,[{source:'waffo',until:end}]);
 // The time a payment was made is the platform's word, but never a time that has not come yet.
 const third=await f.here.browser();await f.pay(third,'PAY_6','month',{paidAt:f.now()+400*DAY});
 assert.deepEqual((await f.membership(third)).sources,[{source:'waffo',until:end}]);
});

test('a refund or a chargeback takes back the time its payment bought, and only that',async()=>{
 const f=await start(),user=await f.here.browser(),until=async()=>(await f.periods(user)).map(row=>iso(row.until));
 await f.pay(user,'PAY_1','month');f.advance(DAY);await f.pay(user,'PAY_2','year');
 assert.deepEqual(await until(),[iso(Date.UTC(2028,0,14,4))]);
 // The month is refunded: the year now runs from the day it was paid.
 assert.deepEqual(await f.refund('PAY_1'),{status:200,body:{received:true,outcome:'refunded'}});
 assert.deepEqual(await until(),[iso(Date.UTC(2027,11,15,4))]);
 // A second refund of the same payment, a part of it say, changes nothing more.
 assert.deepEqual((await f.refund('PAY_1','REF_second')).body.outcome,'unchanged');
 // A chargeback against the year: nothing is left, and the account is no member.
 assert.deepEqual((await f.chargeback('filed','PAY_2','Needs response','CHB_PAY_2')).body.outcome,'disputed');
 assert.deepEqual(await until(),[]);assert.equal(await f.membership(user),null);
 assert.deepEqual((await f.chargeback('updated','PAY_2','Under review','CHB_PAY_2-1')).body.outcome,'unchanged');
 // It ends for the merchant: the year is back as it was.
 assert.deepEqual((await f.chargeback('updated','PAY_2','Won','CHB_PAY_2-2')).body.outcome,'restored');
 assert.deepEqual(await until(),[iso(Date.UTC(2027,11,15,4))]);
 // A second cycle is filed, and lost.
 await f.chargeback('filed','PAY_2','Needs response','CHB_PAY_2-second');await f.chargeback('updated','PAY_2','Lost','CHB_PAY_2-3');
 assert.deepEqual(await until(),[]);
 // Money that was given back stays given back, whatever a chargeback says afterwards.
 assert.deepEqual((await f.chargeback('updated','PAY_1','Won','CHB_PAY_1-1')).body.outcome,'unchanged');
 assert.deepEqual((await f.paid()).map(row=>[row.paymentId,row.status]),[['PAY_1','refunded'],['PAY_2','disputed']]);
 assert.deepEqual((await f.trail('account.membership-%')).map(row=>[row.action,row.payload.paymentId,row.payload.until??null,row.payload.status??null]).slice(2),
  [['account.membership-refund','PAY_1',iso(Date.UTC(2027,11,15,4)),null],['account.membership-chargeback','PAY_2',null,'Needs response'],['account.membership-chargeback-over','PAY_2',iso(Date.UTC(2027,11,15,4)),'Won'],
   ['account.membership-chargeback','PAY_2',null,'Needs response']]);
 // A refund that is heard before its payment is remembered: the payment then adds nothing.
 const early=await f.here.browser();
 assert.deepEqual((await f.refund('PAY_9')).body.outcome,'refunded_early');
 assert.deepEqual((await f.pay(early,'PAY_9')).body.outcome,'paid');
 assert.equal(await f.membership(early),null);assert.deepEqual((await f.paid()).filter(row=>row.paymentId==='PAY_9').map(row=>[row.accountId,row.status]),[[early.accountId,'refunded']]);
 // A complaint moves no money and changes nothing. A refund that failed neither.
 const calm=await f.here.browser();await f.pay(calm,'PAY_10');
 assert.deepEqual((await f.deliver('dispute.created','DSP_1',{dispute:{disputeId:'DSP_1',paymentId:'PAY_10',status:'open'}})).body.outcome,'ignored');
 assert.deepEqual((await f.deliver('refund.failed','REF_failed',{paymentId:'PAY_10'})).body.outcome,'ignored');
 assert.notEqual(await f.membership(calm),null);
});

test('a webhook is acted on once, and only when the platform signed it for this store',async()=>{
 const f=await start(),user=await f.here.browser(),end=iso(Date.UTC(2027,0,14,4));
 // Signed by somebody else, not signed, or signed long ago: nothing happens, and the platform is told to come again.
 assert.deepEqual(await f.pay(user,'PAY_1','month',{key:stranger.privateKey}),{status:401,body:{error:{code:'payment_signature_invalid',message:'The signature does not verify'}}});
 assert.deepEqual((await f.payments.webhook(f.siteId,undefined,Buffer.from('{}'))).body.error.code,'payment_signature_missing');
 assert.deepEqual((await f.payments.webhook(f.siteId,'t=1,v1=AAAA',Buffer.from('{}'))).status,401);
 assert.deepEqual((await f.pay(user,'PAY_1','month',{at:f.now()-46*MINUTE})).body.error.code,'payment_signature_expired');
 // The body a parser made of it is not what was signed.
 assert.deepEqual((await f.payments.webhook(f.siteId,'t='+f.now()+',v1=AAAAAAAAAAAAAAAAAAAAAA==',{eventType:'order.completed'})).body.error.code,'payment_body_missing');
 assert.deepEqual([await f.periods(user),await f.paid(),await f.events()],[[],[],[]]);
 // The real one, and then the same one again as the platform sends it after a lost answer, even much later.
 assert.deepEqual(await f.pay(user,'PAY_1'),{status:200,body:{received:true,outcome:'paid'}});
 const signedAt=f.now();f.advance(31*MINUTE);
 assert.deepEqual(await f.pay(user,'PAY_1','month',{at:signedAt}),{status:200,body:{received:true,outcome:'duplicate'}});
 assert.deepEqual(await Promise.all([1,2,3].map(()=>f.pay(user,'PAY_1'))),[1,2,3].map(()=>({status:200,body:{received:true,outcome:'duplicate'}})));
 assert.deepEqual((await f.periods(user)).map(row=>iso(row.until)),[end]);
 assert.deepEqual(await f.events(),[{eventType:'order.completed',eventId:'PAY_1',outcome:'paid'}]);
 // The same payment under another event number adds nothing either: a payment is one row.
 assert.deepEqual((await f.deliver('order.completed','PAY_1-again',{orderId:'ORD_PAY_1',paymentId:'PAY_1',paymentTimestamp:iso(signedAt),orderMetadata:{rssd_site:f.siteId,rssd_account:user.accountId,rssd_plan:'month',rssd_period:'month'}})).body.outcome,'paid');
 assert.deepEqual((await f.periods(user)).map(row=>iso(row.until)),[end]);
 // Two at the same moment, of two payments: both count.
 await Promise.all([f.pay(user,'PAY_2'),f.pay(user,'PAY_3')]);
 assert.deepEqual((await f.periods(user)).map(row=>iso(row.until)),[iso(Date.UTC(2027,2,14,4))]);
 // Another store of the merchant, the other environment, an order that is not a membership of this site, a plan nobody knows.
 assert.deepEqual((await f.pay(user,'PAY_4','month',{storeId:'STO_another0001'})).body,{received:true,outcome:'not_ours'});
 assert.deepEqual((await f.pay(user,'PAY_4','month',{eventMode:'live'})).body,{received:true,outcome:'not_ours'});
 assert.deepEqual((await f.deliver('order.completed','PAY_5',{orderId:'ORD_5',paymentId:'PAY_5',orderMetadata:{}})).body.outcome,'not_a_membership');
 assert.deepEqual((await f.deliver('order.completed','PAY_6',{orderId:'ORD_6',paymentId:'PAY_6',orderMetadata:{rssd_site:'another-site',rssd_account:user.accountId,rssd_plan:'month',rssd_period:'month'}})).body.outcome,'not_a_membership');
 assert.deepEqual((await f.deliver('order.completed','PAY_7',{orderId:'ORD_7',paymentId:'PAY_7',orderMetadata:{rssd_site:f.siteId,rssd_account:user.accountId,rssd_plan:'decade'}})).body.outcome,'plan_unknown');
 assert.deepEqual((await f.refund('PAY_unknown','REF_x',{raw:'{"eventType":'})).body.error.code,'payment_event_invalid');
 assert.deepEqual((await f.periods(user)).map(row=>iso(row.until)),[iso(Date.UTC(2027,2,14,4))]);
 // An account that was deleted since it went to pay: the payment is on record for the owner, and makes nobody a member.
 const gone=await f.here.browser();await f.accounts.deleteAccount(f.siteId,gone.headers,gone.cookies,{password:'correct horse battery'});
 assert.deepEqual((await f.pay(gone,'PAY_8')).body.outcome,'account_gone');
 assert.deepEqual(await rows('SELECT source FROM rssd_account_membership_periods WHERE "accountId"=$1',gone.accountId),[]);
 // A site that does not sell, and a site nobody knows, take no webhooks. Nothing is ever thrown.
 const quiet=await f.site();
 assert.equal((await f.pay(user,'PAY_1','month',{to:quiet.siteId})).status,404);assert.equal((await f.pay(user,'PAY_1','month',{to:'no-such-site'})).status,404);
 assert.equal((await f.payments.webhook(undefined,undefined,undefined)).status,404);
 // Where the database fails, the platform is told to send it again, and it is then acted on.
 const broken=new SitePayments({db:base.db,transaction:async()=>{throw Error('connection lost');}},f.services,f.accounts,{log:{error(){}}});
 const again=await f.here.browser(),body=Buffer.from(JSON.stringify({id:'PAY_20',eventType:'order.completed',eventId:'PAY_20',storeId:STORE,mode:'test',data:{paymentId:'PAY_20',orderMetadata:{rssd_site:f.siteId,rssd_account:again.accountId,rssd_plan:'month',rssd_period:'month'}}}));
 const header='t='+f.now()+',v1='+sign('sha256',Buffer.concat([Buffer.from(f.now()+'.'),body]),platform.privateKey).toString('base64');
 assert.deepEqual(await broken.webhook(f.siteId,header,body),{status:500,body:{error:{code:'payment_event_failed',message:'Not acted on'}}});
 assert.deepEqual((await f.payments.webhook(f.siteId,header,body)).body.outcome,'paid');assert.notEqual(await f.membership(again),null);
});

test('a checkout is opened for the account that is signed in, and tells the platform no more than it needs',async()=>{
 const f=await start({membership:{waffo:{enabled:true,mode:'test',merchantId:'MER_fixture0001',storeId:STORE,currency:'CNY',successUrl:'https://site.example/account/',plans:PLANS}}}),user=await f.here.browser(),client=await user.signIn();
 assert.deepEqual((await f.payments.offer(f.siteId,f.here.proxy())).body,{gated:true,trialDays:0,trialAvailable:false,purchase:true,currency:'CNY',plans:[{id:'month',period:'month'},{id:'year',period:'year'}]});
 const opened=(await f.payments.checkout(f.siteId,user.headers,user.cookies,{plan:'year',language:'zh-Hans'})).body;
 assert.deepEqual(opened,{plan:'year',period:'year',checkoutUrl:'https://checkout.waffo.example/cs_1',expiresAt:iso(f.now()+DAY)});
 const [call]=f.asked;
 assert.equal(call.url,'https://api.waffo.ai/v1/actions/checkout/create-session');
 assert.match(call.body.orderMerchantExternalId,/^rssd-[0-9a-f-]{36}$/);
 assert.deepEqual({...call.body,orderMerchantExternalId:null},{productId:'PROD_year001',currency:'CNY',successUrl:'https://site.example/account/',language:'zh-Hans',orderMerchantExternalId:null,
  metadata:{rssd_site:f.siteId,rssd_account:user.accountId,rssd_plan:'year',rssd_period:'year'}});
 assert.equal(call.headers['X-Merchant-Id'],'MER_fixture0001');
 // Neither the request nor the address the buyer opens names the account's address, or the account.
 assert(!JSON.stringify(call.body).includes(user.email)&&!opened.checkoutUrl.includes(user.accountId)&&!opened.checkoutUrl.includes('@'));
 // A client opens one the same way, with its token.
 assert.equal((await f.payments.checkout(f.siteId,client.headers(),{},{plan:'month'})).body.plan,'month');
 assert.deepEqual((await f.trail('account.membership-checkout')).map(row=>[row.actor,row.payload.plan,row.payload.mode,row.payload.clientId??null]),[['account:'+user.accountId,'year','test',null],['account:'+user.accountId,'month','test','ime']]);
 // Nobody signed in, a page without its token, a plan that is not sold, a body that says more.
 const visit=await f.accounts.session(f.siteId,f.here.proxy('203.0.113.99'),{}),visitor={...f.here.proxy('203.0.113.99'),origin:'https://site.example','x-rssd-csrf':visit.body.csrf};
 await refused(f.payments.checkout(f.siteId,visitor,{[visit.cookie.name]:visit.cookie.value},{plan:'month'}),'account_sign_in_required',401);
 await refused(f.payments.checkout(f.siteId,f.here.proxy(),{},{plan:'month'}),'account_session_required',403);
 await refused(f.payments.checkout(f.siteId,{...f.here.proxy(),authorization:'Bearer rssd_at_'+'x'.repeat(43)},{},{plan:'month'}),'account_token_invalid',401);
 await refused(f.payments.checkout(f.siteId,user.headers,user.cookies,{plan:'decade'}),'membership_plan_unknown',400);
 await refused(f.payments.checkout(f.siteId,user.headers,user.cookies,{plan:'month',email:user.email}),'account_invalid_request',400);
 await refused(f.payments.checkout(f.siteId,user.headers,user.cookies,{plan:'month',language:'zh_Hans!'}),'account_invalid_request',400);
 // The platform is away: the buyer is told to try later, and nothing of the platform's words.
 f.reply(()=>json({data:null,errors:[{message:'Invalid signature',layer:'gateway'}]},401));
 await refused(f.payments.checkout(f.siteId,user.headers,user.cookies,{plan:'month'}),'membership_checkout_failed',502,error=>assert.equal(error.message,'支付页面暂时打不开，请稍后再试'));
 // Ten an hour for an account.
 f.reply(null);for(let n=0;n<5;n++)await f.payments.checkout(f.siteId,user.headers,user.cookies,{plan:'month'});
 await refused(f.payments.checkout(f.siteId,user.headers,user.cookies,{plan:'month'}),'account_rate_limited',429);
 // A site that does not sell opens none, and says so to whoever asks what it sells.
 const quiet=await f.site(),there=await quiet.browser();
 await refused(f.payments.checkout(quiet.siteId,there.headers,there.cookies,{plan:'month'}),'membership_purchase_unavailable',403);
 assert.deepEqual((await f.payments.offer(quiet.siteId,quiet.proxy())).body,{gated:true,trialDays:0,trialAvailable:false,purchase:false,currency:null,plans:[]});
});

test('selling needs the platform\'s keys, which are written and never read back',async()=>{
 const f=await start({sell:false}),user=await f.here.browser(),selling={enabled:true,mode:'test',merchantId:'MER_fixture0001',storeId:STORE,plans:PLANS};
 // Before anything is said, a site is as the Center was before these settings.
 assert.deepEqual((await f.accounts.overview(f.owner)).sites.find(site=>site.siteId===f.siteId).account.settings.membership,{gate:true,trialDays:0,waffo:{enabled:false,mode:'test',merchantId:null,storeId:null,currency:'USD',successUrl:null,plans:[]}});
 await refused(f.save({waffo:selling}),'membership_purchase_key_required',409);
 await refused(f.save({waffo:selling},{paymentSecrets:{waffo:{test:{apiKey:f.keys.apiKey}}}}),'membership_purchase_key_required',409);
 // Keys of the other environment do not serve.
 await refused(f.save({waffo:selling},{paymentSecrets:{waffo:{live:f.keys}}}),'membership_purchase_key_required',409);
 await refused(f.save({waffo:selling},{paymentSecrets:{waffo:{test:{apiKey:'sk_test_0123456789',webhookKey:f.keys.webhookKey}}}}),'invalid_request',400);
 const saved=await f.save({waffo:selling},{paymentSecrets:{waffo:{test:f.keys}}});
 assert.deepEqual(saved.hasPaymentSecret,{waffo:{test:{apiKey:true,webhookKey:true},live:{apiKey:false,webhookKey:false}}});
 assert.deepEqual(saved.settings.membership.waffo,{...selling,currency:'USD',successUrl:null});
 // Neither answer, nor the owner's overview, carries a key or its sealed form. The row holds them sealed.
 const overview=(await f.accounts.overview(f.owner)).sites.find(site=>site.siteId===f.siteId);
 assert.deepEqual(overview.account.hasPaymentSecret,saved.hasPaymentSecret);
 for(const told of [saved,overview])assert(!/PRIVATE KEY|PUBLIC KEY|sealedPayment/.test(JSON.stringify(told)));
 const [{config}]=await rows(`SELECT config FROM rssd_site_services WHERE "siteId"=$1 AND service='account'`,f.siteId);
 assert.deepEqual(Object.keys(config.sealedPaymentSecrets.waffo.test).sort(),['apiKey','webhookKey']);assert(!/BEGIN/.test(JSON.stringify(config)));
 // A later save that says nothing of them keeps them, and the rest of the site's account settings stays as it was.
 const later=await f.accounts.save(f.owner,f.siteId,{settings:{registration:false}});
 assert.deepEqual([later.hasPaymentSecret,later.settings.membership,later.settings.registration],[saved.hasPaymentSecret,saved.settings.membership,false]);
 // What was paid in the test environment is no membership once the site sells for real, and is one again if it goes back.
 await f.pay(user,'PAY_1');assert.notEqual(await f.membership(user),null);
 await f.save({waffo:{mode:'live'}},{paymentSecrets:{waffo:{live:f.keys}}});
 assert.equal(await f.membership(user),null);assert.deepEqual((await f.paid()).map(row=>[row.paymentId,row.mode,row.status]),[['PAY_1','test','paid']]);
 assert.deepEqual((await f.pay(user,'PAY_2')).body.outcome,'not_ours');
 assert.deepEqual((await f.pay(user,'PAY_2','month',{eventMode:'live'})).body.outcome,'paid');
 await f.save({waffo:{mode:'test'}});
 assert.deepEqual((await f.membership(user)).sources,[{source:'waffo',until:iso(Date.UTC(2027,0,14,4))}]);
 assert.deepEqual((await f.trail('account.membership-mode')).map(row=>row.payload),[{siteId:f.siteId,mode:'live'},{siteId:f.siteId,mode:'test'}]);
});

test('a site as it was: sending and writing need a membership, and nobody gets a trial',async()=>{
 const f=await start({sell:false}),user=await f.here.browser(),{mac,send}=await pairOf(f,user);
 await refused(send(),'relay_membership_required',403);await refused(mac.write(write()),'storage_membership_required',403);
 assert.equal((await mac.status()).writable,false);
 assert.deepEqual([await f.periods(user),await f.trial(user),await f.trail('account.membership-trial')],[[],false,[]]);
 await user.member(null);
 assert.equal((await send()).stored,true);assert.equal((await mac.write(write())).results.length,1);assert.equal((await mac.status()).writable,true);
});

test('a site that asks no membership lets every signed-in account send and write, until it asks again',async()=>{
 const f=await start({sell:false,membership:{gate:false}}),user=await f.here.browser(),{mac,phone,b,send}=await pairOf(f,user);
 assert.deepEqual((await f.payments.offer(f.siteId,f.here.proxy())).body,{gated:false,trialDays:0,trialAvailable:false,purchase:false,currency:null,plans:[]});
 assert.equal((await send()).stored,true);assert.equal((await mac.write(write())).results.length,1);
 assert.deepEqual([(await mac.status()).writable,(await mac.status()).deleteAt],[true,null]);
 // It is let in, and is no member: nothing was started for it, and its AI allowance is the one of an account without a membership.
 assert.deepEqual([await f.membership(user),await f.periods(user)],[null,[]]);
 // What it stores is not counted as a former member's, though the site keeps a former member's for one day only.
 await f.storage.save(f.owner,f.siteId,{settings:{keepLapsedDays:1}});
 f.advance(3*DAY);await f.storage.sweep();await mac.refresh();
 assert.deepEqual(await rows('SELECT objects,"lapsedAt" FROM rssd_storage_accounts WHERE "siteId"=$1 AND "accountId"=$2',f.siteId,user.accountId),[{objects:1,lapsedAt:null}]);
 // The owner asks for a membership again: sending and writing stop, and what waits is still handed out.
 const again=await user.signIn(),c=device({platform:'windows'});await again.register(c.record(1));
 await mac.send({to:c.id,id:messageId(),ciphertext:bytes(64)});
 await f.save({gate:true});
 await refused(send(),'relay_membership_required',403);await refused(mac.write(write()),'storage_membership_required',403);
 const inbox=await again.inbox();assert.equal(inbox.envelopes.length,1);assert.deepEqual(await again.ack(inbox.envelopes.map(item=>item.receipt)),{deleted:1});
 assert.equal((await mac.changes({})).changes.length,1);
 // And from then the time of a former member runs for what it stored.
 const status=await mac.status();assert.equal(status.writable,false);assert.notEqual(status.deleteAt,null);
 void phone;void b;
});

test('a trial starts once, at the first sending or writing, and is a membership while it runs',async()=>{
 const f=await start({sell:false,membership:{trialDays:14}}),user=await f.here.browser(),{mac,send}=await pairOf(f,user),started=f.now(),end=iso(started+14*DAY);
 assert.deepEqual((await f.payments.offer(f.siteId,f.here.proxy())).body,{gated:true,trialDays:14,trialAvailable:false,purchase:false,currency:null,plans:[]});
 // Before the first use nothing has started. A write would be taken, and looking at that starts nothing.
 assert.deepEqual([await f.membership(user),await f.trial(user),(await mac.status()).writable,await f.periods(user)],[null,true,true,[]]);
 // Signing in, listing devices and fetching start nothing either.
 await mac.inbox();await mac.changes({});assert.deepEqual(await f.periods(user),[]);
 assert.equal((await send()).stored,true);
 assert.deepEqual(await f.membership(user),{plan:'member',until:end,entitlements:['ai','relay','sync'],sources:[{source:'trial',until:end}],trial:true});
 assert.equal(await f.trial(user),false);
 assert.deepEqual((await f.trail('account.membership-trial')).map(row=>[row.actor,row.payload]),[['account:'+user.accountId,{accountId:user.accountId,siteId:f.siteId,days:14,until:end,clientId:'ime'}]]);
 // The account's open streams were told, as of any change.
 assert(f.seen.includes(user.accountId));
 // Writing is in it, and a second use starts nothing new.
 f.advance(13*DAY);await mac.refresh();assert.equal((await mac.write(write())).results.length,1);assert.equal((await send()).stored,true);
 assert.deepEqual((await f.periods(user)).map(row=>[row.source,iso(row.until)]),[['trial',end]]);
 // Over: no member, no sending, no writing, and no second trial, not on the day and not a month later.
 f.advance(DAY+MINUTE);await mac.refresh();
 assert.equal(await f.membership(user),null);assert.equal(await f.trial(user),false);
 await refused(send(),'relay_membership_required',403);await refused(mac.write(write()),'storage_membership_required',403);assert.equal((await mac.status()).writable,false);
 f.advance(30*DAY);await mac.refresh();await refused(send(),'relay_membership_required',403);
 assert.deepEqual((await f.periods(user)).map(row=>[row.source,iso(row.until)]),[['trial',end]]);assert.equal((await f.trail('account.membership-trial')).length,1);
 // A longer trial set afterwards is for those who have not had one.
 await f.save({trialDays:30});await refused(send(),'relay_membership_required',403);
 // A purchase after the trial is a membership like any other, and is not called a trial.
 await f.save({waffo:{enabled:true,merchantId:'MER_fixture0001',storeId:STORE,plans:PLANS}},{paymentSecrets:{waffo:{test:f.keys}}});
 await f.pay(user,'PAY_1');assert.deepEqual([(await f.membership(user)).trial,(await f.membership(user)).sources.map(item=>item.source)],[false,['waffo']]);
 assert.equal((await send()).stored,true);
 // The first use may be a write. Two first uses at the same moment start one trial.
 const other=await f.here.browser(),devices=await pairOf(f,other);
 const both=await Promise.allSettled([devices.mac.write(write()),devices.send(),devices.send()]);
 assert.deepEqual(both.map(item=>item.status),['fulfilled','fulfilled','fulfilled']);
 assert.equal((await f.periods(other)).length,1);assert.equal((await f.trail('account.membership-trial')).filter(row=>row.payload.accountId===other.accountId).length,1);
 // A member's first use starts no trial: it is still to be had when the membership is over. A client is told the same as a page.
 const member=await f.here.browser(),theirs=await pairOf(f,member);await member.member(iso(f.now()+DAY));
 await theirs.send();assert.deepEqual([await f.periods(member),await f.trial(member)],[[],false]);
 assert.equal((await f.payments.offer(f.siteId,theirs.mac.headers(),{})).body.trialAvailable,false);
 f.advance(2*DAY);await theirs.mac.refresh();assert.equal((await f.payments.offer(f.siteId,theirs.mac.headers(),{})).body.trialAvailable,true);
 await theirs.send();assert.deepEqual((await f.membership(member)).sources.map(item=>item.source),['trial']);
 // The trial is one site's: the sister site gives its own, or none.
 const sister=await f.site(),there=await sister.browser(other.email),elsewhere=await pairOf(f,there);
 await refused(elsewhere.send(),'relay_membership_required',403);
});

test('what a source gave goes with the account, and the record of what was paid stays',async()=>{
 const f=await start({membership:{trialDays:14}}),user=await f.here.browser(),{send}=await pairOf(f,user);
 await send();await f.pay(user,'PAY_1');assert.deepEqual((await f.periods(user)).map(row=>row.source),['trial','waffo']);
 await f.accounts.deleteAccount(f.siteId,user.headers,user.cookies,{password:'correct horse battery'});
 assert.deepEqual(await rows('SELECT source FROM rssd_account_membership_periods WHERE "accountId"=$1',user.accountId),[]);
 assert.deepEqual((await f.paid()).map(row=>[row.paymentId,row.accountId,row.status]),[['PAY_1',user.accountId,'paid']]);
 // A refund that comes afterwards is noted, and gives nobody anything.
 assert.deepEqual((await f.refund('PAY_1')).body.outcome,'refunded');
 assert.deepEqual(await rows('SELECT source FROM rssd_account_membership_periods WHERE "accountId"=$1',user.accountId),[]);
});

// --- the prompt scan ---------------------------------------------------

const chunk=(content,finish=null)=>'data: '+JSON.stringify({choices:[{delta:content===null?{}:{content},finish_reason:finish}]})+'\n\n',DONE='data: [DONE]\n\n';
const read=async answer=>{let text='';for await(const part of answer.stream)text+=Buffer.from(part).toString('utf8');return text;};
// A site with its AI on, compliance records on, and a scan that says what the test tells it to.
async function asking({promptScan=true,scanner}={}){
 const f=await start(),models=[],scans=[];let verdict={action:'allow',reasonCode:'allowed',requestId:'REQ_fixture01'};
 const records=new SiteRecords(base.store,f.services),compliance=new SiteCompliance(base.store,f.services);
 const scan=scanner===undefined?async(c,text,options)=>{scans.push({siteId:c.siteId,text,signal:options.signal});if(verdict instanceof Error)throw verdict;return verdict;}:scanner;
 const ai=new SiteAi(base.store,f.services,{compliance,scan,identify:(c,headers,cookies)=>f.accounts.identify(c,headers,cookies),
  fetchImpl:async(url,init)=>{models.push({url,body:JSON.parse(init.body)});return new Response(chunk('好')+chunk(null,'stop')+DONE,{headers:{'content-type':'text/event-stream'}});}});
 await ai.saveUpstream(f.owner,{baseUrl:'http://aggregator.internal:3000/v1',ownKeyEndpoints:['https://models.example/v1']});
 const save=settings=>ai.save(f.owner,f.siteId,{workspaceId:'research',enabled:true,upstreamToken:'sk-site-upstream-token',settings:{models:['fast'],defaultModel:'fast',dailySignedIn:5,perMinute:600,ownKey:true,promptScan,...settings}});
 await save({});await records.save(f.owner,{days:190});await compliance.save(f.owner,f.siteId,{enabled:true});
 const user=await f.here.browser(),client=await user.signIn(),headers=()=>({...client.headers(),'x-rssd-client-port':'40001'});
 const ask=(body={})=>ai.chat(f.siteId,headers(),{},{messages:[{role:'system',content:'规则'},{role:'user',content:'早先的话'},{role:'assistant',content:'答'},{role:'user',content:'现在的话'}],stream:true,...body});
 return {...f,ai,models,scans,save,ask,user,says:value=>{verdict=value;},left:async()=>(await ai.session(f.siteId,client.headers(),{})).body.remaining,
  log:()=>rows('SELECT outcome,code,"scanAction","scanReason","scanRequestId" FROM rssd_ai_calls WHERE "siteId"=$1 ORDER BY id',f.siteId),
  refusals:()=>rows('SELECT stage,code,question,answer FROM rssd_ai_refusals WHERE "siteId"=$1 ORDER BY id',f.siteId)};
}

test('a prompt the scan allows goes to the model, and the call keeps what the scan said and none of its words',async()=>{
 const f=await asking();
 assert.equal(await read(await f.ask()),chunk('好')+chunk(null,'stop')+DONE);
 // What the scan is shown is the caller's latest message: not the rules, not what was said before, not the answers.
 assert.deepEqual(f.scans.map(({siteId,text})=>({siteId,text})),[{siteId:f.siteId,text:'现在的话'}]);
 assert.equal(f.models.length,1);
 assert.deepEqual(await f.log(),[{outcome:'answered',code:null,scanAction:'allow',scanReason:'allowed',scanRequestId:'REQ_fixture01'}]);
 // The words of a message in parts are scanned, and a message that is a picture alone has nothing to scan.
 await read(await f.ask({messages:[{role:'user',content:[{type:'text',text:'看图'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}},{type:'text',text:'说话'}]}]}));
 await read(await f.ask({messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}]}));
 assert.deepEqual(f.scans.map(item=>item.text),['现在的话','看图\n说话']);assert.equal(f.models.length,3);
 assert.deepEqual((await f.log()).map(row=>row.scanAction),['allow','allow',null]);
});

test('a prompt the scan blocks or holds is refused as content is, and no model is asked',async()=>{
 const f=await asking(),before=await f.left();
 f.says({action:'block',reasonCode:'restricted_content',requestId:'REQ_fixture02'});
 await refused(f.ask(),REFUSED.code,400,error=>assert.equal(error.message,REFUSED.message));
 f.says({action:'review',reasonCode:'review_required',requestId:'REQ_fixture03'});
 await refused(f.ask({stream:false}),REFUSED.code,400);
 assert.equal(f.models.length,0);
 assert.deepEqual(await f.log(),[{outcome:'refused',code:REFUSED.code,scanAction:'block',scanReason:'restricted_content',scanRequestId:'REQ_fixture02'},
  {outcome:'refused',code:REFUSED.code,scanAction:'review',scanReason:'review_required',scanRequestId:'REQ_fixture03'}]);
 // On record as a refusal of the question, as one by the model service is, with the question for the owner to hand over.
 assert.deepEqual(await f.refusals(),[{stage:'input',code:'prompt_scan_restricted_content',question:'现在的话',answer:''},{stage:'input',code:'prompt_scan_review_required',question:'现在的话',answer:''}]);
 // The first refusals of a day do not count against the caller.
 assert.deepEqual(await f.left(),before);
});

test('without a verdict nothing is generated: the scan degraded, busy, slow or away',async()=>{
 const f=await asking(),before=await f.left();
 for(const verdict of [{action:'review',reasonCode:'service_degraded',requestId:'REQ_fixture04'},{action:'unavailable',reasonCode:'rate_limited',requestId:null},{action:'unavailable',reasonCode:'unreachable',requestId:null},
  {action:'unavailable',reasonCode:'not_configured',requestId:null},Error('the scan itself failed'),{action:'something new',reasonCode:'x',requestId:null}]){
  f.says(verdict);await refused(f.ask(),'ai_scan_unavailable',503,error=>assert.equal(error.message,'内容审核暂时不可用，请稍后再试'));
 }
 assert.equal(f.models.length,0);
 assert.deepEqual((await f.log()).map(row=>[row.outcome,row.code,row.scanAction,row.scanReason]),[['failed','ai_scan_unavailable','review','service_degraded'],['failed','ai_scan_unavailable','unavailable','rate_limited'],
  ['failed','ai_scan_unavailable','unavailable','unreachable'],['failed','ai_scan_unavailable','unavailable','not_configured'],['failed','ai_scan_unavailable','unavailable','failed'],['failed','ai_scan_unavailable','something new','x']]);
 // None of them is a refusal for content, and none counts against the caller.
 assert.deepEqual([await f.refusals(),await f.left()],[[],before]);
 // A question too long to scan is not sent on either.
 f.says({action:'too_long',reasonCode:'too_long',requestId:null});
 await refused(f.ask(),'ai_prompt_too_long',413);assert.equal(f.models.length,0);assert.deepEqual(await f.left(),before);
 // A site that scans but was given no way to: the same, never an unscanned answer.
 const bare=await asking({scanner:null});await refused(bare.ask(),'ai_scan_unavailable',503);assert.equal(bare.models.length,0);
});

test('a request with the caller\'s own key is not scanned, and neither is anything on a site whose switch is off',async()=>{
 const f=await asking();f.says({action:'block',reasonCode:'restricted_content',requestId:'REQ_fixture05'});
 assert.equal(await read(await f.ask({api_key:'sk-own-key-of-the-caller',base_url:'https://models.example/v1',model:'mine'})),chunk('好')+chunk(null,'stop')+DONE);
 assert.deepEqual([f.scans.length,f.models.length,f.models[0].url],[0,1,'https://models.example/v1/chat/completions']);
 assert.deepEqual(await f.log(),[{outcome:'answered',code:null,scanAction:null,scanReason:null,scanRequestId:null}]);
 // The same site, asked through its own upstream, is scanned.
 await refused(f.ask(),REFUSED.code,400);assert.equal(f.scans.length,1);
 // Off, which is how every site starts: nothing is asked of the platform.
 const off=await asking({promptScan:false});off.says({action:'block',reasonCode:'restricted_content',requestId:'REQ_fixture06'});
 await read(await off.ask());assert.deepEqual([off.scans.length,off.models.length],[0,1]);
 assert.equal((await off.save({})).settings.promptScan,false);
 const {settings}=require('./site-ai.cjs');assert.equal(settings({models:['fast'],defaultModel:'fast'}).promptScan,false);
 assert.throws(()=>settings({models:['fast'],defaultModel:'fast',promptScan:'yes'}),{code:'invalid_request'});
});

test('the scan is asked with the site\'s own keys, piece by piece and within its time',async()=>{
 const f=await start(),c={orgId:f.owner.orgId,siteId:f.siteId},verdict=(action,reasonCode='allowed',requestId='REQ_fixture07')=>()=>json({data:{action,reasonCode,matchedCategories:[],requestId}});
 f.reply(verdict('allow'));
 assert.deepEqual(await f.payments.scan(c,'一句话'),{action:'allow',reasonCode:'allowed',requestId:'REQ_fixture07'});
 assert.deepEqual([f.asked.length,f.asked[0].url,f.asked[0].body,f.asked[0].headers['X-Merchant-Id']],[1,'https://api.waffo.ai/v1/actions/verification/scan-prompt',{prompt:'一句话'},'MER_fixture0001']);
 // More than one scan takes: every piece is shown, each of at most 10,000 characters, and the first that is not allowed decides.
 f.asked.length=0;assert.equal((await f.payments.scan(c,'甲'.repeat(10000)+'乙'.repeat(10000)+'丙')).action,'allow');
 assert.deepEqual(f.asked.map(call=>[call.body.prompt.length,call.body.prompt[0]]),[[10000,'甲'],[10000,'乙'],[1,'丙']]);
 f.asked.length=0;f.reply(call=>verdict(call.body.prompt[0]==='乙'?'block':'allow','restricted_content','REQ_second')());
 assert.deepEqual(await f.payments.scan(c,'甲'.repeat(10000)+'乙'.repeat(10000)+'丙'),{action:'block',reasonCode:'restricted_content',requestId:'REQ_second'});assert.equal(f.asked.length,2);
 // Longer than four scans: none is made.
 f.asked.length=0;assert.deepEqual(await f.payments.scan(c,'长'.repeat(40001)),{action:'too_long',reasonCode:'too_long',requestId:null});assert.equal(f.asked.length,0);
 // The platform's own trouble is tried once more. Being told to slow down is not.
 let n=0;f.reply(()=>++n===1?json({data:null},503):verdict('allow')());assert.equal((await f.payments.scan(c,'一句话')).action,'allow');assert.equal(n,2);
 n=0;f.reply(()=>{n++;return json({data:null},500);});assert.deepEqual(await f.payments.scan(c,'一句话'),{action:'unavailable',reasonCode:'http_500',requestId:null});assert.equal(n,2);
 n=0;f.reply(()=>{n++;return json({data:null},429,{'retry-after':'30'});});assert.deepEqual(await f.payments.scan(c,'一句话'),{action:'unavailable',reasonCode:'rate_limited',requestId:null});assert.equal(n,1);
 // It does not answer in its time (400 ms here): no verdict, and the wait is over.
 f.reply(call=>new Promise((resolve,reject)=>call.signal.addEventListener('abort',()=>reject(Object.assign(Error('aborted'),{name:'AbortError'})))));
 const began=Date.now();assert.deepEqual(await f.payments.scan(c,'一句话'),{action:'unavailable',reasonCode:'unreachable',requestId:null});assert(Date.now()-began<3000);
 // A site with no keys has no scan to ask.
 const quiet=await f.site();assert.deepEqual(await f.payments.scan({orgId:f.owner.orgId,siteId:quiet.siteId},'一句话'),{action:'unavailable',reasonCode:'not_configured',requestId:null});
});
