'use strict';
// Every feed and address here is made up. The HTTP fixtures are served from this host.
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),http=require('node:http'),zlib=require('node:zlib');
const m=require('./source-activity.cjs');
const NOW=Date.parse('2026-12-06T04:30:00Z'),DAY=86400000,HOUR=3600000;
const rss=(...dates)=>`<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>Fixture</title><link>https://example.test/</link>${dates.map((date,i)=>`<item><title>Entry ${i}</title><link>https://example.test/${i}</link>${date?`<pubDate>${date}</pubDate>`:''}<description><![CDATA[<p>Text that is never kept</p>]]></description></item>`).join('')}</channel></rss>`;

test('only public unicast addresses may be asked',()=>{
 for(const address of ['8.8.8.8','1.1.1.1','2606:4700:4700::1111'])assert.equal(m.publicAddress(address),true,address);
 for(const address of ['127.0.0.1','10.1.2.3','172.16.0.9','192.168.1.1','169.254.169.254','100.64.0.1','0.0.0.0','224.0.0.1','255.255.255.255','::1','::','fe80::1','fd00::1','ff02::1',
  '::ffff:127.0.0.1','::ffff:10.0.0.1','64:ff9b::7f00:1','example.test',''])assert.equal(m.publicAddress(address),false,address);
});

test('a feed is read for the dates of its entries and nothing else',()=>{
 const read=text=>m.entries(text,NOW);
 assert.deepEqual(read(rss('Sat, 05 Dec 2026 10:00:00 +0800','Tue, 01 Dec 2026 10:00:00 GMT',null)),{entries:3,dates:['2026-12-05T02:00:00.000Z','2026-12-01T10:00:00.000Z']});
 assert.deepEqual(Object.keys(read(rss('Sat, 05 Dec 2026 10:00:00 +0800'))),['entries','dates']);
 // Atom: when an entry was published, else when it was last changed. The feed's own <updated> is not an entry.
 const atom=`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Fixture</title><updated>2026-12-06T00:00:00Z</updated>
  <entry><title>a</title><updated>2026-12-04T00:00:00Z</updated><published>2026-11-20T08:00:00Z</published></entry>
  <entry xml:lang="zh"><title>b</title><updated>2026-10-01T00:00:00Z</updated></entry></feed>`;
 assert.deepEqual(read(atom),{entries:2,dates:['2026-11-20T08:00:00.000Z','2026-10-01T00:00:00.000Z']});
 const rdf=`<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>Fixture</title></channel>
  <item rdf:about="https://example.test/1"><dc:date><![CDATA[2026-12-02T03:04:05Z]]></dc:date></item></rdf:RDF>`;
 assert.deepEqual(read(rdf),{entries:1,dates:['2026-12-02T03:04:05.000Z']});
 const json=JSON.stringify({version:'https://jsonfeed.org/version/1.1',title:'Fixture',items:[{id:'1',date_published:'2026-12-03T00:00:00Z'},{id:'2',date_modified:'2026-11-03T00:00:00Z'},{id:'3'}]});
 assert.deepEqual(read('﻿'+json),{entries:3,dates:['2026-12-03T00:00:00.000Z','2026-11-03T00:00:00.000Z']});
 // Elements may carry a namespace prefix: Atom written as <ns6:feed>, RSS with <a10:updated>, RSS 1.0 with <rss:item>.
 // A closing tag must carry its opening tag's prefix.
 const prefixed=`<?xml version="1.0"?><ns6:feed xmlns:ns6="http://www.w3.org/2005/Atom"><ns6:title>Fixture</ns6:title><ns6:updated>2026-12-06T00:00:00Z</ns6:updated>
  <ns6:entry><ns6:title>a</ns6:title><ns6:updated>2026-12-05T00:00:00Z</ns6:updated><ns6:published>2026-12-04T08:00:00Z</ns6:published></ns6:entry>
  <ns6:entry><ns6:title>b</ns6:title><ns6:updated>2026-11-01T00:00:00Z</ns6:updated></ns6:entry>
  <ns6:entry><ns6:title>c</ns6:title><ns6:published>2026-10-01T00:00:00Z</other:published></ns6:entry></ns6:feed>`;
 assert.deepEqual(read(prefixed),{entries:3,dates:['2026-12-04T08:00:00.000Z','2026-11-01T00:00:00.000Z']});
 const a10=`<rss version="2.0" xmlns:a10="http://www.w3.org/2005/Atom"><channel><title>Fixture</title><item><title>a</title><a10:updated>2026-12-01T00:00:00Z</a10:updated></item></channel></rss>`;
 assert.deepEqual(read(a10),{entries:1,dates:['2026-12-01T00:00:00.000Z']});
 const rss1=`<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:rss="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <rss:channel><rss:title>Fixture</rss:title></rss:channel><rss:item rdf:about="https://example.test/1"><dc:date>2026-11-30T00:00:00Z</dc:date></rss:item></rdf:RDF>`;
 assert.deepEqual(read(rss1),{entries:1,dates:['2026-11-30T00:00:00.000Z']});
 // A date that cannot be one, lies in the future or says nothing is left out. A feed without entries is still a feed.
 assert.deepEqual(read(rss('昨天','Mon, 01 Jan 2029 00:00:00 GMT','Thu, 01 Jan 1970 00:00:00 GMT')),{entries:3,dates:[]});
 assert.deepEqual(read(rss()),{entries:0,dates:[]});
 // The same instant counts once, and at most a hundred dates are kept.
 const many=Array.from({length:130},(_,i)=>new Date(NOW-i*HOUR).toUTCString());
 assert.equal(read(rss(...many,many[0])).entries,131);assert.equal(read(rss(...many,many[0])).dates.length,100);assert.equal(read(rss(...many)).dates[0],new Date(NOW).toISOString());
 for(const text of ['<!doctype html><html><head><title>Sign in</title></head><body><item>x</item></body></html>','{"items":[]}','{broken','','plain text'])
  assert.throws(()=>read(text),/did not return a feed/,text);
});

let server,origin,hits;
before(async()=>{
 server=http.createServer((request,response)=>{
  hits.push(request.url);
  const path=new URL(request.url,'http://fixture').pathname;
  if(path==='/feed.xml'){
   if(request.headers['if-none-match']==='"v1"'){response.writeHead(304,{etag:'"v1"'});return response.end();}
   response.writeHead(200,{'content-type':'application/rss+xml',etag:'"v1"','last-modified':'Sat, 05 Dec 2026 02:00:00 GMT'});return response.end(rss('Sat, 05 Dec 2026 10:00:00 +0800'));
  }
  if(path==='/headers.xml'){response.writeHead(200,{'content-type':'application/rss+xml','content-security-policy':'a'.repeat(9000),'content-security-policy-report-only':'b'.repeat(9000)});return response.end(rss('Tue, 01 Dec 2026 10:00:00 GMT'));}
  if(path==='/gzip.xml'){response.writeHead(200,{'content-encoding':'gzip'});return response.end(zlib.gzipSync(rss('Tue, 01 Dec 2026 10:00:00 GMT')));}
  if(path==='/moved'){response.writeHead(301,{location:'/again'});return response.end();}
  if(path==='/again'){response.writeHead(302,{location:'feed.xml'});return response.end();}
  if(path==='/loop'){response.writeHead(302,{location:'/loop'});return response.end();}
  if(path==='/large'){response.writeHead(200);return response.end(Buffer.alloc(70000,'a'));}
  if(path==='/bomb'){response.writeHead(200,{'content-encoding':'gzip'});return response.end(zlib.gzipSync(Buffer.alloc(200000,'a')));}
  if(path==='/slow'){response.writeHead(200);response.write('<rss ');return;}
  // A feed that sends its newest entries and then never finishes, and one far larger than the limit.
  if(path==='/trickle'){response.writeHead(200,{'content-type':'application/rss+xml'});response.write(rss('Sat, 05 Dec 2026 10:00:00 +0800','Thu, 03 Dec 2026 10:00:00 +0800').replace('</channel></rss>',''));return;}
  if(path==='/huge'){response.writeHead(200,{'content-type':'application/rss+xml'});return response.end(rss(...Array.from({length:1000},(_,i)=>new Date(NOW-i*HOUR).toUTCString())));}
  if(path==='/page'){response.writeHead(200,{'content-type':'text/html'});return response.end('<html><body>Not here</body></html>');}
  response.writeHead(404);response.end('gone');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin='http://127.0.0.1:'+server.address().port;
});
after(()=>{server.closeAllConnections();server.close();});
const local={allowLocal:true};

test('a request follows redirects, unpacks the answer and stops at its limits',async()=>{
 hits=[];
 const plain=await m.get(origin+'/feed.xml',local);
 assert.deepEqual([plain.status,plain.etag,plain.lastModified],[200,'"v1"','Sat, 05 Dec 2026 02:00:00 GMT']);assert.match(plain.body.toString(),/<rss/);
 // Headers over Node's default 16 KB are read.
 assert.equal((await m.get(origin+'/headers.xml',local)).status,200);
 const packed=await m.get(origin+'/gzip.xml',local);assert.match(packed.body.toString(),/01 Dec 2026/);
 hits=[];const moved=await m.get(origin+'/moved',local);assert.equal(moved.status,200);assert.deepEqual(hits,['/moved','/again','/feed.xml']);
 // The validators of the last good answer make an unchanged feed answer without a body.
 const unchanged=await m.get(origin+'/feed.xml',{...local,validators:{etag:'"v1"'}});assert.deepEqual([unchanged.status,unchanged.body],[304,null]);
 assert.equal((await m.get(origin+'/missing',local)).status,404);
 await assert.rejects(m.get(origin+'/loop',local),/redirected too many times/);
 await assert.rejects(m.get(origin+'/large',{...local,limit:65536}),/returned too much/);
 await assert.rejects(m.get(origin+'/bomb',{...local,limit:65536}),/returned too much/);
 await assert.rejects(m.get(origin+'/slow',{...local,timeoutMs:300}),/did not answer in time/);
 // What arrived before a limit stopped the download goes with the error.
 await assert.rejects(m.get(origin+'/trickle',{...local,timeoutMs:300}),error=>/did not answer in time/.test(error.message)&&/03 Dec 2026/.test(error.partial.toString()));
 await assert.rejects(m.get(origin+'/huge',{...local,limit:65536}),error=>/returned too much/.test(error.message)&&error.partial.length<=65536);
 await assert.rejects(m.get('http://127.0.0.1:1/feed.xml',local),/could not be reached/);
 await assert.rejects(m.get('ftp://example.test/feed.xml',local),/could not be reached/);
});

test('an address on this host or a private network is refused before anything is sent',async()=>{
 hits=[];
 for(const address of [origin+'/feed.xml',origin.replace('127.0.0.1','localhost')+'/feed.xml',origin.replace('127.0.0.1','[::1]')+'/feed.xml','http://10.0.0.5/feed.xml','http://169.254.169.254/latest/meta-data/'])
  await assert.rejects(m.get(address,{timeoutMs:3000}),/not on the public internet/,address);
 assert.deepEqual(hits,[]);
 const result=await m.probe(origin+'/feed.xml');
 assert.deepEqual(result,{ok:false,httpStatus:null,error:'The address is not on the public internet'});
});

test('a probe answers with the state of the address in a few fixed sentences',async()=>{
 const ask=(path,validators)=>m.probe(origin+path,{now:NOW,validators,getImpl:(address,options)=>m.get(address,{...options,...local,timeoutMs:300})});
 assert.deepEqual(await ask('/feed.xml'),{ok:true,unchanged:false,httpStatus:200,entries:1,dates:['2026-12-05T02:00:00.000Z'],etag:'"v1"',lastModified:'Sat, 05 Dec 2026 02:00:00 GMT'});
 assert.deepEqual(await ask('/feed.xml',{etag:'"v1"',lastModified:null}),{ok:true,unchanged:true,httpStatus:304});
 assert.deepEqual(await ask('/missing'),{ok:false,httpStatus:404,error:'The source answered HTTP 404'});
 assert.deepEqual(await ask('/page'),{ok:false,httpStatus:200,error:'The source did not return a feed'});
 assert.deepEqual(await ask('/slow'),{ok:false,httpStatus:null,error:'The source did not answer in time'});
 // A feed cut short by the time or size limit is read from the part that arrived; its newest entries come first.
 assert.deepEqual(await ask('/trickle'),{ok:true,unchanged:false,httpStatus:200,entries:2,dates:['2026-12-05T02:00:00.000Z','2026-12-03T02:00:00.000Z'],etag:null,lastModified:null});
 const huge=await m.probe(origin+'/huge',{now:NOW,getImpl:(address,options)=>m.get(address,{...options,...local,limit:65536})});
 assert.equal(huge.ok,true);assert.ok(huge.entries>100&&huge.entries<1000,huge.entries);assert.equal(huge.dates[0],new Date(NOW).toISOString());
 // Without an entry in what arrived, the address fails for the reason the download stopped.
 assert.deepEqual(await m.probe(origin+'/large',{now:NOW,getImpl:(address,options)=>m.get(address,{...options,...local,limit:65536})}),{ok:false,httpStatus:null,error:'The source returned too much'});
 // Whatever goes wrong inside, the stored sentence never carries an address or a page's text.
 assert.deepEqual(await m.probe('https://example.test/feed',{getImpl:async()=>{throw Error('connect ECONNREFUSED 203.0.113.7:443');}}),{ok:false,httpStatus:null,error:'The source could not be reached'});
 assert.deepEqual(await m.probe('https://example.test/feed',{getImpl:async()=>({status:304,body:null})}),{ok:false,httpStatus:304,error:'The source answered HTTP 304'});
});

test('each address is asked once, and never one behind a connector or only archived',()=>{
 const feed=(url,extra={})=>({id:'f',url,archived:false,connectorId:null,...extra});
 const catalog={spaces:[{feeds:[feed('https://a.example.test/1'),feed('https://a.example.test/2',{archived:true}),feed('http://127.0.0.1:8765/local',{connectorId:'local'})]},
  {feeds:[feed('https://a.example.test/1'),feed('https://a.example.test/2'),feed('https://b.example.test/3',{archived:true})]}]};
 assert.deepEqual(m.targets(catalog),['https://a.example.test/1','https://a.example.test/2']);
 assert.deepEqual(m.targets(null),[]);
});

test('addresses come due oldest first, a failing one less often, a host a few at a time',()=>{
 const urls=['https://a.example.test/1','https://a.example.test/2','https://a.example.test/3','https://b.example.test/1','https://c.example.test/1'];
 const known=new Map([[m.key(urls[0]),{checkedAt:new Date(NOW-13*HOUR),failures:0}],[m.key(urls[1]),{checkedAt:new Date(NOW-2*HOUR),failures:0}],
  [m.key(urls[3]),{checkedAt:new Date(NOW-20*HOUR),failures:2}],[m.key(urls[4]),{checkedAt:new Date(NOW-30*HOUR),failures:2}]]);
 const pick=options=>m.due(urls,known,{intervalHours:12,now:NOW,...options}).map(item=>item.url);
 // Never asked first, then by age. b failed twice 20 hours ago and waits for 24.
 assert.deepEqual(pick(),[urls[2],urls[4],urls[0]]);
 assert.deepEqual(pick({limit:2}),[urls[2],urls[4]]);
 assert.deepEqual(pick({hostLimit:1}),[urls[2],urls[4]]);
 // However often an address failed, it is asked again within four intervals.
 const stubborn=new Map([[m.key(urls[0]),{checkedAt:new Date(NOW-48*HOUR),failures:40}]]);
 assert.deepEqual(m.due([urls[0]],stubborn,{intervalHours:12,now:NOW}).map(item=>item.url),[urls[0]]);
 assert.deepEqual(m.due([urls[0]],stubborn,{intervalHours:12,now:NOW-HOUR*2}).length,0);
});

test('the settings come from the environment',()=>{
 assert.deepEqual(m.settings({}),{enabled:false,intervalHours:12});
 assert.deepEqual(m.settings({RSSD_SOURCES_PROBE_ENABLED:'1',RSSD_SOURCES_PROBE_HOURS:'6'}),{enabled:true,intervalHours:6});
 assert.deepEqual(m.settings({RSSD_SOURCES_PROBE_ENABLED:'true'}).enabled,false);
 for(const value of ['0','169','1.5','soon'])assert.throws(()=>m.settings({RSSD_SOURCES_PROBE_HOURS:value}),/between 1 and 168/);
});

test('a stored answer is described by how recently the source had an entry',()=>{
 const row=(dates,extra={})=>({url:'https://example.test/feed',checkedAt:new Date(NOW-HOUR),okAt:new Date(NOW-HOUR),failures:0,httpStatus:200,error:null,entries:dates.length,dates:dates.map(days=>new Date(NOW-days*DAY).toISOString()),...extra});
 const state=(dates,extra)=>m.describe(row(dates,extra),NOW).state;
 assert.equal(state([1,3,40]),'active');assert.equal(state([31,200]),'quiet');assert.equal(state([181]),'dormant');assert.equal(state([]),'undated');
 assert.deepEqual(m.describe(row([1,3,8,29,40]),NOW),{url:'https://example.test/feed',state:'active',checkedAt:new Date(NOW-HOUR).toISOString(),okAt:new Date(NOW-HOUR).toISOString(),failures:0,httpStatus:200,error:null,
  entries:5,latestEntryAt:new Date(NOW-DAY).toISOString(),recent7:2,recent30:4});
 // A failing address keeps what was last known of its entries, and says why it fails.
 const failing=m.describe(row([2],{failures:3,httpStatus:403,error:'The source answered HTTP 403',okAt:new Date(NOW-5*DAY)}),NOW);
 assert.deepEqual([failing.state,failing.failures,failing.error,failing.recent7,failing.okAt],['refused',3,'The source answered HTTP 403',1,new Date(NOW-5*DAY).toISOString()]);
 // Turned away (a bot challenge, a block on data-centre addresses) is told apart from any other failure.
 for(const status of [202,403,418,429,451])assert.equal(state([2],{failures:1,httpStatus:status,error:`The source answered HTTP ${status}`}),'refused',status);
 for(const [status,error] of [[404,'The source answered HTTP 404'],[503,'The source answered HTTP 503'],[200,'The source did not return a feed'],[null,'The source did not answer in time']])
  assert.equal(state([2],{failures:1,httpStatus:status,error}),'failed',status);
 // The dates may arrive as stored text.
 assert.equal(m.describe({...row([]),dates:JSON.stringify([new Date(NOW-DAY).toISOString()])},NOW).state,'active');
});
