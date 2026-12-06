import React from 'react';
import {render,screen,fireEvent,cleanup,within,waitFor} from '@testing-library/react';
import {CenterSources} from '../apps/frontend/src/components/rssd/sources';

// Every feed here is made up.
const feed=(id:string,extra:Record<string,unknown>={})=>({id,url:`https://example.test/${id}.xml`,siteUrl:'https://example.test/'+id,title:'Fixture '+id,folderId:null,sourceType:'rss',refreshIntervalMin:180,archived:false,connectorId:null,...extra});
const board={uploaded:true,hash:'abcdef0123456789'.repeat(4),uploadedAt:'2026-12-06T04:30:00.000Z',spaces:[
  {spaceId:'research',siteId:'research-site',name:'研究站',folders:[{id:'news',name:'新闻',parentId:null},{id:'deep',name:'深度',parentId:'news'}],
    feeds:[feed('alpha',{folderId:'deep'}),feed('beta',{sourceType:'podcast',refreshIntervalMin:90,siteUrl:null}),feed('local',{connectorId:'funding',refreshIntervalMin:null}),feed('old',{archived:true}),
      ...Array.from({length:120},(_,i)=>feed('bulk-'+i,{folderId:'news'}))]},
  {spaceId:'pets',siteId:'pets',name:'萌宠',folders:[],feeds:[feed('alpha'),feed('gamma')]}]};
afterEach(cleanup);

test('the sources board counts each workspace, lists every subscription and names shared sources',async()=>{
  const api=jest.fn(async()=>board);
  render(<CenterSources api={api}/>);
  expect(screen.getByRole('status').textContent).toContain('正在读取源清单…');
  const spaces=within(await screen.findByRole('table',{name:'各工作空间的源'})),feeds=within(screen.getByRole('table',{name:'源'}));
  // 126 subscriptions over 125 addresses: one source is subscribed by both workspaces.
  expect(screen.getByText('订阅',{selector:'dt'}).parentElement!.textContent).toContain('126');
  expect(screen.getByText('不同的源地址').parentElement!.textContent).toContain('125');
  expect(screen.getByText('1 个被不止一个工作空间订阅')).toBeTruthy();
  expect(screen.getByText('指纹 abcdef012345')).toBeTruthy();
  const cells=(name:string)=>Array.from(spaces.getByRole('button',{name}).closest('tr')!.querySelectorAll('td')).slice(1).map(td=>td.textContent);
  expect(cells('研究站')).toEqual(['2','124','1','1','1','1']);expect(cells('萌宠')).toEqual(['0','2','—','—','1','—']);
  // A row carries the folder's path, the kind, the interval and who else subscribes.
  const row=(title:string)=>Array.from(feeds.getAllByText(title)[0].closest('tr')!.querySelectorAll('td')).map(td=>td.textContent);
  expect(row('Fixture alpha')).toEqual(['Fixture alphahttps://example.test/alpha.xml','研究站','新闻 / 深度','RSS','3 小时','萌宠']);
  expect(row('Fixture beta').slice(3,5)).toEqual(['播客','90 分钟']);expect(feeds.getByText('Fixture beta').closest('a')).toBeNull();
  expect(row('Fixture local').slice(3,5)).toEqual(['RSS本地连接器 funding','默认']);
  expect(row('Fixture old')[0]).toContain('已归档');
  expect(feeds.getAllByText('Fixture alpha')[0].closest('a')!.getAttribute('href')).toBe('https://example.test/alpha');
  // A long list is shown a hundred at a time.
  expect(feeds.getAllByRole('row').length).toBe(101);expect(screen.getByText('已显示 100 / 126')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'再显示 26 条'}));
  expect(feeds.getAllByRole('row').length).toBe(127);expect(screen.queryByText(/^已显示/)).toBeNull();
  // Narrowing by workspace, from the table or the filter row, and by text.
  fireEvent.click(spaces.getByRole('button',{name:'萌宠'}));
  expect(feeds.getAllByRole('row').length).toBe(3);expect(feeds.getByText('Fixture gamma')).toBeTruthy();
  fireEvent.click(within(screen.getByLabelText('按工作空间筛选')).getByRole('button',{name:'全部工作空间'}));
  fireEvent.change(screen.getByLabelText('查找源'),{target:{value:'深度'}});
  expect(feeds.getAllByRole('row').length).toBe(2);
  fireEvent.change(screen.getByLabelText('查找源'),{target:{value:'GAMMA.XML'}});
  expect(feeds.getAllByRole('row').length).toBe(2);expect(feeds.getByText('Fixture gamma')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('查找源'),{target:{value:'nothing'}});
  expect(screen.getByText('没有匹配的源')).toBeTruthy();
});

test('uploading a catalogue replaces the list; a file that is not one is refused before it is sent',async()=>{
  let stored:any={uploaded:false,spaces:[]};
  const catalogue={version:1,connectors:[],workspaces:[{spaceId:'pets',siteId:'pets',name:'萌宠',folders:[],feeds:[feed('gamma')]}]};
  const api=jest.fn(async(path:string,method?:string,data?:any)=>{
    if(method==='POST'){stored={uploaded:true,hash:'f'.repeat(64),uploadedAt:'2026-12-06T05:00:00.000Z',spaces:data.workspaces};return {changed:true,hash:'f'.repeat(64),spaces:1,feeds:1};}
    return stored;
  });
  render(<CenterSources api={api}/>);
  expect(await screen.findByText('中心里还没有源清单')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('上传源清单'),{target:{files:[new File(['not json'],'notes.txt')]}});
  expect((await screen.findByRole('alert')).textContent).toContain('这个文件不是 JSON');
  fireEvent.change(screen.getByLabelText('上传源清单'),{target:{files:[new File(['{"personas":[]}'],'other.json')]}});
  await waitFor(()=>expect(screen.getByRole('alert').textContent).toContain('这个文件不是源清单'));
  expect(api.mock.calls.filter(call=>call[1]==='POST')).toEqual([]);
  fireEvent.change(screen.getByLabelText('上传源清单'),{target:{files:[new File([JSON.stringify(catalogue)],'subscriptions.json',{type:'application/json'})]}});
  expect((await screen.findByText('源清单已更新：1 个工作空间，1 条订阅。'))).toBeTruthy();
  expect(await screen.findByText('Fixture gamma')).toBeTruthy();
  expect(api.mock.calls.filter(call=>call[1]==='POST')).toEqual([['/sources/catalog','POST',catalogue]]);
});

test('the Center says why a catalogue was refused',async()=>{
  const api=jest.fn(async(path:string,method?:string)=>{if(method==='POST')throw Error('Feed alpha of workspace pets has no usable address');return {uploaded:false,spaces:[]};});
  render(<CenterSources api={api}/>);
  await screen.findByText('中心里还没有源清单');
  fireEvent.change(screen.getByLabelText('上传源清单'),{target:{files:[new File(['{"version":1,"workspaces":[]}'],'subscriptions.json')]}});
  expect((await screen.findByRole('alert')).textContent).toContain('Feed alpha of workspace pets has no usable address');
});
