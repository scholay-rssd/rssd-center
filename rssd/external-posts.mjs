// External posts: a work taken out of RSSD and posted by a person on a platform RSSD does not publish to, such as
// a WeChat official account or Xiaohongshu. The Center keeps one append-only record per event; the Obsidian
// plug-in writes them and both the plug-in and the Center's own pages read them back. See docs/external-posts.md.
//
// No import and no Node or browser API beyond URL, so the Center can keep a copy of this file beside its own
// code (as it does for work-types.mjs) and the plug-in and the website can import it directly. The destination
// and locale lists mirror contracts/output-package.mjs; tests/external-posts.test.mjs keeps them equal.
//
// `copied` and `exported` say a person took the work out (copied the formatted article, exported the cards); they
// do not prove it was posted. `marked` is a person saying it was posted. `withdrawn` takes back one earlier record.
// Records are never changed or deleted. Who made a record is never sent: the Center takes it from the device key.

/** The capability a space lists when its Center keeps external posts. */
export const EXTERNAL_POSTS_CAPABILITY='external-posts-v1';
/** The keys of OUTPUT_DESTINATIONS in contracts/output-package.mjs. */
export const EXTERNAL_POST_DESTINATIONS=Object.freeze(['wechat-official-account','xiaohongshu']);
/** OUTPUT_LOCALES in contracts/output-package.mjs. */
export const EXTERNAL_POST_LOCALES=Object.freeze(['zh-CN','en']);
export const EXTERNAL_POST_KINDS=Object.freeze(['copied','exported','marked','withdrawn']);
/** Kinds that come from an output and so carry its manifest. */
const FROM_OUTPUT=new Set(['copied','exported']);
export const EXTERNAL_POST_LIMITS=Object.freeze({id:128,requestKey:128,url:2000,account:80,style:80,engineVersion:40});

const text=value=>typeof value==='string'?value.trim():'';
const IDENTITY=/^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const HASH=/^[0-9a-f]{64}$/;
const problem=(code,message)=>({code,message});

function httpsUrl(value){
 if(value.length>EXTERNAL_POST_LIMITS.url||/\s/.test(value))return false;
 try{const url=new URL(value);return url.protocol==='https:'&&!!url.hostname&&!url.username&&!url.password;}catch{return false;}
}

/**
 * What is wrong with a record a device sends, as [{code, message}]; empty when it can be stored. Fields that do not
 * belong to the kind are refused rather than dropped, so a device that means something else learns of it.
 */
export function externalPostProblems(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return [problem('not_a_record','An external post must be an object')];
 const out=[],kind=text(value.kind);
 const identity=(field,max=EXTERNAL_POST_LIMITS.id)=>{const v=text(value[field]);if(!v||v.length>max||!IDENTITY.test(v))out.push(problem('invalid_'+field,'Invalid '+field));};
 identity('workspaceId');identity('workId');identity('requestKey',EXTERNAL_POST_LIMITS.requestKey);
 if(!EXTERNAL_POST_LOCALES.includes(value.locale))out.push(problem('invalid_locale','Invalid locale'));
 if(!Number.isSafeInteger(value.revision)||value.revision<1)out.push(problem('invalid_revision','The revision must be a positive integer'));
 if(!EXTERNAL_POST_DESTINATIONS.includes(value.destination))out.push(problem('invalid_destination','Unknown destination'));
 if(!EXTERNAL_POST_KINDS.includes(kind)){out.push(problem('invalid_kind','Unknown kind'));return out;}
 const present=field=>value[field]!==undefined&&value[field]!==null&&value[field]!=='';
 const refuse=fields=>{for(const field of fields)if(present(field))out.push(problem('unexpected_'+field,field+' does not belong to a '+kind+' record'));};
 const bounded=(field,max)=>{if(present(field)&&(typeof value[field]!=='string'||!text(value[field])||text(value[field]).length>max))out.push(problem('invalid_'+field,'Invalid '+field));};
 if(FROM_OUTPUT.has(kind)){
  if(!HASH.test(String(value.manifestHash??'')))out.push(problem('invalid_manifestHash','The manifest hash must be 64 lowercase hex digits'));
  bounded('style',EXTERNAL_POST_LIMITS.style);bounded('engineVersion',EXTERNAL_POST_LIMITS.engineVersion);
  refuse(['url','withdraws']);
 }else refuse(['manifestHash','style','engineVersion']);
 if(kind==='marked'){
  if(present('url')&&(typeof value.url!=='string'||!httpsUrl(value.url.trim())))out.push(problem('invalid_url','The post link must be an https address'));
  refuse(['withdraws']);
 }
 if(kind==='withdrawn'){
  const target=text(value.withdraws);
  if(!target||target.length>EXTERNAL_POST_LIMITS.id||!IDENTITY.test(target))out.push(problem('invalid_withdraws','A withdrawn record names the record it takes back'));
  refuse(['url','account']);
 }else bounded('account',EXTERNAL_POST_LIMITS.account);
 return out;
}

/**
 * A record a device sends, trimmed and with only the fields its kind has. Throws an Error with `code` and
 * `problems` when externalPostProblems finds any.
 */
export function externalPostRequest(value){
 const problems=externalPostProblems(value);
 if(problems.length)throw Object.assign(Error(problems[0].message),{code:problems[0].code,problems});
 const kind=value.kind.trim(),out={workspaceId:text(value.workspaceId),workId:text(value.workId),locale:value.locale,revision:value.revision,
  destination:value.destination,kind,requestKey:text(value.requestKey)};
 const copy=field=>{const v=text(value[field]);if(v)out[field]=v;};
 if(FROM_OUTPUT.has(kind)){out.manifestHash=value.manifestHash;copy('style');copy('engineVersion');}
 if(kind==='marked')copy('url');
 if(kind!=='withdrawn')copy('account');
 if(kind==='withdrawn')out.withdraws=text(value.withdraws);
 return out;
}

/**
 * A record as the Center returns it: the request plus `id`, `actor` (the device key's worker ID, or the owner's
 * user ID), `actorName` (the device key's name) and `createdAt`. Null when the row is not a valid record, so a
 * reader skips what it does not understand instead of failing.
 */
export function externalPostRecord(row){
 if(!row||typeof row!=='object'||externalPostProblems(row).length)return null;
 const id=text(row.id),createdAt=text(row.createdAt);
 if(!id||!IDENTITY.test(id)||!createdAt||Number.isNaN(Date.parse(createdAt)))return null;
 return {...externalPostRequest(row),id,actor:text(row.actor),actorName:text(row.actorName),createdAt};
}

const newestFirst=(a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)||(a.id<b.id?1:a.id>b.id?-1:0);
const entryOf=record=>{
 const entry={id:record.id,kind:record.kind,revision:record.revision,at:record.createdAt,actor:record.actor,actorName:record.actorName};
 if(record.url)entry.url=record.url;if(record.account)entry.account=record.account;
 return entry;
};

/**
 * Where each work has gone, from records in any order: {"<workId>|<locale>": {"<destination>": {posted, used}}}.
 * `posted` is the newest `marked` record still standing and `used` the newest `copied` or `exported` one; either is
 * null when there is none. A withdrawn record is left out, and so is a `withdrawn` that names no record of its own
 * work, language and destination.
 */
export function latestExternalPosts(rows){
 const records=(Array.isArray(rows)?rows:[]).map(externalPostRecord).filter(Boolean).sort(newestFirst);
 const place=r=>r.workId+'|'+r.locale+'|'+r.destination,byId=new Map(records.map(r=>[r.id,r]));
 const gone=new Set(records.filter(r=>r.kind==='withdrawn'&&byId.has(r.withdraws)&&place(byId.get(r.withdraws))===place(r)).map(r=>r.withdraws));
 const out={};
 for(const record of records){
  if(record.kind==='withdrawn'||gone.has(record.id))continue;
  const slot=((out[record.workId+'|'+record.locale]??={})[record.destination]??={posted:null,used:null});
  const key=record.kind==='marked'?'posted':'used';
  if(!slot[key])slot[key]=entryOf(record);
 }
 return out;
}

/** The destinations of one work and language from latestExternalPosts, or {} when it has gone nowhere. */
export const externalPostsOf=(state,{workId,locale='zh-CN'}={})=>state?.[workId+'|'+locale]||{};

/** Whether what was posted is an older version than the work's current one. */
export const postedBehind=(entry,revision)=>!!entry&&Number.isSafeInteger(revision)&&entry.revision<revision;
