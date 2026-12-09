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
  // All platforms' terms are listed together; a term names how often it was on the board.
  const terms=within(screen.getByRole('table',{name:'热词'}));
  expect(terms.getByText('fixture alpha')).toBeTruthy();expect(terms.getByText('fixture gamma')).toBeTruthy();
  expect(terms.getByText('fixture alpha').closest('tr')!.textContent).toContain('2 / 2');
  expect(terms.getByText('fixture beta').closest('tr')!.textContent).toContain('1 / 2');
  expect(terms.getByText('fixture alpha').closest('a')!.getAttribute('href')).toBe('https://example.test/fixture alpha');
  // Narrowing by platform and by text.
  fireEvent.click(within(screen.getByLabelText('按平台筛选')).getByRole('button',{name:'知乎'}));
  expect(terms.queryByText('fixture alpha')).toBeNull();expect(terms.getByText('fixture gamma')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'全部平台'}));
  fireEvent.change(screen.getByLabelText('查找热词'),{target:{value:'BETA'}});
  expect(terms.getByText('fixture beta')).toBeTruthy();expect(terms.queryByText('fixture alpha')).toBeNull();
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
  expect(screen.queryByRole('table')).toBeNull();
});
