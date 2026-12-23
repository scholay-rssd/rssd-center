import React from 'react';
import {randomUUID} from 'node:crypto';
import {render,screen,cleanup,within} from '@testing-library/react';
import {PluginsDevices,compareVersions,pluginStanding} from '../apps/frontend/src/components/rssd/plugins-devices';
import {RssdCenter} from '../apps/frontend/src/components/rssd/live-center';

const mockFetch=jest.fn();
jest.mock('@gitroom/helpers/utils/custom.fetch',()=>({useFetch:()=>mockFetch}));
jest.mock('@gitroom/frontend/components/layout/user.context',()=>({useUser:()=>({orgId:'fixture'})}));
jest.mock('next/dynamic',()=>()=>()=>null);
jest.mock('../apps/frontend/src/components/rssd/configuration',()=>({WorkspacePolicy:()=>null}));
jest.mock('../apps/frontend/src/components/rssd/platform-content',()=>({PlatformContent:()=>null}));
beforeEach(()=>{mockFetch.mockReset();sessionStorage.clear();Object.defineProperty(crypto,'randomUUID',{value:randomUUID,configurable:true});});
afterEach(cleanup);

const response=(value:unknown,status=200)=>({ok:status<400,status,json:async()=>value});
const releases={latest:'0.10.0',releases:[
 {version:'0.10.0',minAppVersion:'1.11.4',commit:'a'.repeat(40),coreCommit:'b'.repeat(40),publishedAt:'2026-12-17T08:00:00.000Z'},
 {version:'0.9.4',minAppVersion:'1.11.4',commit:'c'.repeat(40),coreCommit:'d'.repeat(40),publishedAt:'2026-12-10T08:00:00.000Z'}]};
const workers=[
 {id:'w1',name:'MacBook vault',state:'idle',details:{},client:{kind:'obsidian',version:'0.10.0',app:'1.11.4',platform:'desktop',reportedAt:'2026-12-17T09:00:00.000Z'},heartbeatAt:null},
 {id:'w2',name:'iPhone vault',state:'idle',details:{},client:{kind:'obsidian',version:'0.9.4',platform:'mobile',reportedAt:'2026-12-16T09:00:00.000Z'},heartbeatAt:null},
 {id:'w3',name:'Linux runner',state:'running',details:{version:'runner-7'},client:null,heartbeatAt:'2026-12-17T10:00:00.000Z'},
 {id:'w4',name:'Old laptop',state:'revoked',details:{},client:null,revokedAt:'2026-12-01T00:00:00.000Z'},
];
const api=jest.fn(async(path:string)=>{if(path==='/workers')return workers;throw Error('unexpected '+path);});

test('versions compare numerically and a plugin is placed against the latest release',()=>{
 expect(compareVersions('0.10.0','0.9.4')).toBe(1);expect(compareVersions('0.9.4','0.9.4')).toBe(0);expect(Number.isNaN(compareVersions('dev','0.9.4'))).toBe(true);
 expect(pluginStanding('0.10.0','0.10.0')).toBe('最新');
 expect(pluginStanding('0.9.4','0.10.0')).toBe('可更新到 0.10.0');
 expect(pluginStanding('0.11.0','0.10.0')).toBe('比中心发布的新');
 expect(pluginStanding('0.9.4',null)).toBe('');
});

test('releases are listed newest first with their commits, and each device shows what it runs',async()=>{
 mockFetch.mockImplementation(async(path:string)=>path==='/rssd/public/v1/obsidian-plugin/releases'?response(releases):response({},404));
 render(<PluginsDevices api={api}/>);
 const table=await screen.findByRole('table',{name:'已发布的插件版本'});
 const rows=within(table).getAllByRole('row').slice(1);
 expect(rows.map(row=>row.querySelector('strong')!.textContent)).toEqual(['0.10.0','0.9.4']);
 expect(within(rows[0]).getByText('最新')).toBeTruthy();
 expect(within(rows[0]).getByRole('link',{name:'aaaaaaa'}).getAttribute('href')).toBe('https://github.com/scholay-rssd/rssd-obsidian/commit/'+'a'.repeat(40));
 expect(within(rows[0]).getByRole('link',{name:'bbbbbbb'}).getAttribute('href')).toBe('https://github.com/scholay-rssd/rssd/commit/'+'b'.repeat(40));
 const devices=screen.getByRole('list',{name:'设备'});
 // The devices come first; the release history follows them.
 expect(Boolean(devices.compareDocumentPosition(table)&Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
 const byName=(name:string)=>within(devices).getByText(name).closest('li') as HTMLElement;
 // A revoked device is not listed.
 expect(within(devices).queryByText('Old laptop')).toBeNull();
 expect(within(devices).getAllByRole('listitem').length).toBe(3);
 expect(byName('MacBook vault').textContent).toContain('Obsidian 插件 · 桌面版 · Obsidian 1.11.4');
 expect(byName('MacBook vault').textContent).toContain('版本 0.10.0');
 expect(byName('MacBook vault').textContent).toContain('上报 '+new Date('2026-12-17T09:00:00.000Z').toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}));
 expect(within(byName('MacBook vault')).getByText('最新').className).not.toContain('ca-state-attention');
 expect(within(byName('iPhone vault')).getByText('可更新到 0.10.0').className).toContain('ca-state-attention');
 expect(byName('iPhone vault').textContent).toContain('Obsidian 插件 · 移动版');
 expect(byName('Linux runner').textContent).toContain('心跳 '+new Date('2026-12-17T10:00:00.000Z').toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}));
 expect(within(byName('MacBook vault')).getByText('最新')).toBeTruthy();
 expect(within(byName('iPhone vault')).getByText('可更新到 0.10.0')).toBeTruthy();
 expect(within(byName('Linux runner')).getByText('未上报')).toBeTruthy();
 expect(byName('Linux runner').textContent).toContain('runner-7');
 const facts=document.querySelector('.ca-board-facts') as HTMLElement;
 expect(facts.textContent).toContain('1 台已是最新');
 expect(within(facts).getByText('未上报').nextElementSibling!.textContent).toBe('1');
});

test('a Center with no plugin release still lists the devices',async()=>{
 mockFetch.mockImplementation(async()=>response({latest:null,releases:[]}));
 render(<PluginsDevices api={api}/>);
 expect(await screen.findByText('中心还没有发布插件',{selector:'h3'})).toBeTruthy();
 const devices=screen.getByRole('list',{name:'设备'});
 expect(within(devices).queryByText('最新')).toBeNull();
 expect(within(devices).getByText('0.9.4')).toBeTruthy();
});

test('the page sits under 配置 and ?view=plugins opens it',async()=>{
 const workspace={id:'academic',name:'今日学术站',writable:true,sections:[]};
 mockFetch.mockImplementation(async(path:string)=>{
  if(path==='/rssd/public/v1/obsidian-plugin/releases')return response(releases);
  if(path==='/rssd/v1/workers')return response(workers);
  if(path.startsWith('/rssd/v1/coordination/overview'))return response({workspaces:[workspace],goals:[],counts:[],works:[],capabilities:{}});
  if(path.startsWith('/rssd/v1/coordination/channels'))return response({destinations:[],channels:[]});
  if(path.startsWith('/rssd/v1/coordination/calendar'))return response({items:[],hasNext:false});
  if(path.endsWith('/registry'))return response({workspaces:[workspace]});
  return response([]);
 });
 render(<RssdCenter initialView="plugins"/>);
 const config=screen.getByRole('group',{name:'配置'});
 expect(within(config).getByRole('button',{name:'插件与设备'}).getAttribute('aria-current')).toBe('page');
 expect(await screen.findByRole('list',{name:'设备'})).toBeTruthy();
});
