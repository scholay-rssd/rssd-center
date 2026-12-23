'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {settings,platformSettings,prepare,UsageReader,AnswerWatch,REFUSED,ModelNameMask,reportedModel,fromMessages,MessagesStream,MessagesWhole,errorBody,DEFAULTS}=require('./site-ai.cjs');

const config=settings({models:['fast','deep'],defaultModel:'fast',maxOutputTokens:1000});
const ask=(extra={})=>({messages:[{role:'user',content:'问'}],...extra});
const refused=(fn,code,status)=>assert.throws(fn,error=>error.code===code&&(!status||error.status===status),code);

test('settings fill in the defaults and refuse what a site may not set',()=>{
 assert.deepEqual(config,{models:['fast','deep'],defaultModel:'fast',visionModel:null,identity:null,disclosedModel:null,disclosedFiling:null,...DEFAULTS,maxOutputTokens:1000,platforms:{}});
 // What the site shows its users about the AI: the owner's own line for each, trimmed, and none when empty.
 assert.deepEqual([settings({disclosedModel:' 示例大模型 ',disclosedFiling:''},config).disclosedModel,settings({disclosedFiling:'  '},config).disclosedFiling],['示例大模型',null]);
 for(const disclosedModel of [5,'两\n行','x'.repeat(101)])assert.throws(()=>settings({disclosedModel},config),{code:'invalid_request'});
 assert.equal(settings({dailyAnonymous:0},config).dailyAnonymous,0);
 // A member's allowance is a setting like the signed-in one: 200 unless the owner says otherwise, and 0 is allowed.
 assert.equal(config.dailyMember,200);assert.equal(settings({dailyMember:0},config).dailyMember,0);assert.equal(settings({dailyMember:100000},config).dailyMember,100000);
 for(const dailyMember of [-1,1.5,100001,'200',null])assert.throws(()=>settings({dailyMember},config),JSON.stringify(dailyMember));
 // The periods a signed-in caller may be counted over are out of use until the owner sets them. 0 closes one, null clears it.
 const PERIODS={monthlySignedIn:3000000,memberFiveHours:100000,memberWeekly:1000000,memberMonthly:3000000};
 for(const [key,most] of Object.entries(PERIODS)){
  assert.equal(config[key],null);assert.equal(settings({[key]:0},config)[key],0);assert.equal(settings({[key]:most},config)[key],most);
  const set=settings({[key]:5},config);assert.equal(settings({},set)[key],5);assert.equal(settings({[key]:null},set)[key],null);
  for(const value of [-1,1.5,most+1,'5',true,[5]])assert.throws(()=>settings({[key]:value},config),JSON.stringify([key,value]));
 }
 // A member's periods lie one inside the other: a shorter one never allows more than a longer one, set in one save or over several.
 const member=settings({memberFiveHours:2,memberWeekly:2,memberMonthly:9},config);assert.deepEqual([member.memberFiveHours,member.memberWeekly,member.memberMonthly],[2,2,9]);
 for(const input of [{memberFiveHours:3,memberWeekly:2},{memberWeekly:3,memberMonthly:2},{memberFiveHours:3,memberMonthly:2}])refused(()=>settings(input,config),'invalid_request',400);
 refused(()=>settings({memberFiveHours:3},member),'invalid_request',400);refused(()=>settings({memberMonthly:1},member),'invalid_request',400);
 assert.equal(settings({memberWeekly:null,memberFiveHours:9},member).memberFiveHours,9);
 // What other signed-in callers have in a month is not part of that order.
 assert.equal(settings({monthlySignedIn:50},member).monthlySignedIn,50);
 assert.deepEqual(settings({},config),config);
 for(const input of [{models:[]},{models:['a','a'],defaultModel:'a'},{models:['a'],defaultModel:'b'},{models:['a'],defaultModel:'a',perMinute:0},
  {models:['a'],defaultModel:'a',dailyAnonymous:-1},{models:['a'],defaultModel:'a',maxBodyBytes:5*1024*1024},{models:['a'],defaultModel:'a',ownKey:'yes'},
  {models:['a'],defaultModel:'a',visionModel:'b'},{models:['a'],defaultModel:'a',sealedToken:'x'},{models:['a'],defaultModel:'a',upstreamToken:'x'}])assert.throws(()=>settings(input),JSON.stringify(input));
});

test('a site lists the outside platforms it lets in, each with the application the platform assigned',()=>{
 const appId='0195f3a0-0000-7000-8000-000000000001',first=settings({platforms:{linuxdo:{enabled:true,appId}}},config);
 assert.deepEqual(first.platforms,{linuxdo:{enabled:true,appId,sandbox:false,daily:100}});
 // Changing one field keeps the rest; leaving platforms out keeps them all.
 assert.deepEqual(settings({platforms:{linuxdo:{sandbox:true,daily:0}}},first).platforms,{linuxdo:{enabled:true,appId,sandbox:true,daily:0}});
 assert.deepEqual(settings({dailyAnonymous:1},first).platforms,first.platforms);
 assert.deepEqual(platformSettings({}),{});
 for(const input of [{wechat:{enabled:true,appId}},{linuxdo:{enabled:true}},{linuxdo:{enabled:true,appId:'my-app'}},{linuxdo:{enabled:'yes',appId}},{linuxdo:{appId,sandbox:1}},
  {linuxdo:{appId,daily:-1}},{linuxdo:{appId,daily:1.5}},{linuxdo:{appId,issuer:'https://other.example'}},{linuxdo:null},[]])assert.throws(()=>platformSettings(input),JSON.stringify(input));
 assert.throws(()=>settings({platforms:'linuxdo'},config));
});

test('a paid request uses the site\'s models and output limit',()=>{
 assert.equal(prepare(ask(),config,[]).payload.model,'fast');
 assert.equal(prepare(ask({model:'deep'}),config,[]).payload.model,'deep');
 assert.equal(prepare(ask({model:'someone-elses'}),config,[]).payload.model,'fast');
 const limited=prepare(ask({max_tokens:999999,max_completion_tokens:5,temperature:0.2,tools:[{type:'function'}]}),config,[]).payload;
 assert.equal(limited.max_tokens,1000);assert.equal(limited.max_completion_tokens,5);assert.equal(limited.temperature,0.2);assert.equal(limited.tools.length,1);
 // Neither the caller's label for its user nor a request for several answers is passed on.
 const plain=prepare(ask({user:'someone',n:8}),config,[]).payload;
 assert(!('user' in plain)&&!('n' in plain)&&!('stream_options' in plain));
 assert.deepEqual(prepare(ask({stream:true,stream_options:{include_usage:false,other:1}}),config,[]).payload.stream_options,{include_usage:true,other:1});
 assert(!('stream_options' in prepare(ask({stream:false,stream_options:{include_usage:true}}),config,[]).payload));
});

test('malformed and oversize requests are refused',()=>{
 for(const body of [null,[],{},{messages:[]},{messages:'hi'},ask({stream:'yes'}),ask({max_tokens:0}),ask({max_tokens:1.5})])refused(()=>prepare(body,config,[]),'ai_invalid_request',400);
 refused(()=>prepare(ask({messages:[{role:'user',content:'字'.repeat(2000)}]}),{...config,maxBodyBytes:1000},[]),'ai_request_too_large',413);
});

test('a visitor\'s own key goes only to a listed endpoint',()=>{
 const own={...config,ownKey:true},listed=['https://models.example/v1'];
 refused(()=>prepare(ask({api_key:'sk-own',base_url:listed[0]}),config,listed),'ai_own_key_disabled',403);
 const sent=prepare(ask({api_key:'sk-own',base_url:listed[0]+'/',model:'their-model',max_tokens:999999}),own,listed);
 assert.deepEqual(sent.own,{key:'sk-own',baseUrl:listed[0]});
 // Their key, their model and their limits; the key itself is not in what is sent on.
 assert.equal(sent.payload.model,'their-model');assert.equal(sent.payload.max_tokens,999999);assert(!JSON.stringify(sent.payload).includes('sk-own'));
 for(const base of ['https://elsewhere.example/v1','http://models.example/v1','https://models.example/v1/extra','https://user:pass@models.example/v1','not a url'])
  refused(()=>prepare(ask({api_key:'sk-own',base_url:base,model:'m'}),own,listed),'ai_own_key_endpoint',403);
 for(const key of ['',' has space','k'.repeat(257),5])refused(()=>prepare(ask({api_key:key,base_url:listed[0],model:'m'}),own,listed),'ai_invalid_own_key',400);
 refused(()=>prepare(ask({base_url:listed[0],model:'m'}),own,listed),'ai_invalid_own_key',400);
 refused(()=>prepare(ask({api_key:'sk-own',base_url:listed[0]}),own,listed),'ai_invalid_request',400);
});

test('usage is read from a streamed or whole answer, however it is cut into chunks',()=>{
 const encode=text=>new TextEncoder().encode(text);
 const sse='data: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":34}}\n\ndata: [DONE]\n\n';
 for(const size of [1,7,sse.length]){
  const reader=new UsageReader(true),bytes=encode(sse);
  for(let i=0;i<bytes.length;i+=size)reader.push(bytes.slice(i,i+size));
  assert.deepEqual(reader.end(),{input:12,output:34},'chunks of '+size);
 }
 const whole=new UsageReader(false);whole.push(encode('{"choices":[],"usage":{"prompt_tok'));whole.push(encode('ens":3,"completion_tokens":4}}'));
 assert.deepEqual(whole.end(),{input:3,output:4});
 const none=new UsageReader(true);none.push(encode('data: {"choices":[{"delta":{"content":"\\"usage\\" 这个词"}}]}\n\ndata: [DONE]\n\n'));assert.equal(none.end(),null);
 const broken=new UsageReader(false);broken.push(encode('not json'));assert.equal(broken.end(),null);
});

test('a picture model is used for requests that carry a picture, and only for those',()=>{
 const sees=settings({models:['fast','deep','eyes'],defaultModel:'fast',visionModel:'eyes'}),text=[{role:'user',content:'hello'}];
 const picture=[{role:'system',content:'be brief'},{role:'user',content:[{type:'text',text:'what is this?'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}];
 const model=(body,c=sees)=>prepare(body,c,[]).payload.model;
 assert.equal(model({messages:picture}),'eyes');
 assert.equal(model({messages:picture,model:'deep'}),'eyes','a picture goes to the picture model whatever was asked');
 assert.equal(model({messages:[{role:'user',content:[{type:'input_image',image_url:'https://pictures.example/a.png'}]}]}),'eyes');
 assert.equal(model({messages:text}),'fast');
 assert.equal(model({messages:text,model:'deep'}),'deep');
 assert.equal(model({messages:text,model:'eyes'}),'fast','text alone never reaches the picture model');
 assert.equal(model({messages:[{role:'user',content:[{type:'text',text:'parts without a picture'}]}]}),'fast');
 // A site whose default is its picture model uses it for everything.
 assert.equal(model({messages:text},settings({models:['eyes','deep'],defaultModel:'eyes',visionModel:'eyes'})),'eyes');
 // With no picture model the request decides, as before; settings saved before this existed read as none.
 assert.equal(model({messages:picture,model:'deep'},config),'deep');assert.equal(model({messages:picture},config),'fast');
 const {visionModel,...older}=config;assert.equal(settings({},older).visionModel,null);assert.equal(model({messages:picture},older),'fast');
 assert.equal(settings({visionModel:null},sees).visionModel,null);
 // An own key is the visitor's choice of model.
 const open=settings({models:['fast','eyes'],defaultModel:'fast',visionModel:'eyes',ownKey:true});
 assert.equal(prepare({messages:picture,model:'theirs',api_key:'sk-own',base_url:'https://own.example/v1'},open,['https://own.example/v1']).payload.model,'theirs');
});

test('an answer names the caller\'s model, never the site\'s, however it is cut into chunks',()=>{
 const encode=text=>new TextEncoder().encode(text),decode=parts=>Buffer.concat(parts.filter(Boolean).map(part=>Buffer.from(part))).toString('utf8');
 const sse='data: {"id":"c1","model":"deepseek-real","choices":[{"delta":{"content":"好"}}]}\n\n: keep-alive\n\ndata: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\ndata: [DONE]\n\n';
 const want='data: {"id":"c1","model":"xsime-ai","choices":[{"delta":{"content":"好"}}]}\n\n: keep-alive\n\ndata: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2}}\n\ndata: [DONE]\n\n';
 for(const size of [1,5,17,sse.length]){
  const mask=new ModelNameMask(true,'xsime-ai'),bytes=encode(sse),parts=[];
  for(let i=0;i<bytes.length;i+=size)parts.push(mask.push(bytes.slice(i,i+size)));
  parts.push(mask.end());
  assert.equal(decode(parts),want,'chunks of '+size);
 }
 // An unfinished last line still comes out, renamed.
 const tail=new ModelNameMask(true,'xsime-ai');assert.equal(tail.push(encode('data: {"model":"deepseek-real"}')),null);assert.equal(decode([tail.end()]),'data: {"model":"xsime-ai"}');
 // A whole answer is renamed once complete; text that is not JSON passes as it was.
 const whole=new ModelNameMask(false,'mine');whole.push(encode('{"model":"deep'));whole.push(encode('seek-real","choices":[]}'));
 assert.deepEqual(JSON.parse(decode([whole.end()])),{model:'mine',choices:[]});
 const odd=new ModelNameMask(false,'mine');odd.push(encode('not json'));assert.equal(decode([odd.end()]),'not json');
 // Lines with no model field, or the word inside content, are left byte for byte.
 const plain='data: {"choices":[{"delta":{"content":"\\"model\\" 这个词"}}]}\n\n';
 const kept=new ModelNameMask(true,'x');assert.equal(decode([kept.push(encode(plain)),kept.end()]),plain);
 assert.equal(reportedModel('xsime-ai'),'xsime-ai');for(const asked of [undefined,'',' ',5,'a'.repeat(201),'bad\nname'])assert.equal(reportedModel(asked),'default');
});

test('a messages-format request becomes the upstream\'s chat request',()=>{
 const asked=fromMessages({model:'xsime-ai',max_tokens:500,stream:true,system:[{type:'text',text:'润色'},{type:'text',text:'只回文字'}],temperature:0.3,stop_sequences:['END'],thinking:{type:'disabled'},metadata:{user_id:'x'},
  messages:[{role:'user',content:'第一句'},{role:'assistant',content:[{type:'thinking',thinking:'想过',signature:'s'},{type:'text',text:'答'}]},
   {role:'user',content:[{type:'text',text:'看图'},{type:'image',source:{type:'base64',media_type:'image/png',data:'AAAA'}}]}]});
 assert.deepEqual(asked,{model:'xsime-ai',max_tokens:500,stream:true,temperature:0.3,stop:['END'],thinking:{type:'disabled'},messages:[
  {role:'system',content:'润色\n\n只回文字'},{role:'user',content:'第一句'},{role:'assistant',content:'答'},
  {role:'user',content:[{type:'text',text:'看图'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}]});
 // The converted request still goes through the same checks, so a picture picks the picture model.
 assert.equal(prepare(asked,settings({models:['fast','eye'],defaultModel:'fast',visionModel:'eye'}),[]).payload.model,'eye');
 assert.deepEqual(fromMessages({messages:[{role:'user',content:'问'}]}),{messages:[{role:'user',content:'问'}]});
 const effort=budget=>fromMessages({messages:[{role:'user',content:'问'}],thinking:{type:'enabled',budget_tokens:budget}});
 assert.deepEqual([effort(1024).reasoning_effort,effort(4096).reasoning_effort,effort(16384).reasoning_effort],['low','high','high']);
 assert.deepEqual(effort(undefined).thinking,{type:'enabled'});assert.equal(effort(undefined).reasoning_effort,undefined);
 refused(()=>effort(0),'ai_invalid_request',400);refused(()=>effort('many'),'ai_invalid_request',400);
 const bad=body=>refused(()=>fromMessages(body),'ai_invalid_request',400);
 bad(null);bad({messages:'问'});bad({messages:[{role:'system',content:'x'}]});bad({messages:[{role:'user',content:5}]});
 bad({messages:[{role:'user',content:'问'}],tools:[]});bad({messages:[{role:'user',content:[{type:'tool_result',content:'x'}]}]});
 bad({messages:[{role:'user',content:[{type:'image',source:{type:'base64',media_type:'text/html',data:'x'}}]}]});
 bad({messages:[{role:'user',content:'问'}],thinking:{type:'sometimes'}});bad({messages:[{role:'user',content:'问'}],system:[{type:'image'}]});
});

test('a streamed answer becomes messages-format events, however it is cut into chunks',()=>{
 const encode=text=>new TextEncoder().encode(text);
 const sse=['{"id":"c","model":"deepseek-real","choices":[{"delta":{"role":"assistant","reasoning_content":"想"}}]}','{"choices":[{"delta":{"reasoning_content":"一下"}}]}',
  '{"choices":[{"delta":{"content":"好"}}]}','{"choices":[{"delta":{"content":"的"},"finish_reason":"stop"}]}','{"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":9}}','[DONE]'].map(line=>'data: '+line+'\n\n').join('');
 const events=text=>text.split('\n\n').filter(Boolean).map(block=>{const [head,data]=block.split('\n');const value=JSON.parse(data.slice(6));assert.equal(head,'event: '+value.type);return value;});
 for(const size of [1,9,sse.length]){
  const answer=new MessagesStream('xsime-ai'),bytes=encode(sse),parts=[];
  for(let i=0;i<bytes.length;i+=size)parts.push(answer.push(bytes.slice(i,i+size)));
  parts.push(answer.end());
  const got=events(Buffer.concat(parts.filter(Boolean).map(part=>Buffer.from(part))).toString('utf8'));
  assert.deepEqual(got.map(event=>event.type),['message_start','content_block_start','content_block_delta','content_block_delta','content_block_stop','content_block_start','content_block_delta','content_block_delta','content_block_stop','message_delta','message_stop'],'chunks of '+size);
  assert.equal(got[0].message.model,'xsime-ai');assert.match(got[0].message.id,/^msg_[0-9a-f]{24}$/);
  assert.deepEqual(got[1].content_block,{type:'thinking',thinking:'',signature:''});assert.deepEqual(got[3].delta,{type:'thinking_delta',thinking:'一下'});
  assert.deepEqual(got[5],{type:'content_block_start',index:1,content_block:{type:'text',text:''}});
  assert.equal(got.filter(event=>event.delta?.type==='text_delta').map(event=>event.delta.text).join(''),'好的');
  assert.deepEqual(got[9],{type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{input_tokens:7,output_tokens:9}});
  assert(!Buffer.concat(parts.filter(Boolean).map(part=>Buffer.from(part))).toString('utf8').includes('deepseek'));
 }
 // An answer cut off before it finished is reported as an error, not as a whole answer.
 const cut=new MessagesStream('m');cut.push(encode('data: {"choices":[{"delta":{"content":"半"}}]}\n\n'));
 const tail=new TextDecoder().decode(cut.end());assert.match(tail,/event: error\n/);assert(!tail.includes('message_stop'));
 // A long answer that hit its limit says so.
 const long=new MessagesStream('m'),said=new TextDecoder().decode(long.push(encode('data: {"choices":[{"delta":{"content":"长"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n')));
 assert.match(said,/"stop_reason":"max_tokens"/);assert.equal(long.end().byteLength,0,'nothing more after the end');
});

test('a whole answer becomes one messages-format answer',()=>{
 const encode=text=>new TextEncoder().encode(text);
 const whole=new MessagesWhole('xsime-ai');
 whole.push(encode('{"id":"c","model":"deepseek-real","choices":[{"message":{"role":"assistant","reasoning_content":"想","content":"好"},"finish_reason":"stop"}],'));
 whole.push(encode('"usage":{"prompt_tokens":3,"completion_tokens":4}}'));
 const value=JSON.parse(new TextDecoder().decode(whole.end()));
 assert.match(value.id,/^msg_/);
 assert.deepEqual({...value,id:0},{id:0,type:'message',role:'assistant',model:'xsime-ai',content:[{type:'thinking',thinking:'想',signature:''},{type:'text',text:'好'}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:3,output_tokens:4}});
 const broken=new MessagesWhole('m');broken.push(encode('not json'));assert.equal(JSON.parse(new TextDecoder().decode(broken.end())).type,'error');
});

test('a refusal is worded the way the route\'s callers read one',()=>{
 assert.deepEqual(errorBody('chat',429,'ai_daily_limit','今天的次数已用完'),{error:{code:'ai_daily_limit',message:'今天的次数已用完'}});
 assert.deepEqual(errorBody('messages',429,'ai_daily_limit','今天的次数已用完'),{type:'error',error:{type:'rate_limit_error',code:'ai_daily_limit',message:'今天的次数已用完'}});
 assert.equal(errorBody('messages',502,'ai_upstream_error','x').error.type,'api_error');
});

test('a site identity leads every paid request and never an own-key one', () => {
 const base=settings({models:['fast'],defaultModel:'fast'});
 assert.equal(base.identity,null);
 const who=settings({identity:'  你是犀术AI。  '},base);
 assert.equal(who.identity,'你是犀术AI。');
 assert.equal(settings({identity:'   '},base).identity,null);
 assert.equal(settings({identity:null},who).identity,null);
 assert.equal(settings({},who).identity,'你是犀术AI。');
 for(const bad of [3,'x'.repeat(4001),'a\u0000b','a\u001bb'])assert.throws(()=>settings({identity:bad},base),JSON.stringify(bad));
 assert.equal(settings({identity:'第一行\n\t第二行'},base).identity,'第一行\n\t第二行');
 const plain=prepare({messages:[{role:'user',content:'你是谁'}]},who,[]).payload.messages;
 assert.deepEqual(plain,[{role:'system',content:'你是犀术AI。'},{role:'user',content:'你是谁'}]);
 const joined=prepare({messages:[{role:'system',content:'只用中文'},{role:'user',content:'hi'}]},who,[]).payload.messages;
 assert.deepEqual(joined,[{role:'system',content:'你是犀术AI。\n\n只用中文'},{role:'user',content:'hi'}]);
 const parts=[{role:'system',content:[{type:'text',text:'x'}]},{role:'user',content:'hi'}];
 assert.deepEqual(prepare({messages:parts},who,[]).payload.messages,[{role:'system',content:'你是犀术AI。'},...parts]);
 assert.deepEqual(prepare({messages:[{role:'user',content:'hi'}]},base,[]).payload.messages,[{role:'user',content:'hi'}]);
 const mine=settings({ownKey:true},who);
 const own=prepare({api_key:'sk-test',base_url:'https://api.example.com/v1',model:'m',messages:[{role:'user',content:'hi'}]},mine,['https://api.example.com/v1']).payload.messages;
 assert.deepEqual(own,[{role:'user',content:'hi'}]);
});

const encode=text=>new TextEncoder().encode(text),decode=parts=>new TextDecoder().decode(Buffer.concat(parts.map(part=>Buffer.from(part))));
test('a watched answer passes on line by line, and only a refusal for content becomes the fixed error',()=>{
 const piece=(content,finish=null)=>'data: '+JSON.stringify({choices:[{delta:{content},finish_reason:finish}]})+'\n\n',refusing='data: '+JSON.stringify({error:{code:'data_inspection_failed',type:'data_inspection_failed',message:'Output data may contain inappropriate content.'}})+'\n\n';
 const usage='data: '+JSON.stringify({choices:[],usage:{prompt_tokens:3,completion_tokens:4}})+'\n\n',done='data: [DONE]\n\n',fixed='data: '+JSON.stringify({error:REFUSED})+'\n\n';
 // Read in pieces of a size, so that a line and a character are cut anywhere.
 const watch=(sse,size,keep=true)=>{
  const answer=new AnswerWatch(true,keep),bytes=encode(sse),parts=[];
  for(let at=0;at<bytes.length;at+=size)parts.push(answer.push(bytes.slice(at,at+size)));
  parts.push(answer.rest());return {answer,usage:answer.end(),text:decode(parts.filter(Boolean))};
 };
 for(const size of [1,7,64,100000]){
  // A whole answer: every byte as it came, comments, blank lines and carriage returns included.
  const plain=': keep-alive\r\n\r\n'+piece('你')+piece('好 \\"error\\" 🙂')+piece('','stop')+usage+done,whole=watch(plain,size);
  assert.equal(whole.text,plain);assert.deepEqual([whole.answer.refusal,whole.answer.broken,whole.answer.finished,whole.answer.given],[null,false,true,true]);assert.equal(whole.answer.answer,'你好 \\"error\\" 🙂');assert.deepEqual(whole.usage,{input:3,output:4});
  // Stopped for its content after some words: the caller gets the fixed error once, and still the count and the end.
  const stopped=watch(piece('前半')+refusing+refusing+usage+done,size);
  assert.equal(stopped.text,piece('前半')+fixed+'\n\n'+usage+done);assert.deepEqual(stopped.answer.refusal,{stage:'output',code:'data_inspection_failed'});assert.equal(stopped.answer.answer,'前半');assert.deepEqual(stopped.usage,{input:3,output:4});
  // The filter's own finish reason, on a line the service did not end.
  const filtered=watch(piece('前')+'data: '+JSON.stringify({choices:[{delta:{content:'半'},finish_reason:'content_filter'}]}),size);
  // What stands on the line that refuses is on record, and the caller has none of it.
  assert.equal(watch('data: '+JSON.stringify({choices:[{delta:{content:'半'},finish_reason:'content_filter'}]})+'\n\n',size).answer.given,false);
  assert.equal(filtered.text,piece('前')+fixed);assert.deepEqual(filtered.answer.refusal,{stage:'output',code:'content_filter'});assert.equal(filtered.answer.answer,'前半');
  // Any other error passes as it came.
  const broken='data: {"error":{"message":"server on fire"}}\n\n',failed=watch(piece('半')+broken,size);
  assert.equal(failed.text,piece('半')+broken);assert.deepEqual([failed.answer.refusal,failed.answer.broken,failed.answer.finished],[null,true,false]);
  // Cut off, which the closing line does not hide, and a finish reason without the closing line.
  for(const cut of [piece('半'),piece('半')+done,piece('半','')+usage+done,done])assert.equal(watch(cut,size).answer.finished,false,cut);
  assert.equal(watch(piece('','length'),size).answer.finished,true);
  // An error written down without "data:", after a stream that was begun to be kept open: told apart as any other, and told in a form a stream's reader takes.
  const bare='{"error":{"code":"data_inspection_failed","message":"Input data may contain inappropriate content."}}',ping=': PING\n\n';
  for(const end of ['','\n']){const old=watch(ping+bare+end,size);assert.equal(old.text,ping+fixed);assert.deepEqual([old.answer.refusal,old.answer.given],[{stage:'input',code:'data_inspection_failed'},false]);}
  assert.deepEqual([watch(ping+'{"error":{"message":"server on fire"}}',size).text,watch(ping+'{"error":{"message":"server on fire"}}',size).answer.broken],[ping+'{"error":{"message":"server on fire"}}',true]);
  // A service that answers whole though a stream was asked for.
  const lump=JSON.stringify({choices:[{message:{role:'assistant',content:'整段'},finish_reason:'stop'}]}),lumped=watch(lump,size);assert.equal(lumped.text,lump);assert.deepEqual([lumped.answer.answer,lumped.answer.finished,lumped.answer.given],['整段',true,true]);
 }
 // What counts as some of the answer: words, the thinking before them, a call of a tool. A piece that only opens the answer is none of it.
 for(const [delta,given] of [[{role:'assistant',content:''},false],[{role:'assistant',content:null,tool_calls:[]},false],[{content:'好'},true],[{content:null,reasoning_content:'想'},true],[{reasoning:'想'},true],[{tool_calls:[{index:0,function:{name:'f'}}]},true]])
  assert.equal(watch('data: '+JSON.stringify({choices:[{delta}]})+'\n\n',100000).answer.given,given,JSON.stringify(delta));
 // Where the connection broke, a last line that had come whole still says why.
 for(const line of ['data: {"error":{"code":"data_inspection_failed","message":""}}','{"error":{"code":"data_inspection_failed","message":""}}']){const lost=new AnswerWatch(true,true);assert.equal(lost.push(encode(line)),null);lost.end();assert(lost.refusal,line);}
 // A line too long to hold is passed on as it comes, and reading it takes no longer than its length.
 const long='data: '+'长'.repeat(400000)+'\n\n'+piece('好','stop'),began=process.hrtime.bigint(),large=watch(long,1000);
 assert.equal(large.text,long);assert.equal(large.answer.answer,'好');
 const held=new AnswerWatch(true,true);let kept=0;for(let i=0;i<4000;i++){const out=held.push(new Uint8Array(4096).fill(97));if(!out)kept=Math.max(kept,held.text.length);}
 assert(kept<=1048576,String(kept));assert(Number(process.hrtime.bigint()-began)/1e6<5000);
 // Without keeping, the words are not read; how it ended is.
 const own=watch(piece('前半')+refusing,100000,false).answer;assert.equal(own.answer,'');assert(own.refusal);
 // A whole answer.
 const read=value=>{const answer=new AnswerWatch(false,true);assert.equal(answer.push(encode(JSON.stringify(value))).byteLength>0,true);const usage=answer.end();return [answer.refusal,answer.broken,answer.finished,answer.answer,usage];};
 assert.deepEqual(read({choices:[{message:{content:'整段'}}],usage:{prompt_tokens:1,completion_tokens:2}}),[null,false,true,'整段',{input:1,output:2}]);
 assert.deepEqual(read({error:{code:'data_inspection_failed',message:'Input data may contain inappropriate content.'}}),[{stage:'input',code:'data_inspection_failed'},false,false,'',null]);
 assert.deepEqual(read({choices:[{message:{content:'半'},finish_reason:'content_filter'}]}),[{stage:'output',code:'content_filter'},false,false,'半',null]);
 assert.deepEqual(read({error:{message:'x'}}).slice(0,3),[null,true,false]);assert.deepEqual(read({}).slice(0,3),[null,true,false]);
});

test('the messages format tells a refusal for content from any other error, and what is for the Center alone is not sent on',()=>{
 const told=error=>{const answer=new MessagesStream('m'),text=decode([answer.push(encode('data: '+JSON.stringify({error})+'\n\n')),answer.end()].filter(Boolean));return JSON.parse(/event: error\ndata: (.*)/.exec(text)[1]);};
 assert.deepEqual(told(REFUSED),{type:'error',error:{type:'invalid_request_error',code:'ai_content_refused',message:REFUSED.message}});
 assert.deepEqual(told({code:'data_inspection_failed',message:'x'}),{type:'error',error:{type:'api_error',message:'模型服务出错了，请重试'}});
 const config=settings({models:['fast'],defaultModel:'fast'}),messages=[{role:'user',content:'问'}];
 for(const source of ['typing','other',7,null])assert.deepEqual(prepare({messages,request_source:source,conversation_consent:'n'},config,[]).payload,{messages,model:'fast'});
 assert.equal('request_source' in fromMessages({messages,request_source:'typing'}),false);
});
