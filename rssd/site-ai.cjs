'use strict';
// The AI relay for sites. A site's pages (or a signed-in client) call the
// site's own /api/ai routes; the site's reverse proxy forwards them here with
// the site credential. The Center decides who is asking and how often, then
// relays the request to one upstream and streams the answer back. It stores
// counts, and never a key. What was asked and answered is kept in two cases only:
// to improve the site's AI, for a caller who agreed to it (rssd_ai_conversations),
// and for security review, on a site that keeps compliance records (site-compliance.cjs).
// The upstream always speaks the OpenAI-compatible chat format; a caller may use
// any format in FORMATS below.
const p=require('./protocol.cjs'),{admin}=require('./store.cjs'),{randomBytes}=require('node:crypto');
const {LinuxdoPlatform}=require('./platform-linuxdo.cjs'),{SiteCompliance,storable,reason}=require('./site-compliance.cjs');
const {refusalOf,refusalIn,errorIn}=require('./content-refusal.cjs');

const MINUTE=60000,HOUR=3600000,DAY=86400000;
// The last four count a signed-in caller over a period of its own instead of over the site's day; null leaves one out of use.
const DEFAULTS={dailySignedIn:30,dailyMember:200,dailyAnonymous:3,dailyAnonymousPerAddress:30,perMinute:10,maxOutputTokens:8192,maxBodyBytes:1048576,maxConcurrent:10,ownKey:false,keepConversations:true,keepSignedIn:false,promptScan:false,
 monthlySignedIn:null,memberFiveHours:null,memberWeekly:null,memberMonthly:null};
const LIMITS={dailySignedIn:100000,dailyMember:100000,dailyAnonymous:100000,dailyAnonymousPerAddress:100000,perMinute:600,maxOutputTokens:1000000,maxBodyBytes:4194304,maxConcurrent:1000};
const PERIOD_LIMITS={monthlySignedIn:3000000,memberFiveHours:100000,memberWeekly:1000000,memberMonthly:3000000};
// The periods an allowance is counted over, and what a caller who is out of one is told. A day is the site's
// calendar day: its counter is named for the day and kept two days. The others are the caller's own: each runs
// for its length from the first request counted in it, and the first request after it starts the next.
const PERIODS={
 day:{ms:2*DAY,code:'ai_daily_limit',message:'今天的次数已用完，请明天再来'},
 month:{ms:30*DAY,code:'ai_monthly_limit',message:'30 天内的次数已用完，请过些天再来'},
 week:{ms:7*DAY,code:'ai_weekly_limit',message:'7 天内的次数已用完，请过几天再来'},
 fiveHours:{ms:5*HOUR,code:'ai_five_hour_limit',message:'5 小时内的次数已用完，请稍后再来'},
};
// The counter an allowance is kept in.
const counter=(c,who,period)=>'ai:'+period+':'+(period==='day'?c.day+':':'')+who.subject;
const q=(db,sql,...args)=>db.$queryRawUnsafe(sql,...args),x=(db,sql,...args)=>db.$executeRawUnsafe(sql,...args);
const one=async(db,sql,...args)=>(await q(db,sql,...args))[0]||null;
const fail=(message,status,code)=>p.fail(message,status,code);
// An aggregator of the new-api kind books a model that was given no price at this ratio: 75 USD for a
// million tokens, in and out. A site pointed at such a model spends the Center's budget hundreds of times too fast.
const UNPRICED_RATIO=37.5;
// What a caller is told when the model service turned a request down for its content, or stopped an answer for that:
// one code, whatever the service called it, in place of the service's own error. A site that keeps no compliance
// records does not tell this case apart.
const REFUSED={code:'ai_content_refused',message:'这段内容没有通过审核，请换个说法再试'};
// How often in a day such a refusal uses up none of the caller's allowance. Each is kept with its words, and nobody is
// to fill the records with them.
const FREE_REFUSALS=5;
// An upstream that refuses for lack of budget says so in words; the status alone (403 from some) does not.
const budgetWords=detail=>/quota|insufficient|balance|额度|余额/i.test(detail.code+' '+detail.message);
// Outside platforms whose users may call a site's relay from inside the platform, each by its own
// route and verifier (platform-linuxdo.cjs is the first). A site lists the ones it lets in.
const PLATFORMS=['linuxdo'],PLATFORM_DEFAULTS={enabled:false,sandbox:false,daily:100};
function platformSettings(input,previous={}){
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(id=>!PLATFORMS.includes(id)))fail('Unknown platform',400,'invalid_request');
 const out={...previous};
 for(const [id,given] of Object.entries(input)){
  if(!given||typeof given!=='object'||Array.isArray(given)||Object.keys(given).some(key=>!['enabled','appId','sandbox','daily'].includes(key)))fail('Unknown platform setting',400,'invalid_request');
  const value={...PLATFORM_DEFAULTS,...previous[id],...given};
  if(typeof value.enabled!=='boolean'||typeof value.sandbox!=='boolean')fail('enabled and sandbox must be true or false',400,'invalid_request');
  // The application ID is the platform's own: kept as given, never made up here.
  if(typeof value.appId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.appId))fail('Give the application ID the platform assigned',400,'invalid_request');
  p.integer(value.daily,'daily',0,LIMITS.dailySignedIn);
  out[id]={enabled:value.enabled,appId:value.appId,sandbox:value.sandbox,daily:value.daily};
 }
 return out;
}

function endpoint(value,{https=false}={}){
 let url;try{url=new URL(value);}catch{fail('Invalid model endpoint',400,'invalid_request');}
 if(!['http:','https:'].includes(url.protocol)||https&&url.protocol!=='https:'||url.username||url.password||url.search||url.hash)fail('Invalid model endpoint',400,'invalid_request');
 return url.origin+url.pathname.replace(/\/+$/,'');
}
// The site's own words on who answers, put first in every paid request. Without
// them a model asked who it is names itself and its maker.
function identity(value){
 if(value===null)return null;
 if(typeof value!=='string'||value.length>4000||/[\x00-\x08\x0b-\x1f\x7f]/.test(value))fail('The identity must be text of at most 4000 characters',400,'invalid_request');
 return value.trim()||null;
}
// What the site tells its users about the AI behind it, where the law asks for that: the owner's own words for
// the model and for its filing number. It is text to show. It is never the name a request is routed by, and
// nothing checks it against the site's models.
function disclosed(value,label){
 if(value===null)return null;
 if(typeof value!=='string'||value.length>100||/[\x00-\x1f\x7f]/.test(value))fail(label+' must be one line of at most 100 characters',400,'invalid_request');
 return value.trim()||null;
}
function modelName(value){if(typeof value!=='string'||!value.trim()||value.length>200||/[\x00-\x1f\x7f]/.test(value))fail('Invalid model name',400,'invalid_request');return value;}
function settings(input,previous={}){
 p.object(input,'AI settings');
 const known=['models','defaultModel','visionModel','identity','disclosedModel','disclosedFiling',...Object.keys(DEFAULTS),'platforms'];
 if(Object.keys(input).some(key=>!known.includes(key)))fail('Unknown AI setting',400,'invalid_request');
 const value={...DEFAULTS,visionModel:null,identity:null,disclosedModel:null,disclosedFiling:null,...previous,...input};
 value.platforms=platformSettings(input.platforms??{},previous.platforms);
 value.identity=identity(value.identity);
 value.disclosedModel=disclosed(value.disclosedModel,'The model name to show');value.disclosedFiling=disclosed(value.disclosedFiling,'The filing number to show');
 if(!Array.isArray(value.models)||!value.models.length||value.models.length>50||new Set(value.models).size!==value.models.length)fail('List the models this site may use',400,'invalid_request');
 value.models.forEach(modelName);
 if(!value.models.includes(value.defaultModel))fail('The default model must be one of the site\'s models',400,'invalid_request');
 if(value.visionModel!==null&&!value.models.includes(value.visionModel))fail('The picture model must be one of the site\'s models',400,'invalid_request');
 for(const key of Object.keys(LIMITS))p.integer(value[key],key,key.startsWith('daily')?0:1,LIMITS[key]);
 for(const key of Object.keys(PERIOD_LIMITS))if(value[key]!==null)p.integer(value[key],key,0,PERIOD_LIMITS[key]);
 // A member's periods lie one inside the other, so a shorter one cannot allow more than a longer one does.
 const nested=[value.memberFiveHours,value.memberWeekly,value.memberMonthly].filter(limit=>limit!==null);
 if(nested.some((limit,index)=>index&&limit<nested[index-1]))fail('A member\'s limit for a shorter period cannot be above its limit for a longer one',400,'invalid_request');
 if(typeof value.ownKey!=='boolean')fail('ownKey must be true or false',400,'invalid_request');
 if(typeof value.keepConversations!=='boolean')fail('keepConversations must be true or false',400,'invalid_request');
 if(typeof value.keepSignedIn!=='boolean')fail('keepSignedIn must be true or false',400,'invalid_request');
 if(typeof value.promptScan!=='boolean')fail('promptScan must be true or false',400,'invalid_request');
 return Object.fromEntries(known.map(key=>[key,value[key]]));
}

// A request carries a picture when any message has an image part.
const pictured=messages=>messages.some(message=>Array.isArray(message?.content)&&message.content.some(part=>['image_url','input_image','image'].includes(part?.type)));
// A paid request uses one of the site's models. With a picture model set, a
// request with a picture always gets it and a request without one never does.
function choose(body,config){
 const asked=config.models.includes(body.model)?body.model:config.defaultModel,picture=config.visionModel;
 if(!picture)return asked;
 return pictured(body.messages)?picture:asked===picture?config.defaultModel:asked;
}

// The identity leads the caller's own system text, so the caller's instructions
// still apply but cannot come first.
function withIdentity(messages,text){
 const [first,...rest]=messages;
 if(first?.role==='system'&&typeof first.content==='string')return [{...first,content:text+'\n\n'+first.content},...rest];
 return [{role:'system',content:text},...messages];
}

// Validate a chat request and decide what is sent upstream.
function prepare(body,config,ownKeyEndpoints){
 if(!body||typeof body!=='object'||Array.isArray(body)||!Array.isArray(body.messages)||!body.messages.length||body.messages.length>400)fail('请求格式不正确',400,'ai_invalid_request');
 if(body.stream!==undefined&&typeof body.stream!=='boolean')fail('请求格式不正确',400,'ai_invalid_request');
 if(Buffer.byteLength(JSON.stringify(body))>config.maxBodyBytes)fail('请求内容过长',413,'ai_request_too_large');
 // One answer per request; the caller's own label for its user is not passed on.
 // conversation_consent and request_source are for the Center alone (see relay).
 const {api_key:key,base_url:base,user,n,conversation_consent:consent,request_source:source,...payload}=body;
 let own=null;
 if(key!==undefined||base!==undefined){
  if(!config.ownKey)fail('本站未开放自带密钥',403,'ai_own_key_disabled');
  if(typeof key!=='string'||!/^[\x21-\x7e]{1,256}$/.test(key)||typeof base!=='string')fail('自带密钥格式不正确',400,'ai_invalid_own_key');
  let baseUrl;try{baseUrl=endpoint(base,{https:true});}catch{fail('不支持这个模型服务地址',403,'ai_own_key_endpoint');}
  if(!ownKeyEndpoints.includes(baseUrl))fail('不支持这个模型服务地址',403,'ai_own_key_endpoint');
  if(typeof payload.model!=='string'||!payload.model.trim()||payload.model.length>200)fail('请指定模型',400,'ai_invalid_request');
  own={key,baseUrl};
 }else{
  payload.model=choose(payload,config);
  if(config.identity)payload.messages=withIdentity(payload.messages,config.identity);
  for(const name of ['max_tokens','max_completion_tokens'])if(payload[name]!==undefined){
   if(!Number.isSafeInteger(payload[name])||payload[name]<1)fail('请求格式不正确',400,'ai_invalid_request');
   payload[name]=Math.min(payload[name],config.maxOutputTokens);
  }
 }
 // Ask for the usage block, so a streamed answer can be counted when the upstream sends one.
 if(payload.stream)payload.stream_options={...(payload.stream_options&&typeof payload.stream_options==='object'&&!Array.isArray(payload.stream_options)?payload.stream_options:{}),include_usage:true};
 else delete payload.stream_options;
 return {payload,own};
}

// What is kept of one question or one answer, in characters.
const KEPT_CHARS=20000;
// An answer that is not streamed is held up to this size, in bytes.
const HELD=8388608;
// Kept conversations are deleted after this long. Users are told six months at most, and a deleted row is still in
// the encrypted backups for up to eight weeks (backup.py, `weekly`), so it goes eight weeks before the six months are up.
const KEPT_DAYS=183-8*7;
// The words of one message: its text, without pictures or other parts.
const worded=message=>typeof message?.content==='string'?message.content:Array.isArray(message?.content)?message.content.filter(part=>part?.type==='text'&&typeof part.text==='string').map(part=>part.text).join('\n'):'';
const said=message=>worded(message).slice(0,KEPT_CHARS);
// Every word the caller sent, for the prompt scan: the text of each of its messages, whatever the role, in order and
// a line apart. The site's own identity, which leads a request to the site's model, is not the caller's and is left out.
function callerWords(messages,identity){
 const [first,...rest]=messages;
 const own=identity&&first?.role==='system'&&typeof first.content==='string'&&first.content.startsWith(identity)?[{...first,content:first.content.slice(identity.length)},...rest]:messages;
 return own.map(worded).map(text=>text.trim()).filter(Boolean).join('\n');
}
// Reads what an answer cost as it passes and, with keep, what it said. `push` gives back what is passed on.
class UsageReader{
 constructor(stream,keep=false){this.stream=stream;this.keep=keep;this.answer='';this.text='';this.usage=null;this.decoder=new TextDecoder();}
 push(chunk){
  this.text+=this.decoder.decode(chunk,{stream:true});
  if(this.stream){
   const lines=this.text.split('\n');this.text=lines.pop();
   for(const line of lines)if(line.startsWith('data:')&&(this.keep||line.includes('"usage"')))this.read(line.slice(5));
   if(this.text.length>1048576)this.text='';
  }else if(this.text.length>HELD)this.text='';
  return chunk;
 }
 read(text){let value;try{value=JSON.parse(text);}catch{return null;}this.take(value);return value;}
 take(value){
  const usage=value?.usage,input=usage?.prompt_tokens,output=usage?.completion_tokens;
  if(Number.isSafeInteger(input)&&Number.isSafeInteger(output)&&input>=0&&output>=0)this.usage={input,output};
  if(!this.keep||this.answer.length>=KEPT_CHARS)return;
  const choice=value?.choices?.[0],piece=choice?.delta?.content??choice?.message?.content;
  if(typeof piece==='string')this.answer=(this.answer+piece).slice(0,KEPT_CHARS);
 }
 // What is still to be passed on once the answer is over.
 rest(){return null;}
 end(){if(this.stream){if(this.text.startsWith('data:'))this.read(this.text.slice(5));}else this.read(this.text);return this.usage;}
}
// The reader for a site that keeps compliance records. It also sees how the answer ended, and whether the caller has
// any of it. Where the service stops a streamed one for its content, the caller gets the fixed error in place of that
// line. Every other line passes on as it came, once it is complete.
class AnswerWatch extends UsageReader{
 constructor(stream,keep){super(stream,keep);this.refusal=null;this.broken=false;this.finished=false;this.begun=false;}
 // A streamed answer reaches the caller piece by piece, any other whole or not at all.
 get given(){return this.stream?this.begun:this.finished;}
 take(value){
  super.take(value);
  const choice=Array.isArray(value?.choices)?value.choices[0]:null,refusal=refusalIn(value);
  // The thinking before the words, or a call of a tool, is some of the answer too. What stands on the line that refuses is not passed on.
  if(!refusal&&Object.entries(choice?.delta??choice?.message??{}).some(([name,part])=>name!=='role'&&part?.length>0))this.begun=true;
  if(refusal)this.refusal??=refusal;
  else if(errorIn(value)||!this.stream&&!choice?.message)this.broken=true;
  // A stream is finished once it says why it ends. "[DONE]" is no proof: an aggregator ends one with it that broke off, too.
  else if(!this.stream||choice?.finish_reason)this.finished=true;
 }
 line(line){
  // Older versions of new-api begin a stream only to keep it open, and then write an error down without "data:".
  const bare=line.startsWith('{');if(!bare&&!line.startsWith('data:'))return line;
  const told=this.refusal!==null,value=this.read(bare?line:line.slice(5));
  if(!this.refusal||told&&!errorIn(value)&&!refusalIn(value))return line;
  // The first line that refuses becomes the fixed error. What the service says of it after that is left out.
  return told?'':'data: '+JSON.stringify({error:REFUSED})+(bare?'\n':'');
 }
 push(chunk){
  if(!this.stream)return super.push(chunk);
  const piece=this.decoder.decode(chunk,{stream:true}),end=piece.lastIndexOf('\n');
  // A line too long to be held is passed on unread.
  if(end<0){this.text+=piece;if(this.text.length<=1048576)return null;const long=this.text;this.text='';return encoder.encode(long);}
  const ready=this.text+piece.slice(0,end+1);this.text=piece.slice(end+1);
  return encoder.encode(ready.split('\n').map(line=>this.line(line)).join('\n'));
 }
 rest(){
  if(!this.stream)return null;
  const text=this.text+this.decoder.decode();this.text='';if(!text)return null;
  // The last line can lack its end, and an event is over only with an empty line.
  const line=this.line(text);return encoder.encode(line===text?text:line.trimEnd()+'\n\n');
 }
 // Where the connection broke, what had come of a last line is read as well.
 end(){if(!this.stream)return super.end();const text=this.text;this.text='';if(text)this.line(text);return this.usage;}
}

// Puts the caller's own model name where an answer names the site's model, so a site's
// visitors and clients never learn which model the site uses. Lines without a model pass
// through byte for byte; a streamed answer is held back only until its line is complete.
class ModelNameMask{
 constructor(stream,name){this.stream=stream;this.name=name;this.decoder=new TextDecoder();this.encoder=new TextEncoder();this.text='';this.whole=[];this.size=0;}
 rename(json){
  let value;try{value=JSON.parse(json);}catch{return null;}
  if(!value||typeof value!=='object'||Array.isArray(value)||!Object.hasOwn(value,'model'))return null;
  value.model=this.name;return JSON.stringify(value);
 }
 line(line){
  if(!line.startsWith('data:'))return line;
  const named=line.includes('"model"')&&this.rename(line.slice(5).trim());
  return named?'data: '+named:line;
 }
 push(chunk){
  if(!this.stream){
   // A whole answer is renamed once it is complete; one too large to hold is not passed on.
   this.size+=chunk.byteLength;if(this.size<=HELD)this.whole.push(chunk);return null;
  }
  this.text+=this.decoder.decode(chunk,{stream:true});
  const end=this.text.lastIndexOf('\n');if(end<0)return null;
  const ready=this.text.slice(0,end+1);this.text=this.text.slice(end+1);
  return this.encoder.encode(ready.split('\n').map(line=>this.line(line)).join('\n'));
 }
 end(){
  if(this.stream){const rest=this.text+this.decoder.decode();this.text='';return rest?this.encoder.encode(this.line(rest)):null;}
  if(this.size>HELD)return null;
  const text=Buffer.concat(this.whole.map(part=>Buffer.from(part))).toString('utf8');
  return this.encoder.encode(this.rename(text)??text);
 }
}
// The name an answer reports: the one the caller asked for, or a neutral one.
const reportedModel=asked=>typeof asked==='string'&&asked.trim()&&asked.length<=200&&!/[\x00-\x1f\x7f]/.test(asked)?asked:'default';

// Request and answer formats a caller may use. Each turns a caller's request into the upstream's
// chat format, turns the upstream's answer back, and words a refusal the way its callers read one.
// Another format is added here and given its route in the controller.
const STOP_REASONS={stop:'end_turn',length:'max_tokens',tool_calls:'tool_use',function_call:'tool_use',content_filter:'refusal'};
const ERROR_TYPES={400:'invalid_request_error',401:'authentication_error',403:'permission_error',404:'not_found_error',413:'request_too_large',429:'rate_limit_error',503:'overloaded_error'};
const messageId=()=>'msg_'+randomBytes(12).toString('hex');
const encoder=new TextEncoder();

// The messages format: a separate system field, and content as a string or a list of typed blocks.
function fromMessages(body){
 const bad=(message='请求格式不正确')=>fail(message,400,'ai_invalid_request');
 if(!body||typeof body!=='object'||Array.isArray(body)||!Array.isArray(body.messages))bad();
 if(body.tools!==undefined||body.tool_choice!==undefined)bad('暂不支持工具调用');
 const text=block=>block?.type==='text'&&typeof block.text==='string'?block.text:bad();
 const system=body.system===undefined?'':typeof body.system==='string'?body.system:Array.isArray(body.system)?body.system.map(text).join('\n\n'):bad();
 const content=(value,role)=>{
  if(typeof value==='string')return value;
  if(!Array.isArray(value))bad();
  const parts=[];
  for(const block of value){
   if(block?.type==='text'){parts.push({type:'text',text:text(block)});continue;}
   // Earlier thinking is the caller's to keep; the upstream does not take it back.
   if(role==='assistant'&&['thinking','redacted_thinking'].includes(block?.type))continue;
   if(role==='user'&&block?.type==='image'){
    const source=block.source;
    if(source?.type==='base64'&&typeof source.media_type==='string'&&/^image\/[a-z0-9.+-]+$/.test(source.media_type)&&typeof source.data==='string')parts.push({type:'image_url',image_url:{url:'data:'+source.media_type+';base64,'+source.data}});
    else if(source?.type==='url'&&typeof source.url==='string')parts.push({type:'image_url',image_url:{url:source.url}});
    else bad();
    continue;
   }
   bad('暂不支持这种内容');
  }
  return parts.every(part=>part.type==='text')?parts.map(part=>part.text).join(''):parts;
 };
 const messages=body.messages.map(message=>{
  if(!message||typeof message!=='object'||!['user','assistant'].includes(message.role))bad();
  return {role:message.role,content:content(message.content,message.role)};
 });
 const out={messages:system?[{role:'system',content:system},...messages]:messages};
 for(const name of ['model','stream','max_tokens','temperature','top_p','api_key','base_url'])if(body[name]!==undefined)out[name]=body[name];
 if(body.stop_sequences!==undefined){
  if(!Array.isArray(body.stop_sequences)||body.stop_sequences.length>16||body.stop_sequences.some(item=>typeof item!=='string'))bad();
  if(body.stop_sequences.length)out.stop=body.stop_sequences;
 }
 if(body.thinking!==undefined){
  const {type,budget_tokens:budget}=body.thinking||{};
  if(!['enabled','disabled'].includes(type)||budget!==undefined&&(!Number.isSafeInteger(budget)||budget<1))bad();
  out.thinking={type};
  // A thinking budget becomes the chat format's effort: a small one is low, anything more is high.
  if(type==='enabled'&&budget!==undefined)out.reasoning_effort=budget<4096?'low':'high';
 }
 return out;
}

// Turns a streamed chat answer into the messages format's events, as the upstream's lines arrive.
class MessagesStream{
 constructor(model){this.model=model;this.decoder=new TextDecoder();this.text='';this.started=false;this.block=null;this.index=-1;this.stop=null;this.usage=null;this.done=false;}
 event(type,data={}){return 'event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n';}
 start(){
  if(this.started)return '';this.started=true;
  return this.event('message_start',{message:{id:messageId(),type:'message',role:'assistant',model:this.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:0,output_tokens:0}}});
 }
 close(){if(!this.block)return '';this.block=null;return this.event('content_block_stop',{index:this.index});}
 open(kind){
  if(this.block===kind)return '';
  const closed=this.close();this.block=kind;this.index++;
  return closed+this.event('content_block_start',{index:this.index,content_block:kind==='text'?{type:'text',text:''}:{type:'thinking',thinking:'',signature:''}});
 }
 line(line){
  if(this.done||!line.startsWith('data:'))return '';
  const data=line.slice(5).trim();if(data==='[DONE]')return this.finish();
  let value;try{value=JSON.parse(data);}catch{return '';}
  if(!value||typeof value!=='object')return '';
  if(value.error){this.done=true;return this.start()+this.close()+this.event('error',{error:value.error.code===REFUSED.code?{type:'invalid_request_error',...REFUSED}:{type:'api_error',message:'模型服务出错了，请重试'}});}
  let out=this.start();
  const usage=value.usage;
  if(Number.isSafeInteger(usage?.prompt_tokens)&&Number.isSafeInteger(usage?.completion_tokens))this.usage={input_tokens:usage.prompt_tokens,output_tokens:usage.completion_tokens};
  const choice=Array.isArray(value.choices)?value.choices[0]:null,delta=choice?.delta||{};
  const thought=typeof delta.reasoning_content==='string'?delta.reasoning_content:typeof delta.reasoning==='string'?delta.reasoning:'';
  if(thought)out+=this.open('thinking')+this.event('content_block_delta',{index:this.index,delta:{type:'thinking_delta',thinking:thought}});
  if(typeof delta.content==='string'&&delta.content)out+=this.open('text')+this.event('content_block_delta',{index:this.index,delta:{type:'text_delta',text:delta.content}});
  if(typeof choice?.finish_reason==='string')this.stop=STOP_REASONS[choice.finish_reason]||'end_turn';
  return out;
 }
 // An answer that never said it was finished was cut off: the caller is told so, not handed it as whole.
 finish(){
  if(this.done)return '';this.done=true;
  const out=this.start()+this.close();
  if(!this.stop)return out+this.event('error',{error:{type:'api_error',message:'回答中断了，请重试'}});
  return out+this.event('message_delta',{delta:{stop_reason:this.stop,stop_sequence:null},usage:{input_tokens:this.usage?.input_tokens??0,output_tokens:this.usage?.output_tokens??0}})+this.event('message_stop');
 }
 push(chunk){
  this.text+=this.decoder.decode(chunk,{stream:true});
  const lines=this.text.split('\n');this.text=lines.pop();
  if(this.text.length>1048576)this.text='';
  const out=lines.map(line=>this.line(line.replace(/\r$/,''))).join('');
  return out?encoder.encode(out):null;
 }
 end(){const rest=(this.text+this.decoder.decode()).replace(/\r$/,'');this.text='';return encoder.encode((rest?this.line(rest):'')+this.finish());}
}
// Turns a whole chat answer into one messages-format answer.
class MessagesWhole{
 constructor(model){this.model=model;this.parts=[];this.size=0;}
 push(chunk){this.size+=chunk.byteLength;if(this.size<=HELD)this.parts.push(chunk);return null;}
 end(){
  let value=null;
  if(this.size<=HELD)try{value=JSON.parse(Buffer.concat(this.parts.map(part=>Buffer.from(part))).toString('utf8'));}catch{}
  const choice=Array.isArray(value?.choices)?value.choices[0]:null,message=choice?.message;
  if(!message||typeof message!=='object')return encoder.encode(JSON.stringify({type:'error',error:{type:'api_error',message:'模型服务出错了，请重试'}}));
  const content=[],thought=typeof message.reasoning_content==='string'?message.reasoning_content:message.reasoning;
  if(typeof thought==='string'&&thought)content.push({type:'thinking',thinking:thought,signature:''});
  if(typeof message.content==='string')content.push({type:'text',text:message.content});
  const usage=value.usage;
  return encoder.encode(JSON.stringify({id:messageId(),type:'message',role:'assistant',model:this.model,content,
   stop_reason:STOP_REASONS[choice.finish_reason]||'end_turn',stop_sequence:null,
   usage:{input_tokens:Number.isSafeInteger(usage?.prompt_tokens)?usage.prompt_tokens:0,output_tokens:Number.isSafeInteger(usage?.completion_tokens)?usage.completion_tokens:0}}));
 }
}
const FORMATS={
 // The upstream's own format: passed on as it is, with only the model's name changed on a paid answer.
 chat:{request:body=>body,answer:(stream,model,own)=>own?null:new ModelNameMask(stream,model),
  contentType:null,error:(status,code,message)=>({error:{code,message}})},
 messages:{request:fromMessages,answer:(stream,model)=>stream?new MessagesStream(model):new MessagesWhole(model),
  contentType:stream=>stream?'text/event-stream; charset=utf-8':'application/json',
  error:(status,code,message)=>({type:'error',error:{type:ERROR_TYPES[status]||'api_error',code,message}})},
};
const errorBody=(format,status,code,message)=>(FORMATS[format]||FORMATS.chat).error(status,code,message);

class SiteAi{
 // identify(context,headers,cookies) names a signed-in caller as {id, client, entitlements}; the account service provides it.
 // entitlements: what the account's membership on this site gives it, `ai` being the larger allowance here.
 // platforms maps a platform id to its verifier. bound(context,platform,subject) names the site account an
 // outside identity belongs to, as {id, entitlements}; nothing binds one yet, so every platform user counts as themselves.
 constructor(store,services,{fetchImpl=fetch,identify=async()=>null,platforms={linuxdo:new LinuxdoPlatform()},bound=async()=>null,log=null,compliance=new SiteCompliance(store,services),scan=null,maxStreams=Number(process.env.RSSD_AI_MAX_STREAMS)||40,firstByteMs=60000,idleMs=60000,totalMs=600000}={}){
  this.store=store;this.db=store.db;this.services=services;this.fetch=fetchImpl;this.identify=identify;this.platforms=platforms;this.bound=bound;this.log=log;this.compliance=compliance;
  // scan(context,text,{signal}) asks the payment platform's prompt scan about a question, for a site that has it
  // switched on (`promptScan`), and answers {action, reasonCode, requestId} without ever throwing (site-payments.cjs).
  this.scan=scan;
  this.maxStreams=maxStreams;this.firstByteMs=firstByteMs;this.idleMs=idleMs;this.totalMs=totalMs;this.active=0;this.bySite=new Map();
  // Requests whose answer is not written down yet: a caller who takes the agreement back means these as well.
  this.flights=new Set();
 }

 // Owner settings.
 async saveUpstream(ctx,input){
  admin(ctx);p.object(input,'AI upstream');
  const baseUrl=endpoint(input.baseUrl),ownKeyEndpoints=input.ownKeyEndpoints??[];
  if(!Array.isArray(ownKeyEndpoints)||ownKeyEndpoints.length>20)fail('Invalid own-key endpoints',400,'invalid_request');
  const endpoints=[...new Set(ownKeyEndpoints.map(value=>endpoint(value,{https:true})))];
  await x(this.db,`INSERT INTO rssd_ai_upstreams ("orgId","baseUrl","ownKeyEndpoints") VALUES ($1,$2,$3::jsonb)
   ON CONFLICT ("orgId") DO UPDATE SET "baseUrl"=EXCLUDED."baseUrl","ownKeyEndpoints"=EXCLUDED."ownKeyEndpoints","updatedAt"=CURRENT_TIMESTAMP`,ctx.orgId,baseUrl,JSON.stringify(endpoints));
  return {baseUrl,ownKeyEndpoints:endpoints};
 }
 async save(ctx,siteId,input){
  admin(ctx);p.object(input,'AI service');
  const previous=await this.services.row(ctx,siteId,'ai'),{sealedToken:stored,...old}=previous?.config||{};
  const config=settings(input.settings??{},old);
  let sealedToken=stored;
  if(input.upstreamToken!==undefined){
   if(typeof input.upstreamToken!=='string'||!/^[\x21-\x7e]{8,512}$/.test(input.upstreamToken))fail('Invalid upstream token',400,'invalid_request');
   sealedToken=this.services.cipher.seal(input.upstreamToken,'site-ai:'+ctx.orgId+':'+siteId);
  }
  const enabled=input.enabled??previous?.enabled??false;
  if(enabled&&!sealedToken)fail('Give the site its upstream token before switching the service on',409,'ai_upstream_token_required');
  const upstream=enabled?await one(this.db,'SELECT "baseUrl" FROM rssd_ai_upstreams WHERE "orgId"=$1',ctx.orgId):null;
  if(enabled&&!upstream)fail('Set the AI upstream first',409,'ai_upstream_required');
  if(enabled){
   const unpriced=await this.unpriced(upstream.baseUrl,config.models);
   if(unpriced.length)fail('The upstream has no price for '+unpriced.join(', ')+' and would book each request at 75 USD a million tokens. Give the model a price there first',409,'ai_model_unpriced');
  }
  const saved=await this.services.save(ctx,siteId,'ai',{workspaceId:input.workspaceId??previous?.workspaceId,enabled,config:{...config,...(sealedToken?{sealedToken}:{})}});
  return {...saved,settings:config,hasUpstreamToken:Boolean(sealedToken)};
 }
 // Which of these models the upstream would book at its no-price ratio, read from the price list an
 // aggregator of the new-api kind publishes. An upstream without that list, or one that does not answer,
 // names none: the check never stands in the way of an upstream it cannot read.
 async unpriced(baseUrl,models){
  try{
   const response=await this.fetch(new URL(baseUrl).origin+'/api/pricing',{method:'GET',redirect:'error',signal:AbortSignal.timeout(5000),headers:{accept:'application/json'}});
   if(!response.ok)return [];
   const rows=JSON.parse(await response.text())?.data;
   if(!Array.isArray(rows))return [];
   const bare=new Set(rows.filter(row=>row&&row.quota_type===0&&row.model_ratio===UNPRICED_RATIO).map(row=>row.model_name));
   return models.filter(model=>bare.has(model));
  }catch{return [];}
 }
 async overview(ctx){
  admin(ctx);
  const {sites,services}=await this.services.list(ctx),upstream=await one(this.db,'SELECT "baseUrl","ownKeyEndpoints" FROM rssd_ai_upstreams WHERE "orgId"=$1',ctx.orgId);
  return {upstream,sites:sites.map(site=>{
   const row=services.find(item=>item.siteId===site.siteId&&item.service==='ai');
   if(!row)return {...site,ai:null};
   const {sealedToken,...config}=row.config;
   return {...site,ai:{workspaceId:row.workspaceId,enabled:row.enabled,settings:config,hasUpstreamToken:Boolean(sealedToken)}};
  })};
 }
 async usage(ctx,siteId,{days=30}={}){
  admin(ctx);const span=p.integer(Number(days),'days',1,366);
  if(!await this.services.row(ctx,siteId,'ai'))fail('AI service not found',404,'not_found');
  // Rows written before callers had a kind are a visitor's or an account's, by "signedIn".
  const rows=await q(this.db,`SELECT day,model,"signedIn",COALESCE("callerKind",CASE WHEN "signedIn" THEN 'account' ELSE 'visitor' END) AS "callerKind","ownKey",sum(requests)::integer AS requests,count(*)::integer AS callers,sum("inputTokens")::bigint AS "inputTokens",sum("outputTokens")::bigint AS "outputTokens"
   FROM rssd_ai_usage WHERE "siteId"=$1 AND day>=$2 GROUP BY day,model,"signedIn",4,"ownKey" ORDER BY day DESC,model,4`,siteId,new Date(this.services.now()-span*DAY).toISOString().slice(0,10));
  return {siteId,days:span,usage:rows.map(row=>({...row,inputTokens:Number(row.inputTokens),outputTokens:Number(row.outputTokens)}))};
 }

 // Kept conversations, newest first, for the owner alone: no other role of the organization reads them. Who read which is on record.
 async conversations(ctx,siteId,{before,limit=50}={}){
  admin(ctx);const size=p.integer(Number(limit),'limit',1,200),from=before===undefined?null:p.integer(Number(before),'before',1,Number.MAX_SAFE_INTEGER);
  if(!await this.services.row(ctx,siteId,'ai'))fail('AI service not found',404,'not_found');
  await this.forgetOld();
  const rows=await q(this.db,`SELECT id,at,subject,"callerKind",model,"noticeVersion",question,answer FROM rssd_ai_conversations WHERE "siteId"=$1 AND ($2::bigint IS NULL OR id<$2) ORDER BY id DESC LIMIT $3`,siteId,from,size);
  if(rows.length)await this.compliance.audit(ctx,'compliance.read',{siteId,record:'conversation',count:rows.length,first:Number(rows.at(-1).id),last:Number(rows[0].id)});
  return {siteId,keptDays:KEPT_DAYS,conversations:rows.map(row=>({...row,id:Number(row.id),subject:row.subject.slice(0,12)}))};
 }
 // The owner deletes what was kept of one account on one site to improve its AI. The account's own switch does the
 // same (site-accounts.cjs, `improve`). Copies for security review are not among it: they go after their 30 days.
 async forgetAccount(ctx,siteId,input){
  admin(ctx);p.object(input,'request');const accountId=p.text(input.accountId,'accountId',200);
  if(!await this.services.row(ctx,siteId,'ai'))fail('AI service not found',404,'not_found');
  const hash=await this.services.hasher(ctx,siteId),deleted=Number(await x(this.db,'DELETE FROM rssd_ai_conversations WHERE "siteId"=$1 AND subject=$2',siteId,hash('usage:account:'+accountId)));
  await this.compliance.audit(ctx,'compliance.conversations-delete',{siteId,accountId,deleted});
  return {siteId,deleted};
 }
 // Deletes what has been kept longer than KEPT_DAYS; at most once an hour. The backend's own timer calls it too
 // (rssd.service.ts): a row goes when its time is up, whether or not anyone still asks anything.
 async forgetOld(){
  const now=this.services.now();if(this.forgotAt&&now-this.forgotAt<3600000)return;this.forgotAt=now;
  await x(this.db,'DELETE FROM rssd_ai_conversations WHERE at<$1',new Date(now-KEPT_DAYS*DAY));
 }

 // What a signed-in caller is counted against, the longest period first. A member (an account whose membership on
 // this site entitles it to `ai`) is counted over each member period the site has set, and where it has set none,
 // over the day against `dailyMember`. Any other account is counted over `monthlySignedIn` where the site has set
 // it, else over the day. A member never has less than another signed-in caller has over the same period.
 // A site saved before a setting existed has that setting's default.
 signedIn(c,account){
  const set=key=>c.config[key]??null,monthly=set('monthlySignedIn');
  if(!account.entitlements?.includes('ai'))return [monthly===null?{period:'day',limit:c.config.dailySignedIn}:{period:'month',limit:monthly}];
  const month=set('memberMonthly'),periods=[['month',month===null||monthly===null?month:Math.max(month,monthly)],['week',set('memberWeekly')],['fiveHours',set('memberFiveHours')]];
  const own=periods.filter(([,limit])=>limit!==null).map(([period,limit])=>({period,limit}));
  return own.length?own:[{period:'day',limit:Math.max(c.config.dailyMember??DEFAULTS.dailyMember,c.config.dailySignedIn)}];
 }
 // Who is asking, and against which allowances.
 async caller(c,headers,cookies){
  const account=await this.identify(c,headers,cookies),visitor=this.services.visitor(c,cookies);
  if(account)return {account,visitor,kind:'account',subject:'account:'+account.id,allowances:this.signedIn(c,account)};
  return {account:null,visitor,kind:'visitor',subject:visitor?'visitor:'+visitor:null,allowances:[{period:'day',limit:c.config.dailyAnonymous}]};
 }
 // Where a caller stands in each of its allowances, the shortest period first, as `session` tells it.
 // `resetsAt` is when what is counted in a period is forgotten; null while nothing is counted in it.
 async standing(c,who){
  const all=await Promise.all(who.allowances.map(async({period,limit})=>{
   const {count,expires}=await this.services.read(c,counter(c,who,period));
   return {period,limit,remaining:Math.max(0,limit-count),resetsAt:count?new Date(period==='day'?this.services.dayEnds(c):expires).toISOString():null};
  }));
  return all.reverse();
 }
 async session(siteId,headers,cookies){
  const c=await this.services.authorized(siteId,'ai',headers);let who=await this.caller(c,headers,cookies),cookie;
  // A client with its user's token is not a browser: it gets no visitor cookie and needs no CSRF value.
  if(!who.visitor&&!who.account?.client){
   await this.services.take(c,'identity:'+c.clientIp,30,MINUTE,{message:'请求过于频繁，请稍后重试',code:'ai_rate_limited'});
   const issued=this.services.issueVisitor(c);cookie=issued.cookie;
   who={...who,visitor:issued.visitor,subject:who.subject||'visitor:'+issued.visitor};
  }
  // `limit` and `remaining` are those of the allowance that runs out first: how many requests the caller has left now.
  const windows=await this.standing(c,who),nearest=windows.reduce((least,next)=>next.remaining<least.remaining?next:least);
  // Which models the site uses is the owner's business: callers are not told, and a request
  // that names none of them gets the site's default. `disclosure` is what the owner wrote for the site to show
  // its users about the AI, each part null until the owner has written it.
  return {cookie,body:{csrf:who.visitor?this.services.csrf(c,who.visitor):null,signedIn:Boolean(who.account),day:c.day,limit:nearest.limit,remaining:nearest.remaining,windows,
   ownKey:c.config.ownKey,disclosure:{model:c.config.disclosedModel??null,filing:c.config.disclosedFiling??null}}};
 }

 // Relays one chat request. Returns {status, contentType, stream}: the caller writes the stream out and
 // aborts `signal` when the visitor goes away.
 async chat(siteId,headers,cookies,body,{signal,format='chat'}={}){
  const shape=FORMATS[format];if(!shape)fail('Unknown format',404,'not_found');
  const c=await this.services.authorized(siteId,'ai',headers),who=await this.caller(c,headers,cookies);
  // A client presenting its own user token is not a browser page; everything else must come from the site's pages.
  if(!who.account?.client&&!this.services.sameSite(c,headers,who.visitor))fail('请刷新页面后重试',403,'ai_session_required');
  return this.relay(c,who,body,{signal,shape,format});
 }

 // The same relay for a user of an outside platform, calling from inside that platform. Such a request has no
 // visitor cookie, CSRF value or site Origin and needs none: nothing a browser adds by itself is believed here.
 // It is judged by the platform's own signed identity alone, and never falls back to an anonymous visitor.
 // path is the site's fixed route, which the token must have been issued for; a query is not part of it.
 async platformChat(siteId,platformId,headers,body,{signal,path,query=false}={}){
  const c=await this.services.authorized(siteId,'ai',headers);
  const verifier=Object.hasOwn(this.platforms,platformId)?this.platforms[platformId]:null,setting=c.config.platforms?.[platformId];
  if(!verifier||!setting?.enabled)fail('Service unavailable',403,'service_unavailable');
  // Checking a signature costs something, so an address that keeps sending bad ones waits.
  const failures='platform:refused:'+c.clientIp,refuse=()=>fail('授权校验没有通过，请刷新页面后再试',401,'platform_auth_failed');
  if(await this.services.count(c,failures)>=30)fail('请求过于频繁，请稍后重试',429,'ai_rate_limited');
  let identity;
  try{if(query)refuse();identity=await verifier.identify({authorization:headers.authorization,home:c.home,path,method:'POST',settings:setting});}
  catch(error){if(error?.code==='platform_auth_failed')await this.services.take(c,failures,1000,MINUTE,{message:'请求过于频繁，请稍后重试',code:'ai_rate_limited'});throw error;}
  const account=await this.bound(c,identity.platform,identity.subject);
  const who=account?{account,visitor:null,kind:'account',subject:'account:'+account.id,allowances:this.signedIn(c,account)}
   :{account:null,visitor:null,kind:'platform:'+identity.platform,subject:'platform:'+identity.platform+':'+identity.subject,allowances:[{period:'day',limit:setting.daily}]};
  return this.relay(c,who,body,{signal,shape:FORMATS.chat,format:'chat'});
 }

 // Whether the account has turned off keeping its conversations to improve the site's AI (site-accounts.cjs, `improve`).
 async improveOff(db,c,account){return Boolean(await one(db,'SELECT 1 AS off FROM rssd_account_improve_off WHERE "siteId"=$1 AND "accountId"=$2',c.siteId,account.id));}
 // Keeps a question and its answer: for security review, to improve the site's AI, or both. An account's row is held
 // meanwhile, so that an answer which ends while the account is deleted, or turns improving off, leaves nothing behind.
 async keep(c,who,{at,model,question,answer,agreed,review,improve}){
  const write=async db=>{
   if(who.account&&!await one(db,'SELECT id FROM rssd_accounts WHERE id=$1 FOR KEY SHARE',who.account.id))return;
   if(review)await this.compliance.review(db,c,who,{at,model,question,answer});
   if(improve&&!(who.account&&await this.improveOff(db,c,who.account)))
    await x(db,'INSERT INTO rssd_ai_conversations ("siteId",subject,"callerKind",model,"noticeVersion",question,answer) VALUES ($1,$2,$3,$4,$5,$6,$7)',c.siteId,c.hash('usage:'+who.subject),who.kind,model,agreed,question,answer);
  };
  await (who.account?this.store.transaction(write):write(this.db));
 }

 // What every caller shares once it is known who is asking: limits, allowances, the upstream request and its count.
 async relay(c,who,body,{signal,shape,format}){
  const siteId=c.siteId,at=this.services.now();
  const upstream=await one(this.db,'SELECT "baseUrl","ownKeyEndpoints" FROM rssd_ai_upstreams WHERE "orgId"=$1',c.orgId);
  if(!upstream||!c.config.sealedToken)fail('Service unavailable',403,'service_unavailable');
  // A caller's app sends conversation_consent, the version of the notice its user agreed to, with each request
  // of a user who agreed to have conversations kept to improve the site's AI. Without it none is kept. 'withdrawn' takes
  // the agreement back: what was kept of this caller is deleted, and the request asks the model nothing.
  const consent=body?.conversation_consent,caller=siteId+' '+who.subject;
  const forget=()=>x(this.db,'DELETE FROM rssd_ai_conversations WHERE "siteId"=$1 AND subject=$2',siteId,c.hash('usage:'+who.subject));
  if(consent!==undefined&&(typeof consent!=='string'||!/^[\x21-\x7e]{1,64}$/.test(consent)))fail('请求格式不正确',400,'ai_invalid_request');
  if(consent==='withdrawn'){
   await this.services.take(c,'ai:minute:'+who.subject,c.config.perMinute,MINUTE,{message:'说得太快了，请稍后再问',code:'ai_rate_limited'});
   for(const flight of this.flights)if(flight.caller===caller)flight.withdrawn=true;
   await forget();
   return {status:200,contentType:'application/json',stream:(async function*(){yield Buffer.from(JSON.stringify({conversations:'deleted'}));})()};
  }
  const {payload,own}=prepare(shape.request(body),c.config,upstream.ownKeyEndpoints);
  // request_source 'typing': the client sent this by itself while its user was typing, and nobody asked for it. Such a
  // request is never kept as a conversation or a review copy. It counts only with a client's own token: a page cannot say it.
  const typing=body?.request_source==='typing'&&Boolean(who.account?.client);
  // Where a site's sign-in page lets nobody in without agreeing (keepSignedIn), a signed-in caller has agreed and needs
  // no mark. An account that has turned improving off keeps nothing, whatever its client sends.
  const agreed=consent||(who.account&&c.config.keepSignedIn===true?'sign-in':'');
  const improve=Boolean(agreed)&&!typing&&c.config.keepConversations!==false&&!(who.account&&await this.improveOff(this.db,c,who.account));
  // Compliance records keep words only of what went to the Center's own upstream.
  const compliance=c.compliance?this.compliance:null,watched=Boolean(compliance)&&!own;
  const asked=[...payload.messages].reverse().find(message=>message?.role==='user'),question=improve||watched?storable(said(asked)):'';
  // What the prompt scan said of this request, once it has been asked.
  let scanned=null;
  const note=fields=>compliance?.note(c,who,{at,model:payload.model,ownKey:Boolean(own),source:typing?'typing':null,question,scan:scanned,...fields});
  // A paid answer names the model the caller asked for; an own-key answer keeps the caller's own.
  const mask=shape.answer(payload.stream===true,own?payload.model:reportedModel(body?.model),Boolean(own));
  await this.services.take(c,'ai:minute:'+who.subject,c.config.perMinute,MINUTE,{message:'说得太快了，请稍后再问',code:'ai_rate_limited'});
  // What this request used of the caller's allowances; given back if no answer comes.
  const taken=[];
  const take=async(key,max,period)=>{await this.services.take(c,key,max,PERIODS[period].ms,PERIODS[period]);taken.push(key);};
  // That this fails is no reason to leave the caller without an answer, or the call without its record.
  const release=()=>Promise.all(taken.splice(0).map(key=>this.services.giveBack(c,key).catch(error=>console.error('RSSD site AI allowance was not given back:',reason(error)))));
  // The same after a refusal for content, a few times a day. Who is not signed in is counted by address, since clearing cookies makes a new visitor.
  const forgive=async()=>{
   if(!taken.length)return;
   try{await this.services.take(c,'ai:refused:'+c.day+':'+(who.kind==='visitor'?'address:'+c.clientIp:who.subject),FREE_REFUSALS,PERIODS.day.ms,PERIODS.day);}catch{return;}
   await release();
  };
  if(!own){
   const closed=who.allowances.find(allowance=>allowance.limit<=0);
   if(closed&&who.kind==='visitor')fail('请登录后使用',403,'ai_sign_in_required');
   if(closed)fail(PERIODS[closed.period].message,429,PERIODS[closed.period].code);
   try{
    // Clearing cookies gives a new visitor, so anonymous use is also counted by address.
    if(who.kind==='visitor')await take('ai:address:'+c.day+':'+c.clientIp,c.config.dailyAnonymousPerAddress,'day');
    // A request must fit in every period. The longest is tried first, so a caller who is out of more than one hears of the longest wait.
    for(const {period,limit} of who.allowances)await take(counter(c,who,period),limit,period);
   }catch(error){await release();throw error;}
  }
  // A site that scans prompts shows the platform every word the caller sent, earlier messages and its own system
  // text among them, before any model sees the request, and only what the platform allows goes on. A request with
  // the caller's own key is not the site's to scan. A request without words (a picture alone) has nothing to scan.
  if(!own&&c.config.promptScan===true){
   const words=storable(callerWords(payload.messages,c.config.identity));
   if(words.trim()){
    try{scanned=this.scan?await this.scan(c,words,{signal}):{action:'unavailable',reasonCode:'not_configured',requestId:null};}
    catch{scanned={action:'unavailable',reasonCode:'failed',requestId:null};}
    if(scanned.action!=='allow'){
     // Turned down for what it says, or held for a person to look at: no model is asked, as when a model service refuses.
     if(scanned.action==='block'||scanned.action==='review'&&scanned.reasonCode!=='service_degraded'){
      await forgive();await note({outcome:'refused',code:REFUSED.code,refusal:{stage:'input',code:'prompt_scan_'+scanned.reasonCode}});
      fail(REFUSED.message,400,REFUSED.code);
     }
     // No verdict could be had. Nothing is generated without one, and the request does not count.
     await release();
     const [message,status,code]=scanned.action==='too_long'?['这段内容太长了，请分成几段再发',413,'ai_prompt_too_long']:['内容审核暂时不可用，请稍后再试',503,'ai_scan_unavailable'];
     await note({outcome:'failed',code});
     fail(message,status,code);
    }
   }
  }
  const site=this.bySite.get(siteId)||0;
  if(this.active>=this.maxStreams||site>=c.config.maxConcurrent){await release();fail('现在使用的人较多，请稍后再试',503,'ai_busy');}
  this.active++;this.bySite.set(siteId,site+1);
  const flight={caller,withdrawn:false};this.flights.add(flight);
  let open=true;const leave=()=>{if(!open)return;open=false;this.active--;const left=this.bySite.get(siteId)-1;if(left>0)this.bySite.set(siteId,left);else this.bySite.delete(siteId);};

  const controller=new AbortController(),stop=()=>controller.abort();
  if(signal){if(signal.aborted)stop();else signal.addEventListener('abort',stop,{once:true});}
  const key=own?own.key:this.services.cipher.open(c.config.sealedToken,'site-ai:'+c.orgId+':'+siteId);
  const first=setTimeout(stop,this.firstByteMs);
  const send=()=>this.fetch((own?own.baseUrl:upstream.baseUrl)+'/chat/completions',{method:'POST',redirect:'error',signal:controller.signal,
   headers:{authorization:'Bearer '+key,'content-type':'application/json',accept:payload.stream?'text/event-stream':'application/json'},body:JSON.stringify(payload)});
  let response,detail=null;
  try{
   response=await send();
   // A thinking switch turned from another format is a hint: an upstream that does not know it is asked again without it.
   if(format!=='chat'&&(payload.thinking||payload.reasoning_effort)&&[400,422].includes(response.status)){
    // Not where it refused the content: asking again would only send it once more.
    if(compliance)detail=await refusal(response);
    if(!detail?.content){await response.body?.cancel().catch(()=>{});delete payload.thinking;delete payload.reasoning_effort;detail=null;response=await send();}
   }
  }catch{
   clearTimeout(first);leave();this.flights.delete(flight);await release();if(!own)void this.log?.failure(c.orgId,'site-ai','模型上游连不上');
   await note(signal?.aborted?{outcome:'interrupted',code:'caller_left'}:{outcome:'failed',code:'ai_upstream_unreachable'});
   fail('模型服务暂时连不上，请稍后再试',502,'ai_upstream_unreachable');
  }
  clearTimeout(first);
  // For the connector list (connectors.cjs): the Center's own upstream failed when it refused the Center or
  // broke, or when its budget is spent. A request it turned down for its content, or slowed by a rate limit,
  // shows it working. A caller's own key goes to the caller's own endpoint and says nothing about the Center's.
  if(!response.ok)detail??=await refusal(response);
  const refused=compliance&&detail?.content||null,quota=Boolean(detail)&&!refused&&(response.status===402||budgetWords(detail));
  if(!own){
   // Out of budget is the owner's to act on, and is named as that: every caller is being turned away until it is topped up.
   if(quota)void this.log?.failure(c.orgId,'site-ai','模型上游的额度已用尽');
   else if(response.ok||refused||[400,404,413,422,429].includes(response.status))void this.log?.success(c.orgId,'site-ai');
   else void this.log?.failure(c.orgId,'site-ai','模型上游返回 HTTP '+response.status);
  }
  if(!response.ok){
   leave();this.flights.delete(flight);await (refused?forgive:release)();
   const [message,status,code]=refused?[REFUSED.message,400,REFUSED.code]:declined(response.status,detail,quota,own);
   await note({outcome:refused?'refused':'failed',code,refusal:refused});
   fail(message,status,code);
  }
  const reader=compliance?new AnswerWatch(payload.stream===true,improve||watched):new UsageReader(payload.stream===true,improve),self=this,deadline=this.services.now()+this.totalMs;
  // Why the answer stops, should it stop before it is finished. Until something else is known, the caller left.
  let ending='caller_left';
  // The outcome and code of the call log.
  const result=()=>reader.refusal?['refused',REFUSED.code]:reader.broken?['failed','ai_upstream_error']:reader.finished?['answered',null]:['interrupted',ending];
  const finish=async(usage=reader.end())=>{
   leave();if(signal)signal.removeEventListener('abort',stop);
   const [outcome,code]=result(),answer=storable(reader.answer),stopped=Boolean(reader.refusal);
   // A failed count must not fail an answer that was already delivered.
   try{
    await x(self.db,`INSERT INTO rssd_ai_usage ("siteId",day,subject,"signedIn",model,"ownKey",requests,"inputTokens","outputTokens","callerKind") VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8,$9)
     ON CONFLICT ("siteId",day,subject,model,"ownKey") DO UPDATE SET requests=rssd_ai_usage.requests+1,"inputTokens"=rssd_ai_usage."inputTokens"+EXCLUDED."inputTokens","outputTokens"=rssd_ai_usage."outputTokens"+EXCLUDED."outputTokens"`,
     siteId,c.day,c.hash('usage:'+who.subject),Boolean(who.account),payload.model,Boolean(own),usage?.input||0,usage?.output||0,who.kind);
   }catch(error){console.error('RSSD site AI usage was not recorded:',reason(error));}
   // What was refused is kept with its refusal alone. A review copy is kept of every other answer the caller has any of.
   const kept={improve:improve&&!flight.withdrawn&&!stopped&&Boolean(question&&answer),review:watched&&!typing&&!stopped&&(reader.given||outcome==='answered')};
   if(kept.improve||kept.review)try{
    await self.keep(c,who,{at,model:payload.model,question,answer,agreed,...kept});
    // The agreement was taken back while this was being written down.
    if(kept.improve&&flight.withdrawn)await forget();
    if(kept.improve)await self.forgetOld();
   }catch(error){console.error('RSSD site AI conversation was not kept:',reason(error));}
   self.flights.delete(flight);
   // An answer uses up no allowance if it was refused before the caller had any of it, or if it was to come whole and did not.
   if(compliance&&!reader.given){if(stopped)await forgive();else if(payload.stream!==true)await release();}
   await note({outcome,code,usage,refusal:reader.refusal,answer});
  };
  // The answer as it arrives.
  async function* parts(){
   const body=response.body.getReader();
   try{
    for(;;){
     let timer;
     const idle=new Promise(resolve=>{timer=setTimeout(()=>resolve({idle:true}),self.idleMs);});
     const part=await Promise.race([body.read(),idle]).finally(()=>clearTimeout(timer));
     if(part.idle||part.done||self.services.now()>deadline){ending=part.idle?'upstream_silent':part.done?'upstream_stopped':'time_limit';break;}
     yield part.value;
    }
   }catch(error){if(!signal?.aborted)ending='upstream_stopped';throw error;}
   finally{stop();await body.cancel().catch(()=>{});}
  }
  async function* stream(){
   try{
    for await(const part of parts()){
     const read=reader.push(part),out=mask&&read?mask.push(read):read;if(out?.byteLength)yield out;
    }
    const last=reader.rest(),out=mask&&last?mask.push(last):last;if(out?.byteLength)yield out;
    const rest=mask?.end();if(rest?.byteLength)yield rest;
   }finally{await finish();}
  }
  const contentType=shape.contentType?.(payload.stream===true)||response.headers.get('content-type')||(payload.stream?'text/event-stream':'application/json');
  // An answer that is not streamed is held until it is whole, and looked at before the caller gets a status: a refusal
  // can come as one, with HTTP 200, and one that is not whole is no answer. What the service of a caller's own key says
  // instead of an answer is passed on, as its errors are.
  if(compliance&&payload.stream!==true){
   const coming=parts(),held=[];let size=0;
   try{for(;size<=HELD;){const {done,value}=await coming.next();if(done)break;reader.push(value);held.push(value);size+=value.byteLength;}}catch{}
   if(size>HELD){
    // No refusal is that large. With the caller's own key it is passed on as it comes. A paid one is not passed on at this size in any case.
    if(own)return {status:200,contentType,stream:(async function*(){try{yield* held;yield* coming;}finally{await coming.return();ending='too_large';await finish();}})()};
    await coming.return();ending='too_large';
   }
   const usage=reader.end(),[outcome]=result();
   if(outcome!=='answered'&&!(own&&outcome==='failed')){
    await finish(usage);
    if(outcome==='refused')fail(REFUSED.message,400,REFUSED.code);
    fail('模型服务暂时不可用，请稍后再试',502,'ai_upstream_error');
   }
   for(const part of held)mask?.push(part);
   const whole=mask?mask.end():Buffer.concat(held);leave();
   // The caller has the answer before it is written down.
   return {status:200,contentType,stream:(async function*(){try{if(whole?.byteLength)yield whole;}finally{await finish(usage);}})()};
  }
  return {status:200,contentType,stream:stream()};
 }
}
// What a caller is told when an upstream did not answer: the message, the status and the code.
function declined(status,detail,quota,own){
 if(own)return [detail.message||'模型服务拒绝了这次请求',[400,401,403,404,429].includes(status)?status:502,status===401?'ai_own_key_rejected':'ai_upstream_error'];
 // The site's upstream token carries the site's budget; the upstream refuses once it is spent.
 if(status===402||status===429||quota)return ['本站的额度已用尽，请稍后再来',429,'ai_site_budget'];
 // The upstream's own words may name its model; a site's caller gets the plain reason only.
 if([400,404,413,422].includes(status))return [status===413||/context_length|too long|maximum context/i.test(detail.code+' '+detail.message)?'内容太长，请缩短后再试':'模型服务拒绝了这次请求',400,'ai_request_rejected'];
 return ['模型服务暂时不可用，请稍后再试',502,status===401||status===403?'ai_upstream_rejected':'ai_upstream_error'];
}
// What an upstream said when it refused, cut short and never passed on whole. `content`: that it was for the content, as
// refusalOf tells it, or null.
async function refusal(response){
 let text='';try{text=(await response.text()).slice(0,65536);}catch{}
 let value;try{value=JSON.parse(text);}catch{value=null;}
 const error=value&&typeof value.error==='object'&&value.error?value.error:value||{};
 const message=typeof error.message==='string'?error.message.slice(0,300):'',type=typeof error.type==='string'?error.type:'',code=typeof error.code==='string'?error.code:type;
 return {message,code,type,content:refusalOf(errorIn(value)??value)};
}
module.exports={SiteAi,settings,platformSettings,PLATFORMS,prepare,UsageReader,AnswerWatch,ModelNameMask,reportedModel,fromMessages,MessagesStream,MessagesWhole,errorBody,FORMATS,DEFAULTS,REFUSED};
