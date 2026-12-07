import React from 'react';
import {render,screen,fireEvent,waitFor,cleanup,within} from '@testing-library/react';
import {SiteMetricsPanel} from '../apps/frontend/src/components/rssd/site-metrics';
import {useRssdApi} from '../apps/frontend/src/components/rssd/api';

const mockFetch=jest.fn();
jest.mock('@gitroom/helpers/utils/custom.fetch',()=>({useFetch:()=>mockFetch}));

const response=(value:unknown,ok=true)=>({ok,status:ok?200:500,json:async()=>value});
function Panel(){return <SiteMetricsPanel api={useRssdApi()}/>;}
const freshness={configured:true,timezone:'Asia/Shanghai',ga4:{state:'healthy',lastSuccessAt:'2026-12-03T00:40:00Z'},clarity:{state:'stale',lastSuccessAt:'2026-12-01T00:40:00Z'}};
const overview=(days:number)=>({configured:true,freshness,unknownViews:4,range:{days,start:'2026-11-26',end:'2026-12-02'},sites:[
 {siteId:'today',origin:'https://today.example.com',current:{views:1200,sessions:300,usersPerDay:40,engagementPerUser:75},previous:{views:1000},trend:[{day:'a',views:1},{day:'b',views:3}]},
 {siteId:'pig',origin:'https://www.pig.example',current:{views:0,sessions:0,usersPerDay:0,engagementPerUser:0},previous:{views:0},trend:[]}]});
beforeEach(()=>mockFetch.mockReset());
afterEach(cleanup);

test('the overview shows each site, its change and the Clarity freshness warning',async()=>{
 const asked:string[]=[];
 mockFetch.mockImplementation(async(path:string)=>{asked.push(path);
  if(path.startsWith('/rssd/v1/metrics/overview'))return response(overview(Number(new URLSearchParams(path.split('?')[1]).get('days'))));
  if(path.startsWith('/rssd/v1/metrics/sites/today'))return response({configured:true,siteId:'today',origin:'https://today.example.com',range:{},
   pages:[{path:'/news/a/',url:'https://today.example.com/news/a/',views:50,users:10,engagementPerUser:40,scrollDepth:62,work:{workId:'w1',locale:'zh',title:'测试作品'}}],
   channels:[{channel:'Organic Search',sessions:12,users:9,views:30}]});
  throw Error('unexpected '+path);
 });
 render(<Panel/>);
 const card=await screen.findByRole('button',{name:'查看 today.example.com 的详情'});
 expect(within(card).getByText('1,200')).toBeTruthy();
 expect(within(card).getByText(/较上期 \+20%/)).toBeTruthy();
 expect(within(card).getByText(/1 分 15 秒/)).toBeTruthy();
 expect(screen.getByRole('alert').textContent).toMatch(/最近 3 天/);
 expect(screen.getByText(/4 次浏览来自未登记的域名/)).toBeTruthy();

 fireEvent.click(screen.getByRole('button',{name:'近 28 天'}));
 await waitFor(()=>expect(asked).toContain('/rssd/v1/metrics/overview?days=28'));

 fireEvent.click(screen.getByRole('button',{name:'查看 today.example.com 的详情'}));
 expect(await screen.findByText('测试作品')).toBeTruthy();
 expect(asked).toContain('/rssd/v1/metrics/sites/today?days=28');
 expect(screen.getByText('62%')).toBeTruthy();
 expect(screen.getByText('Organic Search')).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'站点数据'}));
 expect(await screen.findByRole('button',{name:'查看 today.example.com 的详情'})).toBeTruthy();
});

test('an unconfigured Center explains what is missing',async()=>{
 mockFetch.mockResolvedValue(response({configured:false,sites:[]}));
 render(<Panel/>);
 expect(await screen.findByText('站点数据尚未配置。')).toBeTruthy();
});

test('a failed read is shown as an alert',async()=>{
 mockFetch.mockResolvedValue(response({message:'Owner access required'},false));
 render(<Panel/>);
 expect((await screen.findByRole('alert')).textContent).toMatch(/Owner access required/);
});
