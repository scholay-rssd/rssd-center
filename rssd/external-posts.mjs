// External posts: what happened to a work outside RSSD, on platforms RSSD does not publish to (a WeChat official
// account, Xiaohongshu, Douyin…). Two things are kept, both at the Center (see docs/external-posts.md):
//
// - A shared list of tags, written by people: "文章已发", "贴图待发", whatever needs tracking. A tag's text means
//   what it says and nothing more; the system never reads "已发" or "待发" into it. A tag may sit in a group and may
//   name a platform. How a tag looks is three things a person chooses: its text, an icon and a colour. The icon and
//   the colour can be changed later; the text cannot, since it is what the tag means. Tags are made once and then
//   picked from the list.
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
 * Platforms a tag may name, for filtering and for the icon of a tag that has none of its own. `brand` is that icon,
 * an id of POST_TAG_ICONS; `icon` is a Lucide name (what Obsidian's setIcon takes), for where brand marks are not
 * drawn. A new platform is a line here; tags themselves are not limited by this list.
 */
export const POST_PLATFORMS=Object.freeze({
 'wechat-official-account':Object.freeze({label:'公众号',icon:'message-circle',brand:'brand-wechat'}),
 'wechat-channels':Object.freeze({label:'视频号',icon:'circle-play',brand:'brand-wechat'}),
 xiaohongshu:Object.freeze({label:'小红书',icon:'book-heart',brand:'brand-xiaohongshu'}),
 douyin:Object.freeze({label:'抖音',icon:'music-2',brand:'brand-douyin'}),
 kuaishou:Object.freeze({label:'快手',icon:'clapperboard',brand:'brand-kuaishou'}),
 zhihu:Object.freeze({label:'知乎',icon:'circle-help',brand:'brand-zhihu'}),
 bilibili:Object.freeze({label:'B站',icon:'tv',brand:'brand-bilibili'}),
 weibo:Object.freeze({label:'微博',icon:'at-sign',brand:'brand-weibo'}),
 other:Object.freeze({label:'其他',icon:'tag'}),
});
/**
 * The icons a tag may carry, in the order a picker offers them: the social platforms first (Chinese ones, then
 * international ones), then general symbols. A `brand` icon's id starts with "brand-" and is drawn from
 * contracts/post-tag-icons.mjs; any other id is a Lucide name. `label` is what the picker's tooltip says.
 */
const icons=(brand,rows)=>rows.map(([id,label])=>Object.freeze({id:brand?'brand-'+id:id,label,brand}));
export const POST_TAG_ICONS=Object.freeze([
 ...icons(true,[['wechat','微信'],['douyin','抖音'],['xiaohongshu','小红书'],['weibo','微博'],['bilibili','B站'],['zhihu','知乎'],['kuaishou','快手'],['douban','豆瓣'],['qq','QQ'],['qzone','QQ空间'],['baidu','百度'],['netease-music','网易云音乐'],['tiktok','TikTok'],['youtube','YouTube'],['instagram','Instagram'],['x','X'],['facebook','Facebook'],['threads','Threads'],['reddit','Reddit'],['telegram','Telegram'],['whatsapp','WhatsApp'],['discord','Discord'],['pinterest','Pinterest'],['medium','Medium'],['substack','Substack'],['github','GitHub'],['spotify','Spotify'],['twitch','Twitch'],['snapchat','Snapchat'],['line','LINE'],['mastodon','Mastodon'],['bluesky','Bluesky']]),
 ...icons(false,[['tag','标记'],['send','发出'],['check','完成'],['check-check','已确认'],['clock','等待'],['hourglass','进行中'],['calendar','日程'],['calendar-check','已排期'],['pencil','写作'],['file-text','文章'],['image','图片'],['images','图集'],['video','视频'],['film','影片'],['scissors','剪辑'],['mic','录音'],['music','音乐'],['megaphone','推广'],['bell','提醒'],['star','重点'],['heart','喜欢'],['flame','热门'],['thumbs-up','好评'],['eye','浏览'],['bookmark','收藏'],['flag','旗标'],['pin','置顶'],['link','链接'],['globe','网站'],['mail','邮件'],['message-circle','评论'],['share-2','分享'],['upload','上传'],['download','下载'],['rocket','上线'],['zap','加急'],['target','目标'],['trophy','成绩'],['gift','活动'],['shopping-cart','带货'],['dollar-sign','付费'],['trending-up','增长'],['users','合作'],['user','个人'],['lock','限制'],['archive','归档'],['trash-2','废弃'],['refresh-cw','重做'],['circle-alert','注意'],['circle-help','待定'],['ban','禁止'],['lightbulb','选题'],['book-open','阅读'],['newspaper','资讯'],['podcast','播客'],['radio','直播'],['tv','电视'],['smartphone','手机'],['camera','拍摄'],['palette','设计'],['sparkles','精选']]),
]);
/** The colours a tag may carry: `label` for the picker, `hex` for drawing. A tag with no colour is drawn plainly. */
export const POST_TAG_COLORS=Object.freeze({
 red:Object.freeze({label:'红',hex:'#e5484d'}),
 orange:Object.freeze({label:'橙',hex:'#f76b15'}),
 amber:Object.freeze({label:'黄',hex:'#d99a00'}),
 green:Object.freeze({label:'绿',hex:'#30a46c'}),
 teal:Object.freeze({label:'青',hex:'#12a594'}),
 blue:Object.freeze({label:'蓝',hex:'#3e63dd'}),
 purple:Object.freeze({label:'紫',hex:'#8e4ec6'}),
 pink:Object.freeze({label:'粉',hex:'#d6409f'}),
 gray:Object.freeze({label:'灰',hex:'#8b8d98'}),
});
/** The capability a space lists when its Center keeps a tag's icon and colour and lets them be changed. */
export const POST_TAG_STYLE_CAPABILITY='external-post-tag-style-v1';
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
const ICON_IDS=new Set(POST_TAG_ICONS.map(icon=>icon.id));
const knownIcon=value=>typeof value==='string'&&ICON_IDS.has(value),knownColor=value=>typeof value==='string'&&Object.hasOwn(POST_TAG_COLORS,value);

function httpsUrl(value){
 if(value.length>POST_LIMITS.url||/\s/.test(value))return false;
 try{const url=new URL(value);return url.protocol==='https:'&&!!url.hostname&&!url.username&&!url.password;}catch{return false;}
}
/** Folds runs of spaces, so "文章  已发" and "文章 已发" are one tag. */
const tagWords=value=>text(value).replace(/\s+/g,' ');

/** What is wrong with a new tag ({text, group?, platform?, icon?, color?, requestKey}), as [{code, message}]. */
export function postTagProblems(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return [problem('not_a_tag','A tag must be an object')];
 const out=[],words=tagWords(value.text),group=tagWords(value.group);
 if(typeof value.text!=='string'||!words||chars(words)>POST_LIMITS.tagText)out.push(problem('invalid_text','A tag needs text of at most '+POST_LIMITS.tagText+' characters'));
 if(present(value.group)&&(typeof value.group!=='string'||!group||chars(group)>POST_LIMITS.tagGroup))out.push(problem('invalid_group','A group name has at most '+POST_LIMITS.tagGroup+' characters'));
 if(present(value.platform)&&!Object.hasOwn(POST_PLATFORMS,value.platform))out.push(problem('invalid_platform','Unknown platform'));
 if(present(value.icon)&&!knownIcon(value.icon))out.push(problem('invalid_icon','Unknown icon'));
 if(present(value.color)&&!knownColor(value.color))out.push(problem('invalid_color','Unknown colour'));
 if(!identity(value.requestKey,POST_LIMITS.requestKey))out.push(problem('invalid_requestKey','Invalid requestKey'));
 return out;
}
/** A new tag, trimmed: {text, group, platform, icon, color, requestKey}, the optional ones '' when absent. Throws on problems. */
export function postTagRequest(value){
 const problems=postTagProblems(value);
 if(problems.length)throw Object.assign(Error(problems[0].message),{code:problems[0].code,problems});
 return {text:tagWords(value.text),group:tagWords(value.group),platform:present(value.platform)?value.platform:'',icon:present(value.icon)?value.icon:'',color:present(value.color)?value.color:'',requestKey:text(value.requestKey)};
}
/**
 * A change to how a tag looks: {icon?, color?}, each a known id, or '' to go back to none. At least one of the two
 * must be given. Returns [{code, message}].
 */
export function postTagStyleProblems(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return [problem('not_a_style','A tag style must be an object')];
 const out=[],given=key=>value[key]!==undefined&&value[key]!==null;
 if(given('icon')&&value.icon!==''&&!knownIcon(value.icon))out.push(problem('invalid_icon','Unknown icon'));
 if(given('color')&&value.color!==''&&!knownColor(value.color))out.push(problem('invalid_color','Unknown colour'));
 if(!given('icon')&&!given('color'))out.push(problem('empty_style','Give an icon or a colour'));
 return out;
}
/** The change as stored: only the keys that were given, {icon?, color?}. Throws on problems. */
export function postTagStyle(value){
 const problems=postTagStyleProblems(value);
 if(problems.length)throw Object.assign(Error(problems[0].message),{code:problems[0].code,problems});
 const out={};for(const key of ['icon','color'])if(value[key]!==undefined&&value[key]!==null)out[key]=value[key];
 return out;
}
/** The icon a tag is drawn with: its own, else its platform's brand mark, else a plain tag. An id of POST_TAG_ICONS. */
export const postTagIcon=tag=>(tag&&knownIcon(tag.icon)?tag.icon:'')||POST_PLATFORMS[tag?.platform]?.brand||'tag';
/** The hex of a tag's colour, or '' when it has none. */
export const postTagColor=tag=>POST_TAG_COLORS[tag?.color]?.hex||'';
/** A tag as the Center lists it, or null when it is not one. `retiredAt` is '' for a tag in use. */
export function postTag(row){
 if(!row||typeof row!=='object'||!identity(row.id))return null;
 const words=tagWords(row.text);if(!words)return null;
 const platform=Object.hasOwn(POST_PLATFORMS,row.platform)?row.platform:'';
 return {id:text(row.id),text:words,group:tagWords(row.group),platform,icon:knownIcon(row.icon)?row.icon:'',color:knownColor(row.color)?row.color:'',retiredAt:text(row.retiredAt)};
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
