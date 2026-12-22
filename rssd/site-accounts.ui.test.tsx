import React from 'react';
import {render,screen,fireEvent,cleanup,within,waitFor} from '@testing-library/react';
import {SiteAccounts} from '../apps/frontend/src/components/rssd/site-accounts';
afterEach(cleanup);
beforeAll(()=>{HTMLDialogElement.prototype.showModal??=function(this:HTMLDialogElement){this.open=true;};HTMLDialogElement.prototype.close??=function(this:HTMLDialogElement){this.open=false;};});
const registry=[{id:'research',name:'Research'}];
const reader={id:'a1',poolId:'readers',email:'reader@mail.example',status:'active',createdSiteId:'fixture',createdAt:'2026-12-14T02:00:00.000Z',lastSignInAt:'2026-12-14T03:00:00.000Z',sessions:2};
function center(start:{pools:any[];recent:any[];sites:any[]},accounts:any[]=[]){
 const state=JSON.parse(JSON.stringify(start)),people=JSON.parse(JSON.stringify(accounts)),calls:any[]=[];
 const api=async(path:string,method='GET',body?:any)=>{
  calls.push([path,method,body]);
  if(path==='/site-accounts')return JSON.parse(JSON.stringify(state));
  const byName=path.match(/^\/site-accounts\/search\?platform=([a-z]+)&name=(.+)$/);
  if(byName)return {accounts:JSON.parse(JSON.stringify(people.filter((a:any)=>(a.identities||[]).some((i:any)=>i.platform===byName[1]&&i.label===decodeURIComponent(byName[2])))))};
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
 const {api,calls}=center({pools:[{id:'readers',accounts:1,disabled:0,sites:['fixture']}],recent:[reader],sites:[{siteId:'fixture',account:{workspaceId:'research',enabled:true,settings:{pool:'readers',registration:true}}}]},[reader]);
 render(<SiteAccounts api={api} registry={registry}/>);
 await screen.findByText('最近注册');expect(within(screen.getByText('fixture',{selector:'strong'}).closest('tr')!).getByText('1 个账号')).toBeTruthy();
 const form=screen.getByRole('form',{name:'查找账号'});
 fireEvent.change(within(form).getByLabelText('按邮箱查找账号'),{target:{value:'nobody@mail.example'}});fireEvent.click(within(form).getByRole('button',{name:'查找'}));
 await screen.findByText('没有这个邮箱的账号。');
 fireEvent.change(within(form).getByLabelText('按邮箱查找账号'),{target:{value:'reader@mail.example'}});fireEvent.click(within(form).getByRole('button',{name:'查找'}));
 const card=await screen.findByRole('group',{name:'reader@mail.example（readers）'});
 expect(within(card).getByText(/有效会话 2 个/)).toBeTruthy();expect(card.textContent).not.toMatch(/密码[:：]|scrypt/);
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
