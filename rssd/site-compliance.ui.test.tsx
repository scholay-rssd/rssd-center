import React from 'react';
import {render,screen,fireEvent,waitFor,cleanup,within} from '@testing-library/react';
import {SiteServices} from '../apps/frontend/src/components/rssd/site-services';
import {refusalsFile} from '../apps/frontend/src/components/rssd/site-compliance';
const {LEAST_WITH_COMPLIANCE}=require('./site-records.cjs');
// The site is in New York, and whoever runs this is somewhere else: its records have the site's days and hours.
const registry=[{id:'research',name:'Research'}],ZONE='America/New_York',when=(value:string)=>new Date(value).toLocaleString('zh-CN',{hour12:false,timeZone:ZONE});
// What the page hands to the browser as a file: its name and its bytes.
const files:{name:string;blob:Blob}[]=[];
const bytes=(blob:Blob)=>new Promise<Buffer>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(Buffer.from(reader.result as ArrayBuffer));reader.onerror=reject;reader.readAsArrayBuffer(blob);});
let blob:Blob;
beforeAll(()=>{
 HTMLDialogElement.prototype.showModal??=function(this:HTMLDialogElement){this.open=true;};HTMLDialogElement.prototype.close??=function(this:HTMLDialogElement){this.open=false;};
 (URL as any).createObjectURL=(given:Blob)=>{blob=given;return 'blob:fixture';};(URL as any).revokeObjectURL=()=>{};
 HTMLAnchorElement.prototype.click=function(this:HTMLAnchorElement){files.push({name:this.download,blob});};
});
afterEach(()=>{cleanup();files.length=0;});

const ann={id:'account-ann',email:'ann@mail.example',label:null,status:'active'},neo={id:'account-neo',email:null,label:'neo',status:'disabled'},gone={id:'account-gone',email:null,label:null,status:'gone'};
const at=(minute:number)=>`2026-12-23T04:${String(minute).padStart(2,'0')}:00.000Z`;
const call={callerKind:'account',client:null,account:ann,caller:null,ip:'203.0.113.7',port:51234,model:'fast',ownKey:false,source:null};
const refusals=[
 {...call,id:14,at:at(14),client:'ime',source:'typing',stage:'input',code:'data_inspection_failed',question:'不该出现在列表里的提问',answer:''},
 {...call,id:13,at:at(13),account:neo,ip:'2001:db8::7',port:null,stage:'output',code:'DataInspectionFailed',question:'=HYPERLINK("https://elsewhere.example","看")',answer:'第一行\n第二行，"带引号"'},
 {...call,id:12,at:at(12),account:gone,stage:'unknown',code:'content_filter',question:'注销以后还在的提问',answer:'说到一半'},
 {...call,id:11,at:at(11),callerKind:'visitor',account:null,caller:'3f2a9c000000',ownKey:true,stage:'input',code:'data_inspection_failed',question:'',answer:''},
];
const reviews=[{id:22,at:at(22),callerKind:'platform:linuxdo',client:null,account:null,caller:'77aa00000000',model:'deep',question:'问了什么',answer:'答了什么'},{id:21,at:at(21),callerKind:'account',client:'ime',account:ann,caller:null,model:'fast',question:'只有图片',answer:''}];
const calls=[
 {...call,id:33,at:at(33),outcome:'answered',code:null,inputTokens:1200,outputTokens:3400,ms:2340},{...call,id:32,at:at(32),outcome:'interrupted',code:'caller_left',inputTokens:null,outputTokens:null,ms:810},
 {...call,id:31,at:at(31),outcome:'failed',code:'ai_upstream_error',inputTokens:null,outputTokens:null,ms:90},
 {...call,id:30,at:at(30),outcome:'interrupted',code:'too_large',inputTokens:null,outputTokens:null,ms:1990},
];
// Where a page ends: the time and the number of its last row.
const place=(row:any)=>Date.parse(row.at)+'.'+row.id,numbered=(given:any)=>Number(String(given).split('.')[1]);
const listed=({question,answer,...row}:any)=>question===undefined?row:{...row,questionChars:question.length,answerChars:answer.length};
// The Center's side: what is on record of one site, given as it gives it, `size` to a page.
function center({days=190 as number|null,compliance=true,size=50}={}){
 const sites=[{siteId:'fixture',home:'https://fixture.example',timezone:ZONE,compliance,ai:null,relay:null,storage:null},{siteId:'plain',home:'https://plain.example',timezone:'UTC',compliance:false,ai:null,relay:null,storage:null}];
 const records:any={days,suggested:190,audit:{count:0,oldest:null},usage:{count:0,oldest:null},refusals:{count:4,oldest:at(11)},calls:{count:4,oldest:at(30)},counted:100000},kept:any={refusals,reviews,calls},asked:any[]=[];
 const api=async(path:string,method='GET',body?:any)=>{
  asked.push([path,method,body]);
  if(path==='/site-services')return JSON.parse(JSON.stringify({upstream:null,sites,records:{...records,least:sites.some(site=>site.compliance)?LEAST_WITH_COMPLIANCE:30}}));
  if(path==='/site-accounts')return {pools:[{id:'readers',accounts:2,disabled:1,sites:['fixture']}],recent:[],sites:sites.map(({siteId})=>({siteId,account:null}))};
  if(path.startsWith('/site-accounts/search?id='))return {accounts:path.endsWith('account-ann')?[{...ann,poolId:'readers',createdSiteId:'fixture',createdAt:at(1),lastSignInAt:at(2),sessions:1}]:[]};
  const [,siteId,rest]=path.match(/^\/site-services\/([^/]+)\/compliance(.*)$/)!,site=sites.find(item=>item.siteId===siteId)!;
  if(!rest){if(body.enabled&&(records.days??0)<LEAST_WITH_COMPLIANCE)throw Error('Set how long records are kept first');site.compliance=body.enabled;return {siteId,compliance:body.enabled};}
  if(rest==='/refusals/export'){
   const wanted=body.id?refusals.filter(row=>row.id===body.id):[...refusals].reverse().filter(row=>row.id>(body.after?numbered(body.after):0)&&row.at.slice(0,10)>=body.from&&row.at.slice(0,10)<=body.to),items=wanted.slice(0,3);
   return {siteId,items,next:wanted.length>3?place(items.at(-1)):null};
  }
  const [route,query='']=rest.slice(1).split('?'),[name,id]=route.split('/'),asks=new URLSearchParams(query);
  if(siteId==='plain')return {siteId,items:[],next:null};
  if(id)return {siteId,item:kept[name].find((row:any)=>row.id===Number(id))};
  const rows=kept[name].filter((row:any)=>(!asks.get('before')||row.id<numbered(asks.get('before')))&&(!asks.get('account')||[row.account?.email,row.account?.id].includes(asks.get('account'))));
  return {siteId,items:rows.slice(0,size).map(listed),next:rows.length>size?place(rows[size-1]):null};
 };
 return {api,asked,sites,records,reads:()=>asked.map(([path])=>path).filter(path=>path.includes('/compliance'))};
}
const section=async()=>within(await screen.findByRole('region',{name:'合规记录'}));
const lists=()=>within(screen.getByRole('region',{name:'fixture 的合规记录'})),table=()=>lists().getAllByRole('row').slice(1).map(row=>within(row).getAllByRole('cell').map(cell=>cell.textContent));
const open=async(options={})=>{const it=center(options);render(<SiteServices api={it.api} registry={registry}/>);fireEvent.click((await section()).getAllByRole('button',{name:'查看记录'})[0]);await waitFor(()=>expect(table().length).toBeGreaterThan(0));return it;};
const press=(name:string|RegExp,within_=lists())=>fireEvent.click(within_.getByRole('button',{name}));

test('a site keeps compliance records only once the owner says so, and not before there is a period for them',async()=>{
 const it=center({days:null,compliance:false});render(<SiteServices api={it.api} registry={registry}/>);
 const here=await section(),row=()=>here.getByText('fixture').closest('tr')!;
 expect(within(row()).getByText('没有打开')).toBeTruthy();
 fireEvent.click(within(row()).getByRole('button',{name:'记录设置'}));
 const drawer=()=>within(screen.getByRole('dialog',{name:'合规记录'})),box=()=>drawer().getByLabelText('打开合规记录') as HTMLInputElement;
 // What it starts, the step that comes before it, and why it cannot be turned on yet.
 expect(drawer().getByText(/^新版隐私说明公开以后再打开。/)).toBeTruthy();expect(drawer().getByText(/固定留 30 天，不进备份/)).toBeTruthy();
 expect(drawer().getByText(`还没有定保存期限。先把它设成 ${LEAST_WITH_COMPLIANCE} 天或更长，再来打开。`)).toBeTruthy();
 expect([box().disabled,(drawer().getByRole('button',{name:'保存'}) as HTMLButtonElement).disabled]).toEqual([true,true]);
 fireEvent.click(drawer().getByRole('button',{name:'关闭详情'}));cleanup();

 const ready=center({days:LEAST_WITH_COMPLIANCE,compliance:false});render(<SiteServices api={ready.api} registry={registry}/>);
 // Before a site has it on, the period is the owner's to shorten and to take back.
 const form=within(await screen.findByRole('form',{name:'记录的保存期限'})),days=()=>form.getByLabelText(/^保存天数/) as HTMLInputElement;
 expect(days().min).toBe('30');expect(form.getByRole('button',{name:'停止清理'})).toBeTruthy();
 fireEvent.click((await section()).getAllByRole('button',{name:'记录设置'})[0]);
 expect(box().checked).toBe(false);fireEvent.click(box());fireEvent.click(drawer().getByRole('button',{name:'保存'}));
 await screen.findByText('fixture 的合规记录已打开');
 expect(ready.asked.find(([path])=>path==='/site-services/fixture/compliance')).toEqual(['/site-services/fixture/compliance','POST',{enabled:true}]);
 const list=await section();expect(within(list.getByText('fixture').closest('tr')!).getByText('已打开')).toBeTruthy();expect(within(list.getByText('plain').closest('tr')!).getByText('没有打开')).toBeTruthy();
 // From now on it cannot be shorter than the law has it, nor taken back.
 expect(days().min).toBe(String(LEAST_WITH_COMPLIANCE));expect(form.queryByRole('button',{name:'停止清理'})).toBeNull();expect(form.getByText(`有站点打开了合规记录，期限不能少于 ${LEAST_WITH_COMPLIANCE} 天，也不能停止清理。`)).toBeTruthy();
 // Off again, whatever the period.
 await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
 fireEvent.click(list.getAllByRole('button',{name:'记录设置'})[0]);expect(box().checked).toBe(true);fireEvent.click(box());fireEvent.click(drawer().getByRole('button',{name:'保存'}));
 await screen.findByText('fixture 的合规记录已关闭');expect(ready.asked.filter(([,method])=>method==='POST').at(-1)[2]).toEqual({enabled:false});
});

test('the three lists say who, from where and how it ended, and carry nobody\'s words',async()=>{
 const it=await open();
 expect(it.reads()).toEqual(['/site-services/fixture/compliance/refusals']);expect(when(at(14))).toMatch(/^2026\/12\/22 23:14/);expect(lists().getByText('日期和时间按本站的时区（America/New_York）。')).toBeTruthy();
 expect(table()).toEqual([
  ['ann@mail.example客户端 ime · 意识流输入',when(at(14)),'203.0.113.7端口 51234','fast','提问data_inspection_failed','11','查看'],
  ['neo已停用 · 网页',when(at(13)),'2001:db8::7','fast','回答DataInspectionFailed',String(refusals[1].question.length),'查看'],
  ['已注销的账号account-gone · 网页',when(at(12)),'203.0.113.7端口 51234','fast','服务没有说明content_filter','9','查看'],
  ['匿名访客 3f2a9c000000自带密钥',when(at(11)),'203.0.113.7端口 51234','fast','提问data_inspection_failed','0','查看']]);
 // An account that is gone has nothing to lead to.
 expect(lists().queryByRole('button',{name:'已注销的账号'})).toBeNull();
 press('审核副本');await waitFor(()=>expect(table()).toEqual([['LINUX DO 微应用用户 77aa00000000',when(at(22)),'deep','4','4','查看'],['ann@mail.example客户端 ime',when(at(21)),'fast','4','0','查看']]));
 // The owner is told what is not here, so that nothing seems to be missing.
 expect(lists().getByText(/^只有最近 30 天的。意识流输入不留正文/)).toBeTruthy();expect(lists().queryByRole('button',{name:'导出'})).toBeNull();
 press('调用日志');await waitFor(()=>expect(table()).toEqual([['ann@mail.example网页',when(at(33)),'203.0.113.7端口 51234','fast','已回答','1,200','3,400','2.3 秒'],
  ['ann@mail.example网页',when(at(32)),'203.0.113.7端口 51234','fast','中断对方离开了','—','—','0.8 秒'],['ann@mail.example网页',when(at(31)),'203.0.113.7端口 51234','fast','失败ai_upstream_error','—','—','0.1 秒'],['ann@mail.example网页',when(at(30)),'203.0.113.7端口 51234','fast','中断回答太大','—','—','2.0 秒']]));
 for(const row of [...refusals,...reviews])for(const words of [row.question,row.answer].filter(Boolean))expect(document.body.textContent).not.toContain(words);
 // Another site's records are its own, and one that keeps none says so.
 press('收起');expect(screen.queryByRole('region',{name:'fixture 的合规记录'})).toBeNull();
 fireEvent.click((await section()).getAllByRole('button',{name:'查看记录'})[1]);
 const plain=within(screen.getByRole('region',{name:'plain 的合规记录'}));expect(await plain.findByText('还没有拒答记录')).toBeTruthy();expect(plain.getByText('本站没有打开合规记录。')).toBeTruthy();
});

test('records are looked up by account and by day, and turned a page at a time',async()=>{
 const it=await open({size:2}),last=()=>it.reads().at(-1),ids=()=>lists().getAllByRole('button',{name:/^查看第/}).map(button=>button.getAttribute('aria-label'));
 expect(lists().getByText('第 1 页')).toBeTruthy();expect((lists().getByRole('button',{name:'上一页'}) as HTMLButtonElement).disabled).toBe(true);
 press('下一页');await waitFor(()=>expect(ids()).toEqual(['查看第 12 条','查看第 11 条']));expect(last()).toBe('/site-services/fixture/compliance/refusals?before='+place(refusals[1]));
 expect(lists().getByText('第 2 页')).toBeTruthy();expect((lists().getByRole('button',{name:'下一页'}) as HTMLButtonElement).disabled).toBe(true);
 press('上一页');await waitFor(()=>expect(ids()).toEqual(['查看第 14 条','查看第 13 条']));press('下一页');await waitFor(()=>expect(ids()).toEqual(['查看第 12 条','查看第 11 条']));
 // A new question starts on the first page, whichever page the last one had been turned to.
 const type=(name:string,value:string)=>fireEvent.change(lists().getByLabelText(name),{target:{value}});
 type('账号',' ann@mail.example ');type('从哪天','2026-12-01');type('到哪天','2026-12-23');press('查找');
 await waitFor(()=>expect(ids()).toEqual(['查看第 14 条']));expect(last()).toBe('/site-services/fixture/compliance/refusals?account=ann%40mail.example&from=2026-12-01&to=2026-12-23');
 // The same question of another list.
 press('调用日志');await waitFor(()=>expect(table()).toHaveLength(2));expect(last()).toBe('/site-services/fixture/compliance/calls?account=ann%40mail.example&from=2026-12-01&to=2026-12-23');
 type('账号','nobody');press('查找');expect(await lists().findByText('没有符合条件的调用日志')).toBeTruthy();
});

test('a record is opened one at a time with its words, and leads to the account',async()=>{
 const it=await open(),drawer=()=>within(screen.getByRole('dialog',{name:'拒答记录'}));
 press('查看第 13 条');
 // Shown as it was written, and as text.
 expect(await drawer().findByText('=HYPERLINK("https://elsewhere.example","看")')).toBeTruthy();expect(drawer().getByText(/^第一行/).textContent).toBe('第一行\n第二行，"带引号"');expect(drawer().queryByRole('link')).toBeNull();
 expect(it.reads().slice(1)).toEqual(['/site-services/fixture/compliance/refusals/13']);
 expect([...screen.getByRole('dialog').querySelectorAll('dd')].map(item=>item.textContent)).toEqual([when(at(13)),'neo · 已停用 · 网页','2001:db8::7','fast','回答','DataInspectionFailed']);
 fireEvent.click(drawer().getByRole('button',{name:'关闭详情'}));
 press('查看第 11 条');expect(await drawer().findAllByText('自带密钥的请求不留正文。')).toHaveLength(2);expect(drawer().queryByRole('button',{name:'查看账号'})).toBeNull();
 fireEvent.click(drawer().getByRole('button',{name:'关闭详情'}));
 press('查看第 12 条');expect(await drawer().findByText('注销以后还在的提问')).toBeTruthy();expect(drawer().queryByRole('button',{name:'查看账号'})).toBeNull();
 fireEvent.click(drawer().getByRole('button',{name:'关闭详情'}));
 press('查看第 14 条');expect(await drawer().findByText('还没有生成。')).toBeTruthy();
 // The account itself, where it can be shut.
 fireEvent.click(drawer().getByRole('button',{name:'查看账号'}));expect(screen.queryByRole('dialog')).toBeNull();
 const card=within(await screen.findByRole('group',{name:'ann@mail.example（readers）'}));expect(card.getByText('账号编号 account-ann')).toBeTruthy();expect(card.getByRole('button',{name:'停用账号'})).toBeTruthy();
 expect(it.asked.at(-1)[0]).toBe('/site-accounts/search?id=account-ann');
 // From the list as well, and an account that was deleted meanwhile is said to be gone.
 press('neo');expect(await screen.findByText('没有这个编号的账号，可能已经注销。')).toBeTruthy();expect(it.asked.at(-1)[0]).toBe('/site-accounts/search?id=account-neo');
});

test('refusals are handed over as a file: one record, or all of some days, however many calls that takes',async()=>{
 const it=await open(),posted=()=>it.asked.filter(([,method])=>method==='POST').map(([,,body])=>body);
 press('导出');expect(lists().getByRole('alert').textContent).toBe('先选好起止日期，再导出。');expect(posted()).toEqual([]);
 fireEvent.change(lists().getByLabelText('从哪天'),{target:{value:'2026-12-01'}});fireEvent.change(lists().getByLabelText('到哪天'),{target:{value:'2026-12-23'}});press('导出');
 await lists().findByText('已导出 4 条拒答记录');expect(lists().queryByRole('alert')).toBeNull();
 expect(posted()).toEqual([{from:'2026-12-01',to:'2026-12-23'},{from:'2026-12-01',to:'2026-12-23',after:place(refusals[1])}]);
 expect(files.map(file=>file.name)).toEqual(['fixture-拒答记录-2026-12-01至2026-12-23.csv']);
 const text=(await bytes(files[0].blob)).toString('utf8');expect(text).toBe(refusalsFile([...refusals].reverse(),ZONE));
 // Nothing in those days: no empty file.
 fireEvent.change(lists().getByLabelText('从哪天'),{target:{value:'2026-12-24'}});fireEvent.change(lists().getByLabelText('到哪天'),{target:{value:'2026-12-24'}});press('导出');
 await lists().findByText('这段时间没有拒答记录，没有可以导出的。');expect(files).toHaveLength(1);
 press('查看第 12 条');const drawer=within(screen.getByRole('dialog',{name:'拒答记录'}));fireEvent.click(await drawer.findByRole('button',{name:'导出这一条'}));
 await waitFor(()=>expect(files).toHaveLength(2));expect(posted().at(-1)).toEqual({id:12});expect(files[1].name).toBe('fixture-拒答记录-12.csv');
});

test('the file opens in a spreadsheet as the text it is',()=>{
 const text=refusalsFile([refusals[1],refusals[2],{...refusals[0],question:'＝1+1',answer:'-3 度'}],ZONE);
 // The mark Excel knows UTF-8 by, every cell in quotes, and a line for each record.
 expect(text.charCodeAt(0)).toBe(0xFEFF);
 const cells=[...text.slice(1).matchAll(/"((?:[^"]|"")*)"(,|\r\n)/g)],lines:string[][]=[[]];
 for(const [,cell,end] of cells){lines.at(-1)!.push(cell.replaceAll('""','"'));if(end!==',')lines.push([]);}
 expect(cells.map(([whole])=>whole).join('')).toBe(text.slice(1));expect(lines.pop()).toEqual([]);expect(lines).toHaveLength(4);
 const record=(line:string[])=>Object.fromEntries(line.map((value,index)=>[lines[0][index],value]));
 // Nothing somebody wrote begins like a formula.
 expect(record(lines[1])).toEqual({编号:'13','时间（America/New_York）':when(at(13)),'时间（UTC）':at(13),来自:'登录用户',账号编号:'account-neo',邮箱:'',第三方登录名:'neo',访客标识:'',客户端:'',IP:'2001:db8::7',源端口:'',模型:'fast',自带密钥:'否',意识流输入:'否',没通过的是:'回答',错误码:'DataInspectionFailed',
  提问:'\'=HYPERLINK("https://elsewhere.example","看")',已经生成的回答:'第一行\n第二行，"带引号"'});
 expect(record(lines[2])).toMatchObject({来自:'已注销的账号',账号编号:'account-gone',没通过的是:'服务没有说明'});
 expect(record(lines[3])).toMatchObject({意识流输入:'是',客户端:'ime',提问:'\'＝1+1',已经生成的回答:'\'-3 度'});
 for(const start of ['=','+','-','@','＋','－','＠','\t','\r','\n'])expect(refusalsFile([{...refusals[0],question:start+'1'}],ZONE)).toContain('"\''+start+'1"');
});

test('what the Center refuses is said where the owner is, and an answer that comes late is not shown for another list',async()=>{
 const it=center();let release=()=>{};const held=new Promise<void>(resolve=>{release=resolve;});
 const api=async(path:string,...rest:any[])=>{if(path.endsWith('/compliance/reviews'))await held;if(path.endsWith('/compliance/calls'))throw Error('Site not found');return (it.api as any)(path,...rest);};
 render(<SiteServices api={api} registry={registry}/>);fireEvent.click((await section()).getAllByRole('button',{name:'查看记录'})[0]);await waitFor(()=>expect(table()).toHaveLength(4));
 press('审核副本');expect(lists().getByText('正在读取…')).toBeTruthy();
 press('拒答记录');await waitFor(()=>expect(table()).toHaveLength(4));release();await held;await Promise.resolve();expect(table()[0]).toContain('提问data_inspection_failed');
 press('调用日志');expect((await lists().findByRole('alert')).textContent).toBe('Site not found');expect(lists().queryByText('正在读取…')).toBeNull();
});
