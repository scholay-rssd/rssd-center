'use strict';
// Compliance records (合规记录) of a site's AI: a copy of each question and its answer, kept 30 days for security
// review, what the model service refused for its content, and one line for each call. They are written only for a
// site whose owner has switched them on, since only that site's notice tells its visitors of them, and only the owner
// reads them. The AI relay (site-ai.cjs) writes them. See "Compliance records" in SITE-SERVICES.md.
const {randomUUID}=require('node:crypto');
const p=require('./protocol.cjs'),{admin}=require('./store.cjs'),{inTurn,LEAST_WITH_COMPLIANCE}=require('./site-records.cjs');

const DAY=86400000,HOUR=3600000;
// How long a review copy is kept. Every notice says 30 days, so it is no setting.
const REVIEW_DAYS=30;
const PAGE=50,EXPORTED=100;
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
// Text as Postgres and its driver take it. A null character or half of a surrogate pair would otherwise make the
// whole row fail, and a caller could keep a question off the record with one.
const storable=text=>text.toWellFormed().replaceAll('\0','\uFFFD');
// Why a row could not be written, for the log: codes alone. The database's own words can quote the row, and with it the question.
const reason=error=>[error?.code,error?.meta?.code].filter(code=>typeof code==='string'||typeof code==='number').join(' ')||error?.name||'unknown';

// The three lists. A caller who is signed in is named by the account's id, any other by the site's hash of them.
const CALL=['ip','port','model','ownKey','source'];
const LISTS={
 refusals:{table:'rssd_ai_refusals',record:'refusal',fields:[...CALL,'stage','code'],words:true},
 reviews:{table:'rssd_ai_reviews',record:'review',fields:['model'],words:true},
 calls:{table:'rssd_ai_calls',record:'call',fields:[...CALL,'outcome','code','inputTokens','outputTokens','ms','scanAction','scanReason','scanRequestId'],words:false},
};
const number=value=>value===null||value===undefined?null:Number(value);
function row(list,item){
 const {id,at,accountId,subject,callerKind,client,email,status,label,...rest}=item;
 return {id:Number(id),at:new Date(at).toISOString(),callerKind,client,
  // `gone`: the account was deleted. Its id is all that is left of it here.
  account:accountId?{id:accountId,email:email??null,label:label??null,status:status??'gone'}:null,caller:accountId?null:String(subject).slice(0,12),
  ...rest,...(list.fields.includes('inputTokens')?{inputTokens:number(rest.inputTokens),outputTokens:number(rest.outputTokens)}:{})};
}
function calendarDay(value,label){
 if(typeof value!=='string'||!/^20\d{2}-\d{2}-\d{2}$/.test(value)||new Date(value+'T00:00:00Z').toJSON()?.slice(0,10)!==value)p.fail(label+' is a day, YYYY-MM-DD',400,'invalid_request');
 return value;
}
// Where a page of a list ends, for the next one to go on from: the time and the number of its last row.
const place=item=>Date.parse(item.at)+'.'+item.id;
function beyond(where,given,label,sign){
 const [,at,id]=/^(\d{1,14})\.(\d{1,15})$/.exec(typeof given==='string'?given:'')||p.fail(label+' is what the page before gave as next',400,'invalid_request');
 where.all.push(`(r.at,r.id)${sign}(${where.value(new Date(Number(at)).toISOString())}::timestamptz,${where.value(Number(id))}::bigint)`);
}
// Writes one row, {column: value} with the site first, unless the site's switch was turned off since the request
// came: an answer can take minutes.
const TYPES={at:'timestamptz',port:'integer',ownKey:'boolean',inputTokens:'bigint',outputTokens:'bigint',ms:'integer'};
function write(db,table,values){
 const names=Object.keys(values);
 return x(db,`INSERT INTO ${table} (${names.map(name=>`"${name}"`).join(',')}) SELECT ${names.map((name,index)=>`$${index+1}::${TYPES[name]??'text'}`).join(',')}
  FROM rssd_site_access WHERE "siteId"=$1 AND compliance`,...Object.values(values));
}

class SiteCompliance{
 constructor(store,services){this.store=store;this.db=store.db;this.services=services;this.sweptAt=0;}
 audit(ctx,action,payload,db=this.db){return x(db,'INSERT INTO rssd_audit ("orgId",id,actor,action,payload) VALUES ($1,$2,$3,$4,$5::jsonb)',ctx.orgId,randomUUID(),ctx.userId||'owner',action,JSON.stringify(payload));}

 // The owner's switch for one site. It is turned on after the notice that describes the records is public, and only
 // while the organization has a period for them that is long enough.
 async save(ctx,siteId,input){
  admin(ctx);p.object(input,'compliance records');
  if(Object.keys(input).some(key=>key!=='enabled')||typeof input.enabled!=='boolean')p.fail('enabled must be true or false',400,'invalid_request');
  await this.site(ctx,siteId);
  await this.store.transaction(async db=>{
   await inTurn(db,ctx.orgId);
   if(input.enabled&&!await one(db,'SELECT 1 AS yes FROM rssd_site_record_periods WHERE "orgId"=$1 AND days>=$2',ctx.orgId,LEAST_WITH_COMPLIANCE))
    p.fail(`Set how long records are kept to ${LEAST_WITH_COMPLIANCE} days or more first`,409,'compliance_period_required');
   if(await x(db,'UPDATE rssd_site_access SET compliance=$3,"updatedAt"=CURRENT_TIMESTAMP WHERE "siteId"=$1 AND "orgId"=$2 AND compliance<>$3',siteId,ctx.orgId,input.enabled))
    await this.audit(ctx,'compliance.switch',{siteId,enabled:input.enabled},db);
  });
  return {siteId,compliance:input.enabled};
 }
 async site(ctx,siteId){
  admin(ctx);
  return await one(this.db,'SELECT "siteId",timezone,compliance FROM rssd_site_access WHERE "siteId"=$1 AND "orgId"=$2',String(siteId),ctx.orgId)||p.fail('Site not found',404,'not_found');
 }

 // --- what the relay writes -------------------------------------------

 // One call of a model, once it is over: its line, and where the service refused it for its content the refusal with
 // the words. `c` and `who` are the relay's own (site-ai.cjs). It never throws: an answer that was given is not taken
 // back because it could not be written down.
 async note(c,who,{at,model,ownKey,source,outcome,code=null,usage=null,refusal=null,question='',answer='',scan=null}){
  const accountId=who.account?.id??null,call={siteId:c.siteId,at:new Date(at).toISOString(),accountId,subject:accountId?null:c.hash('usage:'+who.subject),callerKind:who.kind,client:who.account?.clientId??null,
   ip:c.clientIp,port:c.clientPort,model:storable(model),ownKey,source},words=text=>ownKey?'':storable(text);
  const add=async(what,table,more)=>{try{await write(this.db,table,{...call,...more});}catch(error){console.error(`RSSD site AI ${what} was not recorded:`,reason(error));}};
  if(refusal)await add('refusal','rssd_ai_refusals',{stage:refusal.stage,code:storable(refusal.code),question:words(question),answer:words(answer)});
  await add('call','rssd_ai_calls',{outcome,code,inputTokens:usage?.input??null,outputTokens:usage?.output??null,ms:Math.max(0,Math.round(this.services.now()-at)),
   // What the prompt scan said, where the site has one: the verdict, its reason and the scan's number at the platform.
   ...(scan?{scanAction:storable(String(scan.action)).slice(0,40),scanReason:storable(String(scan.reasonCode??'')).slice(0,80)||null,scanRequestId:scan.requestId?storable(String(scan.requestId)).slice(0,80):null}:{})});
 }
 // The copy for security review. For a caller who is signed in, `db` is a transaction that holds the account's row.
 async review(db,c,who,{at,model,question,answer}){
  await write(db,'rssd_ai_reviews',{siteId:c.siteId,at:new Date(at).toISOString(),subject:c.hash('usage:'+who.subject),accountId:who.account?.id??null,callerKind:who.kind,client:who.account?.clientId??null,model,question,answer});
 }
 // Deletes the review copies whose 30 days are over, whether or not the site still keeps any. The backend's timer
 // calls here each minute, and it looks at most once an hour. Refusals and calls go with the other records (site-records.cjs).
 async sweep(){
  const now=this.services.now();if(this.sweptAt&&now-this.sweptAt<HOUR)return;this.sweptAt=now;
  await x(this.db,'DELETE FROM rssd_ai_reviews WHERE at<$1::timestamptz',this.until());
 }
 // Review copies older than this are past their time.
 until(){return new Date(this.services.now()-REVIEW_DAYS*DAY).toISOString();}

 // --- what the owner reads --------------------------------------------

 // Which rows are asked for: those of one account, by its id or its address, and those of some of the site's days.
 async where(ctx,siteId,{account,from,to}={}){
  const {timezone}=await this.site(ctx,siteId),values=[siteId,ctx.orgId],all=['r."siteId"=$1'],value=item=>'$'+values.push(item);
  if(account!==undefined&&account!==''){
   // One address can stand for an account in each of the organization's pools.
   const name=p.text(account,'account',254).trim(),ids=name.includes('@')?(await q(this.db,'SELECT id FROM rssd_accounts WHERE "orgId"=$1 AND email=$2',ctx.orgId,name.toLowerCase())).map(found=>found.id):[name];
   all.push(`r."accountId"=ANY(${value(ids)}::text[])`);
  }
  if(from!==undefined&&from!=='')all.push(`r.at>=${value(new Date(this.services.dayStarts(timezone,calendarDay(from,'from'))).toISOString())}::timestamptz`);
  if(to!==undefined&&to!=='')all.push(`r.at<${value(new Date(this.services.dayStarts(timezone,new Date(Date.parse(calendarDay(to,'to')+'T00:00:00Z')+DAY).toISOString().slice(0,10))).toISOString())}::timestamptz`);
  return {all,values,value};
 }
 async rows(list,{all,values,value},{words=false,oldest=false,limit}){
  // A copy whose time is up is not given, even before the timer gets to it.
  if(list===LISTS.reviews)all.push(`r.at>=${value(this.until())}::timestamptz`);
  const order=oldest?'ASC':'DESC',columns=[...list.fields.map(name=>`r."${name}"`),...(list.words?words?['r.question','r.answer']:['length(r.question) AS "questionChars"','length(r.answer) AS "answerChars"']:[])];
  return (await q(this.db,`SELECT r.id,r.at,r."accountId",r.subject,r."callerKind",r.client,a.email,a.status,
   (SELECT i.label FROM rssd_account_identities i WHERE i."accountId"=a.id ORDER BY i.platform LIMIT 1) AS label,${columns.join(',')}
   FROM ${list.table} r LEFT JOIN rssd_accounts a ON a.id=r."accountId" AND a."orgId"=$2 WHERE ${all.join(' AND ')} ORDER BY r.at ${order},r.id ${order} LIMIT ${value(limit)}::bigint`,...values)).map(item=>row(list,item));
 }
 // A page of one list, the newest first and without a word of any question or answer: those are read one at a time.
 async list(ctx,siteId,name,{before,limit=PAGE,...query}={}){
  admin(ctx);const list=LISTS[name],size=p.integer(Number(limit),'limit',1,200),where=await this.where(ctx,siteId,query);
  if(before!==undefined)beyond(where,before,'before','<');
  const items=await this.rows(list,where,{limit:size+1}),more=items.length>size;
  return {siteId,items:items.slice(0,size),next:more?place(items[size-1]):null,...(name==='reviews'?{keptDays:REVIEW_DAYS}:{})};
 }
 // One refusal or one review copy with its words. Who read which is on record before the words are given.
 async open(ctx,siteId,name,id){
  admin(ctx);const list=LISTS[name],where=await this.where(ctx,siteId);
  where.all.push(`r.id=${where.value(p.integer(Number(id),'id',1,Number.MAX_SAFE_INTEGER))}::bigint`);
  const [item]=await this.rows(list,where,{words:true,limit:1});
  if(!item)p.fail('Record not found',404,'not_found');
  await this.audit(ctx,'compliance.read',{siteId,record:list.record,id:item.id,accountId:item.account?.id??null});
  return {siteId,item};
 }
 // Refusals with their words, for the owner to hand over: one by its id, or those of some days, the oldest first and
 // a hundred at a time. `next` is the `after` of the following call, or null at the end. Each call is on record, with
 // the number of every refusal it gave.
 async export(ctx,siteId,input){
  admin(ctx);p.object(input,'export');
  if(Object.keys(input).some(key=>!['id','from','to','account','after'].includes(key)))p.fail('Unknown export field',400,'invalid_request');
  const {id,after,...query}=input,where=await this.where(ctx,siteId,query);
  if(id===undefined&&(!query.from||!query.to))p.fail('Name one record, or the first and the last day',400,'invalid_request');
  if(id!==undefined)where.all.push(`r.id=${where.value(p.integer(id,'id',1,Number.MAX_SAFE_INTEGER))}::bigint`);
  if(after!==undefined)beyond(where,after,'after','>');
  const found=await this.rows(LISTS.refusals,where,{words:true,oldest:true,limit:EXPORTED+1}),items=found.slice(0,EXPORTED);
  if(id!==undefined&&!items.length)p.fail('Record not found',404,'not_found');
  if(items.length)await this.audit(ctx,'compliance.export',{siteId,record:'refusal',count:items.length,ids:items.map(item=>item.id)});
  return {siteId,items,next:found.length>EXPORTED?place(items.at(-1)):null};
 }
}
module.exports={SiteCompliance,REVIEW_DAYS,storable,reason};
