import React from 'react';
import {render,screen,fireEvent,waitFor,cleanup,within} from '@testing-library/react';
import {SiteServices} from '../apps/frontend/src/components/rssd/site-services';
afterEach(cleanup);
beforeAll(()=>{HTMLDialogElement.prototype.showModal??=function(this:HTMLDialogElement){this.open=true;};HTMLDialogElement.prototype.close??=function(this:HTMLDialogElement){this.open=false;};});
const registry=[{id:'research',name:'Research'}];
const settings={models:['fast','deep'],defaultModel:'fast',dailySignedIn:30,dailyAnonymous:3,dailyAnonymousPerAddress:30,perMinute:10,maxOutputTokens:8192,maxBodyBytes:1048576,maxConcurrent:10,ownKey:false};
function center(start:{upstream:any;sites:any[];records?:any}){
 const state=JSON.parse(JSON.stringify(start)),calls:any[]=[];
 const api=async(path:string,method='GET',body?:any)=>{
  // The accounts part of the section reads its own list; its screen has its own test.
  if(path==='/site-accounts')return {pools:[],recent:[],sites:state.sites.map((s:any)=>({siteId:s.siteId,account:null}))};
  calls.push([path,method,body]);
  if(path==='/site-services')return JSON.parse(JSON.stringify(state));
  if(path==='/site-services/upstream'){state.upstream=body;return body;}
  if(path==='/site-services/records'){state.records={...state.records,days:body.days};return state.records;}
  const [,id,rest]=path.match(/^\/site-services\/([^/]+)\/(.+)$/)!;let site=state.sites.find(s=>s.siteId===id);
  if(rest==='access'){const created=!site;if(!site)state.sites.push(site={siteId:id,ai:null});Object.assign(site,{home:body.home,timezone:body.timezone});return {siteId:id,home:body.home,timezone:body.timezone,...(created||body.rotate?{token:'rssd_site_fixture-'+state.sites.length}:{})};}
  // The device relay and storage: what was saved comes back with what the site holds, nothing yet.
  if(rest==='relay'||rest==='storage'){site[rest]={workspaceId:body.workspaceId,enabled:body.enabled,settings:body.settings,...(rest==='relay'?{waiting:0,bytes:0}:{accounts:0,objects:0,bytes:0})};return {siteId:id,service:rest,workspaceId:body.workspaceId,enabled:body.enabled,settings:body.settings};}
  if(rest==='ai'){if(body.enabled&&!state.upstream)throw Error('Set the AI upstream first');site.ai={workspaceId:body.workspaceId,enabled:body.enabled,settings:{...settings,...body.settings},hasUpstreamToken:Boolean(body.upstreamToken)||Boolean(site.ai?.hasUpstreamToken)};return {siteId:id,enabled:body.enabled};}
  return {siteId:id,days:30,usage:[{day:'2026-12-14',model:'fast',signedIn:false,ownKey:false,requests:12,callers:5,inputTokens:3400,outputTokens:9100},{day:'2026-12-13',model:'deep',signedIn:true,ownKey:false,requests:2,callers:1,inputTokens:600,outputTokens:1500}]};
 };
 return {api,calls,state};
}

test('registering a site shows its credential once, and the AI service is set up from the same list',async()=>{
 const {api,calls}=center({upstream:null,sites:[]});
 render(<SiteServices api={api} registry={registry}/>);
 await screen.findByText('还没有登记站点');
 fireEvent.click(screen.getByRole('button',{name:'登记站点'}));
 fireEvent.change(screen.getByLabelText(/^站点标识/),{target:{value:'fixture'}});fireEvent.change(screen.getByLabelText(/^站点主页/),{target:{value:'https://fixture.example'}});
 fireEvent.click(screen.getByRole('button',{name:'登记并生成令牌'}));
 const token=await screen.findByLabelText('站点令牌') as HTMLInputElement;
 expect(token.value).toBe('rssd_site_fixture-1');expect(token.type).toBe('password');
 expect(calls.at(-2)).toEqual(['/site-services/fixture/access','POST',{home:'https://fixture.example',timezone:'Asia/Shanghai'}]);
 fireEvent.click(screen.getByRole('button',{name:'完成'}));
 expect(screen.queryByLabelText('站点令牌')).toBeNull();
 const row=screen.getAllByText('fixture')[0].closest('tr')!;expect(within(row).getByText('未设置')).toBeTruthy();

 // The upstream is set once for every site.
 const upstream=screen.getByRole('form',{name:'AI 上游'});
 fireEvent.change(within(upstream).getByLabelText('上游地址'),{target:{value:'https://models.example/v1'}});
 fireEvent.click(within(upstream).getByRole('button',{name:'保存上游'}));
 await screen.findByText('AI 上游已保存');
 expect(calls.find(([path])=>path==='/site-services/upstream')[2]).toEqual({baseUrl:'https://models.example/v1',ownKeyEndpoints:[]});

 fireEvent.click(within(screen.getAllByText('fixture')[0].closest('tr')!).getByRole('button',{name:'AI 设置'}));
 const key=screen.getByLabelText(/^本站的上游令牌/) as HTMLInputElement;expect(key.required).toBe(true);
 fireEvent.click(screen.getByLabelText('开通'));
 fireEvent.change(screen.getByLabelText('所属工作空间'),{target:{value:'research'}});
 fireEvent.change(key,{target:{value:'sk-fixture-key'}});
 fireEvent.change(screen.getByLabelText('可用的模型'),{target:{value:'fast\ndeep\nfast'}});
 fireEvent.change(screen.getByLabelText('匿名访客每天'),{target:{value:'5'}});
 fireEvent.change(screen.getByLabelText(/^身份说明/),{target:{value:'  你是犀术AI。 '}});
 // What the site shows its users about the AI is the owner's own text; the part left empty is sent as none.
 fireEvent.change(screen.getByLabelText('模型名称'),{target:{value:' 示例大模型 '}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await screen.findByText('fixture 的 AI 服务已开通');
 expect(calls.find(([path])=>path==='/site-services/fixture/ai')[2]).toEqual({workspaceId:'research',enabled:true,upstreamToken:'sk-fixture-key',
  settings:{models:['fast','deep'],defaultModel:'fast',visionModel:null,identity:'你是犀术AI。',disclosedModel:'示例大模型',disclosedFiling:null,dailySignedIn:30,dailyMember:200,dailyAnonymous:5,dailyAnonymousPerAddress:30,perMinute:10,maxOutputTokens:8192,maxConcurrent:10,
   monthlySignedIn:null,memberFiveHours:null,memberWeekly:null,memberMonthly:null,ownKey:false,promptScan:false}});
 const saved=screen.getAllByText('fixture')[0].closest('tr')!;
 expect(within(saved).getByText('已开通')).toBeTruthy();expect(within(saved).getByText('登录 30/天 · 会员 200/天 · 匿名 5/天')).toBeTruthy();expect(within(saved).getByText('Research')).toBeTruthy();
});

test('a saved key is never shown or resent, a credential is replaced only when asked, and usage is totalled',async()=>{
 const {api,calls}=center({upstream:{baseUrl:'https://models.example/v1',ownKeyEndpoints:['https://own.example/v1']},sites:[{siteId:'fixture',home:'https://fixture.example',timezone:'UTC',ai:{workspaceId:'research',enabled:true,settings,hasUpstreamToken:true}}]});
 render(<SiteServices api={api} registry={registry}/>);
 const row=(await screen.findAllByText('fixture'))[0].closest('tr')!;
 expect((within(screen.getByRole('form',{name:'AI 上游'})).getByLabelText(/^访客自带密钥/) as HTMLTextAreaElement).value).toBe('https://own.example/v1');
 // A site saved before members had an allowance of their own is shown the default, and saving writes it down.
 expect(within(row).getByText('登录 30/天 · 会员 200/天 · 匿名 3/天')).toBeTruthy();
 fireEvent.click(within(row).getByRole('button',{name:'AI 设置'}));
 expect((screen.getByLabelText('会员每天') as HTMLInputElement).value).toBe('200');
 const key=screen.getByLabelText(/^本站的上游令牌/) as HTMLInputElement;expect(key.value).toBe('');expect(key.required).toBe(false);
 fireEvent.change(screen.getByLabelText(/^识图模型/),{target:{value:'deep'}});
 fireEvent.click(screen.getByLabelText('开通'));fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await screen.findByText('fixture 的 AI 服务已保存，尚未开通');
 const sent=calls.find(([path,method])=>path==='/site-services/fixture/ai'&&method==='POST')[2];
 expect('upstreamToken' in sent).toBe(false);expect(sent.enabled).toBe(false);expect(sent.settings.visionModel).toBe('deep');expect(sent.settings.identity).toBe(null);expect(sent.settings.dailyMember).toBe(200);
 // A site saved before the two lines to show existed has neither.
 expect([sent.settings.disclosedModel,sent.settings.disclosedFiling]).toEqual([null,null]);

 fireEvent.click(within(screen.getAllByText('fixture')[0].closest('tr')!).getByRole('button',{name:'登记信息'}));
 expect(screen.queryByLabelText(/^站点标识/)).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await waitFor(()=>expect(calls.some(([path,,body])=>path==='/site-services/fixture/access'&&!('rotate' in body))).toBe(true));
 await waitFor(()=>expect(screen.queryByLabelText(/^站点主页/)).toBeNull());expect(screen.queryByLabelText('站点令牌')).toBeNull();
 fireEvent.click(within(screen.getAllByText('fixture')[0].closest('tr')!).getByRole('button',{name:'登记信息'}));
 fireEvent.click(screen.getByLabelText(/^同时更换站点令牌/));fireEvent.click(screen.getByRole('button',{name:'保存'}));
 expect(((await screen.findByLabelText('站点令牌')) as HTMLInputElement).value).toBe('rssd_site_fixture-1');
 expect(calls.at(-2)[2]).toEqual({home:'https://fixture.example',timezone:'UTC',rotate:true});
 fireEvent.click(screen.getByRole('button',{name:'完成'}));

 fireEvent.click(within(screen.getAllByText('fixture')[0].closest('tr')!).getByRole('button',{name:'用量'}));
 await screen.findByText('共 14 次请求，输入 4,000、输出 10,600 token。');
 expect(screen.getByText('匿名访客')).toBeTruthy();expect(screen.getByText('登录用户')).toBeTruthy();
});

test('the periods are set with the other allowances: an empty one is out of use, and a member\'s lie one inside the other',async()=>{
 const {api,calls}=center({upstream:{baseUrl:'https://models.example/v1',ownKeyEndpoints:[]},sites:[{siteId:'fixture',home:'https://fixture.example',timezone:'UTC',
  ai:{workspaceId:'research',enabled:true,settings:{...settings,dailyMember:200,monthlySignedIn:50,memberFiveHours:null,memberWeekly:null,memberMonthly:40},hasUpstreamToken:true}}]});
 render(<SiteServices api={api} registry={registry}/>);
 const row=(await screen.findAllByText('fixture'))[0].closest('tr')!;
 // The list says how each kind of caller is counted. A member's month is never below another signed-in caller's.
 expect(within(row).getByText('登录 50/月 · 会员 50/月 · 匿名 3/天')).toBeTruthy();
 fireEvent.click(within(row).getByRole('button',{name:'AI 设置'}));
 const field=(name:string)=>screen.getByLabelText(name) as HTMLInputElement,memberFields=()=>['会员每 5 小时','会员每周（7 天）','会员每月（30 天）'].map(field);
 expect([field('登录用户每月（30 天）').value,field('会员每 5 小时').value,field('会员每周（7 天）').value,field('会员每月（30 天）').value]).toEqual(['50','','','40']);
 expect(field('会员每周（7 天）').required).toBe(false);expect(field('登录用户每天').required).toBe(true);
 // A shorter period may not allow more than a longer one: the field that allows too little is marked as it is typed, and the form is not sent.
 const type=(name:string,value:string)=>fireEvent.input(field(name),{target:{value}});
 type('会员每 5 小时','100');type('会员每周（7 天）','1000');type('会员每月（30 天）','900');
 expect(field('会员每月（30 天）').validationMessage).toMatch(/^会员的三个周期一层套一层/);expect(field('会员每周（7 天）').validity.valid).toBe(true);
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 expect(calls.some(([path,method])=>path==='/site-services/fixture/ai'&&method==='POST')).toBe(false);
 // Two periods apart are held to the same order, and an empty one is left out of it.
 type('会员每周（7 天）','');type('会员每月（30 天）','90');expect(field('会员每月（30 天）').validity.valid).toBe(false);
 type('会员每周（7 天）','1000');
 // Emptied, a period is sent as null and the callers it counted go back to the day.
 type('会员每月（30 天）','3000');type('登录用户每月（30 天）','');
 expect(memberFields().every(input=>input.validity.valid)).toBe(true);
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await screen.findByText('fixture 的 AI 服务已开通');
 const sent=calls.find(([path,method])=>path==='/site-services/fixture/ai'&&method==='POST')[2].settings;
 expect([sent.monthlySignedIn,sent.memberFiveHours,sent.memberWeekly,sent.memberMonthly,sent.dailySignedIn,sent.dailyMember]).toEqual([null,100,1000,3000,30,200]);
 expect(within(screen.getAllByText('fixture')[0].closest('tr')!).getByText('登录 30/天 · 会员 100/5 小时 1000/周 3000/月 · 匿名 3/天')).toBeTruthy();
});

test('a refusal from the Center is shown where the owner is working',async()=>{
 const {api}=center({upstream:null,sites:[{siteId:'fixture',home:'https://fixture.example',timezone:'UTC',ai:null}]});
 render(<SiteServices api={api} registry={registry}/>);
 fireEvent.click(within((await screen.findAllByText('fixture'))[0].closest('tr')!).getByRole('button',{name:'AI 设置'}));
 expect(screen.getByText(/还没有设置 AI 上游/)).toBeTruthy();
 fireEvent.click(screen.getByLabelText('开通'));fireEvent.change(screen.getByLabelText('所属工作空间'),{target:{value:'research'}});
 fireEvent.change(screen.getByLabelText(/^本站的上游令牌/),{target:{value:'sk-fixture-key'}});fireEvent.change(screen.getByLabelText('可用的模型'),{target:{value:'fast'}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 expect((await screen.findByRole('alert')).textContent).toBe('Set the AI upstream first');
 expect(screen.getByLabelText('可用的模型')).toBeTruthy();
});

test('a site lets its LINUX DO mini app in once the owner gives the application ID, and usage names that source',async()=>{
 const appId='0195f3a0-0000-7000-8000-000000000001';
 const {api,calls,state}=center({upstream:{baseUrl:'https://models.example/v1',ownKeyEndpoints:[]},sites:[{siteId:'fixture',home:'https://fixture.example',timezone:'UTC',ai:{workspaceId:'research',enabled:true,settings,hasUpstreamToken:true}}]});
 render(<SiteServices api={api} registry={registry}/>);
 const open=async()=>fireEvent.click(within((await screen.findAllByText('fixture'))[0].closest('tr')!).getByRole('button',{name:'AI 设置'}));
 const sent=()=>calls.filter(([path,method])=>path==='/site-services/fixture/ai'&&method==='POST').at(-1)[2];
 // Without an application ID nothing about the platform is sent.
 await open();expect((screen.getByLabelText(/^论坛用户每天/) as HTMLInputElement).value).toBe('100');
 fireEvent.click(screen.getByRole('button',{name:'保存'}));await screen.findByText('fixture 的 AI 服务已开通');
 expect('platforms' in sent().settings).toBe(false);
 await open();
 fireEvent.change(screen.getByLabelText(/^微应用 ID/),{target:{value:appId.toUpperCase()}});
 fireEvent.click(screen.getByLabelText(/^接受本站在 LINUX DO 上的微应用调用/));fireEvent.change(screen.getByLabelText(/^论坛用户每天/),{target:{value:'40'}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await waitFor(()=>expect(sent().settings.platforms).toEqual({linuxdo:{enabled:true,appId,sandbox:false,daily:40}}));
 await waitFor(()=>expect(screen.queryByLabelText(/^微应用 ID/)).toBeNull());
 // What was saved is shown again, and the sandbox is a switch of its own.
 await open();
 expect((screen.getByLabelText(/^微应用 ID/) as HTMLInputElement).value).toBe(appId);expect((screen.getByLabelText(/^放行沙箱里的调用/) as HTMLInputElement).checked).toBe(false);
 fireEvent.click(screen.getByLabelText(/^放行沙箱里的调用/));fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await waitFor(()=>expect(state.sites[0].ai.settings.platforms.linuxdo).toEqual({enabled:true,appId,sandbox:true,daily:40}));
});
test('usage tells a platform\'s users from visitors and accounts, also on rows from before callers had a kind',async()=>{
 const {api}=center({upstream:null,sites:[{siteId:'fixture',home:'https://fixture.example',timezone:'UTC',ai:{workspaceId:'research',enabled:true,settings,hasUpstreamToken:true}}]});
 const usage=[{day:'2026-12-22',model:'fast',signedIn:false,callerKind:'platform:linuxdo',ownKey:false,requests:7,callers:2,inputTokens:1,outputTokens:1},
  {day:'2026-12-22',model:'fast',signedIn:false,callerKind:'platform:linuxdo',ownKey:true,requests:1,callers:1,inputTokens:1,outputTokens:1},
  {day:'2026-12-22',model:'fast',signedIn:false,callerKind:'visitor',ownKey:false,requests:1,callers:1,inputTokens:1,outputTokens:1},
  {day:'2026-12-01',model:'fast',signedIn:true,ownKey:false,requests:1,callers:1,inputTokens:1,outputTokens:1}];
 render(<SiteServices api={async(path:string,...rest:any[])=>path.endsWith('/ai/usage?days=30')?{siteId:'fixture',days:30,usage}:(api as any)(path,...rest)} registry={registry}/>);
 fireEvent.click(within((await screen.findAllByText('fixture'))[0].closest('tr')!).getByRole('button',{name:'用量'}));
 await screen.findByText('LINUX DO 微应用用户');
 for(const text of ['自带密钥 · LINUX DO 微应用用户','匿名访客','登录用户'])expect(screen.getByText(text)).toBeTruthy();
});

test('what a site shows its users about the AI is shown again as it was saved, and emptied to take it back',async()=>{
 const {api,calls}=center({upstream:{baseUrl:'https://models.example/v1',ownKeyEndpoints:[]},sites:[{siteId:'fixture',home:'https://fixture.example',timezone:'UTC',
  ai:{workspaceId:'research',enabled:true,settings:{...settings,disclosedModel:'示例大模型',disclosedFiling:'示例备案号 000000'},hasUpstreamToken:true}}]});
 render(<SiteServices api={api} registry={registry}/>);
 fireEvent.click(within((await screen.findAllByText('fixture'))[0].closest('tr')!).getByRole('button',{name:'AI 设置'}));
 const model=screen.getByLabelText('模型名称') as HTMLInputElement,filing=screen.getByLabelText('备案号') as HTMLInputElement;
 expect([model.value,filing.value,model.maxLength,model.required]).toEqual(['示例大模型','示例备案号 000000',100,false]);
 // The owner is told that these are words to show, apart from the models requests go to.
 expect(screen.getByText(/它们和上面实际使用的模型没有关联/)).toBeTruthy();
 fireEvent.change(model,{target:{value:'   '}});fireEvent.change(filing,{target:{value:'示例备案号 000001'}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await screen.findByText('fixture 的 AI 服务已开通');
 const sent=calls.find(([path,method])=>path==='/site-services/fixture/ai'&&method==='POST')[2].settings;
 expect([sent.disclosedModel,sent.disclosedFiling]).toEqual([null,'示例备案号 000001']);
});

test('the device relay and storage are switched on for a site from their own list: sizes are typed in KiB and sent in bytes',async()=>{
 const relay={maxEnvelopeBytes:98304,inboxEnvelopes:200,inboxBytes:8388608,keepDays:7,sendsPerMinute:60,sendsPerDay:2000};
 const {api,calls}=center({upstream:null,sites:[{siteId:'fixture',home:'https://fixture.example',timezone:'UTC',ai:null,relay:{workspaceId:'research',enabled:true,settings:relay,waiting:1234,bytes:3000},storage:null},
  {siteId:'plain',home:'https://plain.example',timezone:'UTC',ai:null,relay:null,storage:null}]});
 render(<SiteServices api={api} registry={registry}/>);
 const list=within(await screen.findByRole('region',{name:'设备间传递和同步存储'})),row=(id='fixture')=>list.getByText(id).closest('tr')!;
 // What each site has, and what it holds now: envelopes waiting to be fetched, and what accounts have stored.
 expect([...row().querySelectorAll('td')].map(cell=>cell.textContent)).toEqual(['fixture','已开通Research','1,234 条3 KiB','未设置','—','传递设置同步设置']);
 expect([...row('plain').querySelectorAll('td')].map(cell=>cell.textContent)).toEqual(['plain','未设置','—','未设置','—','传递设置同步设置']);

 // The relay's settings are shown as they were saved, a size in KiB.
 fireEvent.click(within(row()).getByRole('button',{name:'传递设置'}));
 const field=(name:string|RegExp)=>screen.getByLabelText(name) as HTMLInputElement;
 expect(screen.getByRole('heading',{name:'fixture 的设备间传递'})).toBeTruthy();
 expect((screen.getByLabelText('开通') as HTMLInputElement).checked).toBe(true);expect((screen.getByLabelText(/^所属工作空间/) as HTMLSelectElement).value).toBe('research');
 expect(['单条内容上限（KiB）','每台设备最多暂存的条数','每台设备最多暂存的总量（KiB）','最长暂存天数','每个账号每分钟发送','每个账号每天发送'].map(name=>field(name).value)).toEqual(['96','200','8192','7','60','2000']);
 expect([field('最长暂存天数').min,field('最长暂存天数').max,field('单条内容上限（KiB）').max]).toEqual(['1','7','256']);
 fireEvent.change(field('单条内容上限（KiB）'),{target:{value:'64'}});fireEvent.change(field('最长暂存天数'),{target:{value:'3'}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await screen.findByText('fixture 的设备间传递已开通');
 expect(calls.find(([path])=>path==='/site-services/fixture/relay')).toEqual(['/site-services/fixture/relay','POST',{workspaceId:'research',enabled:true,settings:{...relay,maxEnvelopeBytes:65536,keepDays:3}}]);
 await waitFor(()=>expect(screen.queryByLabelText('最长暂存天数')).toBeNull());

 // Storage has never been set here: the form starts from the defaults, off, and asks for the workspace.
 fireEvent.click(within(row()).getByRole('button',{name:'同步设置'}));
 expect((screen.getByLabelText('开通') as HTMLInputElement).checked).toBe(false);expect((screen.getByLabelText(/^所属工作空间/) as HTMLSelectElement).value).toBe('');
 expect(['单个对象上限（KiB）','每个账号最多对象数','每个账号最多占用（KiB）',/^会员到期后保留的天数/,'每个账号每分钟写入'].map(name=>field(name).value)).toEqual(['256','5000','32768','90','60']);
 expect(field(/^会员到期后保留的天数/).min).toBe('0');
 fireEvent.click(screen.getByLabelText('开通'));fireEvent.change(screen.getByLabelText(/^所属工作空间/),{target:{value:'research'}});
 fireEvent.change(field('每个账号最多占用（KiB）'),{target:{value:'1024'}});fireEvent.change(field(/^会员到期后保留的天数/),{target:{value:'30'}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await screen.findByText('fixture 的同步存储已开通');
 expect(calls.find(([path])=>path==='/site-services/fixture/storage')).toEqual(['/site-services/fixture/storage','POST',{workspaceId:'research',enabled:true,settings:{maxObjectBytes:262144,maxObjects:5000,maxBytes:1048576,keepLapsedDays:30,writesPerMinute:60}}]);
 // The list is read again and shows the site with both.
 await waitFor(()=>expect([...row().querySelectorAll('td')].slice(3,5).map(cell=>cell.textContent)).toEqual(['已开通Research','0 个账号0 个对象 · 0 KiB']));
 // Saved without the switch, a service is kept for later.
 fireEvent.click(within(row('plain')).getByRole('button',{name:'传递设置'}));
 fireEvent.change(screen.getByLabelText(/^所属工作空间/),{target:{value:'research'}});fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await screen.findByText('plain 的设备间传递已保存，尚未开通');
 await waitFor(()=>expect(row('plain').querySelectorAll('td')[1].textContent).toBe('未开通Research'));
});

test('how long records are kept is one setting: nothing is deleted before the owner saves it, and it can be taken back',async()=>{
 const records={days:null,suggested:190,least:30,audit:{count:1280,oldest:'2026-12-14T04:00:00.000Z'},usage:{count:0,oldest:null},refusals:{count:2,oldest:'2026-12-20T04:00:00.000Z'},calls:{count:100000,oldest:'2026-12-15T04:00:00.000Z'},counted:100000};
 const {api,calls}=center({upstream:null,sites:[{siteId:'fixture',home:'https://fixture.example',timezone:'Asia/Shanghai',ai:null,relay:null,storage:null}],records});
 render(<SiteServices api={api} registry={registry}/>);
 const form=await screen.findByRole('form',{name:'记录的保存期限'}),days=()=>within(form).getByLabelText(/^保存天数/) as HTMLInputElement;
 // The number is filled in and nothing has been sent: opening the page starts no deleting.
 expect(within(form).getByText('还没有定期限：操作记录和用量计数现在一条都不删，拒答记录和调用日志留 190 天。')).toBeTruthy();expect(days().value).toBe('190');
 const day=(value:string)=>new Date(value).toLocaleDateString('zh-CN');
 // The Center stops counting calls at a hundred thousand, and the page does not pass that off as the number.
 expect(form.textContent).toContain(`现有操作记录 1,280 条，最早的是 ${day('2026-12-14T04:00:00.000Z')}；用量计数 0 条；拒答记录 2 条，最早的是 ${day('2026-12-20T04:00:00.000Z')}；调用日志 100,000 条以上，最早的是 ${day('2026-12-15T04:00:00.000Z')}。`);
 expect(within(form).queryByRole('button',{name:'停止清理'})).toBeNull();expect(calls.filter(([,method])=>method==='POST')).toEqual([]);
 expect(days().min).toBe('30');expect(days().max).toBe('3650');expect(days().required).toBe(true);
 // A first period deletes what is older, so it is asked about before it is sent. Another number is asked about anew.
 const sent=()=>calls.filter(([,method])=>method==='POST').map(([,,body])=>body),press=(name:string)=>fireEvent.click(within(form).getByRole('button',{name})),warning=/永久删除，找不回来/;
 fireEvent.change(days(),{target:{value:'30'}});press('保存并开始清理');expect(within(form).getByRole('alert').textContent).toMatch(warning);expect(sent()).toEqual([]);
 fireEvent.change(days(),{target:{value:'200'}});expect(within(form).queryByRole('alert')).toBeNull();
 press('保存并开始清理');expect(sent()).toEqual([]);press('确认删除更早的记录');
 await screen.findByText('记录保存 200 天，更早的会在几分钟内删除');expect(sent()).toEqual([{days:200}]);
 expect(within(form).queryByText('还没有定期限：操作记录和用量计数现在一条都不删，拒答记录和调用日志留 190 天。')).toBeNull();expect(within(form).queryByRole('alert')).toBeNull();expect(days().value).toBe('200');
 // A shorter one is asked about too, a longer one is not.
 fireEvent.change(days(),{target:{value:'199'}});press('保存期限');expect(within(form).getByRole('alert').textContent).toMatch(warning);expect(sent()).toEqual([{days:200}]);
 fireEvent.change(days(),{target:{value:'365'}});press('保存期限');await screen.findByText('记录保存 365 天，更早的会在几分钟内删除');expect(sent()).toEqual([{days:200},{days:365}]);
 press('停止清理');await screen.findByText('记录不再清理');expect(sent().at(-1)).toEqual({days:null});
 expect(within(form).getByText('还没有定期限：操作记录和用量计数现在一条都不删，拒答记录和调用日志留 190 天。')).toBeTruthy();expect(days().value).toBe('190');
 // What the form says comes with the answer to the save. It does not hang on reading the page again.
 expect(calls.filter(([path])=>path==='/site-services')).toHaveLength(1);
});

test('a period that could not be saved leaves the form as it was, with the reason',async()=>{
 const records={days:null,suggested:190,least:30,audit:{count:1,oldest:'2026-12-14T04:00:00.000Z'},usage:{count:912,oldest:'2026-12-14'},refusals:{count:0,oldest:null},calls:{count:0,oldest:null},counted:100000};
 const {api}=center({upstream:null,sites:[{siteId:'fixture',home:'https://fixture.example',timezone:'UTC',ai:null,relay:null,storage:null}],records});
 render(<SiteServices api={async(path:string,...rest:any[])=>path==='/site-services/records'?Promise.reject(Error('Network down')):(api as any)(path,...rest)} registry={registry}/>);
 const form=await screen.findByRole('form',{name:'记录的保存期限'});
 // Both dates in one sentence are written the same way.
 expect(form.textContent).toContain(`用量计数 912 条，最早的是 ${new Date(2026,11,14).toLocaleDateString('zh-CN')}；`);
 fireEvent.click(within(form).getByRole('button',{name:'保存并开始清理'}));fireEvent.click(within(form).getByRole('button',{name:'确认删除更早的记录'}));
 await waitFor(()=>expect(within(form).getByRole('alert').textContent).toBe('Network down'));
 expect(within(form).getByText('还没有定期限：操作记录和用量计数现在一条都不删，拒答记录和调用日志留 190 天。')).toBeTruthy();expect(within(form).getByRole('button',{name:'保存并开始清理'})).toBeTruthy();
});

test('a refusal to switch storage on is shown in the form, which stays open',async()=>{
 const {api}=center({upstream:null,sites:[{siteId:'fixture',home:'https://fixture.example',timezone:'UTC',ai:null,relay:null,storage:null}]});
 render(<SiteServices api={async(path:string,...rest:any[])=>path.endsWith('/storage')?Promise.reject(Error('Switch the site\'s account service on first')):(api as any)(path,...rest)} registry={registry}/>);
 const list=within(await screen.findByRole('region',{name:'设备间传递和同步存储'}));
 fireEvent.click(within(list.getByText('fixture').closest('tr')!).getByRole('button',{name:'同步设置'}));
 fireEvent.click(screen.getByLabelText('开通'));fireEvent.change(screen.getByLabelText(/^所属工作空间/),{target:{value:'research'}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 expect((await screen.findByRole('alert')).textContent).toBe('Switch the site\'s account service on first');
 expect(screen.getByLabelText('每个账号最多对象数')).toBeTruthy();
});
