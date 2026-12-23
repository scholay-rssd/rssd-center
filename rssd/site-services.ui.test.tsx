import React from 'react';
import {render,screen,fireEvent,waitFor,cleanup,within} from '@testing-library/react';
import {SiteServices} from '../apps/frontend/src/components/rssd/site-services';
afterEach(cleanup);
beforeAll(()=>{HTMLDialogElement.prototype.showModal??=function(this:HTMLDialogElement){this.open=true;};HTMLDialogElement.prototype.close??=function(this:HTMLDialogElement){this.open=false;};});
const registry=[{id:'research',name:'Research'}];
const settings={models:['fast','deep'],defaultModel:'fast',dailySignedIn:30,dailyAnonymous:3,dailyAnonymousPerAddress:30,perMinute:10,maxOutputTokens:8192,maxBodyBytes:1048576,maxConcurrent:10,ownKey:false};
function center(start:{upstream:any;sites:any[]}){
 const state=JSON.parse(JSON.stringify(start)),calls:any[]=[];
 const api=async(path:string,method='GET',body?:any)=>{
  // The accounts part of the section reads its own list; its screen has its own test.
  if(path==='/site-accounts')return {pools:[],recent:[],sites:state.sites.map((s:any)=>({siteId:s.siteId,account:null}))};
  calls.push([path,method,body]);
  if(path==='/site-services')return JSON.parse(JSON.stringify(state));
  if(path==='/site-services/upstream'){state.upstream=body;return body;}
  const [,id,rest]=path.match(/^\/site-services\/([^/]+)\/(.+)$/)!;let site=state.sites.find(s=>s.siteId===id);
  if(rest==='access'){const created=!site;if(!site)state.sites.push(site={siteId:id,ai:null});Object.assign(site,{home:body.home,timezone:body.timezone});return {siteId:id,home:body.home,timezone:body.timezone,...(created||body.rotate?{token:'rssd_site_fixture-'+state.sites.length}:{})};}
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
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await screen.findByText('fixture 的 AI 服务已开通');
 expect(calls.find(([path])=>path==='/site-services/fixture/ai')[2]).toEqual({workspaceId:'research',enabled:true,upstreamToken:'sk-fixture-key',
  settings:{models:['fast','deep'],defaultModel:'fast',visionModel:null,identity:'你是犀术AI。',dailySignedIn:30,dailyMember:200,dailyAnonymous:5,dailyAnonymousPerAddress:30,perMinute:10,maxOutputTokens:8192,maxConcurrent:10,
   monthlySignedIn:null,memberFiveHours:null,memberWeekly:null,memberMonthly:null,ownKey:false}});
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
