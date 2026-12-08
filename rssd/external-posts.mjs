// External posts: what happened to a work outside RSSD, on platforms RSSD does not publish to (a WeChat official
// account, Xiaohongshu, Douyin…). Two things are kept, both at the Center (see docs/external-posts.md):
//
// - A shared list of tags, written by people: "文章已发", "贴图待发", whatever needs tracking. A tag's text means
//   what it says and nothing more; the system never reads "已发" or "待发" into it. A tag may sit in a group and may
//   name a platform, which only gives it an icon. Tags are made once and then picked from the list.
// - Append-only records per language edition: the plug-in's own `copied` and `exported` (a formatted article was
//   copied, cards were exported), and `tagged` / `untagged` when a person puts a tag on a work or takes it off.
//
// No import and no Node or browser API beyond URL, so the Center keeps a byte copy of this file and the plug-in and
// the website import it directly. EXTERNAL_POST_LOCALES and OUTPUT_DESTINATIONS mirror contracts/output-package.mjs;
// tests/external-posts.test.mjs keeps them equal. Who made a record or a tag is never sent: the Center takes it from
// the device key.

/** The capability a space lists when its Center keeps external posts and tags as this file describes. */
export const EXTERNAL_POSTS_CAPABILITY='external-posts-v2';
/** OUTPUT_LOCALES in contracts/output-package.mjs. */
export const EXTERNAL_POST_LOCALES=Object.freeze(['zh-CN','en']);
/** Where an output goes: the keys of OUTPUT_DESTINATIONS in contracts/output-package.mjs. Used by copied and exported. */
export const OUTPUT_DESTINATIONS=Object.freeze(['wechat-official-account','xiaohongshu']);
export const EXTERNAL_POST_KINDS=Object.freeze(['copied','exported','tagged','untagged']);
/**
 * Platforms a tag may name, for its icon and for filtering. `icon` is a Lucide name (what Obsidian's setIcon takes).
 * A new platform is a line here; tags themselves are not limited by this list.
 */
export const POST_PLATFORMS=Object.freeze({
 'wechat-official-account':Object.freeze({label:'公众号',icon:'message-circle'}),
 'wechat-channels':Object.freeze({label:'视频号',icon:'circle-play'}),
 xiaohongshu:Object.freeze({label:'小红书',icon:'book-heart'}),
 douyin:Object.freeze({label:'抖音',icon:'music-2'}),
 kuaishou:Object.freeze({label:'快手',icon:'clapperboard'}),
 zhihu:Object.freeze({label:'知乎',icon:'circle-help'}),
 bilibili:Object.freeze({label:'B站',icon:'tv'}),
 weibo:Object.freeze({label:'微博',icon:'at-sign'}),
 other:Object.freeze({label:'其他',icon:'tag'}),
});
export const POST_LIMITS=Object.freeze({id:128,requestKey:128,url:2000,tagText:20,tagGroup:20,style:80,engineVersion:40});

/**
 * Tags every organization starts with. The Center adds any that are missing, under these fixed IDs, the first time
 * an organization reads its list; a seed tag the owner retired stays retired.
 */
const seed=(group,platform,texts,key)=>texts.map((text,i)=>Object.freeze({id:'seed-'+key+'-'+(i+1),text,group,platform}));
export const DEFAULT_POST_TAGS=Object.freeze([
 ...seed('公众号','wechat-official-account',['文章已发','文章待发','贴图已发','贴图待发'],'wechat'),
 ...seed('小红书','xiaohongshu',['笔记已发','笔记待发','视频已发','视频待发'],'xiaohongshu'),
 ...seed('视频号','wechat-channels',['视频已发','视频待发'],'channels'),
 ...seed('抖音','douyin',['视频已发','视频待发'],'douyin'),
]);

const text=value=>typeof value==='string'?value.trim():'';
const IDENTITY=/^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const HASH=/^[0-9a-f]{64}$/;
const problem=(code,message)=>({code,message});
const chars=value=>[...value].length;
const identity=(value,max=POST_LIMITS.id)=>{const v=text(value);return !!v&&v.length<=max&&IDENTITY.test(v);};
const present=value=>value!==undefined&&value!==null&&value!=='';

function httpsUrl(value){
 if(value.length>POST_LIMITS.url||/\s/.test(value))return false;
 try{const url=new URL(value);return url.protocol==='https:'&&!!url.hostname&&!url.username&&!url.password;}catch{return false;}
}
/** Folds runs of spaces, so "文章  已发" and "文章 已发" are one tag. */
const tagWords=value=>text(value).replace(/\s+/g,' ');

/** What is wrong with a new tag ({text, group?, platform?, requestKey}), as [{code, message}]. */
export function postTagProblems(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return [problem('not_a_tag','A tag must be an object')];
 const out=[],words=tagWords(value.text),group=tagWords(value.group);
 if(typeof value.text!=='string'||!words||chars(words)>POST_LIMITS.tagText)out.push(problem('invalid_text','A tag needs text of at most '+POST_LIMITS.tagText+' characters'));
 if(present(value.group)&&(typeof value.group!=='string'||!group||chars(group)>POST_LIMITS.tagGroup))out.push(problem('invalid_group','A group name has at most '+POST_LIMITS.tagGroup+' characters'));
 if(present(value.platform)&&!Object.hasOwn(POST_PLATFORMS,value.platform))out.push(problem('invalid_platform','Unknown platform'));
 if(!identity(value.requestKey,POST_LIMITS.requestKey))out.push(problem('invalid_requestKey','Invalid requestKey'));
 return out;
}
/** A new tag, trimmed: {text, group, platform, requestKey}, group and platform '' when absent. Throws on problems. */
export function postTagRequest(value){
 const problems=postTagProblems(value);
 if(problems.length)throw Object.assign(Error(problems[0].message),{code:problems[0].code,problems});
 return {text:tagWords(value.text),group:tagWords(value.group),platform:present(value.platform)?value.platform:'',requestKey:text(value.requestKey)};
}
/** A tag as the Center lists it, or null when it is not one. `retiredAt` is '' for a tag in use. */
export function postTag(row){
 if(!row||typeof row!=='object'||!identity(row.id))return null;
 const words=tagWords(row.text);if(!words)return null;
 const platform=Object.hasOwn(POST_PLATFORMS,row.platform)?row.platform:'';
 return {id:text(row.id),text:words,group:tagWords(row.group),platform,retiredAt:text(row.retiredAt)};
}
/** The key two tags of one list may not share while both are in use. */
export const postTagKey=tag=>tagWords(tag?.group)+'\u0000'+tagWords(tag?.text);
/**
 * A list of tags for showing: in-use tags first, by group (no group last) then text in list order; `all` keeps
 * retired ones at the end. Returns [{group, tags}].
 */
export function postTagGroups(rows,{all=false}={}){
 const tags=(Array.isArray(rows)?rows:[]).map(postTag).filter(tag=>tag&&(all||!tag.retiredAt));
 const groups=new Map();
 for(const tag of tags){const key=tag.retiredAt&&all?'\u0001':tag.group;if(!groups.has(key))groups.set(key,[]);groups.get(key).push(tag);}
 return [...groups].sort(([a],[b])=>(a==='\u0001')-(b==='\u0001')||(a==='')-(b==='')||0).map(([group,list])=>({group:group==='\u0001'?'':group,retired:group==='\u0001',tags:list}));
}

/**
 * What is wrong with a record a device sends, as [{code, message}]; empty when it can be stored. Fields that do not
 * belong to the kind are refused rather than dropped, so a device that means something else learns of it.
 */
export function externalPostProblems(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return [problem('not_a_record','An external post must be an object')];
 const out=[],kind=text(value.kind);
 for(const [field,max] of [['workspaceId'],['workId'],['requestKey',POST_LIMITS.requestKey]])if(!identity(value[field],max))out.push(problem('invalid_'+field,'Invalid '+field));
 if(!EXTERNAL_POST_LOCALES.includes(value.locale))out.push(problem('invalid_locale','Invalid locale'));
 if(!Number.isSafeInteger(value.revision)||value.revision<1)out.push(problem('invalid_revision','The revision must be a positive integer'));
 if(!EXTERNAL_POST_KINDS.includes(kind)){out.push(problem('invalid_kind','Unknown kind'));return out;}
 const refuse=fields=>{for(const field of fields)if(present(value[field]))out.push(problem('unexpected_'+field,field+' does not belong to a '+kind+' record'));};
 const bounded=(field,max)=>{if(present(value[field])&&(typeof value[field]!=='string'||!text(value[field])||text(value[field]).length>max))out.push(problem('invalid_'+field,'Invalid '+field));};
 if(kind==='copied'||kind==='exported'){
  if(!OUTPUT_DESTINATIONS.includes(value.destination))out.push(problem('invalid_destination','Unknown destination'));
  if(!HASH.test(String(value.manifestHash??'')))out.push(problem('invalid_manifestHash','The manifest hash must be 64 lowercase hex digits'));
  bounded('style',POST_LIMITS.style);bounded('engineVersion',POST_LIMITS.engineVersion);
  refuse(['tagId','url']);
 }else{
  if(!identity(value.tagId))out.push(problem('invalid_tagId','Name the tag'));
  if(kind==='tagged'&&present(value.url)&&(typeof value.url!=='string'||!httpsUrl(value.url.trim())))out.push(problem('invalid_url','The post link must be an https address'));
  refuse(['destination','manifestHash','style','engineVersion',...(kind==='untagged'?['url']:[])]);
 }
 return out;
}

/** A record a device sends, trimmed and with only its kind's fields. Throws an Error with `code` and `problems`. */
export function externalPostRequest(value){
 const problems=externalPostProblems(value);
 if(problems.length)throw Object.assign(Error(problems[0].message),{code:problems[0].code,problems});
 const kind=text(value.kind),out={workspaceId:text(value.workspaceId),workId:text(value.workId),locale:value.locale,revision:value.revision,kind,requestKey:text(value.requestKey)};
 const copy=field=>{const v=text(value[field]);if(v)out[field]=v;};
 if(kind==='copied'||kind==='exported'){out.destination=value.destination;out.manifestHash=value.manifestHash;copy('style');copy('engineVersion');}
 else{out.tagId=text(value.tagId);if(kind==='tagged')copy('url');}
 return out;
}

/**
 * A record as the Center returns it: the request plus `id`, `actor` (device:<workerId> or user:<userId>),
 * `actorName` (the device key's name) and `createdAt`. Null when the row is not a valid record, so a reader skips
 * what it does not understand instead of failing.
 */
export function externalPostRecord(row){
 if(!row||typeof row!=='object'||externalPostProblems(row).length)return null;
 const id=text(row.id),createdAt=text(row.createdAt);
 if(!identity(id)||!createdAt||Number.isNaN(Date.parse(createdAt)))return null;
 return {...externalPostRequest(row),id,actor:text(row.actor),actorName:text(row.actorName),createdAt};
}

const newestFirst=(a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)||(a.id<b.id?1:a.id>b.id?-1:0);

/**
 * The tags each language edition carries now, from records in any order:
 * {"<workId>|<locale>": {"<tagId>": {id, revision, at, actor, actorName, url?}}}. For each tag the newest of its
 * tagged and untagged records decides; records of the same moment are ordered by ID, so every reader agrees.
 */
export function currentPostTags(rows){
 const records=(Array.isArray(rows)?rows:[]).map(externalPostRecord).filter(record=>record&&(record.kind==='tagged'||record.kind==='untagged')).sort(newestFirst);
 const out={},seen=new Set();
 for(const record of records){
  const edition=record.workId+'|'+record.locale,key=edition+'|'+record.tagId;
  if(seen.has(key))continue;seen.add(key);
  if(record.kind==='untagged')continue;
  const entry={id:record.id,revision:record.revision,at:record.createdAt,actor:record.actor,actorName:record.actorName};
  if(record.url)entry.url=record.url;
  (out[edition]??={})[record.tagId]=entry;
 }
 return out;
}

/** The tags of one work and language from currentPostTags, or {} when it carries none. */
export const postTagsOf=(state,{workId,locale='zh-CN'}={})=>state?.[workId+'|'+locale]||{};

/** Whether a tag was put on an older version than the work's current one. */
export const taggedBehind=(entry,revision)=>!!entry&&Number.isSafeInteger(revision)&&entry.revision<revision;
