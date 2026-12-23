import React from 'react';
import {render,screen,fireEvent,cleanup,within} from '@testing-library/react';
import {WorkspacesBoard} from '../apps/frontend/src/components/rssd/workspaces';

jest.mock('../apps/frontend/src/components/rssd/configuration',()=>({WorkspacePolicy:({workspace}:{workspace:{name:string}})=><p>Rules of {workspace.name}</p>}));
const one={id:'one',name:'One',siteId:'site-one',writable:true,sections:[{id:'methods',name:'Methods',policy:{version:1,targets:[{destinationId:'site',locale:'zh-CN'}],voice:{mode:'balanced',range:'all',byline:'persona'}}},{id:'notes',name:'Notes',policy:{version:1,targets:[]}}]};
const two={id:'two',name:'Two',siteId:null,writable:true,sections:[{id:'news',name:'News',policy:{version:1,targets:[]}}]};
const overview={workspaces:[one,two],works:[{workspaceId:'one',count:1234}],
  counts:[{workspaceId:'one',state:'queued',count:5},{workspaceId:'one',state:'claimed',count:2},{workspaceId:'one',state:'blocked',count:1},{workspaceId:'one',state:'completed',count:40}],
  goals:[{id:'goal:one:methods',workspaceId:'one',sectionId:'methods',payload:{target:6,enabled:true},completed:4,pending:2,published:3}]};
function center(){
  const calls:string[]=[];
  const api=async(path:string)=>{
    calls.push(path);
    if(path.startsWith('/demands?'))return [{id:'d1',workspaceId:'one',sectionId:'methods',title:'Fixture in hand',state:'claimed',workerId:'writer-1',updatedAt:'2026-12-05T03:00:00.000Z'}];
    if(path.startsWith('/publications?'))return [{id:'p1',workId:'w1',title:'Fixture published',locale:'zh-CN',destinationId:'site',state:'published',createdAt:'2026-12-04T03:00:00.000Z',updatedAt:'2026-12-04T03:10:00.000Z'}];
    if(path.startsWith('/metrics/overview'))return {sites:[{siteId:'site-one',current:{views:4321},previous:{views:4000}}]};
    throw Error('unexpected '+path);
  };
  return {api,calls};
}
afterEach(cleanup);

test('the list shows where each workspace stands, and one workspace opens as its own board',async()=>{
  const f=center(),goals:string[]=[];
  render(<WorkspacesBoard api={f.api} registry={[one,two]} overview={overview} reload={async()=>{}} onGoals={id=>goals.push(id)}/>);
  const row=(name:string)=>screen.getByRole('button',{name}).closest('article') as HTMLElement;
  expect(row('One').querySelector('.cp-progress')!.textContent).toBe('4 / 6');
  expect(Array.from(row('One').querySelectorAll('dd')).map(dd=>dd.textContent)).toEqual(['5','2','1','1,234']);
  expect(Array.from(row('One').querySelectorAll('.ca-chip')).map(c=>c.textContent)).toEqual(['Methods','Notes']);
  expect(row('Two').textContent).toContain('未设生产目标');
  // Nothing is read for a workspace until it is opened.
  expect(f.calls).toEqual([]);
  fireEvent.click(screen.getByRole('button',{name:'One'}));
  await screen.findByText('Fixture in hand');await screen.findByText('Fixture published');
  expect(screen.getByRole('heading',{level:2}).textContent).toBe('One');
  await screen.findByText('站点近 7 天浏览 4,321');
  // Sections: the goal's figures where a section has one, how its persona is chosen, where it publishes.
  const sections=within(screen.getByRole('table',{name:'栏目'}));
  expect(Array.from(sections.getByText('Methods').closest('tr')!.querySelectorAll('td')).slice(1).map(td=>td.textContent)).toEqual(['6 篇','4','2','中心轮换，优先用得最少的','1 个去向']);
  expect(sections.getByText('Notes').closest('tr')!.textContent).toContain('未设目标');
  expect(within(screen.getByRole('table',{name:'正在进行的需求'})).getByText('writer-1')).toBeTruthy();
  expect(f.calls).toEqual(['/demands?workspaceId=one&states=claimed,blocked&limit=20','/publications?workspaceId=one&limit=8','/metrics/overview?days=7']);
  fireEvent.click(screen.getByRole('button',{name:'调整生产目标'}));
  expect(goals).toEqual(['one']);
  // The same workspace's rules, and back to the list.
  fireEvent.click(screen.getByRole('button',{name:'栏目规则'}));
  expect(screen.getByText('Rules of One')).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'返回工作空间列表'}));
  expect(document.querySelector('.ca-cards[aria-label="工作空间"]')).toBeTruthy();
});

test('a workspace without a site reads no site figures, and a part that fails does not hide the rest',async()=>{
  const calls:string[]=[];
  const api=async(path:string)=>{calls.push(path);if(path.startsWith('/demands?'))throw Error('Demands unavailable');return [];};
  render(<WorkspacesBoard api={api} registry={[one,two]} overview={null} reload={async()=>{}} initialWorkspace="two"/>);
  expect((await screen.findByRole('alert')).textContent).toContain('Demands unavailable');
  await screen.findByText('这个工作空间还没有发布记录。');
  expect(screen.getByText('尚未关联站点')).toBeTruthy();
  expect(calls.some(path=>path.startsWith('/metrics'))).toBe(false);
});
