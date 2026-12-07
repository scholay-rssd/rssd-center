const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const m=require('./hot.cjs');
const LISTED=Date.parse('2026-12-06T04:30:00Z');

async function fixture(t,value={},mode=0o600){
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'rssd-hot-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const file=path.join(directory,'config.json');
 await fs.writeFile(file,JSON.stringify({orgId:'owner-org',endpoint:'http://newsnow.example:4444',...value}),{mode});
 return file;
}
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});

test('configuration must be private and fills in the defaults',async t=>{
 const file=await fixture(t,{},0o644);
 if(process.platform!=='win32')await assert.rejects(m.configuration(file),/private/);
 await fs.chmod(file,0o600);
 const config=await m.configuration(file);
 assert.equal(config.endpoint,'http://newsnow.example:4444/');assert.equal(config.intervalMinutes,30);assert.equal(config.keepDays,7);
 assert.deepEqual(config.sources.map(source=>source.id),m.DEFAULT_SOURCES);assert.equal(config.sources[0].name,'微博');
 assert.equal(await m.configuration(''),null);
 await assert.rejects(m.configuration('relative.json'),/absolute/);
});

test('configuration names its sources and refuses what it cannot use',async t=>{
 const config=await m.configuration(await fixture(t,{endpoint:'https://newsnow.example/hot',sources:['zhihu',{id:'v2ex-share',name:'V2EX'},'unlisted-board'],intervalMinutes:60,keepDays:3}));
 assert.equal(config.endpoint,'https://newsnow.example/hot/');
 assert.deepEqual(config.sources,[{id:'zhihu',name:'知乎'},{id:'v2ex-share',name:'V2EX'},{id:'unlisted-board',name:'unlisted-board'}]);
 for(const [value,message] of [[{sources:['weibo','weibo']},/twice/],[{sources:[]},/1 to 40/],[{sources:['Weibo!']},/Invalid hot list source/],[{intervalMinutes:5},/intervalMinutes/],
  [{keepDays:400},/keepDays/],[{endpoint:'ftp://newsnow.example'},/plain http/],[{endpoint:'http://user:secret@newsnow.example'},/plain http/],[{endpoint:'http://newsnow.example/?key=1'},/plain http/]])
  await assert.rejects(m.configuration(await fixture(t,value)),message);
});

test('a board is reduced to titles, links, notes and ranks',()=>{
 const long='https://example.com/'+'a'.repeat(200);
 const list=m.listing({status:'success',id:'weibo',updatedTime:LISTED,items:[
  {id:'a',title:'  第一条\n热搜 ',url:'https://example.com/a',mobileUrl:'https://m.example.com/a',extra:{info:' 123 万热度 ',hover:'kept out',icon:{url:'x'}}},
  {id:'a',title:'重复的编号',url:'https://example.com/again'},
  {id:long,title:'长编号',url:'javascript:alert(1)',extra:{info:false}},
  {id:7,title:'数字编号',url:'not a url'},
  {id:'empty',title:'   '},{title:'没有编号'},{id:{},title:'编号不是文字'},null]});
 assert.equal(list.listedAt,'2026-12-06T04:30:00.000Z');
 assert.deepEqual(list.items.map(item=>[item.rank,item.title,item.url,item.info]),[[1,'第一条 热搜','https://example.com/a','123 万热度'],[2,'长编号',null,null],[3,'数字编号',null,null]]);
 assert.equal(list.items[0].mobileUrl,'https://m.example.com/a');assert.deepEqual(Object.keys(list.items[0]),['id','title','url','mobileUrl','info','rank']);
 assert.match(list.items[1].id,/^sha256:[0-9a-f]{64}$/);assert.equal(list.items[2].id,'7');
 assert.equal(m.listing({items:Array.from({length:80},(_,i)=>({id:i,title:'t'+i}))}).items.length,50);
 assert.equal(m.listing({updatedTime:String(LISTED),items:[{id:1,title:'t'}]}).listedAt,'2026-12-06T04:30:00.000Z');
 assert.equal(m.listing({items:[{id:1,title:'t'}]}).listedAt,null);
 assert.throws(()=>m.listing({items:[]}),/empty list/);assert.throws(()=>m.listing({message:'boom'}),/unreadable/);assert.throws(()=>m.listing(null),/unreadable/);
});

test('a read asks NewsNow for one board and never repeats its address in an error',async t=>{
 const config=await m.configuration(await fixture(t,{endpoint:'http://newsnow.example:4444/base'})),calls=[];
 const list=await m.fetchList(config,'bilibili-hot-search',{fetchImpl:async(url,options)=>{calls.push({url:String(url),options});return json({status:'cache',id:'bilibili-hot-search',updatedTime:LISTED,items:[{id:1,title:'热门'}]});}});
 assert.equal(calls[0].url,'http://newsnow.example:4444/base/api/s?id=bilibili-hot-search');assert.equal(calls[0].options.redirect,'error');assert(calls[0].options.signal);
 assert.equal(list.items.length,1);
 const failure=async fetchImpl=>{try{await m.fetchList(config,'weibo',{fetchImpl});}catch(error){return error.message;}};
 assert.equal(await failure(async()=>json({error:true,message:'upstream said no at http://newsnow.example'},500)),'NewsNow answered HTTP 500');
 assert.equal(await failure(async()=>{throw new TypeError('fetch failed: connect ECONNREFUSED newsnow.example:4444');}),'NewsNow could not be reached');
 assert.equal(await failure(async()=>{throw new DOMException('timed out','TimeoutError');}),'NewsNow did not answer in time');
 assert.equal(await failure(async()=>new Response('<html>')),'NewsNow returned an unreadable list');
 assert.equal(await failure(async()=>new Response('"'+'x'.repeat(1<<20)+'"')),'NewsNow returned too much');
});
