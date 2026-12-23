import React from 'react';
import {render,screen,fireEvent,cleanup,within,waitFor} from '@testing-library/react';
import {CenterSources} from '../apps/frontend/src/components/rssd/sources';
// What an element says, without the decorative marks (a workspace's image or letter tile) drawn beside names.
const said=(el:Element)=>{const copy=el.cloneNode(true) as Element;copy.querySelectorAll('[aria-hidden="true"]').forEach(mark=>mark.remove());return copy.textContent;};

// Every feed here is made up.
const feed=(id:string,extra:Record<string,unknown>={})=>({id,url:`https://example.test/${id}.xml`,siteUrl:'https://example.test/'+id,title:'Fixture '+id,folderId:null,sourceType:'rss',refreshIntervalMin:180,archived:false,connectorId:null,...extra});
const board={uploaded:true,hash:'abcdef0123456789'.repeat(4),uploadedAt:'2026-12-06T04:30:00.000Z',spaces:[
  {spaceId:'research',siteId:'research-site',name:'研究站',folders:[{id:'news',name:'新闻',parentId:null},{id:'deep',name:'深度',parentId:'news'}],
    feeds:[feed('alpha',{folderId:'deep'}),feed('beta',{sourceType:'podcast',refreshIntervalMin:90,siteUrl:null}),feed('local',{connectorId:'funding',refreshIntervalMin:null}),feed('old',{archived:true}),
      ...Array.from({length:120},(_,i)=>feed('bulk-'+i,{folderId:'news'}))]},
  {spaceId:'pets',siteId:'pets',name:'萌宠',folders:[],feeds:[feed('alpha'),feed('gamma')]}]};
// What the Center learned about each address. The dates are counted back from now, so the board's "N 天前" is fixed.
const DAY=86400000,back=(days:number)=>new Date(Date.now()-days*DAY-3600000).toISOString();
const check=(id:string,state:string,extra:Record<string,unknown>={})=>({url:`https://example.test/${id}.xml`,state,checkedAt:back(0),okAt:back(0),failures:0,httpStatus:200,error:null,entries:10,latestEntryAt:back(3),recent7:2,recent30:6,...extra});
const activity={enabled:true,intervalHours:12,addresses:[check('alpha','active'),check('beta','quiet',{latestEntryAt:back(90),recent7:0,recent30:0}),check('gamma','refused',{failures:3,httpStatus:403,error:'The source answered HTTP 403',okAt:back(5),latestEntryAt:back(20),recent30:4,recent7:0}),
  check('bulk-0','dormant',{latestEntryAt:back(800),recent7:0,recent30:0}),check('bulk-1','undated',{latestEntryAt:null,recent7:0,recent30:0}),check('bulk-2','failed',{failures:1,httpStatus:null,error:'The source did not answer in time',okAt:null,entries:null,latestEntryAt:null,recent7:0,recent30:0})]};
afterEach(cleanup);

test('the sources board counts each workspace, lists every subscription and names shared sources',async()=>{
  const api=jest.fn(async()=>({...board,activity}));
  render(<CenterSources api={api}/>);
  expect(screen.getByRole('status').textContent).toContain('正在读取源清单…');
  const spaces=within(await screen.findByRole('table',{name:'各工作空间的源'})),feeds=within(screen.getByRole('table',{name:'源'}));
  // The page opens on the sources themselves; the per-workspace table follows them.
  expect(Boolean(screen.getByRole('table',{name:'源'}).compareDocumentPosition(screen.getByRole('table',{name:'各工作空间的源'}))&Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  // 126 subscriptions over 125 addresses: one source is subscribed by both workspaces.
  expect(screen.getByText('订阅',{selector:'dt'}).parentElement!.textContent).toContain('126');
  expect(screen.getByText('不同的源地址').parentElement!.textContent).toContain('125');
  expect(screen.getByText('1 个被不止一个工作空间订阅')).toBeTruthy();
  expect(screen.getByText('指纹 abcdef012345')).toBeTruthy();
  // Workspace by workspace: subscriptions, then active, quiet, dormant, failing, refused, local, shared and archived ones.
  const cells=(name:string)=>Array.from(spaces.getByRole('button',{name}).closest('tr')!.querySelectorAll('td')).slice(1).map(said);
  expect(cells('研究站')).toEqual(['124','1','1','1','1','—','1','1','1']);expect(cells('萌宠')).toEqual(['2','1','—','—','—','1','—','1','—']);
  // A row carries the folder's path and who else subscribes. Nothing of what a source publishes is shown.
  const row=(title:string)=>Array.from(feeds.getAllByText(title)[0].closest('tr')!.querySelectorAll('td')).map(said);
  expect(Array.from(screen.getByRole('table',{name:'源'}).querySelectorAll('th')).map(th=>th.textContent)).toEqual(['源','工作空间','分组','活性','最近更新','近 30 天','共用']);
  expect(row('Fixture alpha').slice(0,4)).toEqual(['Fixture alphahttps://example.test/alpha.xml','研究站','新闻 / 深度','活跃']);
  expect(row('Fixture alpha')[4]).toMatch(/^3 天前/);expect(row('Fixture alpha').slice(5)).toEqual(['6 条近 7 天 2 条','萌宠']);
  // A shared source names the other workspaces as chips, each with its mark.
  expect(within(feeds.getAllByText('Fixture alpha')[0].closest('tr')!).getByRole('list',{name:'共用的工作空间'}).querySelectorAll('li').length).toBe(1);
  expect(row('Fixture beta')[0]).toContain('播客');expect(feeds.getByText('Fixture beta').closest('a')).toBeNull();
  expect(row('Fixture old')[0]).toContain('已归档');
  expect(feeds.getAllByText('Fixture alpha')[0].closest('a')!.getAttribute('href')).toBe('https://example.test/alpha');
  // A long list is shown fifty a page.
  expect(feeds.getAllByRole('row').length).toBe(51);expect(screen.getByText('第 1 / 3 页')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'下一页'}));fireEvent.click(screen.getByRole('button',{name:'下一页'}));
  expect(feeds.getAllByRole('row').length).toBe(27);expect(screen.getByText('第 3 / 3 页')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'上一页'}));fireEvent.click(screen.getByRole('button',{name:'上一页'}));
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

test('each source says how it stands: active, quiet, dormant, failing, or why it is not checked',async()=>{
  render(<CenterSources api={jest.fn(async()=>({...board,activity}))}/>);
  const feeds=within(await screen.findByRole('table',{name:'源'})),states=within(screen.getByLabelText('按活性筛选'));
  const row=(title:string,nth=0)=>Array.from(feeds.getAllByText(title)[nth].closest('tr')!.querySelectorAll('td')).map(said);
  // Six addresses were checked: one is active, one fails, one turned the Center away, one is dormant.
  expect(screen.getByText('活跃的源').parentElement!.textContent).toContain('1 / 6');expect(screen.getByText('1 个读取失败，1 个被拦截，1 个久未更新')).toBeTruthy();
  expect(screen.getByText('每个源约 12 小时探测一次')).toBeTruthy();
  expect(row('Fixture beta').slice(3,6)).toEqual(['更新较少','3 个月前'+new Date(activity.addresses[1].latestEntryAt as string).toLocaleDateString('zh-CN',{year:'numeric',month:'short',day:'numeric'}),'0 条近 7 天 0 条']);
  expect(row('Fixture bulk-0')[3]).toBe('久未更新');expect(row('Fixture bulk-0')[4]).toMatch(/^2 年前/);
  expect(row('Fixture bulk-1').slice(3,6)).toEqual(['无日期','—','—']);
  // A failing or refused source says why in Chinese, how often in a row and when it was last read. What was known of its entries stays.
  expect(row('Fixture bulk-2').slice(3,6)).toEqual(['读取失败源响应超时','—','—']);
  // A source behind a connector, an archived one and one not reached yet have no check to show.
  expect(row('Fixture local').slice(3,6)).toEqual(['本地连接器连接器 funding','—','—']);
  expect(row('Fixture old').slice(3,6)).toEqual(['已归档','—','—']);
  expect(row('Fixture bulk-3').slice(3,6)).toEqual(['尚未探测','—','—']);
  // The second workspace's sources are on the last page.
  fireEvent.click(screen.getByRole('button',{name:'下一页'}));fireEvent.click(screen.getByRole('button',{name:'下一页'}));
  expect(row('Fixture gamma')[3]).toMatch(/^被拦截源返回了 HTTP 403，已连续 3 次；上次读到是 /);expect(row('Fixture gamma')[4]).toMatch(/^20 天前/);expect(row('Fixture gamma')[5]).toBe('4 条近 7 天 0 条');
  // The shared address shows the same state in both workspaces.
  expect(row('Fixture alpha').slice(1,4)).toEqual(['萌宠','—','活跃']);
  // Narrowing by state counts within the chosen workspace.
  expect(Array.from(screen.getByLabelText('按活性筛选').querySelectorAll('button')).map(button=>button.textContent)).toEqual(['全部状态','活跃 2','更新较少 1','久未更新 1','读取失败 1','被拦截 1','尚未探测 117']);
  fireEvent.click(states.getByRole('button',{name:'读取失败 1'}));
  expect(feeds.getAllByRole('row').length).toBe(2);expect(feeds.getByText('Fixture bulk-2')).toBeTruthy();
  fireEvent.click(within(screen.getByLabelText('按工作空间筛选')).getByRole('button',{name:'萌宠'}));
  expect(states.getByRole('button',{name:'读取失败 0'}).getAttribute('aria-pressed')).toBe('true');expect(screen.getByText('没有匹配的源')).toBeTruthy();
  fireEvent.click(states.getByRole('button',{name:'被拦截 1'}));
  expect(feeds.getAllByRole('row').length).toBe(2);expect(feeds.getByText('Fixture gamma')).toBeTruthy();
  fireEvent.click(states.getByRole('button',{name:'被拦截 1'}));
  expect(feeds.getAllByRole('row').length).toBe(3);
  fireEvent.click(states.getByRole('button',{name:'久未更新 0'}));
  expect(screen.getByText('没有匹配的源')).toBeTruthy();
});

test('without checks every source waits, and the board says how to turn them on',async()=>{
  const api=jest.fn(async()=>({...board,activity:{enabled:false,intervalHours:12,addresses:[]}}));
  render(<CenterSources api={api}/>);
  const feeds=within(await screen.findByRole('table',{name:'源'}));
  expect(screen.getByText(/活性探测还没有开启/).textContent).toContain('RSSD_SOURCES_PROBE_ENABLED=1');
  expect(screen.getByText('活跃的源').parentElement!.textContent).toContain('0 / 0');expect(screen.getByText('还没有探测结果')).toBeTruthy();expect(screen.getByText('探测未开启')).toBeTruthy();
  expect(Array.from(feeds.getAllByText('Fixture alpha')[0].closest('tr')!.querySelectorAll('td')).map(said).slice(3,6)).toEqual(['尚未探测','—','—']);
  // An older Center answers without the activity at all: the list still shows.
  cleanup();render(<CenterSources api={jest.fn(async()=>board)}/>);
  expect(within(await screen.findByRole('table',{name:'源'})).getAllByRole('row').length).toBe(51);
  // Checks that were switched off keep their last state on the board.
  const stopped=jest.fn(async()=>({...board,activity:{...activity,enabled:false}}));
  cleanup();render(<CenterSources api={stopped}/>);
  expect((await screen.findByText(/活性探测现在是关闭的/)).textContent).toContain('停在最后一次探测');
  // 刷新 reads the board again.
  fireEvent.click(screen.getByRole('button',{name:'刷新'}));
  await waitFor(()=>expect(stopped).toHaveBeenCalledTimes(2));
  await screen.findByRole('button',{name:'刷新'});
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
