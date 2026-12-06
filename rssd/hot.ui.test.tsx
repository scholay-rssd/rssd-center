import React from 'react';
import {render,screen,fireEvent,cleanup,within} from '@testing-library/react';
import {CenterHot} from '../apps/frontend/src/components/rssd/hot';

const item=(title:string,rank:number,extra:Record<string,unknown>={})=>({id:title,title,url:'https://example.test/'+title,mobileUrl:null,info:null,rank,bestRank:rank,firstSeenAt:'2026-12-06T02:00:00.000Z',fresh:false,...extra});
const feed={configured:true,intervalMinutes:30,keepDays:7,
  sources:[{id:'weibo',name:'微博',state:'ready',lastAttemptAt:'2026-12-06T04:30:00.000Z',lastSuccessAt:'2026-12-06T04:30:00.000Z',listedAt:'2026-12-06T04:28:00.000Z',items:12,error:null},
    {id:'zhihu',name:'知乎',state:'failed',lastAttemptAt:'2026-12-06T04:30:00.000Z',lastSuccessAt:'2026-12-06T04:00:00.000Z',listedAt:'2026-12-06T03:58:00.000Z',items:2,error:'NewsNow answered HTTP 500'},
    {id:'douyin',name:'抖音',state:'waiting',lastAttemptAt:null,lastSuccessAt:null,listedAt:null,items:0,error:null}],
  lists:[{sourceId:'weibo',items:[item('fixture alpha',1,{info:'120 万热度'}),item('fixture beta',2,{fresh:true,firstSeenAt:'2026-12-06T04:30:00.000Z'}),item('fixture unlinked',3,{url:null}),
      ...Array.from({length:9},(_,i)=>item('fixture filler '+(i+4),i+4))]},
    {sourceId:'zhihu',items:[item('fixture gamma',1),item('fixture Delta',2,{fresh:true})]}]};
afterEach(cleanup);

test('the hot board shows each board as a card, short until opened, and finds titles across boards',async()=>{
  const api=jest.fn(async()=>feed);
  render(<CenterHot api={api}/>);
  // While the Center has not answered, the board says it is reading instead of looking empty.
  expect(screen.getByRole('status').textContent).toContain('正在读取热榜…');
  const weibo=within(await screen.findByRole('article',{name:'微博'})),zhihu=within(screen.getByRole('article',{name:'知乎'}));
  expect(screen.queryByRole('status')).toBeNull();
  // Two of three boards have a list; the failed one is counted as needing a look.
  expect(screen.getByText('每 30 分钟读取一次，1 个需要检查')).toBeTruthy();
  expect(screen.getByText('有内容的榜单').parentElement!.textContent).toContain('2 / 3');
  expect(screen.getByText('新上榜').parentElement!.querySelector('dd')!.textContent).toBe('2');
  // A card starts with ten titles and opens to all of them.
  expect(weibo.getAllByRole('listitem').length).toBe(10);
  expect(weibo.getByText('fixture alpha').closest('a')!.getAttribute('href')).toBe('https://example.test/fixture alpha');
  expect(weibo.getByText('fixture alpha').closest('li')!.textContent).toContain('120 万热度');
  expect(weibo.getByText('fixture unlinked').closest('a')).toBeNull();
  expect(weibo.getByText('fixture beta').closest('li')!.textContent).toContain('新');
  fireEvent.click(weibo.getByRole('button',{name:'展开全部 12 条'}));
  expect(weibo.getAllByRole('listitem').length).toBe(12);
  fireEvent.click(weibo.getByRole('button',{name:'收起'}));
  expect(weibo.getAllByRole('listitem').length).toBe(10);
  // A failed board says why, in Chinese, and keeps its last list; one never read says so.
  expect(zhihu.getByText('读取失败')).toBeTruthy();expect(zhihu.getByText('NewsNow 返回了 HTTP 500，下面是上一次读到的榜单。')).toBeTruthy();expect(zhihu.getByText('fixture gamma')).toBeTruthy();
  expect(within(screen.getByRole('article',{name:'抖音'})).getByText('等待第一次读取。')).toBeTruthy();
  // Narrowing: by text across boards, by newcomers, by board.
  fireEvent.change(screen.getByLabelText('查找标题'),{target:{value:'DELTA'}});
  expect(screen.queryByRole('article',{name:'微博'})).toBeNull();expect(screen.getByText('fixture Delta')).toBeTruthy();expect(screen.queryByText('fixture gamma')).toBeNull();
  fireEvent.change(screen.getByLabelText('查找标题'),{target:{value:'filler'}});
  expect(within(screen.getByRole('article',{name:'微博'})).getAllByRole('listitem').length).toBe(9);
  fireEvent.change(screen.getByLabelText('查找标题'),{target:{value:'nothing'}});
  expect(screen.getByText('没有匹配的标题')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('查找标题'),{target:{value:''}});
  fireEvent.click(screen.getByRole('button',{name:'只看新上榜'}));
  expect(screen.getAllByRole('listitem').map(li=>li.querySelector('a')!.textContent)).toEqual(['fixture beta','fixture Delta']);
  fireEvent.click(screen.getByRole('button',{name:'只看新上榜'}));
  fireEvent.click(within(screen.getByLabelText('按榜单筛选')).getByRole('button',{name:'知乎'}));
  expect(screen.getAllByRole('article').length).toBe(1);
  // Reading again asks the Center once more.
  fireEvent.click(screen.getByRole('button',{name:'刷新'}));
  await screen.findByRole('button',{name:'刷新'});
  expect(api.mock.calls).toEqual([['/hot'],['/hot']]);
});

test('a Center without the hot list collector says how to get one, and an error is shown as one',async()=>{
  render(<CenterHot api={async()=>({configured:false,sources:[],lists:[]})}/>);
  expect(await screen.findByText('热榜采集还没有开启')).toBeTruthy();expect(screen.queryByRole('article')).toBeNull();
  cleanup();
  render(<CenterHot api={async()=>{throw Error('Owner access required');}}/>);
  expect((await screen.findByRole('alert')).textContent).toContain('Owner access required');
});
