import React from 'react';
import {render,screen,cleanup,within} from '@testing-library/react';
import {CenterHealth} from '../apps/frontend/src/components/rssd/health';

const connector=(id:string,name:string,service:string,extra:Record<string,unknown>={})=>({id,name,service,mode:'scheduled',schedule:null,config:{kind:'private_file',variables:['RSSD_'+id.toUpperCase()+'_CONFIG']},switch:null,
  configured:true,enabled:true,state:'healthy',lastSuccessAt:'2026-12-23T03:30:00.000Z',lastFailureAt:null,lastError:null,detail:null,...extra});
const base={checkedAt:'2026-12-23T04:00:00.000Z',dispatchEnabled:true,works:12,demands:[],publications:[],actions:[],workers:[],backup:{state:'healthy',lastVerifiedAt:'2026-12-23T01:00:00.000Z'},siteMetrics:{ga4:{state:'healthy'},clarity:{state:'healthy'}}};
const connectors=[
  connector('hot','全网热榜','NewsNow',{schedule:'每个榜 30 分钟',switch:'RSSD_HOT_ENABLED',detail:'8 个榜'}),
  connector('labels','平台热词','TikHub',{state:'partial',lastFailureAt:'2026-12-23T02:00:00.000Z',lastError:'官方费用或连接校验未通过，未发起付费采集',detail:'6 个平台，1 个采集失败'}),
  connector('minicod','期刊与论文','Minicod',{mode:'on_demand',state:'waiting',lastSuccessAt:null}),
  connector('mail','邮件','SMTP',{mode:'on_demand',state:'failed',config:{kind:'environment',variables:['EMAIL_PROVIDER','EMAIL_HOST']},lastSuccessAt:null,lastFailureAt:'2026-12-23T03:00:00.000Z',lastError:'EAUTH'}),
  connector('site-ai','站点 AI','模型上游',{mode:'on_demand',config:{kind:'database',variables:[]},configured:false,enabled:false,state:'not_configured',lastSuccessAt:null}),
  connector('sources','RSS 源动态','各订阅源的公开地址',{enabled:false,state:'disabled',switch:'RSSD_SOURCES_PROBE_ENABLED'}),
];
afterEach(cleanup);

test('the health section lists every connector in one table and says which need a look',async()=>{
  const api=jest.fn(async()=>({...base,connectors}));
  render(<CenterHealth api={api}/>);
  const table=within(await screen.findByRole('region',{name:'外部连接'}));
  expect(api).toHaveBeenCalledWith('/health');
  // The summary sits with the page's opening lines; the table follows the rest.
  expect(screen.getByText('外部连接共 6 项，已配置 5 项，2 项需要检查：平台热词（TikHub）、邮件（SMTP）。')).toBeTruthy();
  const rows=table.getAllByRole('row');expect(rows.length).toBe(7);
  expect(rows[0].textContent).toBe('连接器方式状态上次成功上次失败');
  const hot=rows[1].textContent!;
  expect(hot).toContain('全网热榜');expect(hot).toContain('NewsNow · 8 个榜');expect(hot).toContain('配置：私有文件（RSSD_HOT_CONFIG）；开关：RSSD_HOT_ENABLED');expect(hot).toContain('定时');expect(hot).toContain('每个榜 30 分钟');expect(hot).toContain('正常');
  // A failure shows its time and reason, and its state is marked for attention.
  expect(rows[2].textContent).toContain('部分失败');expect(rows[2].textContent).toContain('官方费用或连接校验未通过，未发起付费采集');
  expect(within(rows[2]).getByText('部分失败').className).toContain('ca-state-attention');
  expect(within(rows[1]).getByText('正常').className).not.toContain('ca-state-attention');
  expect(rows[3].textContent).toContain('按需');expect(rows[3].textContent).toContain('等待首次运行');
  expect(rows[4].textContent).toContain('配置：环境变量（EMAIL_PROVIDER、EMAIL_HOST）');expect(rows[4].textContent).toContain('EAUTH');
  expect(rows[5].textContent).toContain('配置：在界面上设置');expect(rows[5].textContent).toContain('未配置');
  expect(rows[6].textContent).toContain('已配置，未开启');expect(within(rows[6]).getByText('已配置，未开启').className).not.toContain('ca-state-attention');
});

test('a Center that answers without a connector list still shows the rest, and a quiet list says so',async()=>{
  const {unmount}=render(<CenterHealth api={jest.fn(async()=>base)}/>);
  expect(await screen.findByText('作品库共有 12 件作品。自动分发已开启。')).toBeTruthy();
  expect(screen.queryByRole('region',{name:'外部连接'})).toBeNull();
  unmount();
  render(<CenterHealth api={jest.fn(async()=>({...base,connectors:[connectors[0]]}))}/>);
  expect(await screen.findByText('外部连接共 1 项，已配置 1 项，没有需要检查的。')).toBeTruthy();
});
