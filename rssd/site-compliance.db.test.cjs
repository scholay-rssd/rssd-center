'use strict';
// Needs a dedicated rssd_*test Postgres database (RSSD_TEST_DATABASE_URL or _FILE), as in CI. The model service is a double
// that replays the shapes a refusal takes (content-refusal.cjs); no refused content is needed for that, and none is here.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const {open,setup,beside,prompt,refused,device,PASSWORD,NOW,DAY,HOUR}=require('./site-clients.test.fixture.cjs');
const {SiteAi,REFUSED}=require('./site-ai.cjs'),{SiteRecords}=require('./site-records.cjs'),{SiteCompliance}=require('./site-compliance.cjs');
let base;before(async()=>{base=await open();});after(async()=>{if(base)await base.close();});
const rows=(sql,...args)=>base.db.$queryRawUnsafe(sql,...args);

const TABLES=['rssd_ai_reviews','rssd_ai_refusals','rssd_ai_calls'];
const chunk=(content,finish=null)=>'data: '+JSON.stringify({choices:[{delta:content===null?{}:{content},finish_reason:finish}]})+'\n\n',DONE='data: [DONE]\n\n';
const USAGE='data: '+JSON.stringify({choices:[],usage:{prompt_tokens:10,completion_tokens:20}})+'\n\n';
const INSPECTED=side=>({error:{message:side+' data may contain inappropriate content. For details, see: https://help.aliyun.com/zh/model-studio/error-code#inappropriate-content',type:'data_inspection_failed',param:'None',code:'data_inspection_failed'},id:'chatcmpl-1',request_id:'1'});
const line=value=>'data: '+JSON.stringify(value)+'\n\n';
const stream=(...parts)=>()=>new Response(parts.join(''),{headers:{'content-type':'text/event-stream'}});
const answers=stream(chunk('好'),chunk(null,'stop'),USAGE,DONE);
const json=(value,status=200)=>()=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
const read=async answer=>{let text='';for await(const part of answer.stream)text+=Buffer.from(part).toString('utf8');return text;};

// An answer that says its first word, and the rest once it is told to.
function paused(f){
 let go;const wait=new Promise(resolve=>{go=resolve;}),text=part=>new TextEncoder().encode(part);
 f.reply(()=>new Response(new ReadableStream({async start(controller){controller.enqueue(text(chunk('半')));await wait;controller.enqueue(text(chunk('句','stop')+DONE));controller.close();}}),{headers:{'content-type':'text/event-stream'}}));
 return go;
}

// An organization with a site whose accounts, clients and AI are on, a period of 190 days, and compliance records on unless a test says otherwise.
async function start({on=true,days=190,ai:given={},options={}}={}){
 const f=await setup(base.db,base.store),site=await f.site(),{siteId}=site,calls=[];let reply=answers;
 const records=new SiteRecords(base.store,f.services),compliance=new SiteCompliance(base.store,f.services);
 const ai=new SiteAi(base.store,f.services,{compliance,identify:(c,headers,cookies)=>f.accounts.identify(c,headers,cookies),platforms:{linuxdo:{identify:async()=>({platform:'linuxdo',subject:'4321'})}},
  fetchImpl:async(url,init)=>{const call={url,body:JSON.parse(init.body),signal:init.signal};calls.push(call);return reply(call);},...options});
 await ai.saveUpstream(f.owner,{baseUrl:'http://aggregator.internal:3000/v1',ownKeyEndpoints:['https://models.example/v1']});
 const save=settings=>ai.save(f.owner,siteId,{workspaceId:'research',enabled:true,upstreamToken:'sk-site-upstream-token',settings:{models:['fast'],defaultModel:'fast',dailyAnonymous:100,dailySignedIn:100,dailyAnonymousPerAddress:1000,perMinute:600,ownKey:true,
  platforms:{linuxdo:{enabled:true,appId:'0'.repeat(8)+'-0000-4000-8000-'+'0'.repeat(12)}},...given,...settings}});
 await save({});
 if(days)await records.save(f.owner,{days});
 const turn=enabled=>compliance.save(f.owner,siteId,{enabled});
 if(on)await turn(true);
 // The proxy names the port the visitor came from, where it is set up to.
 const from=(ip='203.0.113.7',port='51234')=>({...site.proxy(ip),...(port===null?{}:{'x-rssd-client-port':port})});
 const ask=(headers,cookies,body={},more)=>ai.chat(siteId,headers,cookies,{messages:[{role:'system',content:'规则'},{role:'user',content:'早先的话'},{role:'assistant',content:'答'},{role:'user',content:'问'}],stream:true,...body},more);
 const visitor=async()=>{const session=await ai.session(siteId,from(),{}),cookies={[session.cookie.name]:session.cookie.value},headers={...from(),origin:'https://site.example','x-rssd-csrf':session.body.csrf};return {ask:(body,more)=>ask(headers,cookies,body,more),session:async()=>(await ai.session(siteId,headers,cookies)).body};};
 // A reader signed in on the site's page, and in a client.
 const reader=async()=>{
  const user=await site.browser(),client=await user.signIn(),headers=port=>({...client.headers(),...(port===null?{}:{'x-rssd-client-port':port??'40001'})});
  return {...user,client,ask:(body,more)=>ask(headers(),{},body,more),page:(body,more)=>ask({...user.headers,'x-rssd-client-port':'40002'},user.cookies,body,more),
   improve:async(agree,extra={})=>(await f.accounts.improve(siteId,headers(),{},{agree,...extra})).body,improveOnPage:async(agree,extra={})=>(await f.accounts.improve(siteId,user.headers,user.cookies,{agree,...extra})).body,
   me:async()=>(await f.accounts.me(siteId,client.headers())).body.account,remaining:async()=>(await ai.session(siteId,client.headers(),{})).body.remaining};
 };
 const platform=body=>ai.platformChat(siteId,'linuxdo',from(),{messages:[{role:'user',content:'问'}],stream:true,...body},{path:'/x'});
 return {...f,here:site,siteId,ai,records,compliance,calls,save,turn,from,visitor,reader,platform,reply:value=>{reply=value;},
  rows:table=>rows(`SELECT * FROM ${table} WHERE "siteId"=$1 ORDER BY id`,siteId),
  reviews:async()=>(await rows('SELECT * FROM rssd_ai_reviews WHERE "siteId"=$1 ORDER BY id',siteId)),
  refusals:async()=>(await rows('SELECT * FROM rssd_ai_refusals WHERE "siteId"=$1 ORDER BY id',siteId)),
  log:async()=>(await rows('SELECT * FROM rssd_ai_calls WHERE "siteId"=$1 ORDER BY id',siteId)),
  conversations:async()=>(await rows('SELECT * FROM rssd_ai_conversations WHERE "siteId"=$1 ORDER BY id',siteId)),
  trail:async action=>(await rows('SELECT actor,action,payload FROM rssd_audit WHERE "orgId"=$1 AND action LIKE $2 ORDER BY "createdAt",id',f.owner.orgId,action))};
}

test('a site whose switch is off records nothing, and answers exactly as before',async()=>{
 const f=await start({on:false,ai:{keepSignedIn:true}}),user=await f.reader(),visitor=await f.visitor();
 await read(await user.ask());await read(await visitor.ask());await read(await f.platform());await read(await user.ask({api_key:'sk-own',base_url:'https://models.example/v1',model:'mine'}));
 // A refusal is told from no other request the service turned down, and in a stream the service's own line passes on.
 f.reply(json(INSPECTED('Input'),400));await assert.rejects(user.ask(),{code:'ai_request_rejected',status:400,message:'模型服务拒绝了这次请求'});
 f.reply(stream(chunk('半'),line(INSPECTED('Output')),DONE));assert.equal(await read(await visitor.ask()),chunk('半')+line(INSPECTED('Output'))+DONE);
 f.reply(json(INSPECTED('Output')));assert.deepEqual(JSON.parse(await read(await visitor.ask({stream:false}))),INSPECTED('Output'));
 for(const table of TABLES)assert.deepEqual(await f.rows(table),[],table);
 // The switch is the site's own: another site of the organization has it on, and this one still records nothing.
 const other=await f.site();await f.compliance.save(f.owner,other.siteId,{enabled:true});f.reply(answers);await read(await user.ask());
 for(const table of TABLES)assert.deepEqual(await f.rows(table),[],table);
 // Nor do the rows of the accounts' own doings say where they came from.
 for(const row of await f.trail('account.%'))assert(!('ip' in row.payload)&&!('port' in row.payload),row.action);
 // Turned on and off again, it is as before.
 await f.turn(true);await read(await user.ask());await f.turn(false);await read(await user.ask());
 assert.deepEqual((await Promise.all(TABLES.map(f.rows))).map(list=>list.length),[1,0,1]);
});

test('with the switch on every answered question is kept for review, signed in or not, and nothing of one with the caller\'s own key',async()=>{
 const f=await start(),user=await f.reader(),visitor=await f.visitor();
 await read(await user.ask());await read(await user.page({messages:[{role:'user',content:[{type:'text',text:'这是什么'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}]}));
 await read(await visitor.ask());await read(await f.platform());
 const own={api_key:'sk-own-key',base_url:'https://models.example/v1',model:'mine'};
 await read(await user.ask(own));await read(await visitor.ask(own));
 const kept=await f.reviews();
 assert.deepEqual(kept.map(row=>[row.callerKind,row.accountId,row.client,row.model,row.question,row.answer]),[['account',user.accountId,'ime','fast','问','好'],['account',user.accountId,null,'fast','这是什么','好'],['visitor',null,null,'fast','问','好'],['platform:linuxdo',null,null,'fast','问','好']]);
 // The caller is the same hash as in the counts and in what is kept to improve the AI.
 const counted=new Set((await rows('SELECT DISTINCT subject FROM rssd_ai_usage WHERE "siteId"=$1',f.siteId)).map(row=>row.subject));assert(kept.every(row=>counted.has(row.subject)));assert.equal(kept[0].subject,kept[1].subject);
 assert(kept.every(row=>new Date(row.at).getTime()===f.now()));
 // Neither the system text, earlier turns, the picture, an address nor a key is in any of the tables.
 for(const table of TABLES){const text=JSON.stringify(await f.rows(table));assert(!/规则|早先|AAAA|sk-own|mail\.example/.test(text),table);}
 // Nobody agreed to anything here, and nothing is kept to improve the AI.
 assert.deepEqual(await f.conversations(),[]);
 // One that was not streamed, one that answered without words, one cut at 20,000 characters.
 f.reply(json({choices:[{message:{content:'整段'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:2}}));await read(await user.ask({stream:false}));
 f.reply(stream(chunk(null,'length'),DONE));await read(await user.ask());
 f.reply(stream(chunk('长'.repeat(15000)),chunk('长'.repeat(15000),'stop'),DONE));await read(await user.ask({messages:[{role:'user',content:'问'.repeat(30000)}]}));
 const more=(await f.reviews()).slice(4);assert.deepEqual(more.map(row=>[row.question.length,row.answer.length]),[[1,2],[1,0],[20000,20000]]);
 assert.equal(f.ai.active,0);
});

test('a refusal that comes as an HTTP error gets the one fixed code and leaves one record, in whichever shape it comes',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader(),visitor=await f.visitor();
 const shapes=[
  [400,INSPECTED('Input'),'input','data_inspection_failed'],
  // The provider's own format, with and without the aggregator in between, which loses the code and keeps the words.
  [400,{code:'DataInspectionFailed',message:'Output data may contain inappropriate content.',request_id:'1'},'output','DataInspectionFailed'],
  [400,{error:{message:'Input or output data may contain inappropriate content. (request id: 1)',type:'bad_response_status_code',param:'',code:'bad_response_status_code'}},'unknown','bad_response_status_code'],
  // The aggregator's own word check: HTTP 500 in the versions that have it.
  [500,{error:{message:'user sensitive words detected',type:'new_api_error',param:'',code:'sensitive_words_detected'}},'input','sensitive_words_detected'],
 ];
 const before=await user.remaining();
 for(const [index,[status,body,stage,code]] of shapes.entries()){
  f.reply(json(body,status));
  await assert.rejects(user.ask({stream:index%2===0}),error=>{assert.deepEqual([error.code,error.status,error.message],[REFUSED.code,400,REFUSED.message]);return true;});
  const row=(await f.refusals()).at(-1);assert.equal((await f.refusals()).length,index+1);
  assert.deepEqual([row.accountId,row.subject,row.callerKind,row.client,row.ip,row.port,row.model,row.ownKey,row.source,row.stage,row.code,row.question,row.answer],[user.accountId,null,'account','ime','198.51.100.77',40001,'fast',false,null,stage,code,'问','']);
 }
 assert.equal(await user.remaining(),before);
 // The messages format says it in its own shape, and one that was refused is not sent once more without the thinking switch.
 const sent=f.calls.length;f.reply(json(INSPECTED('Input'),400));
 await refused(f.ai.chat(f.siteId,user.client.headers(),{},{max_tokens:100,messages:[{role:'user',content:'问'}],thinking:{type:'enabled'}},{format:'messages'}),REFUSED.code,400);assert.equal(f.calls.length,sent+1);
 // A visitor is on record by the hash alone.
 await refused(visitor.ask(),REFUSED.code,400);
 const last=(await f.refusals()).at(-1);assert.equal(last.accountId,null);assert.match(last.subject,/^[0-9a-f]{64}$/);assert.deepEqual([last.callerKind,last.ip,last.port],['visitor','203.0.113.7',51234]);
 // With the caller's own key there is a record, without the words.
 await refused(user.ask({api_key:'sk-own-key',base_url:'https://models.example/v1',model:'mine'}),REFUSED.code,400);
 const own=(await f.refusals()).at(-1);assert.deepEqual([own.ownKey,own.model,own.question,own.answer],[true,'mine','','']);
 // Nothing of a refused request is kept anywhere else, and each made one line in the log.
 assert.deepEqual(await f.reviews(),[]);assert.deepEqual(await f.conversations(),[]);
 assert.deepEqual((await f.log()).map(row=>[row.outcome,row.code]),Array(shapes.length+3).fill(['refused',REFUSED.code]));
 // Other requests the service turned down keep their codes and leave no such record.
 const count=(await f.refusals()).length;
 for(const [status,body,code] of [[400,{error:{message:'messages too long',code:'context_length_exceeded'}},'ai_request_rejected'],[400,{error:{message:'content field is a required field',code:'invalid_parameter_error'}},'ai_request_rejected'],
  [429,{error:{message:'Too many requests',code:'throttling.data_inspection'}},'ai_site_budget'],[502,{error:{message:'Content moderation service unavailable.',code:'internal_error.data_inspection'}},'ai_upstream_error'],[401,{error:{message:'bad key'}},'ai_upstream_rejected']]){
  f.reply(json(body,status));await refused(user.ask(),code);assert.deepEqual([(await f.log()).at(-1).outcome,(await f.log()).at(-1).code],['failed',code]);
 }
 assert.equal((await f.refusals()).length,count);assert.equal(f.ai.active,0);
});

test('a refusal in the middle of a streamed answer ends it with the same code, and what was said by then goes into its one record',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader(),fixed=line({error:REFUSED});
 // The service's own words, which could name its model, are not passed on.
 f.reply(stream(chunk('前半'),chunk('句'),line(INSPECTED('Output')),USAGE,DONE));
 assert.equal(await read(await user.ask()),chunk('前半')+chunk('句')+fixed+USAGE+DONE);
 f.reply(stream(chunk('前半'),chunk(null,'content_filter'),DONE));assert.equal(await read(await user.ask()),chunk('前半')+fixed+DONE);
 // In the messages format it is that format's error event.
 f.reply(stream(chunk('前半'),line(INSPECTED('Output')),DONE));
 const told=await read(await f.ai.chat(f.siteId,user.client.headers(),{},{max_tokens:100,stream:true,messages:[{role:'user',content:'问'}]},{format:'messages'}));
 assert.match(told,/"text":"前半"/);assert.match(told,/event: error\n/);assert.deepEqual(JSON.parse(/event: error\ndata: (.*)/.exec(told)[1]).error,{type:'invalid_request_error',...REFUSED});assert(!told.includes('message_stop'));
 assert.deepEqual((await f.refusals()).map(row=>[row.stage,row.code,row.question,row.answer]),[['output','data_inspection_failed','问','前半句'],['output','content_filter','问','前半'],['output','data_inspection_failed','问','前半']]);
 assert.deepEqual((await f.log()).map(row=>[row.outcome,row.code,row.inputTokens&&Number(row.inputTokens),row.outputTokens&&Number(row.outputTokens)]),[['refused',REFUSED.code,10,20],['refused',REFUSED.code,null,null],['refused',REFUSED.code,null,null]]);
 // Its words are with the refusal and nowhere else, also for an account whose conversations are kept.
 assert.deepEqual(await f.reviews(),[]);assert.deepEqual(await f.conversations(),[]);
 // One that began uses up the allowance as any answer does; one refused before the first word does not.
 const before=await user.remaining();f.reply(stream(line(INSPECTED('Input')),DONE));assert.equal(await read(await user.ask()),fixed+DONE);assert.equal(await user.remaining(),before);
 f.reply(stream(chunk('前'),line(INSPECTED('Output')),DONE));await read(await user.ask());assert.equal(await user.remaining(),before-1);
 // With the caller's own key: the same code, a record without words.
 assert.equal(await read(await user.ask({api_key:'sk-own-key',base_url:'https://models.example/v1',model:'mine'})),chunk('前')+fixed+DONE);
 const own=(await f.refusals()).at(-1);assert.deepEqual([own.ownKey,own.question,own.answer],[true,'','']);assert.equal(f.ai.active,0);
});

test('a refusal sent as a whole answer with HTTP 200 is answered as a refusal, and an answer that never became whole as an error',async()=>{
 const f=await start(),user=await f.reader(),before=await user.remaining(),counted=async()=>(await rows('SELECT sum(requests)::integer AS n,sum("outputTokens")::integer AS words FROM rssd_ai_usage WHERE "siteId"=$1',f.siteId))[0];
 for(const [value,stage,answer] of [[INSPECTED('Output'),'output',''],[{choices:[{message:{content:'前半'},finish_reason:'content_filter'}],usage:{prompt_tokens:3,completion_tokens:4}},'output','前半']]){
  f.reply(json(value));await refused(user.ask({stream:false}),REFUSED.code,400);
  const row=(await f.refusals()).at(-1);assert.deepEqual([row.stage,row.question,row.answer],[stage,'问',answer]);
 }
 // What the service counted for a refused answer it is paid for, and so it is in the site's own count.
 assert.equal(Number((await f.log()).at(-1).outputTokens),4);assert.equal((await f.refusals()).length,2);assert.deepEqual(await counted(),{n:2,words:4});
 f.reply(json({object:'error'}));await refused(user.ask({stream:false}),'ai_upstream_error',502);
 f.reply(()=>new Response('{"choices":[{"mess',{headers:{'content-type':'application/json'}}));await refused(user.ask({stream:false}),'ai_upstream_error',502);
 f.reply(()=>new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('{"choices"'));controller.error(Error('broke'));}}),{headers:{'content-type':'application/json'}}));await refused(user.ask({stream:false}),'ai_upstream_error',502);
 const pieces=(...sizes)=>()=>new Response(new ReadableStream({pull(controller){const size=sizes.shift();if(size===undefined)controller.close();else controller.enqueue(new Uint8Array(size).fill(97));}}),{headers:{'content-type':'application/json'}});
 f.reply(pieces(8388608,1,5));await refused(user.ask({stream:false}),'ai_upstream_error',502);
 assert.deepEqual((await f.log()).slice(2).map(row=>[row.outcome,row.code]),[['failed','ai_upstream_error'],['interrupted','upstream_stopped'],['interrupted','upstream_stopped'],['interrupted','too_large']]);
 assert.equal(await user.remaining(),before);assert.deepEqual(await f.reviews(),[]);assert.equal(f.ai.active,0);
 // A whole answer passes as it did: the caller's own word for the model, and nothing else changed.
 f.reply(json({id:'1',model:'fast',choices:[{message:{content:'整段'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:2}}));
 const answer=await user.ask({stream:false,model:'xsime-ai'});assert.equal(answer.contentType,'application/json');assert.deepEqual(JSON.parse(await read(answer)),{id:'1',model:'xsime-ai',choices:[{message:{content:'整段'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:2}});
 assert.equal((await f.reviews()).length,1);assert.deepEqual(await counted(),{n:7,words:6});
 // With the caller's own key a refusal gets the same code. Whatever else its service says passes on as it came, at any size.
 const own={stream:false,api_key:'sk-own-key',base_url:'https://models.example/v1',model:'mine'},had=(await f.log()).length;
 f.reply(json(INSPECTED('Output')));await refused(user.ask(own),REFUSED.code,400);const row=(await f.refusals()).at(-1);assert.deepEqual([row.ownKey,row.question,row.answer],[true,'','']);
 for(const value of [{error:{message:'no such model'}},{choices:[{message:{content:'整段'}}]}]){f.reply(json(value));assert.deepEqual(JSON.parse(await read(await user.ask(own))),value);}
 f.reply(()=>new Response('{"choices":[{"mess',{headers:{'content-type':'application/json'}}));await refused(user.ask(own),'ai_upstream_error',502);
 f.reply(pieces(8388608,1,5));assert.equal((await read(await user.ask(own))).length,8388614);
 assert.deepEqual((await f.log()).slice(had).map(row=>[row.outcome,row.code]),[['refused',REFUSED.code],['failed','ai_upstream_error'],['answered',null],['interrupted','upstream_stopped'],['interrupted','too_large']]);
 assert.equal((await f.reviews()).length,1);assert.equal(f.ai.active,0);assert.equal(f.ai.flights.size,0);
});

test('five refusals a day use up nothing, and any more do, so that nobody fills the records for free',async()=>{
 const f=await start(),user=await f.reader(),other=await f.reader(),[first,second]=[await f.visitor(),await f.visitor()],left=await user.remaining();
 const refuse=async(who,times)=>{for(let i=0;i<times;i++){f.reply(i%2?json(INSPECTED('Input'),400):stream(line(INSPECTED('Input')),DONE));await who.ask().then(read,error=>assert.equal(error.code,REFUSED.code));}};
 await refuse(user,5);assert.equal(await user.remaining(),left);
 await refuse(user,3);assert.equal(await user.remaining(),left-3);assert.equal((await f.refusals()).length,8);
 // Anybody else has five of their own. Visitors share theirs by address, since clearing cookies makes a new one.
 await refuse(other,5);assert.equal(await other.remaining(),left);
 await refuse(first,3);await refuse(second,2);assert.deepEqual([(await first.session()).remaining,(await second.session()).remaining],[100,100]);
 await refuse(second,1);assert.deepEqual([(await first.session()).remaining,(await second.session()).remaining],[100,99]);
 // Whatever else goes wrong is no refusal and costs nothing, however often.
 f.reply(json({error:{message:'x'}},500));for(let i=0;i<7;i++)await refused(user.ask(),'ai_upstream_error',502);assert.equal(await user.remaining(),left-3);
 // The next day it is five again.
 f.advance(DAY);await user.client.refresh();await refuse(user,5);assert.equal(await user.remaining(),100);await refuse(user,1);assert.equal(await user.remaining(),99);
});

test('an answer is with the caller before it is written down, and a record or a count that fails changes nothing for the caller',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader(),whole=json({choices:[{message:{content:'整段'},finish_reason:'stop'}]});
 // While somebody holds the table of calls, the answer has come and its line has not.
 f.reply(whole);const holder=await beside(base.pool);
 try{
  await holder.query('LOCK TABLE rssd_ai_calls IN EXCLUSIVE MODE');
  const asking=user.ask({stream:false});assert(await prompt(asking),'The answer waits for its records');
  const parts=(await asking).stream[Symbol.asyncIterator]();assert.match(Buffer.from((await parts.next()).value).toString(),/整段/);assert.equal(f.ai.active,0);
  const rest=parts.next();await holder.blocked();assert.deepEqual(await f.log(),[]);await holder.end();assert.equal((await rest).done,true);
 }finally{await holder.end();}
 assert.deepEqual((await f.log()).map(row=>row.outcome),['answered']);
 // An allowance that cannot be given back: the caller hears what happened to the request, and the records have it.
 const give=f.services.giveBack,{error:real}=console,lines=[];f.services.giveBack=async()=>{throw Object.assign(Error('秘密'),{code:'P2024'});};console.error=(...args)=>{lines.push(args.map(String).join(' '));};
 try{
  f.reply(json(INSPECTED('Input'),400));await refused(user.ask(),REFUSED.code,400);
  f.reply(stream(line(INSPECTED('Input')),DONE));assert.equal(await read(await user.ask()),line({error:REFUSED})+DONE);
  f.reply(json({error:{message:'x'}},500));await refused(user.ask(),'ai_upstream_error',502);
  f.reply(()=>{throw Error('connect refused');});await refused(user.ask(),'ai_upstream_unreachable',502);
  f.reply(json({object:'error'}));await refused(user.ask({stream:false}),'ai_upstream_error',502);
 }finally{f.services.giveBack=give;console.error=real;}
 assert.deepEqual((await f.log()).slice(1).map(row=>row.outcome),['refused','refused','failed','failed','failed']);assert.equal((await f.refusals()).length,2);
 assert.deepEqual(lines,Array(5).fill('RSSD site AI allowance was not given back: P2024'));assert.deepEqual([f.ai.active,f.ai.flights.size],[0,0]);
});

test('an error that an aggregator writes into a stream it had only kept open is told like any other',async()=>{
 const f=await start(),user=await f.reader(),ping=': PING\n\n',bare=value=>JSON.stringify(value);
 f.reply(stream(ping,ping,bare(INSPECTED('Input'))));assert.equal(await read(await user.ask()),ping+ping+line({error:REFUSED}));
 f.reply(stream(ping,bare({error:{message:'server on fire',code:'x'}})));assert.equal(await read(await user.ask()),ping+bare({error:{message:'server on fire',code:'x'}}));
 // In the messages format the caller is told as well.
 f.reply(stream(ping,bare(INSPECTED('Input'))));const told=await read(await f.ai.chat(f.siteId,user.client.headers(),{},{max_tokens:9,stream:true,messages:[{role:'user',content:'问'}]},{format:'messages'}));
 assert.deepEqual(JSON.parse(/event: error\ndata: (.*)/.exec(told)[1]).error.code,REFUSED.code);
 assert.deepEqual((await f.log()).map(row=>row.outcome),['refused','failed','refused']);assert.deepEqual((await f.refusals()).map(row=>[row.stage,row.question]),[['input','问'],['input','问']]);
 // As the text of an error, which one kind of service sends, it is told too, and with the switch off all of it is as it was.
 const text={error:'Input data may contain inappropriate content.'};f.reply(json(text,400));await refused(user.ask(),REFUSED.code,400);
 await f.turn(false);f.reply(json(text,400));await refused(user.ask(),'ai_request_rejected',400);
 f.reply(stream(ping,bare(INSPECTED('Input'))));assert.equal(await read(await user.ask()),ping+bare(INSPECTED('Input')));assert.equal((await f.refusals()).length,3);
});

test('once the switch is off nothing more is written, not even of what was asked before',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader(),visitor=await f.visitor();
 for(const who of [user,visitor]){const go=paused(f),reading=read(await who.ask());await f.turn(false);go();assert.match(await reading,/句/);await f.turn(true);}
 for(const table of TABLES)assert.deepEqual(await f.rows(table),[],table);
 // One the service refuses at that moment, too. What the account lets the site keep is another matter.
 f.reply(async()=>{await f.turn(false);return json(INSPECTED('Input'),400)();});await refused(user.ask(),REFUSED.code,400);
 for(const table of TABLES)assert.deepEqual(await f.rows(table),[],table);assert.equal((await f.conversations()).length,1);
});

test('taking the agreement back also means the answer that is still coming',async()=>{
 const f=await start(),user=await f.reader(),visitor=await f.visitor(),withdraw=async who=>JSON.parse(await read(await who.ask({conversation_consent:'withdrawn'}))),agreed={conversation_consent:'2'};
 for(const who of [user,visitor]){
  await read(await who.ask(agreed));assert.equal((await f.conversations()).length,1);
  let go=paused(f),reading=read(await who.ask(agreed));assert.deepEqual(await withdraw(who),{conversations:'deleted'});go();await reading;assert.deepEqual(await f.conversations(),[]);
  // Somebody else's stays, and so does what is asked after it.
  const elsewhere=who===user?visitor:user;go=paused(f);reading=read(await who.ask(agreed));await withdraw(elsewhere);go();await reading;assert.equal((await f.conversations()).length,1);await withdraw(who);f.reply(answers);
 }
 // At the very moment it is written down: the account's row is held, the answer waits for it, and the agreement goes meanwhile.
 const holder=await beside(base.pool);
 try{
  await holder.query('SELECT id FROM rssd_accounts WHERE id=$1 FOR UPDATE',user.accountId);const waiting=user.ask(agreed).then(read);await holder.blocked();
  for(const flight of f.ai.flights)assert.equal(flight.caller,f.siteId+' account:'+user.accountId);
  await withdraw(user);await holder.end();await waiting;
 }finally{await holder.end();}
 assert.deepEqual(await f.conversations(),[]);assert.equal(f.ai.flights.size,0);
});

test('the call log has one line for each request sent to a model: who, from where, how it went, and no word of it',async()=>{
 const f=await start({options:{idleMs:40}}),user=await f.reader(),visitor=await f.visitor();
 await read(await user.ask());f.advance(2500);
 const first=(await f.log())[0];
 assert.deepEqual([first.accountId,first.subject,first.callerKind,first.client,first.ip,first.port,first.model,first.ownKey,first.source,first.outcome,first.code,Number(first.inputTokens),Number(first.outputTokens),first.ms],[user.accountId,null,'account','ime','198.51.100.77',40001,'fast',false,null,'answered',null,10,20,0]);
 // How long it took is counted from the request.
 f.reply(()=>{f.advance(1500);return answers();});const asked=f.now();await read(await visitor.ask());
 let row=(await f.log()).at(-1);assert.equal(row.ms,1500);assert.equal(new Date(row.at).getTime(),asked);assert.equal(row.accountId,null);assert.match(row.subject,/^[0-9a-f]{64}$/);
 // The service could not be reached, or broke, or fell silent, or stopped without an end; the caller left.
 const last=async()=>{const {outcome,code}=(await f.log()).at(-1);return [outcome,code];},open=(...parts)=>call=>new Response(new ReadableStream({start(controller){for(const part of parts)controller.enqueue(new TextEncoder().encode(part));call.signal.addEventListener('abort',()=>{try{controller.error(Error('aborted'));}catch{}});}}),{headers:{'content-type':'text/event-stream'}});
 f.reply(()=>{throw Error('connect refused');});await refused(user.ask(),'ai_upstream_unreachable',502);assert.deepEqual(await last(),['failed','ai_upstream_unreachable']);
 f.reply(stream(chunk('半'),line({error:{message:'server on fire'}}),DONE));await read(await user.ask());assert.deepEqual(await last(),['failed','ai_upstream_error']);
 // An aggregator writes its last line after an answer that broke off, too.
 for(const cut of [stream(chunk('半')),stream(chunk('半'),USAGE,DONE)]){f.reply(cut);await read(await user.ask());assert.deepEqual(await last(),['interrupted','upstream_stopped']);}
 f.reply(open(chunk('半')));await read(await user.ask());assert.deepEqual(await last(),['interrupted','upstream_silent']);
 {const gone=new AbortController(),answer=await user.ask({},{signal:gone.signal}),parts=answer.stream[Symbol.asyncIterator]();await parts.next();gone.abort();await parts.next().catch(()=>{});assert.deepEqual(await last(),['interrupted','caller_left']);}
 {const answer=await user.ask(),parts=answer.stream[Symbol.asyncIterator]();await parts.next();await parts.return();assert.deepEqual(await last(),['interrupted','caller_left']);}
 {const gone=new AbortController();f.reply(()=>{gone.abort();throw Error('aborted');});await assert.rejects(user.ask({},{signal:gone.signal}));assert.deepEqual(await last(),['interrupted','caller_left']);}
 // An answer that broke off after some words was seen, and is kept for review.
 assert.deepEqual((await f.reviews()).map(item=>item.answer),['好','好','半','半','半','半','半','半']);
 // So is one of which only the thinking or a call of a tool had come, and one of which nothing had is not.
 const piece=delta=>line({choices:[{delta,finish_reason:null}]}),seen=(await f.reviews()).length;
 for(const delta of [{role:'assistant',content:null,reasoning_content:'想'},{tool_calls:[{index:0,id:'1',function:{name:'f',arguments:''}}]}]){f.reply(stream(piece(delta)));await read(await user.ask());}
 assert.deepEqual((await f.reviews()).slice(seen).map(item=>[item.question,item.answer]),[['问',''],['问','']]);
 f.reply(stream(piece({role:'assistant',content:''})));await read(await user.ask());assert.equal((await f.reviews()).length,seen+2);
 // A request that was never sent on is no call: out of the allowance, malformed, too many at once.
 const count=(await f.log()).length;f.reply(answers);await f.save({dailySignedIn:0});await refused(user.ask(),'ai_daily_limit',429);await refused(user.ask({messages:[]}),'ai_invalid_request',400);assert.equal((await f.log()).length,count);await f.save({});
 // The port is on record only where the proxy says one that can be.
 for(const [port,kept] of [[null,null],['0',null],['65536',null],['abc',null],['65535',65535]]){await read(await f.ai.chat(f.siteId,{...user.client.headers(),...(port===null?{}:{'x-rssd-client-port':port})},{},{messages:[{role:'user',content:'问'}],stream:true}));assert.equal((await f.log()).at(-1).port,kept);}
 await read(await user.ask({api_key:'sk-own-key',base_url:'https://models.example/v1',model:'mine'}));row=(await f.log()).at(-1);assert.deepEqual([row.ownKey,row.model,row.outcome],[true,'mine','answered']);
 assert(!/问|好|半/.test(JSON.stringify(await f.log())));assert.equal(f.ai.active,0);
});

test('what a client sends by itself while its user types leaves no words behind, unless it is refused; only a client can say so',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader(),visitor=await f.visitor(),typing={request_source:'typing'};
 await read(await user.ask({...typing,conversation_consent:'2'}));
 assert.deepEqual(await f.reviews(),[]);assert.deepEqual(await f.conversations(),[]);
 assert.deepEqual((await f.log()).map(row=>[row.outcome,row.source]),[['answered','typing']]);
 // The field goes no further than the Center.
 assert(!('request_source' in f.calls.at(-1).body)&&!JSON.stringify(f.calls.at(-1).body).includes('typing'));
 // One that did not pass is on record like any other, words and all, with its source.
 f.reply(stream(chunk('前半'),line(INSPECTED('Output')),DONE));await read(await user.ask(typing));
 assert.deepEqual((await f.refusals()).map(row=>[row.source,row.question,row.answer]),[['typing','问','前半']]);assert.deepEqual(await f.reviews(),[]);
 // From a page, from a visitor and from a platform it means nothing, and neither does any other value.
 f.reply(answers);await read(await user.page(typing));await read(await visitor.ask(typing));await read(await f.platform(typing));
 for(const other of ['paste',7,null,['typing'],''])await read(await user.ask({request_source:other}));
 assert.equal((await f.reviews()).length,8);assert((await f.log()).slice(2).every(row=>row.source===null));assert(f.calls.every(call=>!('request_source' in call.body)));
 // The page's request and the client's five are kept to improve the AI too. The visitor and the platform's user gave no mark.
 assert.equal((await f.conversations()).length,6);
 // In the messages format as well, and where the site keeps no compliance records.
 const count=(await f.reviews()).length;await read(await f.ai.chat(f.siteId,user.client.headers(),{},{max_tokens:9,stream:true,messages:[{role:'user',content:'问'}],...typing},{format:'messages'}));assert.equal((await f.reviews()).length,count);
 await f.turn(false);await read(await user.ask(typing));assert.equal((await f.conversations()).length,6);assert(!('request_source' in f.calls.at(-1).body));
});

test('an account\'s conversations improve the AI until it says no; saying no deletes them, and they are kept again only once it says yes',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader(),other=await f.reader();
 // On from the start, without a mark from the client, and told as true: there is no third value.
 assert.equal((await user.me()).improve,true);assert.equal((await f.accounts.session(f.siteId,user.headers,user.cookies)).body.account.improve,true);assert.equal(user.client.tokens.account.improve,true);
 await read(await user.ask());await read(await other.ask());assert.equal((await f.conversations()).length,2);
 assert.deepEqual(await user.improve(false,{notice:'2'}),{improve:false});
 assert.deepEqual((await f.conversations()).length,1);assert.equal((await user.me()).improve,false);assert.equal((await user.client.refresh()).account.improve,false);assert.equal((await other.me()).improve,true);
 // Two more requests leave nothing, one of them with the mark an older client still sends.
 await read(await user.ask());await read(await user.ask({conversation_consent:'2'}));await read(await user.page());assert.equal((await f.conversations()).length,1);
 // The copies for review have nothing to do with it.
 assert.equal((await f.reviews()).filter(row=>row.accountId===user.accountId).length,4);
 assert.deepEqual(await user.improveOnPage(true),{improve:true});assert.equal((await user.me()).improve,true);await read(await user.ask());assert.equal((await f.conversations()).length,2);
 // Each change is on record, a repetition is not, and what was deleted is counted.
 await user.improve(true);await user.improveOnPage(false,{notice:'3'});await user.improve(false);
 assert.deepEqual((await f.trail('account.improve')).map(({actor,payload})=>[actor,payload.agree,payload.deleted,payload.notice,payload.clientId,payload.siteId]),
  [['account:'+user.accountId,false,1,'2','ime',f.siteId],['account:'+user.accountId,true,undefined,undefined,undefined,f.siteId],['account:'+user.accountId,false,1,'3',undefined,f.siteId]]);
 // It is the site's own: on a sister site with the same accounts the answer is another.
 const sister=await f.site();const there=await f.accounts.session(sister.siteId,sister.proxy(),{});assert.equal(there.body.signedIn,false);
 assert.equal(await f.accounts.improving(sister.siteId,user.accountId),true);
});

test('the switch for improving asks who it is as the other account calls do, and takes nothing but yes or no',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader(),call=(headers,cookies,body)=>f.accounts.improve(f.siteId,headers,cookies,body);
 for(const body of [undefined,null,{},{agree:'false'},{agree:0},{agree:null},{agree:false,other:1},{agree:false,notice:'两'},{agree:false,notice:7}])await refused(call(user.client.headers(),{},body),'account_invalid_request',400);
 await refused(call({...user.headers,'x-rssd-csrf':'0'.repeat(64)},user.cookies,{agree:false}),'account_session_required',403);await refused(call({...user.headers,origin:'https://elsewhere.example'},user.cookies,{agree:false}),'account_session_required',403);
 const visitor=await f.accounts.session(f.siteId,f.here.proxy(),{}),cookies={[visitor.cookie.name]:visitor.cookie.value};
 await refused(call({...f.here.proxy(),origin:'https://site.example','x-rssd-csrf':visitor.body.csrf},cookies,{agree:false}),'account_sign_in_required',401);
 await refused(call({...f.here.proxy(),authorization:'Bearer rssd_at_'+'a'.repeat(43)},{},{agree:false}),'account_token_invalid',401);
 // A token that is not good is not helped by a page's cookie beside it.
 await refused(call({...user.headers,authorization:'Bearer nonsense'},user.cookies,{agree:false}),'account_token_invalid',401);
 assert.equal((await user.me()).improve,true);assert.deepEqual(await f.trail('account.improve'),[]);
 // A site that does not take signing in for agreeing keeps nothing without a mark, as before, and with one until the account says no.
 await f.save({keepSignedIn:false});await read(await user.ask());assert.deepEqual(await f.conversations(),[]);
 await read(await user.ask({conversation_consent:'2'}));assert.equal((await f.conversations()).length,1);
 await user.improve(false);await read(await user.ask({conversation_consent:'2'}));assert.deepEqual(await f.conversations(),[]);
 // An older client's word to delete does that, and does not turn the switch.
 await user.improve(true);await read(await user.ask({conversation_consent:'2'}));await read(await user.ask({conversation_consent:'withdrawn'}));assert.deepEqual(await f.conversations(),[]);assert.equal((await user.me()).improve,true);
 for(let tries=0;tries<40;tries++)try{await user.improve(true);}catch(error){assert.equal(error.code,'account_rate_limited');return;}
 assert.fail('The switch can be turned without end');
});

test('an answer that is still coming when the account says no, or is deleted, leaves none of its words behind',async()=>{
 // With review copies and without: a copy waits for the account's row by itself, a conversation does so alone too.
 for(const on of [true,false]){
  const f=await start({on,ai:{keepSignedIn:true}}),user=await f.reader(),reviewed=async()=>(await f.reviews()).length;
  let go=paused(f),answer=await user.ask(),reading=read(answer);await user.improve(false);go();await reading;
  assert.deepEqual(await f.conversations(),[]);assert.equal(await reviewed(),on?1:0);
  // Turned back on while one that began under the "no" is coming: that one is not kept.
  go=paused(f);answer=await user.ask();reading=read(answer);await user.improve(true);go();await reading;assert.deepEqual(await f.conversations(),[]);
  // While somebody holds the account to change it, an answer waits before it is kept, and then sees what was decided.
  f.reply(answers);const holder=await beside(base.pool);
  try{
   await holder.query('SELECT id FROM rssd_accounts WHERE id=$1 FOR UPDATE',user.accountId);await holder.query('INSERT INTO rssd_account_improve_off ("siteId","accountId",at) VALUES ($1,$2,CURRENT_TIMESTAMP)',f.siteId,user.accountId);
   const waiting=user.ask().then(read);await holder.blocked();await holder.end('COMMIT');await waiting;
  }finally{await holder.end();}
  assert.deepEqual(await f.conversations(),[]);assert.equal(await reviewed(),on?3:0);await user.improve(true);
  // The account is deleted. That its answer cannot be kept is no failure, and nothing is said of one.
  const {error:real}=console,lines=[];console.error=(...args)=>{lines.push(args.join(' '));};
  try{go=paused(f);answer=await user.ask();reading=read(answer);await f.accounts.deleteAccount(f.siteId,user.headers,user.cookies,{password:PASSWORD});go();await reading;}finally{console.error=real;}
  assert.deepEqual(lines,[]);assert.deepEqual(await f.reviews(),[]);assert.deepEqual(await f.conversations(),[]);
  if(on)assert.equal((await f.log()).at(-1).accountId,user.accountId);
 }
});

test('deleting an account takes its review copies with it; the refusals and the calls stay, under an id that names nobody',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader(),other=await f.reader();
 for(const each of [user,other]){f.reply(answers);await read(await each.ask());f.reply(json(INSPECTED('Input'),400));await refused(each.ask(),REFUSED.code,400);}
 await user.improve(false);
 await f.accounts.deleteAccount(f.siteId,user.headers,user.cookies,{password:PASSWORD});
 assert.deepEqual((await f.reviews()).map(row=>row.accountId),[other.accountId]);assert.equal((await f.conversations()).length,1);
 assert.deepEqual(await rows('SELECT * FROM rssd_account_improve_off WHERE "accountId"=$1',user.accountId),[]);
 assert.deepEqual((await f.refusals()).map(row=>[row.accountId,row.question]),[[user.accountId,'问'],[other.accountId,'问']]);assert.equal((await f.log()).length,4);
 const list=await f.compliance.list(f.owner,f.siteId,'refusals');
 assert.deepEqual(list.items.map(item=>item.account),[{id:other.accountId,email:other.email,label:null,status:'active'},{id:user.accountId,email:null,label:null,status:'gone'}]);
 assert(!JSON.stringify([await f.refusals(),await f.log()]).includes(user.email));
 assert.deepEqual((await f.accounts.find(f.owner,{id:user.accountId})).accounts,[]);assert.deepEqual((await f.accounts.find(f.owner,{id:other.accountId})).accounts.map(item=>item.email),[other.email]);
 await refused(f.accounts.find({...f.owner,admin:false},{id:other.accountId}),'forbidden',403);assert.deepEqual((await f.accounts.find({...f.owner,orgId:randomUUID()},{id:other.accountId})).accounts,[]);
});

test('a review copy goes after 30 days, whether or not its site still keeps any; refusals and calls go with the other records',async()=>{
 const f=await start(),user=await f.reader();
 await read(await user.ask());f.reply(json(INSPECTED('Input'),400));await refused(user.ask(),REFUSED.code,400);await f.turn(false);
 const left=async()=>[(await f.reviews()).length,(await f.refusals()).length,(await f.log()).length];
 f.advance(30*DAY);await f.compliance.sweep();await f.records.sweep();assert.deepEqual(await left(),[1,1,2]);
 // Past its time it is not shown, even before the timer comes to it, which it does within the hour.
 f.advance(1);assert.deepEqual((await f.compliance.list(f.owner,f.siteId,'reviews')).items,[]);await refused(f.compliance.open(f.owner,f.siteId,'reviews',(await f.reviews())[0].id),'not_found',404);
 await f.compliance.sweep();assert.deepEqual(await left(),[1,1,2]);f.advance(HOUR);await f.compliance.sweep();assert.deepEqual(await left(),[0,1,2]);
 // The others stay for the organization's period.
 f.advance(160*DAY-HOUR-1);await f.records.sweep();assert.deepEqual(await left(),[0,1,2]);f.advance(HOUR);await f.records.sweep();assert.deepEqual(await left(),[0,0,0]);
 // Where the period was taken back after the switch was turned off, they go after 190 days all the same.
 const g=await start(),reader=await g.reader();g.reply(json(INSPECTED('Input'),400));await refused(reader.ask(),REFUSED.code,400);await g.turn(false);await g.records.save(g.owner,{days:null});
 g.advance(190*DAY);await g.records.sweep();assert.equal((await g.refusals()).length,1);g.advance(HOUR);await g.records.sweep();assert.equal((await g.refusals()).length,0);assert.equal((await g.log()).length,0);
});

test('the records are switched on only with a period of 183 days or more, which then cannot be shortened or taken back',async()=>{
 const f=await start({on:false,days:null}),turn=f.turn,save=days=>f.records.save(f.owner,{days});
 await refused(turn(true),'compliance_period_required',409);await save(182);await refused(turn(true),'compliance_period_required',409);assert.equal((await f.records.overview(f.owner)).least,30);
 await save(183);assert.deepEqual(await turn(true),{siteId:f.siteId,compliance:true});assert.equal((await f.records.overview(f.owner)).least,183);
 for(const days of [182,30,null])await refused(save(days),'compliance_period',409);
 assert.equal((await f.records.overview(f.owner)).days,183);assert.equal((await save(400)).days,400);
 // One site of the organization is enough, and another organization is not bound by it.
 const second=await f.site();await f.compliance.save(f.owner,second.siteId,{enabled:true});await turn(false);await refused(save(182),'compliance_period',409);await f.compliance.save(f.owner,second.siteId,{enabled:false});assert.equal((await save(30)).days,30);
 const elsewhere=await start({on:false});await start();assert.equal((await elsewhere.records.save(elsewhere.owner,{days:30})).days,30);
 for(const input of [undefined,null,{},{enabled:'true'},{enabled:1},{enabled:true,other:1}])await assert.rejects(async()=>f.compliance.save(f.owner,f.siteId,input),{status:400});
 // The site's list says which way the switch is, and each turn of it is on record.
 await save(190);await turn(true);await turn(true);
 assert.equal((await f.services.list(f.owner)).sites.find(site=>site.siteId===f.siteId).compliance,true);
 assert.deepEqual((await f.trail('compliance.switch')).map(row=>[row.payload.siteId,row.payload.enabled]),[[f.siteId,true],[second.siteId,true],[f.siteId,false],[second.siteId,false],[f.siteId,true]]);
});

test('a period that is too short for the records, as an older image takes one, is not followed while a switch is on',async()=>{
 const on=await start(),off=await start({on:false}),quiet=await on.site();
 for(const f of [on,off]){
  // The row as that image writes it, past the check.
  await rows('UPDATE rssd_site_record_periods SET days=30 WHERE "orgId"=$1',f.owner.orgId);
  for(const ago of [31,182,184]){
   const at=new Date(f.now()-ago*DAY).toISOString();
   for(const siteId of f===on?[f.siteId,quiet.siteId]:[f.siteId]){
    await rows(`INSERT INTO rssd_ai_calls ("siteId",at,subject,"callerKind",ip,model,"ownKey",outcome,ms) VALUES ($1,$2::timestamptz,'x','visitor','203.0.113.7','fast',false,'answered',1)`,siteId,at);
    await rows(`INSERT INTO rssd_ai_refusals ("siteId",at,subject,"callerKind",ip,model,"ownKey",stage,code,question,answer) VALUES ($1,$2::timestamptz,'x','visitor','203.0.113.7','fast',false,'input','x','问','')`,siteId,at);
   }
   await rows('INSERT INTO rssd_ai_usage ("siteId",day,subject,"signedIn",model,"ownKey",requests) VALUES ($1,$2,$3,false,$4,false,1)',f.siteId,at.slice(0,10),'x','fast');
   await rows(`INSERT INTO rssd_audit ("orgId",id,actor,action,payload,"createdAt") VALUES ($1,$2,'account:x','account.old','{}'::jsonb,$3::timestamptz)`,f.owner.orgId,randomUUID(),at);
  }
  // What there is, as the owner's page tells it: that of the organization's own sites, and since when.
  const {refusals,calls}=await f.records.overview(f.owner);assert.deepEqual([refusals,calls],Array(2).fill({count:f===on?6:3,oldest:new Date(f.now()-184*DAY).toISOString()}));
  await f.records.sweep();
 }
 const left=async(f,siteId=f.siteId)=>Promise.all([['rssd_ai_calls','"siteId"',siteId],['rssd_ai_refusals','"siteId"',siteId],['rssd_ai_usage','"siteId"',siteId]].map(async([table,column,id])=>(await rows(`SELECT count(*)::integer AS n FROM ${table} WHERE ${column}=$1`,id))[0].n));
 assert.deepEqual([...await left(on),(await on.trail('account.old')).length],[2,2,2,2]);
 // A site of the same organization with its switch off, and an organization with none on, have the thirty days.
 assert.deepEqual((await left(on,quiet.siteId)).slice(0,2),[0,0]);assert.deepEqual([...await left(off),(await off.trail('account.old')).length],[0,0,0,0]);
});

test('a period cannot be shortened at the moment a site is switched on',async()=>{
 for(const days of [30,null]){
  const f=await start({on:false}),holder=await beside(base.pool);
  try{
   await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',f.owner.orgId+':site-records');
   const said=call=>call.then(()=>'done',error=>error.code),both=Promise.all([said(f.turn(true)),said(f.records.save(f.owner,{days}))]);
   await holder.blocked(2);await holder.end();
   // Whichever of the two comes first, the other is refused.
   const [turned,saved]=await both;assert(['done compliance_period','compliance_period_required done'].includes(turned+' '+saved),turned+' '+saved);
   const on=(await f.services.list(f.owner)).sites[0].compliance;assert.deepEqual([on,(await f.records.overview(f.owner)).days],turned==='done'?[true,190]:[false,days]);
  }finally{await holder.end();}
 }
});

test('only the owner of the organization reads the records, turns the switch or exports, and each reading of the words is on record',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader();
 await read(await user.ask({messages:[{role:'user',content:'第一问'}]}));f.reply(stream(chunk('前半'),line(INSPECTED('Output')),DONE));await read(await user.ask({messages:[{role:'user',content:'第二问'}]}));
 const {compliance,owner,siteId}=f,editor={...owner,userId:'editor',admin:false,workspaceIds:['research']},stranger={...owner,orgId:randomUUID()},[review]=await f.reviews(),[refusal]=await f.refusals();
 for(const [who,code,status] of [[editor,'forbidden',403],[stranger,'not_found',404]])for(const call of [()=>compliance.save(who,siteId,{enabled:false}),...['refusals','reviews','calls'].map(name=>()=>compliance.list(who,siteId,name)),
  ()=>compliance.open(who,siteId,'reviews',review.id),()=>compliance.open(who,siteId,'refusals',refusal.id),()=>compliance.export(who,siteId,{id:Number(refusal.id)}),()=>compliance.export(who,siteId,{from:'2026-12-01',to:'2026-12-31'})])await refused((async()=>call())(),code,status);
 // A record is read under its own site and in its own list.
 const other=await f.site();await refused(compliance.open(owner,other.siteId,'reviews',review.id),'not_found',404);await refused(compliance.open(owner,siteId,'refusals',99999999),'not_found',404);await assert.rejects(compliance.open(owner,siteId,'refusals','x'),{status:400});
 assert.deepEqual(await f.trail('compliance.read'),[]);
 // The lists have no words, only how many there are; opening one gives them and says so in the trail.
 const lists=[await compliance.list(owner,siteId,'refusals'),await compliance.list(owner,siteId,'reviews'),await compliance.list(owner,siteId,'calls')];
 assert(!/问|前半|好/.test(JSON.stringify(lists)));assert.deepEqual(lists.map(list=>list.items.length),[1,1,2]);assert.equal(lists[1].keptDays,30);
 const at=new Date(NOW).toISOString(),account={id:user.accountId,email:user.email,label:null,status:'active'};
 assert.deepEqual(lists[0].items[0],{id:Number(refusal.id),at,callerKind:'account',client:'ime',account,caller:null,ip:'198.51.100.77',port:40001,model:'fast',ownKey:false,source:null,stage:'output',code:'data_inspection_failed',questionChars:3,answerChars:2});
 assert.deepEqual(lists[2].items[1],{id:lists[2].items[1].id,at,callerKind:'account',client:'ime',account,caller:null,ip:'198.51.100.77',port:40001,model:'fast',ownKey:false,source:null,outcome:'answered',code:null,inputTokens:10,outputTokens:20,ms:0,scanAction:null,scanReason:null,scanRequestId:null});
 assert.deepEqual(await f.trail('compliance.read'),[]);
 const opened=await compliance.open(owner,siteId,'reviews',review.id);assert.deepEqual([opened.item.question,opened.item.answer],['第一问','好']);
 assert.deepEqual((await compliance.open(owner,siteId,'refusals',String(refusal.id))).item.answer,'前半');
 assert.deepEqual((await f.trail('compliance.read')).map(row=>[row.actor,row.payload]),[['owner',{siteId,record:'review',id:Number(review.id),accountId:user.accountId}],['owner',{siteId,record:'refusal',id:Number(refusal.id),accountId:user.accountId}]]);
 // What was kept to improve the AI is read on record too, and deleting it says how much went.
 const kept=await f.ai.conversations(owner,siteId);assert.equal(kept.conversations.length,1);assert.deepEqual((await f.trail('compliance.read')).at(-1).payload,{siteId,record:'conversation',count:1,first:kept.conversations[0].id,last:kept.conversations[0].id});
 assert.deepEqual(await f.ai.forgetAccount(owner,siteId,{accountId:user.accountId}),{siteId,deleted:1});assert.deepEqual((await f.trail('compliance.conversations-delete')).map(row=>row.payload),[{siteId,accountId:user.accountId,deleted:1}]);
 // That button leaves the copies for review alone.
 assert.equal((await f.reviews()).length,1);
 // Whatever is on record of the readings goes with the period, as the rest does.
 f.advance(191*DAY);await rows(`UPDATE rssd_audit SET "createdAt"=$2::timestamptz WHERE "orgId"=$1`,owner.orgId,at);await f.records.sweep();assert.deepEqual(await f.trail('compliance.%'),[]);
});

test('a list is asked for by account and by the site\'s days, a page at a time, and refusals are exported whole',async()=>{
 const f=await start(),user=await f.reader(),other=await f.reader();f.reply(json(INSPECTED('Input'),400));
 // The site is in Shanghai: 16:00 UTC begins its next day. NOW is noon there, on 14 December.
 const asks=async(who,question)=>{await who.client.refresh();return refused(who.ask({messages:[{role:'user',content:question}]}),REFUSED.code,400);};
 await asks(user,'十四日');f.advance(12*HOUR-1);await asks(other,'十四日末');f.advance(1);await asks(user,'十五日');f.advance(DAY);await asks(user,'十六日');
 const list=async(query,name='refusals')=>(await f.compliance.list(f.owner,f.siteId,name,query)).items.map(item=>new Date(item.at).toISOString()),size=async query=>(await list(query)).length;
 assert.equal(await size({}),4);assert.equal(await size({account:user.accountId}),3);assert.equal(await size({account:' '+other.email.toUpperCase()+' '}),1);assert.equal(await size({account:'nobody@mail.example'}),0);assert.equal(await size({account:user.accountId.toUpperCase()}),0);assert.equal(await size({account:'someone'}),0);
 assert.deepEqual(await list({from:'2026-12-15',to:'2026-12-15'}),['2026-12-14T16:00:00.000Z']);assert.equal(await size({to:'2026-12-14'}),2);assert.equal(await size({from:'2026-12-15'}),2);assert.equal(await size({from:'2026-12-14',to:'2026-12-16',account:user.accountId}),3);assert.equal((await list({account:other.accountId,to:'2026-12-14'},'calls')).length,1);
 for(const query of [{from:'2026-13-01'},{to:'2026-02-30'},{from:'yesterday'},{from:'0000-01-01'},{to:'0001-01-01'},{to:'1999-12-31'},{limit:0},{limit:201},{before:'x'},{before:''},{before:'5'},{before:'1.2.3'},{before:'-1.2'},{before:'99999999999999999.1'},{before:'1.99999999999999999'},{account:'x'.repeat(300)}])await assert.rejects(f.compliance.list(f.owner,f.siteId,'refusals',query),{status:400},JSON.stringify(query));
 // Pages of two, the newest first.
 const paged=async(name,limit)=>{const items=[];for(let before;;){const page=await f.compliance.list(f.owner,f.siteId,name,{limit,...(before?{before}:{})});assert(page.items.length<=limit);items.push(...page.items);if(!page.next)return items;assert.equal(typeof page.next,'string');before=page.next;}};
 assert.deepEqual((await paged('refusals','2')).map(item=>item.id),(await f.refusals()).map(row=>Number(row.id)).reverse());
 // By the time of the request, not by when it was written down: a long answer is written after a later short one. Several can have come at one time.
 for(const at of ['2026-12-10T00:00:00Z','2026-12-14T04:00:00Z','2026-12-14T04:00:00Z','2026-12-30T00:00:00Z'])await rows(`INSERT INTO rssd_ai_calls ("siteId",at,subject,"callerKind",ip,model,"ownKey",outcome,ms) VALUES ($1,$2::timestamptz,'x','visitor','203.0.113.7','fast',false,'answered',1)`,f.siteId,at);
 const sorted=(await f.log()).map(row=>[new Date(row.at).getTime(),Number(row.id)]).sort((a,b)=>b[0]-a[0]||b[1]-a[1]);
 for(const limit of [1,2,3,200])assert.deepEqual((await paged('calls',limit)).map(item=>[Date.parse(item.at),item.id]),sorted,String(limit));
 // The export has the words, the oldest first, and says who took what.
 const whole=await f.compliance.export(f.owner,f.siteId,{from:'2026-12-14',to:'2026-12-15'});assert.deepEqual(whole.items.map(item=>item.question),['十四日','十四日末','十五日']);assert.equal(whole.next,null);
 const single=await f.compliance.export(f.owner,f.siteId,{id:whole.items[1].id});assert.deepEqual(single.items.map(item=>[item.question,item.account.email]),[['十四日末',other.email]]);
 assert.deepEqual((await f.compliance.export(f.owner,f.siteId,{from:'2026-12-14',to:'2026-12-16',account:other.accountId})).items.length,1);assert.deepEqual((await f.compliance.export(f.owner,f.siteId,{from:'2026-11-01',to:'2026-11-02'})).items,[]);
 // Which ones, by their numbers, and not those of others that lie between them.
 assert.deepEqual((await f.trail('compliance.export')).map(row=>row.payload),[whole.items.map(item=>item.id),[whole.items[1].id],[whole.items[1].id]].map(ids=>({siteId:f.siteId,record:'refusal',count:ids.length,ids})));
 for(const input of [undefined,{},{from:'2026-12-14'},{to:'2026-12-14'},{id:'1'},{id:0},{from:'x',to:'y'},{from:'2026-12-14',to:'2026-12-15',limit:5},{from:'2026-12-14',to:'2026-12-15',after:7}])await assert.rejects(async()=>f.compliance.export(f.owner,f.siteId,input),{status:400},JSON.stringify(input));
 await refused(f.compliance.export(f.owner,f.siteId,{id:99999999}),'not_found',404);
 // More than a hundred come in several calls, none twice and none missing.
 for(let copies=0;copies<250;copies++)await rows(`INSERT INTO rssd_ai_refusals ("siteId",at,subject,"callerKind",ip,model,"ownKey",stage,code,question,answer) VALUES ($1,$2::timestamptz,'x','visitor','203.0.113.7','fast',false,'input','x',$3,'')`,f.siteId,'2026-12-20T00:00:00Z',String(copies));
 const got=[];for(let after;;){const part=await f.compliance.export(f.owner,f.siteId,{from:'2026-12-20',to:'2026-12-20',...(after?{after}:{})});got.push(...part.items.map(item=>item.question));if(!part.next)break;after=part.next;}
 assert.deepEqual(got,Array.from({length:250},(_,index)=>String(index)));
});

test('what a user does with an account is on record with the address and port it came from, and what the owner does is not',async()=>{
 const f=await start(),user=await f.here.browser(),client=await user.signIn();
 const from={...user.headers,'x-rssd-client-ip':'198.51.100.9','x-rssd-client-port':'50505'};
 await f.accounts.signIn(f.siteId,from,user.cookies,{email:user.email,password:PASSWORD});
 const [row]=(await f.trail('account.sign-in')).slice(-1);assert.deepEqual([row.payload.ip,row.payload.port,row.payload.accountId],['198.51.100.9',50505,user.accountId]);
 const one=device();await client.register(one.record());await client.remove(one.id);
 const actions=await f.trail('account.%');
 for(const action of ['account.register','account.client-authorize','account.client-sign-in','account.device-register','account.device-remove','account.sign-in']){const found=actions.filter(item=>item.action===action);assert(found.length,action);for(const {payload} of found)assert(typeof payload.ip==='string'&&'port' in payload,action);}
 // Without a port from the proxy the row says so.
 assert.equal(actions.find(item=>item.action==='account.device-register').payload.port,null);
 await f.accounts.revoke(f.owner,user.accountId);assert(!('ip' in (await f.trail('account.revoke'))[0].payload));
});

test('no word of a question or an answer is in a log line or an error, even when it cannot be written down',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader(),lines=[],{error:real}=console;
 // A database that quotes the row in its complaint, as Postgres does.
 const failing=Object.assign(Error('Failing row contains (秘密的问题, 秘密的回答)'),{code:'P2010',meta:{code:'23514',message:'Failing row contains (秘密的问题)'}}),db=f.ai.db;
 const broken={$queryRawUnsafe:(...args)=>db.$queryRawUnsafe(...args),$executeRawUnsafe:async(sql,...values)=>{if(/INSERT INTO rssd_ai_/.test(sql))throw failing;return db.$executeRawUnsafe(sql,...values);}};
 f.ai.db=broken;f.compliance.db=broken;f.ai.store={transaction:work=>work(broken)};
 console.error=(...args)=>{lines.push(args.map(String).join(' '));};
 try{
  f.reply(stream(chunk('秘密的回答','stop'),DONE));assert.match(await read(await user.ask({messages:[{role:'user',content:'秘密的问题'}]})),/秘密的回答/);
  f.reply(json(INSPECTED('Input'),400));await refused(user.ask({messages:[{role:'user',content:'秘密的问题'}]}),REFUSED.code,400,error=>assert(!String(error.stack).includes('秘密')));
  f.reply(stream(chunk('秘密的回答'),line(INSPECTED('Output')),DONE));await read(await user.ask({messages:[{role:'user',content:'秘密的问题'}]}));
 }finally{console.error=real;}
 // Each failure is told, by its code.
 assert.equal(lines.length,8,lines.join('\n'));assert(lines.every(text=>/P2010 23514$/.test(text)),lines.join('\n'));assert(!lines.join('').includes('秘密'));assert.equal(f.ai.active,0);
});

test('a question cannot be kept off the record with a character the database does not take',async()=>{
 const f=await start({ai:{keepSignedIn:true}}),user=await f.reader(),odd='前\u0000后\ud800尾',plain='前\ufffd后\ufffd尾';
 f.reply(stream(chunk(odd,'stop'),DONE));await read(await user.ask({messages:[{role:'user',content:odd}]}));
 assert.deepEqual((await f.reviews()).map(row=>[row.question,row.answer]),[[plain,plain]]);assert.deepEqual((await f.conversations()).map(row=>[row.question,row.answer]),[[plain,plain]]);
 f.reply(stream(chunk(odd),line(INSPECTED('Output')),DONE));await read(await user.ask({messages:[{role:'user',content:odd}]}));
 assert.deepEqual((await f.refusals()).map(row=>[row.question,row.answer]),[[plain,plain]]);
 // Cut in the middle of a pair, too.
 await read(await user.ask({messages:[{role:'user',content:'x'.repeat(19999)+'🙂'}]}));assert.equal((await f.refusals()).at(-1).question,'x'.repeat(19999)+'\ufffd');
 // With a key of the caller's own, its name for the model can be anything.
 f.reply(answers);await read(await user.ask({api_key:'sk-own-key',base_url:'https://models.example/v1',model:odd}));assert.equal((await f.log()).at(-1).model,plain);
});
