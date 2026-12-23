import React from 'react';
import {render,screen,fireEvent,cleanup,within} from '@testing-library/react';
import {CenterLabels} from '../apps/frontend/src/components/rssd/labels';

const snapshot=(id:string,platformId:string,observedAt:string,terms:string[])=>({id,platformId,provider:'tikhub',endpointId:'e',observedAt,period:null,rows:terms.map((term,i)=>({id:platformId+'-'+term,term,kind:'热搜词',rank:i+1,metric:i?null:{label:'热度',value:'120',unit:'万'},url:i?null:'https://example.test/'+term}))});
const latest=[snapshot('s2','weibo','2026-12-06T04:00:00.000Z',['fixture alpha','fixture beta']),snapshot('s3','zhihu','2026-12-06T02:00:00.000Z',['fixture gamma'])];
const feed={schemaVersion:1,generatedAt:'2026-12-06T05:00:00.000Z',
  budget:{month:'2026-12',currency:'USD',limitMicros:5000000,spentMicros:1250000,reservedMicros:250000,remainingMicros:3500000,blocked:false},
  collection:{configured:true,lastWorkerAt:'2026-12-06T04:30:00.000Z',message:'云端采集正常'},
  platforms:[{id:'weibo',name:'微博',mark:'微',boardLabel:'热门搜索词',status:'ready',message:'云端标签已更新',lastObservedAt:'2026-12-06T04:00:00.000Z',nextDueAt:'2026-12-06T08:00:00.000Z'},
    {id:'zhihu',name:'知乎',mark:'知',boardLabel:'科研相关搜索词',status:'stale',message:'云端等待下次更新',lastObservedAt:'2026-12-06T02:00:00.000Z',nextDueAt:'2026-12-06T04:00:00.000Z'},
    {id:'douyin',name:'抖音',mark:'抖',boardLabel:'平台标签',status:'budget_exhausted',message:'月预算不足，保留云端缓存',lastObservedAt:null,nextDueAt:null}],
  latest,history:[...latest,snapshot('s1','weibo','2026-12-06T00:00:00.000Z',['fixture alpha','fixture old'])]};
afterEach(cleanup);

test('the labels board shows the collection, the budget, each platform and terms across platforms',async()=>{
  const api=jest.fn(async()=>feed);
  render(<CenterLabels api={api}/>);
  await screen.findByText('云端采集正常',{exact:false});
  // The month's budget and what is left of it.
  expect(screen.getByText('$1.25')).toBeTruthy();
  expect(screen.getByText('剩余 $3.50，其中预留 $0.25')).toBeTruthy();
  // Every platform has a row with its state, also one that has never been collected.
  const platforms=within(screen.getByRole('table',{name:'各平台采集状态'}));
  expect(platforms.getByText('已更新')).toBeTruthy();expect(platforms.getByText('等待更新')).toBeTruthy();expect(platforms.getByText('预算用尽')).toBeTruthy();
  // All platforms' terms are on the page together, one card per platform, each term under its own platform.
  const terms=within(screen.getByRole('region',{name:'热词'}));
  expect(terms.getAllByRole('article').map(card=>card.getAttribute('aria-label'))).toEqual(['微博','知乎','抖音']);
  const weibo=within(terms.getByRole('article',{name:'微博'})),zhihu=within(terms.getByRole('article',{name:'知乎'}));
  expect(weibo.getByText('fixture alpha')).toBeTruthy();expect(weibo.getByText('fixture beta')).toBeTruthy();expect(weibo.queryByText('fixture gamma')).toBeNull();
  expect(zhihu.getByText('fixture gamma')).toBeTruthy();
  // A card says its platform's state and when its terms were collected; a platform without a cache says why.
  expect(weibo.getByText('已更新')).toBeTruthy();expect(weibo.getByText('共 2 个',{exact:false})).toBeTruthy();
  expect(weibo.getByText(new Date('2026-12-06T04:00:00.000Z').toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}))).toBeTruthy();
  expect(within(terms.getByRole('article',{name:'抖音'})).getByText('月预算不足，保留云端缓存')).toBeTruthy();
  // A term keeps its rank, its heat, its link and its copy action.
  const alpha=weibo.getByText('fixture alpha').closest('li')!;
  expect(alpha.textContent).toContain('120万');expect(alpha.querySelector('.ca-hot-rank')!.textContent).toBe('1');
  expect(weibo.getByText('fixture alpha').closest('a')!.getAttribute('href')).toBe('https://example.test/fixture alpha');
  const writeText=jest.fn(async()=>{});Object.defineProperty(navigator,'clipboard',{value:{writeText},configurable:true});
  fireEvent.click(weibo.getByRole('button',{name:'复制 fixture beta'}));
  expect(writeText).toHaveBeenCalledWith('fixture beta');expect((await screen.findByRole('status')).textContent).toBe('已复制：fixture beta');
  // Choosing a platform from its card shows its whole list; there a term names how often it was on the board.
  fireEvent.click(weibo.getByRole('button',{name:'查看全部 2 个'}));
  expect(within(screen.getByLabelText('按平台筛选')).getByRole('button',{name:'微博'}).getAttribute('aria-pressed')).toBe('true');
  expect(terms.getAllByRole('listitem').length).toBe(2);expect(terms.queryByText('fixture gamma')).toBeNull();
  expect(terms.getByText('fixture alpha').closest('li')!.textContent).toContain('2 / 2');
  expect(terms.getByText('fixture beta').closest('li')!.textContent).toContain('1 / 2');
  expect(terms.getByText('fixture alpha').closest('li')!.textContent).toContain('120万');
  expect(terms.getByText('fixture alpha').closest('a')!.getAttribute('href')).toBe('https://example.test/fixture alpha');
  expect(terms.getByRole('button',{name:'复制 fixture alpha'})).toBeTruthy();
  // Narrowing by platform and by text.
  fireEvent.click(within(screen.getByLabelText('按平台筛选')).getByRole('button',{name:'知乎'}));
  expect(terms.queryByText('fixture alpha')).toBeNull();expect(terms.getByText('fixture gamma')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'全部平台'}));
  expect(terms.getAllByRole('article').length).toBe(3);
  fireEvent.change(screen.getByLabelText('查找热词'),{target:{value:'BETA'}});
  expect(terms.getByText('fixture beta')).toBeTruthy();expect(terms.queryByText('fixture alpha')).toBeNull();
  expect(terms.getAllByRole('article').map(card=>card.getAttribute('aria-label'))).toEqual(['微博']);
  fireEvent.change(screen.getByLabelText('查找热词'),{target:{value:'nothing'}});
  expect(screen.getByText('没有匹配的热词')).toBeTruthy();
  // Reading again asks the Center once more and starts nothing else.
  fireEvent.click(screen.getByRole('button',{name:'刷新缓存'}));
  await screen.findByRole('button',{name:'刷新缓存'});
  expect(api.mock.calls).toEqual([['/labels'],['/labels']]);
});

test('a Center without the labels ledger says so',async()=>{
  render(<CenterLabels api={async()=>{throw Error('热词缓存尚未迁移到中心');}}/>);
  expect((await screen.findByRole('alert')).textContent).toContain('热词缓存尚未迁移到中心');
  expect(screen.queryByRole('table')).toBeNull();expect(screen.queryByRole('region',{name:'热词'})).toBeNull();
});

test('a long list of terms is shown a page at a time, and narrowing it starts again from the first page',async()=>{
  const many=Array.from({length:120},(_,i)=>'term '+String(i+1).padStart(3,'0'));
  render(<CenterLabels api={async()=>({...feed,latest:[snapshot('s9','weibo','2026-12-06T04:00:00.000Z',many)],history:[]})}/>);
  // With every platform on the page a card holds its first ten terms and needs no pager; the whole list is one step away.
  const terms=within(await screen.findByRole('region',{name:'热词'}));
  expect(terms.getAllByRole('listitem').length).toBe(10);expect(terms.getByText('term 010')).toBeTruthy();expect(terms.queryByText('term 011')).toBeNull();
  expect(screen.queryByRole('navigation',{name:'翻页'})).toBeNull();
  fireEvent.click(terms.getByRole('button',{name:'查看全部 120 个'}));
  const pager=within(screen.getByRole('navigation',{name:'翻页'}));
  expect(terms.getAllByRole('listitem').length).toBe(50);expect(terms.getByText('term 050')).toBeTruthy();expect(terms.queryByText('term 051')).toBeNull();
  expect(pager.getByText('第 1 / 3 页')).toBeTruthy();expect((pager.getByRole('button',{name:'上一页'}) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(pager.getByRole('button',{name:'下一页'}));fireEvent.click(pager.getByRole('button',{name:'下一页'}));
  expect(terms.getAllByRole('listitem').length).toBe(20);expect(terms.getByText('term 120')).toBeTruthy();
  expect((pager.getByRole('button',{name:'下一页'}) as HTMLButtonElement).disabled).toBe(true);
  // A search that still fills more than a page starts on its first page; one that fits a page needs no pager.
  fireEvent.change(screen.getByLabelText('查找热词'),{target:{value:'term 0'}});
  expect(terms.getByText('term 001')).toBeTruthy();expect(screen.getByText('第 1 / 2 页')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('查找热词'),{target:{value:'term 12'}});
  expect(terms.getAllByRole('listitem').length).toBe(1);expect(screen.queryByRole('navigation',{name:'翻页'})).toBeNull();
  // Back with every platform, a search shows each card's first matches and how many there are.
  fireEvent.click(terms.getByRole('button',{name:'返回全部平台'}));
  fireEvent.change(screen.getByLabelText('查找热词'),{target:{value:'term 0'}});
  expect(terms.getAllByRole('listitem').length).toBe(10);expect(terms.getByRole('button',{name:'查看 99 个匹配的热词'})).toBeTruthy();
});

test('the page opens on the terms; each platform\'s collection state follows them, and choosing a platform there narrows the terms',async()=>{
  render(<CenterLabels api={async()=>feed}/>);
  const terms=await screen.findByRole('region',{name:'热词'}),platforms=screen.getByRole('table',{name:'各平台采集状态'});
  expect(Boolean(terms.compareDocumentPosition(platforms)&Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  expect(Boolean(screen.getByRole('heading',{name:'各平台采集状态'}).compareDocumentPosition(platforms)&Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  fireEvent.click(within(platforms).getByRole('button',{name:'知乎'}));
  expect(within(terms).queryByText('fixture alpha')).toBeNull();expect(within(terms).getByText('fixture gamma')).toBeTruthy();
  expect(within(terms).getAllByRole('article').map(card=>card.getAttribute('aria-label'))).toEqual(['知乎']);
});
