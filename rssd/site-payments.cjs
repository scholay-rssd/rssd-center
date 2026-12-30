'use strict';
// A site may sell its membership: a pass for a month or for a year, paid once at a payment platform and bought
// again when it runs out. This module opens the checkout for an account that is signed in, takes the platform's
// webhooks and keeps the `waffo` source of the membership in step with what was paid, refunded and disputed
// (site-accounts.cjs says what a source is). It also holds the settings of a site's membership and the keys of
// the platform, which the AI relay borrows for its prompt scan (site-ai.cjs).
// The platform is Waffo Pancake, and what is known of its wire is in platform-waffo.cjs alone.
// See "Membership" and "Buying a membership" in SITE-SERVICES.md.
const {randomUUID,createPrivateKey,createPublicKey}=require('node:crypto');
const p=require('./protocol.cjs'),waffo=require('./platform-waffo.cjs');

const HOUR=3600000,DAY=86400000;
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
const fail=(message,status,code)=>p.fail(message,status,code);
const iso=value=>value===null||value===undefined?null:new Date(value).toISOString();
// Why something failed, for the log: never the platform's words or a key.
const reason=error=>error?.code||error?.name||'unknown';

// What a site's membership is set to before its owner has said anything, which is what the Center did before these
// settings existed: sending between devices and writing settings need a membership, nobody gets a trial, and
// nothing is sold.
const MEMBERSHIP={gate:true,trialDays:0,waffo:{enabled:false,mode:'test',merchantId:null,storeId:null,currency:'USD',successUrl:null,plans:[]}};
const MOST_TRIAL_DAYS=90,MOST_PLANS=8;
const PERIODS=['month','year'],KEYS=['apiKey','webhookKey'];
// A question of up to this many scans is scanned, 40,000 characters. A longer one is not sent to a model.
const SCAN_PIECES=4;
const name=(value,label)=>{if(typeof value!=='string'||!/^[\x21-\x7e]{4,80}$/.test(value))fail('Invalid '+label,400,'invalid_request');return value;};

// The `membership` part of a site's account settings. A field left out stays as it was.
function membershipSettings(input,previous){
 const before={...MEMBERSHIP,...previous,waffo:{...MEMBERSHIP.waffo,...previous?.waffo}};
 if(input===undefined)return before;
 p.object(input,'membership settings');
 if(Object.keys(input).some(key=>!(key in MEMBERSHIP)))fail('Unknown membership setting',400,'invalid_request');
 const value={gate:input.gate??before.gate,trialDays:input.trialDays??before.trialDays};
 if(typeof value.gate!=='boolean')fail('gate must be true or false',400,'invalid_request');
 p.integer(value.trialDays,'trialDays',0,MOST_TRIAL_DAYS);
 if(input.waffo!==undefined){
  p.object(input.waffo,'waffo settings');
  if(Object.keys(input.waffo).some(key=>!(key in MEMBERSHIP.waffo)))fail('Unknown waffo setting',400,'invalid_request');
 }
 const w={...before.waffo,...input.waffo};
 if(typeof w.enabled!=='boolean')fail('waffo.enabled must be true or false',400,'invalid_request');
 if(!Object.hasOwn(waffo.MODES,w.mode))fail('waffo.mode is test or live',400,'invalid_request');
 for(const key of ['merchantId','storeId'])w[key]=w[key]===null||w[key]===''?null:name(w[key],'waffo.'+key);
 if(!waffo.CURRENCIES.includes(w.currency))fail('waffo.currency is one of '+waffo.CURRENCIES.join(', '),400,'invalid_request');
 if(w.successUrl===null||w.successUrl==='')w.successUrl=null;
 else{
  let url;try{url=new URL(p.text(w.successUrl,'waffo.successUrl',500));}catch{fail('waffo.successUrl is an https address',400,'invalid_request');}
  if(url.protocol!=='https:'||url.username||url.password)fail('waffo.successUrl is an https address',400,'invalid_request');
  w.successUrl=url.href;
 }
 if(!Array.isArray(w.plans)||w.plans.length>MOST_PLANS)fail('waffo.plans is a list of at most '+MOST_PLANS,400,'invalid_request');
 w.plans=w.plans.map(plan=>{
  p.object(plan,'plan');
  if(Object.keys(plan).some(key=>!['id','productId','period'].includes(key))||typeof plan.id!=='string'||!/^[a-z][a-z0-9-]{0,23}$/.test(plan.id)||!PERIODS.includes(plan.period))
   fail('A plan has an id, a productId and a period of month or year',400,'invalid_request');
  return {id:plan.id,productId:name(plan.productId,'productId'),period:plan.period};
 });
 if(new Set(w.plans.map(plan=>plan.id)).size!==w.plans.length)fail('Two plans cannot share an id',400,'invalid_request');
 if(w.enabled&&(!w.merchantId||!w.storeId||!w.plans.length))fail('Selling needs the merchant, the store and a plan',409,'membership_purchase_incomplete');
 return {...value,waffo:{enabled:w.enabled,mode:w.mode,merchantId:w.merchantId,storeId:w.storeId,currency:w.currency,successUrl:w.successUrl,plans:w.plans}};
}
const sealContext=(orgId,siteId,mode,key)=>'site-payment:'+orgId+':'+siteId+':waffo:'+mode+':'+key;
// The platform's keys as the owner gives them, `{waffo: {test|live: {apiKey, webhookKey}}}`, sealed beside those
// already kept. They are written and never read back: only whether there is one.
function sealPaymentSecrets(cipher,orgId,siteId,input,stored={}){
 const sealed={waffo:{test:{...stored.waffo?.test},live:{...stored.waffo?.live}}};
 if(input===undefined)return sealed;
 p.object(input,'payment secrets');
 if(Object.keys(input).some(key=>key!=='waffo'))fail('Unknown payment platform',400,'invalid_request');
 p.object(input.waffo??{},'waffo secrets');
 for(const [mode,keys] of Object.entries(input.waffo??{})){
  if(!Object.hasOwn(waffo.MODES,mode))fail('A key is for test or for live',400,'invalid_request');
  p.object(keys,'waffo keys');
  for(const [key,pem] of Object.entries(keys)){
   if(!KEYS.includes(key)||typeof pem!=='string'||pem.length>8192)fail('Invalid payment key',400,'invalid_request');
   let kept;try{kept=key==='apiKey'?waffo.privateKey(pem):waffo.publicKey(pem);}catch(error){fail(error.message,400,'invalid_request');}
   sealed.waffo[mode][key]=cipher.seal(kept,sealContext(orgId,siteId,mode,key));
  }
 }
 return sealed;
}
const hasPaymentSecrets=sealed=>({waffo:Object.fromEntries(Object.keys(waffo.MODES).map(mode=>[mode,Object.fromEntries(KEYS.map(key=>[key,Boolean(sealed?.waffo?.[mode]?.[key])]))]))});
// One calendar month or year after a time, by the UTC calendar. A day the month does not have is its last day.
function later(from,period){
 const date=new Date(from),day=date.getUTCDate(),next=new Date(date);
 next.setUTCDate(1);
 if(period==='year')next.setUTCFullYear(next.getUTCFullYear()+1);else next.setUTCMonth(next.getUTCMonth()+1);
 next.setUTCDate(Math.min(day,new Date(Date.UTC(next.getUTCFullYear(),next.getUTCMonth()+1,0)).getUTCDate()));
 return next.getTime();
}
// When what was paid runs out: each payment, in the order it was made, adds its period to where the one before
// ended, or to its own time if nothing was left by then. Null where nothing is paid.
function paidUntil(payments){
 let until=null;
 for(const {paidAt,period} of [...payments].sort((a,b)=>a.paidAt-b.paidAt))until=later(until!==null&&until>paidAt?until:paidAt,period);
 return until;
}

// Writes the account's `waffo` source as its paid payments of this environment add up to, and says when it runs out.
async function settle(db,siteId,accountId,mode,at){
 const paid=(await q(db,`SELECT "paidAt",period FROM rssd_membership_payments WHERE "siteId"=$1 AND provider='waffo' AND mode=$2 AND "accountId"=$3 AND status='paid' AND "paidAt" IS NOT NULL AND period IS NOT NULL`,siteId,mode,accountId))
  .map(row=>({paidAt:new Date(row.paidAt).getTime(),period:row.period}));
 const until=iso(paidUntil(paid));
 if(until===null)await x(db,`DELETE FROM rssd_account_membership_periods WHERE "siteId"=$1 AND "accountId"=$2 AND source='waffo'`,siteId,accountId);
 else await x(db,`INSERT INTO rssd_account_membership_periods ("siteId","accountId",source,until,"startedAt","updatedAt") VALUES ($1,$2,'waffo',$3::timestamptz,$4::timestamptz,$5::timestamptz)
  ON CONFLICT ("siteId","accountId",source) DO UPDATE SET until=EXCLUDED.until,"startedAt"=EXCLUDED."startedAt","updatedAt"=EXCLUDED."updatedAt"`,siteId,accountId,until,iso(Math.min(...paid.map(item=>item.paidAt))),at);
 return until;
}
// After the owner moved a site to the other environment: what was paid in the one it left counts no longer, and
// what was paid in the one it is in now does. `db` is a transaction.
async function resettle(db,siteId,mode,at){
 const accounts=await q(db,`SELECT "accountId" FROM rssd_account_membership_periods WHERE "siteId"=$1 AND source='waffo' UNION SELECT "accountId" FROM rssd_membership_payments WHERE "siteId"=$1 AND provider='waffo' AND mode=$2 AND "accountId" IS NOT NULL`,siteId,mode);
 for(const {accountId} of accounts)if(await one(db,'SELECT id FROM rssd_accounts WHERE id=$1 FOR UPDATE',accountId))await settle(db,siteId,accountId,mode,at);
}

class SitePayments{
 // `accounts` is the site's account service. `fetchImpl` reaches the platform.
 // `scanMs` is how long the prompt scan of one request may take in all.
 constructor(store,services,accounts,{fetchImpl=fetch,checkoutMs=10000,scanMs=3000,log=console}={}){this.store=store;this.db=store.db;this.services=services;this.accounts=accounts;this.fetch=fetchImpl;this.checkoutMs=checkoutMs;this.scanMs=scanMs;this.log=log;this.strangers=new Map();}
 audit(db,orgId,actor,action,payload){return x(db,'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',orgId,randomUUID(),actor,action,JSON.stringify(payload));}

 // What a call to the platform needs, for the environment the site is set to, or null where something is missing.
 // `config` is the site's account settings as stored.
 credentials(orgId,siteId,config){
  const w=config?.membership?.waffo,sealed=w&&config.sealedPaymentSecrets?.waffo?.[w.mode];
  if(!w?.merchantId||!sealed?.apiKey)return null;
  const open=key=>sealed[key]?this.services.cipher.open(sealed[key],sealContext(orgId,siteId,w.mode,key)):null,webhookKey=open('webhookKey');
  return {mode:w.mode,merchantId:w.merchantId,storeId:w.storeId,apiKey:createPrivateKey(open('apiKey')),webhookKey:webhookKey?createPublicKey(webhookKey):null};
 }
 // The same for a service of the site that is not the account service (the AI relay's prompt scan).
 async credentialsOf(orgId,siteId){
  const row=await one(this.db,'SELECT config FROM rssd_site_services WHERE "siteId"=$1 AND service=$2 AND "orgId"=$3',siteId,'account',orgId);
  return row?this.credentials(orgId,siteId,row.config):null;
 }
 selling(c){
  const w=membershipSettings(undefined,c.config.membership).waffo,credentials=w.enabled?this.credentials(c.orgId,c.siteId,c.config):null;
  return credentials?.webhookKey&&w.storeId&&w.plans.length?{w,credentials}:null;
 }

 // What the site's membership is and what it sells, for its page and its clients to show. No price: that is the
 // platform's to say. `trialAvailable`: the caller is signed in and its first sending or writing would start a trial.
 async offer(siteId,headers,cookies){
  const c=await this.accounts.context(siteId,headers),settings=membershipSettings(undefined,c.config.membership),selling=this.selling(c),who=await this.accounts.identify(c,headers,cookies);
  return {body:{gated:settings.gate,trialDays:settings.trialDays,trialAvailable:Boolean(who)&&!who.entitlements.length&&await this.accounts.standing(c,who,'sync')==='trial',
   purchase:Boolean(selling),currency:selling?selling.w.currency:null,plans:selling?selling.w.plans.map(plan=>({id:plan.id,period:plan.period})):[]}};
 }
 // Opens a checkout for the account that is signed in, from the site's page or from a client. The answer is the
 // address to send the buyer to. The order carries the account's id, the site and the plan. No address of the
 // buyer is given to the platform, and nothing of the account is in the address the buyer opens.
 async checkout(siteId,headers,cookies,body){
  const c=await this.accounts.context(siteId,headers),{fromClient,account}=await this.accounts.either(c,headers,cookies);
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['plan','language'].includes(key)))fail('请求格式不正确',400,'account_invalid_request');
  await this.services.take(c,'account:checkout:'+account.id,10,HOUR,{message:'操作过于频繁，请稍后再试',code:'account_rate_limited'});
  const selling=this.selling(c);
  if(!selling)fail('现在还不能购买会员',403,'membership_purchase_unavailable');
  const plan=selling.w.plans.find(item=>item.id===body.plan);
  if(!plan)fail('没有这个会员方案',400,'membership_plan_unknown');
  if(body.language!==undefined&&(typeof body.language!=='string'||!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(body.language)))fail('请求格式不正确',400,'account_invalid_request');
  // Time bought on top of a membership that never runs out would add nothing.
  const held=await this.accounts.membership(siteId,account.id);
  if(held&&held.until===null)fail('这个账号已经是长期会员',409,'membership_lifetime');
  const signal=AbortSignal.timeout(this.checkoutMs);
  let opened;
  try{
   opened=await waffo.createCheckout(this.fetch,selling.credentials,{productId:plan.productId,currency:selling.w.currency,successUrl:selling.w.successUrl,language:body.language,
    externalId:'rssd-'+randomUUID(),metadata:{rssd_site:siteId,rssd_account:account.id,rssd_plan:plan.id,rssd_period:plan.period}},{signal,now:()=>this.services.now()});
  }catch(error){
   this.log.error('RSSD site payments: no checkout was opened:',error instanceof waffo.WaffoError?error.message+(error.status?' (HTTP '+error.status+')':''):reason(error));
   fail('支付页面暂时打不开，请稍后再试',502,'membership_checkout_failed');
  }
  await this.accounts.trail(c,'account:'+account.id,'account.membership-checkout',{accountId:account.id,poolId:c.config.pool,siteId,plan:plan.id,mode:selling.credentials.mode,...(fromClient?{clientId:account.clientId}:{})});
  return {body:{plan:plan.id,period:plan.period,checkoutUrl:opened.checkoutUrl,expiresAt:opened.expiresAt}};
 }

 // What a webhook of the platform is checked against: the store and the environment the site is set to, and the
 // platform's public key for that environment. Null where one is missing. Whether the site still sells does not
 // matter: a refund or a chargeback of what it once sold is still its own.
 webhookOf(orgId,siteId,config){
  const w=membershipSettings(undefined,config?.membership).waffo,sealed=config?.sealedPaymentSecrets?.waffo?.[w.mode]?.webhookKey;
  if(!w.storeId||!sealed)return null;
  return {mode:w.mode,storeId:w.storeId,webhookKey:createPublicKey(this.services.cipher.open(sealed,sealContext(orgId,siteId,w.mode,'webhookKey')))};
 }
 // The site's membership settings, read in a transaction that keeps them from changing until it is over. The owner's
 // change of environment waits for it, and it waits for one that is under way, so that nothing is credited by the
 // environment a site has just left. Taken before any account's row, as the owner's save takes them.
 async held(db,siteId){
  const row=await one(db,`SELECT "orgId",config FROM rssd_site_services WHERE "siteId"=$1 AND service='account' FOR SHARE`,siteId);
  return row?{orgId:row.orgId,pool:row.config.pool,waffo:membershipSettings(undefined,row.config.membership).waffo}:null;
 }
 // An event that verifies and is not this site's: another store of the merchant, or the other environment, has this
 // address. One line and one audit row an hour for each, with nothing of a buyer in them.
 async strange(orgId,siteId,event,now){
  const key=siteId+'\n'+event.storeId+'\n'+event.mode,last=this.strangers.get(key);
  if(last!==undefined&&now-last<HOUR)return;
  if(this.strangers.size>=1000)this.strangers.clear();
  this.strangers.set(key,now);
  this.log.error('RSSD site payments: site '+siteId+' was sent a webhook of store '+event.storeId+' ('+event.mode+'), which is not the store and environment it is set to. Nothing was done with it.');
  await this.audit(this.db,orgId,'waffo','site.payment-webhook-not-ours',{siteId,storeId:event.storeId,mode:event.mode,eventType:event.type}).catch(()=>{});
 }

 // A webhook of the platform, for one site. `signature` is the X-Waffo-Signature header and `rawBody` the body as
 // it arrived. The platform itself calls here, with no credential of the site: its signature is what is checked.
 // It never throws: the answer is {status, body}, and anything but 200 makes the platform send the event again.
 async webhook(siteId,signature,rawBody){
  const answer=(status,body)=>({status,body});
  try{
   const row=typeof siteId==='string'?await one(this.db,`SELECT a."orgId",s.config FROM rssd_site_access a JOIN rssd_site_services s ON s."siteId"=a."siteId" AND s."orgId"=a."orgId" AND s.service='account'
    WHERE a."siteId"=$1 AND s.enabled`,siteId):null;
   const hook=row?this.webhookOf(row.orgId,siteId,row.config):null;
   if(!hook)return answer(404,{error:{code:'not_found',message:'This site takes no payment webhooks'}});
   const now=this.services.now(),checked=waffo.verifyWebhook(signature,rawBody,hook.webhookKey,now);
   if(!checked.ok)return answer(401,{error:{code:'payment_'+checked.reason,message:'The signature does not verify'}});
   const event=waffo.parseEvent(rawBody);
   if(!event)return answer(400,{error:{code:'payment_event_invalid',message:'Not an event'}});
   // Another store of the merchant, or the other environment, signs with the same key. It is not this site's.
   if(event.storeId!==hook.storeId||event.mode!==hook.mode){await this.strange(row.orgId,siteId,event,now);return answer(200,{received:true,outcome:'not_ours'});}
   const done=await this.store.transaction(async db=>{
    // The owner may have moved the site to the other environment since it was read above.
    const site=await this.held(db,siteId);
    if(!site||site.waffo.storeId!==event.storeId||site.waffo.mode!==event.mode)return {outcome:'not_ours'};
    const fresh=await x(db,`INSERT INTO rssd_payment_events (provider,mode,"storeId","eventType","eventId","siteId",outcome,"receivedAt") VALUES ('waffo',$1,$2,$3,$4,$5,'received',$6::timestamptz) ON CONFLICT DO NOTHING`,
     event.mode,event.storeId,event.type,event.dedupeId,siteId,iso(now));
    if(!fresh)return {outcome:'duplicate'};
    const done=await this.apply(db,{orgId:site.orgId,siteId,pool:site.pool,plans:site.waffo.plans},event,now);
    await x(db,`UPDATE rssd_payment_events SET outcome=$6 WHERE "siteId"=$5 AND provider='waffo' AND mode=$1 AND "storeId"=$2 AND "eventType"=$3 AND "eventId"=$4`,event.mode,event.storeId,event.type,event.dedupeId,siteId,done.outcome);
    return done;
   });
   if(done.accountId)this.accounts.changed(done.accountId);
   return answer(200,{received:true,outcome:done.outcome});
  }catch(error){
   this.log.error('RSSD site payments: a webhook was not acted on:',reason(error));
   return answer(500,{error:{code:'payment_event_failed',message:'Not acted on'}});
  }
 }
 // What one event changes, in the transaction that records it. `actor` is who says so: the platform, or the owner
 // who had a payment looked up there, and `more` goes into the audit row beside what is always in it.
 async apply(db,site,event,now,{actor='waffo',more={}}={}){
  if(event.kind==='other')return {outcome:'ignored'};
  const at=iso(now),key=[site.siteId,event.mode],PAYMENT='SELECT "paymentId","accountId",status,"eventAt" FROM rssd_membership_payments WHERE "siteId"=$1 AND provider=\'waffo\' AND mode=$2 AND ';
  // An account's payments are changed while holding its row, as its membership is by the owner, and as its deletion does.
  const hold=accountId=>one(db,'SELECT id FROM rssd_accounts WHERE id=$1 AND "orgId"=$2 AND "poolId"=$3 FOR UPDATE',accountId,site.orgId,site.pool);
  if(event.kind==='paid'){
   const meta=event.metadata,accountId=typeof meta.rssd_account==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(meta.rssd_account)?meta.rssd_account:null;
   // An order this site did not open: a product of the same store that was sold some other way.
   if(!event.paymentId||meta.rssd_site!==site.siteId||!accountId)return {outcome:'not_a_membership'};
   const plan=typeof meta.rssd_plan==='string'&&meta.rssd_plan.length<=24?meta.rssd_plan:null,period=PERIODS.includes(meta.rssd_period)?meta.rssd_period:site.plans.find(item=>item.id===plan)?.period;
   if(!period)return {outcome:'plan_unknown'};
   const account=await hold(accountId),paidAt=iso(Math.min(event.at??now,now));
   // A refund or a chargeback that was heard first has left a row, and its word stands.
   await x(db,`INSERT INTO rssd_membership_payments ("siteId",provider,mode,"paymentId","orderId","accountId",plan,period,status,currency,amount,"paidAt","createdAt","updatedAt")
    VALUES ($1,'waffo',$2,$3,$4,$5,$6,$7,'paid',$8,$9,$10::timestamptz,$11::timestamptz,$11::timestamptz)
    ON CONFLICT ("siteId",provider,mode,"paymentId") DO UPDATE SET "orderId"=EXCLUDED."orderId","accountId"=EXCLUDED."accountId",plan=EXCLUDED.plan,period=EXCLUDED.period,currency=EXCLUDED.currency,amount=EXCLUDED.amount,"paidAt"=EXCLUDED."paidAt","updatedAt"=EXCLUDED."updatedAt"`,
    ...key,event.paymentId,event.orderId,accountId,plan,period,event.currency,event.amount,paidAt,at);
   // The account was deleted between the checkout and the payment. The owner sees the payment and gives the money back.
   if(!account){await this.audit(db,site.orgId,actor,'account.membership-payment',{accountId,siteId:site.siteId,paymentId:event.paymentId,plan,period,mode:event.mode,account:'gone',...more});return {outcome:'account_gone'};}
   const until=await settle(db,site.siteId,accountId,event.mode,at);
   await this.audit(db,site.orgId,actor,'account.membership-payment',{accountId,poolId:site.pool,siteId:site.siteId,paymentId:event.paymentId,plan,period,mode:event.mode,until,...more});
   return {outcome:'paid',accountId};
  }
  let payment=event.paymentId?await one(db,PAYMENT+'"paymentId"=$3',...key,event.paymentId):null;
  if(!payment&&event.orderId){const found=await q(db,PAYMENT+'"orderId"=$3 LIMIT 2',...key,event.orderId);if(found.length===1)payment=found[0];}
  // What the payment is after this event, and for an event of a chargeback the time the platform made it.
  const status=event.kind==='restored'?'paid':event.kind,stamp=event.kind!=='refunded'&&event.eventAt!==null&&event.eventAt!==undefined?iso(event.eventAt):null;
  if(!payment){
   // Heard before the payment itself: it is remembered, so the payment adds nothing when it comes, or, of a
   // chargeback that is over, so that an older word of the same chargeback changes nothing when it comes late.
   if(!event.paymentId)return {outcome:'payment_unknown'};
   await x(db,`INSERT INTO rssd_membership_payments ("siteId",provider,mode,"paymentId","orderId",status,"eventAt","createdAt","updatedAt") VALUES ($1,'waffo',$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$7::timestamptz)`,...key,event.paymentId,event.orderId,status,stamp,at);
   return {outcome:event.kind+'_early'};
  }
  const account=payment.accountId?await hold(payment.accountId):null;
  // Read again under the account's row: another event of the same payment may have come between.
  if(account)payment=await one(db,PAYMENT+'"paymentId"=$3',...key,payment.paymentId);
  // Money that was given back stays given back, whatever a chargeback says afterwards.
  if(payment.status==='refunded')return {outcome:'unchanged'};
  // The events of a chargeback may come in any order. One that the platform made before the last one acted on says
  // what is no longer so.
  if(stamp&&payment.eventAt&&event.eventAt<new Date(payment.eventAt).getTime())return {outcome:'stale'};
  if(payment.status===status){
   if(stamp)await x(db,`UPDATE rssd_membership_payments SET "eventAt"=$4::timestamptz WHERE "siteId"=$1 AND provider='waffo' AND mode=$2 AND "paymentId"=$3`,...key,payment.paymentId,stamp);
   return {outcome:'unchanged'};
  }
  await x(db,`UPDATE rssd_membership_payments SET status=$4,"eventAt"=COALESCE($6::timestamptz,"eventAt"),"updatedAt"=$5::timestamptz WHERE "siteId"=$1 AND provider='waffo' AND mode=$2 AND "paymentId"=$3`,...key,payment.paymentId,status,at,stamp);
  if(!account)return {outcome:event.kind};
  const until=await settle(db,site.siteId,payment.accountId,event.mode,at);
  await this.audit(db,site.orgId,actor,'account.membership-'+({refunded:'refund',disputed:'chargeback',restored:'chargeback-over'})[event.kind],
   {accountId:payment.accountId,poolId:site.pool,siteId:site.siteId,paymentId:payment.paymentId,mode:event.mode,until,...(event.detail?{status:event.detail}:{}),...more});
  return {outcome:event.kind,accountId:payment.accountId};
 }

 // The owner has one payment looked up at the platform and put right here, for an account: a webhook that never
 // arrived, or arrived after the platform had stopped sending it. What the platform says is settled through the
 // same code a webhook is. A chargeback cannot be read this way, and a payment that is disputed here stays so.
 async reconcile(ctx,id,input){
  const account=await this.accounts.owned(ctx,id);p.object(input,'payment to look up');
  if(Object.keys(input).some(key=>!['siteId','paymentId','plan'].includes(key)))fail('Unknown field',400,'invalid_request');
  const siteId=await this.accounts.memberSite(ctx,account,input.siteId),paymentId=name(input.paymentId,'paymentId');
  if(input.plan!==undefined&&typeof input.plan!=='string')fail('Invalid plan',400,'invalid_request');
  const row=await this.services.row(ctx,siteId,'account'),credentials=this.credentials(ctx.orgId,siteId,row.config);
  if(!credentials?.storeId)fail('The site has no merchant, store and API key for this environment',409,'membership_purchase_incomplete');
  const now=this.services.now();
  let read;
  try{read=await waffo.readPayment(this.fetch,credentials,{paymentId,storeId:credentials.storeId},{signal:AbortSignal.timeout(this.checkoutMs),now:()=>this.services.now()});}
  catch(error){
   this.log.error('RSSD site payments: a payment could not be looked up:',error instanceof waffo.WaffoError?error.message+(error.status?' (HTTP '+error.status+')':''):reason(error));
   fail('The platform did not answer; try again',502,'membership_platform_failed');
  }
  if(read.status==='other')fail('The platform knows no such payment that was paid for, in this environment',404,'membership_payment_unknown');
  // Where the platform gives the order's own word of whom it was for, that is what counts.
  const meta=read.metadata&&read.metadata.rssd_site!==undefined?read.metadata:null;
  if(meta&&(meta.rssd_site!==siteId||meta.rssd_account!==id))fail('The order of this payment was opened for another account or site',409,'membership_payment_mismatch');
  const done=await this.store.transaction(async db=>{
   const site=await this.held(db,siteId);
   if(!site||site.waffo.mode!==credentials.mode||site.waffo.storeId!==credentials.storeId)fail('The site\'s settings changed meanwhile; try again',409,'membership_purchase_incomplete');
   const known=await one(db,`SELECT "accountId",plan,period FROM rssd_membership_payments WHERE "siteId"=$1 AND provider='waffo' AND mode=$2 AND "paymentId"=$3`,siteId,credentials.mode,paymentId);
   if(known?.accountId&&known.accountId!==id)fail('This payment is on record for another account',409,'membership_payment_other_account');
   const plan=meta?.rssd_plan??known?.plan??input.plan,period=PERIODS.includes(meta?.rssd_period)?meta.rssd_period:known?.period??site.waffo.plans.find(item=>item.id===plan)?.period;
   if(read.status==='paid'&&(typeof plan!=='string'||!period))fail('Say which of the site\'s plans was bought: the platform did not',400,'membership_plan_unknown');
   const result=await this.apply(db,{orgId:site.orgId,siteId,pool:site.pool,plans:site.waffo.plans},{kind:read.status,mode:credentials.mode,paymentId,orderId:read.orderId,currency:read.currency,amount:read.amount,at:read.at,eventAt:null,detail:null,
    metadata:{rssd_site:siteId,rssd_account:id,...(typeof plan==='string'?{rssd_plan:plan}:{}),...(period?{rssd_period:period}:{})}},now,{actor:ctx.userId||'owner',more:{reconciled:true}});
   const after=await one(db,`SELECT status FROM rssd_membership_payments WHERE "siteId"=$1 AND provider='waffo' AND mode=$2 AND "paymentId"=$3`,siteId,credentials.mode,paymentId);
   const period2=await one(db,`SELECT until FROM rssd_account_membership_periods WHERE "siteId"=$1 AND "accountId"=$2 AND source='waffo'`,siteId,id);
   await this.audit(db,ctx.orgId,ctx.userId||'owner','account.membership-reconcile',{accountId:id,poolId:account.poolId,siteId,paymentId,mode:credentials.mode,platform:read.status,order:Boolean(meta),outcome:result.outcome});
   return {id,siteId,paymentId,mode:credentials.mode,platform:read.status,outcome:result.outcome,status:after?.status??null,until:iso(period2?.until)};
  });
  this.accounts.changed(id);
  return done;
 }

 // Going back to an image from before a membership had settings loses them the first time the owner saves a site's
 // account settings there, and the newer image then finds a site with purchases or trials and no settings: nothing
 // is sold, no webhook is taken and no trial is given until they are entered again. This says so, in the log and in
 // the audit trail, once a day for a site. It looks at most once an hour and never throws.
 async lostSettings(){
  const now=this.services.now();
  if(this.lostAt!==undefined&&now-this.lostAt<HOUR)return [];
  this.lostAt=now;
  try{
   const sites=await q(this.db,`SELECT s."siteId",s."orgId" FROM rssd_site_services s WHERE s.service='account' AND s.config->'membership' IS NULL
    AND (EXISTS (SELECT 1 FROM rssd_account_membership_periods m WHERE m."siteId"=s."siteId") OR EXISTS (SELECT 1 FROM rssd_membership_payments m WHERE m."siteId"=s."siteId"))`);
   for(const {siteId,orgId} of sites){
    this.log.error('RSSD site payments: site '+siteId+' has purchases or trials on record and no membership settings. They were lost, most likely by a save under an older image. Enter the membership settings and the payment keys again: until then nothing is sold, no webhook is taken and no trial is given.');
    if(!await one(this.db,`SELECT 1 AS told FROM rssd_audit WHERE "orgId"=$1 AND action='site.membership-settings-missing' AND payload->>'siteId'=$2 AND "createdAt">$3::timestamptz`,orgId,siteId,iso(now-DAY)))
     await this.audit(this.db,orgId,'center','site.membership-settings-missing',{siteId});
   }
   return sites.map(site=>site.siteId);
  }catch(error){this.log.error('RSSD site payments: the membership settings could not be checked:',reason(error));return [];}
 }
 // Asks the platform's prompt scan whether a question may go to a model, for the AI relay (site-ai.cjs); `c` is
 // that service's context. The answer is {action, reasonCode, requestId}, and `action` is allow, review or block as
 // the platform said, 'too_long' for a text of more than SCAN_PIECES scans, or 'unavailable' where no verdict was
 // had in time. A text longer than one scan takes is scanned piece by piece, and the first piece that is not
 // allowed decides. It never throws. Nothing of the text is kept here or written to a log.
 async scan(c,text,{signal}={}){
  const none=reasonCode=>({action:'unavailable',reasonCode,requestId:null});
  let credentials;try{credentials=await this.credentialsOf(c.orgId,c.siteId);}catch{credentials=null;}
  if(!credentials)return none('not_configured');
  const pieces=[];for(let at=0;at<text.length;at+=waffo.SCAN_CHARS)pieces.push(text.slice(at,at+waffo.SCAN_CHARS));
  if(pieces.length>SCAN_PIECES)return {action:'too_long',reasonCode:'too_long',requestId:null};
  const within=AbortSignal.any([AbortSignal.timeout(this.scanMs),...(signal?[signal]:[])]),options={signal:within,now:()=>this.services.now()};
  let verdict=null;
  try{
   for(const piece of pieces){
    if(!piece.trim())continue;
    verdict=await waffo.scanPrompt(this.fetch,credentials,{prompt:piece},options);
    // The platform's own trouble is tried once more, while there is time. A refusal of the request itself is not.
    if(verdict.action==='unavailable'&&verdict.retryable&&!within.aborted){await new Promise(resolve=>setTimeout(resolve,200));if(!within.aborted)verdict=await waffo.scanPrompt(this.fetch,credentials,{prompt:piece},options);}
    if(verdict.action!=='allow')break;
   }
  }catch{return none('failed');}
  return verdict?{action:verdict.action,reasonCode:verdict.reasonCode,requestId:verdict.requestId}:{action:'allow',reasonCode:'nothing_to_scan',requestId:null};
 }
}
module.exports={SitePayments,resettle,MEMBERSHIP,MOST_TRIAL_DAYS,membershipSettings,sealPaymentSecrets,hasPaymentSecrets,later,paidUntil,DAY};
