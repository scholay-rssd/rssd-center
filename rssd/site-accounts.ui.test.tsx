import React from 'react';
import {render,screen,fireEvent,cleanup,within,waitFor} from '@testing-library/react';
import {SiteAccounts} from '../apps/frontend/src/components/rssd/site-accounts';
import {addDays,dayKey} from '../apps/frontend/src/components/rssd/view/center/preview/model';
afterEach(cleanup);
beforeAll(()=>{HTMLDialogElement.prototype.showModal??=function(this:HTMLDialogElement){this.open=true;};HTMLDialogElement.prototype.close??=function(this:HTMLDialogElement){this.open=false;};});
const registry=[{id:'research',name:'Research'}];
const reader={id:'a1',poolId:'readers',email:'reader@mail.example',status:'active',createdSiteId:'fixture',createdAt:'2026-12-14T02:00:00.000Z',lastSignInAt:'2026-12-14T03:00:00.000Z',sessions:2};
// Times are shown and picked by the clock of the browser, so what a test expects is worked out the same way.
const when=(value:string)=>new Date(value).toLocaleString('zh-CN',{hour12:false});
const dayFromNow=(days:number)=>addDays(dayKey(new Date()),days),endOf=(day:string)=>new Date(day+'T23:59:59').toISOString();
// `unlisted`: memberships the Center holds beyond the ones it lists.
function center(start:{pools:any[];recent:any[];sites:any[]},accounts:any[]=[],unlisted=0){
 const state=JSON.parse(JSON.stringify(start)),people=JSON.parse(JSON.stringify(accounts)),calls:any[]=[];
 // As the Center does: the list of members is read from the accounts' own records, and every write has its own time.
 let writes=0;const listed=()=>{state.memberships=people.flatMap((a:any)=>(a.memberships||[]).map((m:any)=>({...m,accountId:a.id,poolId:a.poolId,email:a.email,status:a.status,identities:a.identities||[]})));state.membershipCount=state.memberships.length+unlisted;};listed();
 const api=async(path:string,method='GET',body?:any)=>{
  calls.push([path,method,body]);
  if(path==='/site-accounts')return JSON.parse(JSON.stringify(state));
  const byName=path.match(/^\/site-accounts\/search\?platform=([a-z]+)&name=(.+)$/);
  if(byName)return {accounts:JSON.parse(JSON.stringify(people.filter((a:any)=>(a.identities||[]).some((i:any)=>i.platform===byName[1]&&i.label===decodeURIComponent(byName[2])))))};
  if(path.startsWith('/site-accounts/search?id='))return {accounts:JSON.parse(JSON.stringify(people.filter((a:any)=>a.id===decodeURIComponent(path.split('=')[1]))))};
  if(path.startsWith('/site-accounts/search?email='))return {accounts:JSON.parse(JSON.stringify(people.filter((a:any)=>a.email===decodeURIComponent(path.split('=')[1]))))};
  const service=path.match(/^\/site-services\/([^/]+)\/account$/);
  if(service){
   const site=state.sites.find((s:any)=>s.siteId===service[1]);
   if(site.account&&site.account.settings.pool!==body.settings.pool)throw Error('A site keeps the account pool it started with');
   // As the Center does: a secret is kept and never given back, only whether there is one.
   const {identitySecrets,...kept}=body;
   site.account={...kept,hasIdentitySecret:{...(site.account?.hasIdentitySecret||{}),...Object.fromEntries(Object.keys(identitySecrets||{}).map(id=>[id,true]))}};if(!state.pools.some((p:any)=>p.id===body.settings.pool))state.pools.push({id:body.settings.pool,accounts:0,disabled:0,sites:[site.siteId]});
   return {siteId:site.siteId,...body};
  }
  const [,id,action]=path.match(/^\/site-accounts\/([^/]+)\/(.+)$/)!,account=people.find((a:any)=>a.id===id);
  if(action==='status'){account.status=body.status;if(body.status==='disabled')account.sessions=0;return {id,status:body.status};}
  if(action==='revoke'){const revoked=account.sessions;account.sessions=0;return {id,revoked};}
  if(action==='membership'||action==='membership/end'){
   const held=(account.memberships||[]).find((m:any)=>m.siteId===body.siteId),old=held?.live?held:null,rest=(account.memberships||[]).filter((m:any)=>m.siteId!==body.siteId);
   if(action==='membership/end'){account.memberships=rest;listed();return {id,siteId:body.siteId,ended:Boolean(held)};}
   if(!old&&!('until' in body))throw Error('Say when the membership runs out: until is a time, or null for never');
   const time=new Date(Date.parse('2026-12-14T04:00:00Z')+ ++writes*60000).toISOString();
   const next={siteId:body.siteId,plan:'member',until:'until' in body?body.until:old.until,note:'note' in body?body.note:old?.note??null,grantedAt:old?old.grantedAt:time,updatedAt:time,live:true};
   account.memberships=[...rest,next];listed();return {id,...next};
  }
  return {id,email:account.email,code:'rssd_reset_fixture-code',expiresAt:'2026-12-15T04:00:00.000Z'};
 };
 return {api,calls,state};
}

test('the owner opens the account service for a site in a pool that then stays fixed',async()=>{
 const {api,calls}=center({pools:[],recent:[],sites:[{siteId:'fixture',account:null}]});
 render(<SiteAccounts api={api} registry={registry}/>);
 const row=(await screen.findByText('fixture')).closest('tr')!;expect(within(row).getByText('未设置')).toBeTruthy();
 // With no pool there is nobody to look up.
 expect(screen.queryByRole('form',{name:'查找账号'})).toBeNull();
 fireEvent.click(within(row).getByRole('button',{name:'账号设置'}));
 // The fixture Center has no mailer, so codes cannot be switched on.
 expect((screen.getByLabelText('注册和找回密码用邮箱验证码') as HTMLInputElement).disabled).toBe(true);
 fireEvent.click(screen.getByLabelText('开通'));fireEvent.change(screen.getByLabelText('所属工作空间'),{target:{value:'research'}});
 fireEvent.change(screen.getByLabelText(/^用户池/),{target:{value:'readers'}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await screen.findByText('fixture 的账号服务已开通');
 expect(calls.find(([path])=>path==='/site-services/fixture/account')[2]).toEqual({workspaceId:'research',enabled:true,settings:{pool:'readers',registration:true,emailCodes:false,mailName:null,clients:[]}});
 const saved=screen.getByText('fixture').closest('tr')!;
 expect(within(saved).getByText('已开通')).toBeTruthy();expect(within(saved).getByText('readers')).toBeTruthy();expect(within(saved).getByText('开放')).toBeTruthy();expect(within(saved).getByText('Research')).toBeTruthy();
 // Opening it again offers no way to move the site to another pool.
 fireEvent.click(within(saved).getByRole('button',{name:'账号设置'}));
 expect(screen.queryByLabelText(/^用户池/)).toBeNull();
 fireEvent.click(screen.getByLabelText('允许访客自行注册'));
 // Clients are listed one per line; blank lines and stray spaces do not matter.
 fireEvent.change(screen.getByLabelText(/^客户端应用/),{target:{value:' ime | 输入法 | xsime://sign-in  http://127.0.0.1:53682/callback \n\nphone|命理|xsiching://sign-in'}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await screen.findByText('关闭');
 const clients=[{id:'ime',name:'输入法',redirectUris:['xsime://sign-in','http://127.0.0.1:53682/callback']},{id:'phone',name:'命理',redirectUris:['xsiching://sign-in']}];
 expect(calls.filter(([path])=>path==='/site-services/fixture/account').at(-1)[2]).toEqual({workspaceId:'research',enabled:true,settings:{pool:'readers',registration:false,emailCodes:false,mailName:null,clients}});
 // The saved list is shown again in the same form.
 fireEvent.click(within(screen.getByText('fixture').closest('tr')!).getByRole('button',{name:'账号设置'}));
 expect((screen.getByLabelText(/^客户端应用/) as HTMLTextAreaElement).value).toBe('ime | 输入法 | xsime://sign-in http://127.0.0.1:53682/callback\nphone | 命理 | xsiching://sign-in');
});

test('the owner looks an account up by its address, ends its sessions, hands over a reset code and disables it',async()=>{
 const {api,calls}=center({pools:[{id:'readers',accounts:1,disabled:0,sites:['fixture']}],recent:[reader],sites:[{siteId:'fixture',account:{workspaceId:'research',enabled:true,settings:{pool:'readers',registration:true}}}]},[{...reader,notices:[{siteId:'fixture',version:'2',firstAt:'2026-12-16T04:00:00.000Z',lastAt:'2026-12-18T04:00:00.000Z'},{siteId:'fixture',version:'1',firstAt:'2026-12-14T02:00:00.000Z',lastAt:'2026-12-15T02:00:00.000Z'}]}]);
 render(<SiteAccounts api={api} registry={registry}/>);
 await screen.findByText('最近注册');expect(within(screen.getByText('fixture',{selector:'strong'}).closest('tr')!).getByText('1 个账号')).toBeTruthy();
 const form=screen.getByRole('form',{name:'查找账号'});
 fireEvent.change(within(form).getByLabelText('按邮箱查找账号'),{target:{value:'nobody@mail.example'}});fireEvent.click(within(form).getByRole('button',{name:'查找'}));
 await screen.findByText('没有这个邮箱的账号。');
 fireEvent.change(within(form).getByLabelText('按邮箱查找账号'),{target:{value:'reader@mail.example'}});fireEvent.click(within(form).getByRole('button',{name:'查找'}));
 const card=await screen.findByRole('group',{name:'reader@mail.example（readers）'});
 expect(within(card).getByText(/有效会话 2 个/)).toBeTruthy();expect(card.textContent).not.toMatch(/密码[:：]|scrypt/);
 // What notice they agreed to where, and since when. An account that agreed to none has no such line.
 expect(within(card).getByText(`同意过的隐私说明：fixture 版本 2（${when('2026-12-16T04:00:00.000Z')}）、fixture 版本 1（${when('2026-12-14T02:00:00.000Z')}）`)).toBeTruthy();
 fireEvent.click(within(card).getByRole('button',{name:'退出所有会话'}));
 await screen.findByText('reader@mail.example 的 2 个会话已退出');
 const after=screen.getByRole('group',{name:'reader@mail.example（readers）'});
 expect(within(after).getByText(/有效会话 0 个/)).toBeTruthy();expect((within(after).getByRole('button',{name:'退出所有会话'}) as HTMLButtonElement).disabled).toBe(true);
 fireEvent.click(within(after).getByRole('button',{name:'生成重置码'}));
 expect(((await within(after).findByLabelText('重置码')) as HTMLInputElement).value).toBe('rssd_reset_fixture-code');
 expect(within(after).getByText(/只显示这一次/)).toBeTruthy();
 fireEvent.click(within(after).getByRole('button',{name:'收起'}));expect(within(after).queryByLabelText('重置码')).toBeNull();
 fireEvent.click(within(after).getByRole('button',{name:'停用账号'}));
 await screen.findByText('reader@mail.example 已停用');
 const disabled=screen.getByRole('group',{name:'reader@mail.example（readers）'});
 expect(within(disabled).getByText('已停用')).toBeTruthy();expect((within(disabled).getByRole('button',{name:'生成重置码'}) as HTMLButtonElement).disabled).toBe(true);
 expect(within(disabled).getByRole('button',{name:'恢复账号'})).toBeTruthy();
 expect(calls.filter(([,method])=>method==='POST').map(([path,,body])=>[path,body])).toEqual([['/site-accounts/a1/revoke',undefined],['/site-accounts/a1/reset-code',undefined],['/site-accounts/a1/status',{status:'disabled'}]]);
});

test('the owner offers sign-in with LINUX DO: the callback address to register, a secret that is written and never shown',async()=>{
 const {api,calls}=center({pools:[{id:'readers',accounts:0,disabled:0,sites:['fixture']}],recent:[],sites:[{siteId:'fixture',home:'https://fixture.example',account:{workspaceId:'research',enabled:true,settings:{pool:'readers',registration:true,clients:[],identities:{}},hasIdentitySecret:{}}}]});
 render(<SiteAccounts api={api} registry={registry}/>);
 const row=()=>screen.getByText('fixture',{selector:'strong'}).closest('tr')!,open=()=>fireEvent.click(within(row()).getByRole('button',{name:'账号设置'}));
 const sent=()=>calls.filter(([path,method])=>path==='/site-services/fixture/account'&&method==='POST').at(-1)[2];
 await screen.findByText('fixture',{selector:'strong'});open();
 // The exact address to give the platform is the site's own.
 expect(screen.getByText('https://fixture.example/api/account/oauth/linuxdo/callback')).toBeTruthy();
 expect((screen.getByLabelText(/^应用密钥/) as HTMLInputElement).type).toBe('password');expect((screen.getByLabelText(/^应用密钥/) as HTMLInputElement).placeholder).toBe('还没有保存');
 // A site with no application there says nothing about the platform.
 fireEvent.click(screen.getByRole('button',{name:'保存'}));await screen.findByText('fixture 的账号服务已开通');
 expect('identities' in sent().settings).toBe(false);expect('identitySecrets' in sent()).toBe(false);
 open();
 fireEvent.click(screen.getByLabelText('在本站提供"用 LINUX DO 登录"'));
 fireEvent.change(screen.getByLabelText(/^应用标识/),{target:{value:' client-fixture '}});fireEvent.change(screen.getByLabelText(/^应用密钥/),{target:{value:'connect-secret-fixture'}});
 fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await waitFor(()=>expect(sent().settings.identities).toEqual({linuxdo:{enabled:true,clientId:'client-fixture',create:true}}));
 expect(sent().identitySecrets).toEqual({linuxdo:'connect-secret-fixture'});
 await waitFor(()=>expect(within(row()).getByText('LINUX DO')).toBeTruthy());
 // Opened again: the client id is shown, the secret is not, and saving without typing one keeps it.
 open();
 expect((screen.getByLabelText(/^应用标识/) as HTMLInputElement).value).toBe('client-fixture');
 const secret=screen.getByLabelText(/^应用密钥/) as HTMLInputElement;expect(secret.value).toBe('');expect(secret.placeholder).toBe('已保存。留空表示不更改');
 expect(document.body.textContent).not.toContain('connect-secret-fixture');
 fireEvent.click(screen.getByLabelText('没有本站账号的人第一次登录时为他建一个'));fireEvent.click(screen.getByRole('button',{name:'保存'}));
 await waitFor(()=>expect(sent().settings.identities).toEqual({linuxdo:{enabled:true,clientId:'client-fixture',create:false}}));
 expect('identitySecrets' in sent()).toBe(false);
});
test('an account with no address is listed and found by its name on the platform, and is offered no reset code',async()=>{
 const neo={id:'a2',poolId:'readers',email:null,status:'active',createdSiteId:'fixture',createdAt:'2026-12-14T02:00:00.000Z',lastSignInAt:'2026-12-14T03:00:00.000Z',sessions:1,identities:[{platform:'linuxdo',label:'neo'}]};
 const {api,calls}=center({pools:[{id:'readers',accounts:2,disabled:0,sites:['fixture']}],recent:[neo,{...reader,identities:[{platform:'linuxdo',label:'trinity'}]}],sites:[{siteId:'fixture',account:{workspaceId:'research',enabled:true,settings:{pool:'readers',registration:true}}}]},[neo,reader]);
 render(<SiteAccounts api={api} registry={registry}/>);
 await screen.findByText('最近注册');
 expect(within(screen.getByText('（没有邮箱）').closest('tr')!).getByText('LINUX DO：neo')).toBeTruthy();
 expect(within(screen.getByText('reader@mail.example').closest('tr')!).getByText('LINUX DO：trinity')).toBeTruthy();
 const form=screen.getByRole('form',{name:'查找账号'});
 fireEvent.change(within(form).getByLabelText('查找方式'),{target:{value:'linuxdo'}});
 fireEvent.change(within(form).getByLabelText(/^按 LINUX DO 用户名查找账号/),{target:{value:'smith'}});fireEvent.click(within(form).getByRole('button',{name:'查找'}));
 await screen.findByText('没有绑定这个 LINUX DO 用户的账号。');
 fireEvent.change(within(form).getByLabelText(/^按 LINUX DO 用户名查找账号/),{target:{value:' neo '}});fireEvent.click(within(form).getByRole('button',{name:'查找'}));
 const card=await screen.findByRole('group',{name:'LINUX DO：neo（readers）'});
 expect(calls.at(-1)[0]).toBe('/site-accounts/search?platform=linuxdo&name=neo');
 expect(within(card).getByText(/没有邮箱和密码/)).toBeTruthy();expect((within(card).getByRole('button',{name:'生成重置码'}) as HTMLButtonElement).disabled).toBe(true);
 // What the owner may still do names the account by who it is there.
 fireEvent.click(within(card).getByRole('button',{name:'退出所有会话'}));await screen.findByText('LINUX DO：neo 的 1 个会话已退出');
});

const twoSites=()=>({pools:[{id:'readers',accounts:2,disabled:0,sites:['ime','oracle']}],recent:[],
 sites:['ime','oracle'].map(siteId=>({siteId,account:{workspaceId:'research',enabled:true,settings:{pool:'readers',registration:true}}}))});
const card=(name:string)=>screen.getByRole('group',{name:name+'（readers）'}),membershipOf=(name:string,site:string)=>within(card(name)).getByRole('group',{name:site+' 的会员'});
const members=()=>screen.getByRole('heading',{name:'会员'}).nextElementSibling as HTMLElement;

test('the owner grants a membership on one site of the pool, changes when it runs out and ends it',async()=>{
 const {api,calls}=center(twoSites(),[reader]);
 render(<SiteAccounts api={api} registry={registry}/>);
 expect(await screen.findByRole('heading',{name:'还没有会员'})).toBeTruthy();expect(screen.getByText(/找到账号后/)).toBeTruthy();
 const form=screen.getByRole('form',{name:'查找账号'}),posted=()=>{const [path,,body]=calls.filter(([,method])=>method==='POST').at(-1);return [path,body];};
 fireEvent.change(within(form).getByLabelText('按邮箱查找账号'),{target:{value:'reader@mail.example'}});fireEvent.click(within(form).getByRole('button',{name:'查找'}));
 await screen.findByRole('group',{name:'reader@mail.example（readers）'});
 const ime=()=>membershipOf('reader@mail.example','ime'),oracle=()=>membershipOf('reader@mail.example','oracle');
 // Each site of the pool has its own membership, and the account holds none yet.
 expect(within(ime()).getByText('不是会员')).toBeTruthy();expect(within(oracle()).getByText('不是会员')).toBeTruthy();
 expect(within(ime()).queryByRole('button',{name:'结束会员'})).toBeNull();
 // Nothing is granted without the day it runs to, or the word that it does not run out.
 expect((within(ime()).getByRole('button',{name:'发放会员'}) as HTMLButtonElement).disabled).toBe(true);
 const until=dayFromNow(30);
 fireEvent.change(within(ime()).getByLabelText(/^到期日/),{target:{value:until}});fireEvent.change(within(ime()).getByLabelText(/^备注/),{target:{value:' 内测用户 '}});
 fireEvent.click(within(ime()).getByRole('button',{name:'发放会员'}));
 await screen.findByText('reader@mail.example 在 ime 的会员已发放');
 // The day the owner picked, to its end, for the site the owner picked.
 expect(posted()).toEqual(['/site-accounts/a1/membership',{siteId:'ime',until:endOf(until),note:'内测用户'}]);
 expect(within(ime()).getByText(`会员，到 ${when(endOf(until))} 为止`)).toBeTruthy();expect((within(ime()).getByLabelText(/^到期日/) as HTMLInputElement).value).toBe(until);
 // The other site of the pool is as it was, and the list of members has the one line.
 expect(within(oracle()).getByText('不是会员')).toBeTruthy();
 expect(within(members()).getAllByRole('row').slice(1).map(row=>within(row).getAllByRole('cell').slice(0,4).map(cell=>cell.textContent))).toEqual([['reader@mail.example','ime',when(endOf(until)),'内测用户']]);expect(screen.queryByText(/只列出前/)).toBeNull();
 // Saved as it stands, nothing would be sent. A new day is sent by itself, and the note stays.
 expect((within(ime()).getByRole('button',{name:'保存更改'}) as HTMLButtonElement).disabled).toBe(true);
 const longer=dayFromNow(60);
 fireEvent.change(within(ime()).getByLabelText(/^到期日/),{target:{value:longer}});fireEvent.click(within(ime()).getByRole('button',{name:'保存更改'}));
 await screen.findByText('reader@mail.example 在 ime 的会员已更新');
 expect(posted()).toEqual(['/site-accounts/a1/membership',{siteId:'ime',until:endOf(longer)}]);
 await waitFor(()=>expect(within(ime()).getByText(`会员，到 ${when(endOf(longer))} 为止`)).toBeTruthy());expect((within(ime()).getByLabelText(/^备注/) as HTMLInputElement).value).toBe('内测用户');
 // One that does not run out has no day.
 fireEvent.click(within(ime()).getByLabelText('长期有效'));expect((within(ime()).getByLabelText(/^到期日/) as HTMLInputElement).disabled).toBe(true);
 fireEvent.click(within(ime()).getByRole('button',{name:'保存更改'}));
 await waitFor(()=>expect(within(ime()).getByText('会员，长期有效')).toBeTruthy());
 expect(posted()).toEqual(['/site-accounts/a1/membership',{siteId:'ime',until:null}]);expect(within(members()).getByText('长期有效')).toBeTruthy();
 // The note alone, cleared.
 fireEvent.change(within(ime()).getByLabelText(/^备注/),{target:{value:' '}});fireEvent.click(within(ime()).getByRole('button',{name:'保存更改'}));
 await waitFor(()=>expect(posted()).toEqual(['/site-accounts/a1/membership',{siteId:'ime',note:null}]));
 await waitFor(()=>expect((within(ime()).getByLabelText(/^备注/) as HTMLInputElement).value).toBe(''));
 // Ended: the site is named again, and the account is no member anywhere.
 fireEvent.click(within(ime()).getByRole('button',{name:'结束会员'}));
 await screen.findByText('reader@mail.example 在 ime 的会员已结束');
 expect(posted()).toEqual(['/site-accounts/a1/membership/end',{siteId:'ime'}]);
 expect(within(ime()).getByText('不是会员')).toBeTruthy();expect(within(ime()).queryByRole('button',{name:'结束会员'})).toBeNull();expect(screen.getByText(/^还没有会员/)).toBeTruthy();
 // Nothing here asks for money or offers a trial: a membership is handed out, and that is all.
 expect(document.body.textContent).not.toMatch(/购买|付费|支付|价格|试用|升级|订阅/);
});

test('the list of members leads to the account, and a membership that has run out is granted anew or cleared',async()=>{
 const over={plan:'member',until:'2026-11-30T15:59:59.999Z',grantedAt:'2026-11-01T02:00:00.000Z',updatedAt:'2026-11-01T02:00:00.000Z',live:false};
 const neo={id:'a2',poolId:'readers',email:null,status:'active',createdSiteId:'ime',createdAt:'2026-12-14T02:00:00.000Z',lastSignInAt:'2026-12-14T03:00:00.000Z',sessions:1,identities:[{platform:'linuxdo',label:'neo'}],
  memberships:[{...over,siteId:'ime',note:'老用户'},{...over,siteId:'oracle',note:null}]};
 const member={...reader,memberships:[{siteId:'oracle',plan:'member',until:null,note:null,grantedAt:'2026-12-01T02:00:00.000Z',updatedAt:'2026-12-01T02:00:00.000Z',live:true}]};
 const {api,calls}=center(twoSites(),[neo,member]);
 render(<SiteAccounts api={api} registry={registry}/>);
 await screen.findByRole('heading',{name:'会员'});
 // Who is a member of which site, those whose membership has run out marked so, an account with no address by who it is on its platform.
 expect(within(members()).getAllByRole('row').slice(1).map(row=>within(row).getAllByRole('cell').map(cell=>cell.textContent))).toEqual([
  ['（没有邮箱）LINUX DO：neo','ime',when(over.until)+'已到期','老用户',when(over.grantedAt)],['（没有邮箱）LINUX DO：neo','oracle',when(over.until)+'已到期','—',when(over.grantedAt)],
  ['reader@mail.example','oracle','长期有效','—',when('2026-12-01T02:00:00.000Z')]]);
 // From a line to the account itself, looked up as the owner would have typed it.
 fireEvent.click(within(members()).getAllByRole('button',{name:'（没有邮箱）'})[0]);
 await screen.findByRole('group',{name:'LINUX DO：neo（readers）'});
 expect(calls.at(-1)[0]).toBe('/site-accounts/search?platform=linuxdo&name=neo');
 const form=screen.getByRole('form',{name:'查找账号'});
 expect((within(form).getByLabelText('查找方式') as HTMLSelectElement).value).toBe('linuxdo');expect((within(form).getByLabelText(/^按 LINUX DO 用户名查找账号/) as HTMLInputElement).value).toBe('neo');
 const ime=()=>membershipOf('LINUX DO：neo','ime'),oracle=()=>membershipOf('LINUX DO：neo','oracle'),posted=()=>{const [path,,body]=calls.filter(([,method])=>method==='POST').at(-1);return [path,body];};
 // One that has run out says so, starts with no day, and keeps the note the owner wrote.
 expect(within(ime()).getByText(`会员已于 ${when(over.until)} 到期`)).toBeTruthy();
 expect((within(ime()).getByLabelText(/^到期日/) as HTMLInputElement).value).toBe('');expect((within(ime()).getByLabelText(/^备注/) as HTMLInputElement).value).toBe('老用户');
 // Granted anew, with no end this time.
 fireEvent.click(within(ime()).getByLabelText('长期有效'));fireEvent.click(within(ime()).getByRole('button',{name:'发放会员'}));
 await screen.findByText('LINUX DO：neo 在 ime 的会员已发放');
 expect(posted()).toEqual(['/site-accounts/a2/membership',{siteId:'ime',until:null,note:'老用户'}]);
 expect(within(ime()).getByText('会员，长期有效')).toBeTruthy();expect(within(ime()).getByRole('button',{name:'结束会员'})).toBeTruthy();
 // The other one is only tidied away.
 fireEvent.click(within(oracle()).getByRole('button',{name:'清除记录'}));
 await screen.findByText('LINUX DO：neo 在 oracle 的会员记录已清除');
 expect(posted()).toEqual(['/site-accounts/a2/membership/end',{siteId:'oracle'}]);expect(within(oracle()).getByText('不是会员')).toBeTruthy();
 expect(within(members()).getAllByRole('row').slice(1).map(row=>within(row).getAllByRole('cell').slice(0,3).map(cell=>cell.textContent))).toEqual([['（没有邮箱）LINUX DO：neo','ime','长期有效'],['reader@mail.example','oracle','长期有效']]);
 // The other member is found by address from the same list.
 fireEvent.click(within(members()).getByRole('button',{name:'reader@mail.example'}));
 await screen.findByRole('group',{name:'reader@mail.example（readers）'});
 expect(calls.at(-1)[0]).toBe('/site-accounts/search?email=reader%40mail.example');expect(within(membershipOf('reader@mail.example','oracle')).getByText('会员，长期有效')).toBeTruthy();
});

test('what a site\'s AI kept of an account is deleted on one site at a time, after a second word, and the page says how much',async()=>{
 const {api,calls}=center(twoSites(),[reader]),kept:any={ime:1234},sent:any[]=[];
 const both=async(path:string,method?:string,body?:any)=>{const site=path.match(/^\/site-services\/([^/]+)\/ai\/conversations\/forget$/)?.[1];if(!site)return api(path,method,body);sent.push([path,method,body]);const deleted=kept[site]||0;kept[site]=0;return {siteId:site,deleted};};
 // Only a site that has an AI service can have kept any.
 render(<SiteAccounts api={both} registry={registry} withAi={['ime','elsewhere']}/>);
 const form=await screen.findByRole('form',{name:'查找账号'});
 // By the id that a compliance record or an exported file has.
 fireEvent.change(within(form).getByLabelText('查找方式'),{target:{value:'id'}});fireEvent.change(within(form).getByLabelText('按账号编号查找账号'),{target:{value:' a1 '}});
 fireEvent.click(within(form).getByRole('button',{name:'查找'}));await screen.findByRole('group',{name:'reader@mail.example（readers）'});expect(calls.at(-1)[0]).toBe('/site-accounts/search?id=a1');
 const here=()=>within(card('reader@mail.example')).getByRole('group',{name:'ime 已保存的 AI 对话'}),press=(name:string)=>fireEvent.click(within(here()).getByRole('button',{name}));
 expect(within(card('reader@mail.example')).queryByRole('group',{name:'oracle 已保存的 AI 对话'})).toBeNull();expect(within(card('reader@mail.example')).queryByRole('group',{name:'elsewhere 已保存的 AI 对话'})).toBeNull();
 expect(within(here()).getByText(/拒答记录和审核副本不算在内/)).toBeTruthy();
 press('删除已保存的 AI 对话');expect(within(here()).getByRole('alert').textContent).toBe('reader@mail.example 在 ime 已保存的 AI 对话会永久删除，找不回来。');expect(sent).toEqual([]);
 press('取消');expect(within(here()).queryByRole('alert')).toBeNull();expect(sent).toEqual([]);
 press('删除已保存的 AI 对话');press('确认删除');await screen.findByText('reader@mail.example 在 ime 已保存的 AI 对话删除了 1,234 条');
 expect(sent).toEqual([['/site-services/ime/ai/conversations/forget','POST',{accountId:'a1'}]]);expect(within(here()).queryByRole('alert')).toBeNull();
 press('删除已保存的 AI 对话');press('确认删除');await screen.findByText('reader@mail.example 在 ime 没有已保存的 AI 对话');
});

test('a long list of members is read a page at a time, and one the Center cut short says so',async()=>{
 const many=Array.from({length:60},(_,n)=>({...reader,id:'m'+n,email:`member-${String(n).padStart(2,'0')}@mail.example`,memberships:[{siteId:'ime',plan:'member',until:null,note:null,grantedAt:'2026-12-01T02:00:00.000Z',updatedAt:'2026-12-01T02:00:00.000Z',live:true}]}));
 const {api}=center(twoSites(),many,441);
 render(<SiteAccounts api={api} registry={registry}/>);
 await screen.findByRole('button',{name:'member-00@mail.example'});
 expect(screen.getByText('共有 501 条会员记录，这里只列出前 60 条。其余的请在下面按账号查找。')).toBeTruthy();
 expect(within(members()).getAllByRole('row')).toHaveLength(51);expect(screen.queryByRole('button',{name:'member-50@mail.example'})).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'下一页'}));
 expect(within(members()).getAllByRole('row')).toHaveLength(11);expect(screen.getByRole('button',{name:'member-59@mail.example'})).toBeTruthy();
});
