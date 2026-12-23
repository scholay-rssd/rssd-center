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

test('the health section shows every connector as a card, the ones that need a look first, and says which they are',async()=>{
  const api=jest.fn(async()=>({...base,connectors}));
  render(<CenterHealth api={api}/>);
  const region=within(await screen.findByRole('region',{name:'外部连接'}));
  expect(api).toHaveBeenCalledWith('/health');
  // The summary sits with the page's opening lines; the cards follow the rest.
  expect(screen.getByText('外部连接共 6 项，已配置 5 项，2 项需要检查：平台热词（TikHub）、邮件（SMTP）。')).toBeTruthy();
  const cards=region.getAllByRole('listitem');expect(cards.length).toBe(6);
  // The two that need a look come first; the rest keep the Center's order.
  expect(cards.map(card=>card.querySelector('h3')!.textContent)).toEqual(['平台热词','邮件','全网热榜','期刊与论文','站点 AI','RSS 源动态']);
  expect(cards.map(card=>card.className.includes('cd-attention'))).toEqual([true,true,false,false,false,false]);
  const [labels,mail,hot,minicod,siteAi,sources]=cards;
  const text=hot.textContent!;
  expect(text).toContain('全网热榜');expect(text).toContain('NewsNow · 8 个榜');expect(text).toContain('配置：私有文件（RSSD_HOT_CONFIG）；开关：RSSD_HOT_ENABLED');expect(text).toContain('定时 · 每个榜 30 分钟');expect(text).toContain('正常');
  expect(text).toContain('上次成功 '+new Date('2026-12-23T03:30:00.000Z').toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}));expect(text).toContain('上次失败 —');
  // Each card carries the service's letter as its mark.
  expect(hot.querySelector('.cp-letter-tile')!.textContent).toBe('N');expect(labels.querySelector('.cp-letter-tile')!.textContent).toBe('T');
  // A failure shows its time and reason, and its state is marked for attention.
  expect(labels.textContent).toContain('部分失败');expect(within(labels).getByText('官方费用或连接校验未通过，未发起付费采集').className).toBe('cd-reason');
  expect(labels.textContent).toContain('上次失败 '+new Date('2026-12-23T02:00:00.000Z').toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}));
  expect(within(labels).getByText('部分失败').className).toContain('ca-state-attention');
  expect(within(hot).getByText('正常').className).not.toContain('ca-state-attention');
  expect(hot.querySelector('.cd-reason')).toBeNull();
  expect(minicod.textContent).toContain('按需');expect(minicod.textContent).toContain('等待首次运行');
  expect(mail.textContent).toContain('配置：环境变量（EMAIL_PROVIDER、EMAIL_HOST）');expect(mail.textContent).toContain('EAUTH');expect(within(mail).getByText('失败').className).toContain('ca-state-attention');
  expect(siteAi.textContent).toContain('配置：在界面上设置');expect(siteAi.textContent).toContain('未配置');
  expect(sources.textContent).toContain('已配置，未开启');expect(within(sources).getByText('已配置，未开启').className).not.toContain('ca-state-attention');
});

test('counts, devices and the backup each have their place above the connectors',async()=>{
  const workers=[{id:'a',name:'Grok box',online:false,state:'idle',heartbeatAt:'2026-12-22T10:00:00.000Z'},{id:'b',name:'Mac mini',online:true,state:'running',heartbeatAt:'2026-12-23T03:59:00.000Z'},{id:'c',name:'New box',online:false,state:'paused',heartbeatAt:null}];
  render(<CenterHealth api={jest.fn(async()=>({...base,connectors,workers,demands:[{state:'queued',count:8},{state:'blocked',count:2}],publications:[{state:'published',count:31}],backup:{state:'stale',lastVerifiedAt:'2026-12-20T01:00:00.000Z'}}))}/>);
  // One row of figures: demands and publications by state, devices online, connectors configured.
  const facts=await screen.findByLabelText('需求与发布');
  const demands=within(within(facts).getByLabelText('需求'));
  expect(demands.getByText('等待处理').nextElementSibling!.textContent).toBe('8');
  expect(demands.getByText('需要处理').nextElementSibling!.textContent).toBe('2');expect(demands.getByText('需要处理').nextElementSibling!.className).toBe('ca-figure-alert');
  expect(within(within(facts).getByLabelText('发布')).getByText('已发布').nextElementSibling!.textContent).toBe('31');
  expect(within(facts).getByText('执行设备').nextElementSibling!.textContent).toBe('1 / 3 在线');
  expect(within(facts).getByText('外部连接').nextElementSibling!.textContent).toBe('5 / 6 已配置');expect(within(facts).getByText('2 项需要检查')).toBeTruthy();
  const devices=within(screen.getByRole('group',{name:'执行设备'})).getAllByRole('listitem');
  expect(devices.map(item=>item.getAttribute('data-online'))).toEqual(['false','true','false']);
  expect(devices[0].textContent).toContain('Grok box');expect(devices[0].textContent).toContain('未连接 · 空闲');expect(devices[0].textContent).toContain('最后连接 ');
  expect(devices[1].textContent).toContain('在线 · 工作中');expect(devices[2].textContent).toContain('未连接 · 已暂停');expect(devices[2].textContent).toContain('尚未连接过');
  expect(screen.getByText('设备失联后保留原认领，由你恢复或释放。')).toBeTruthy();
  const backup=screen.getByRole('group',{name:'恢复备份'});
  expect(within(backup).getByText('备份已超时').className).toContain('ca-state-attention');
  expect(backup.textContent).toContain('最近成功校验：'+new Date('2026-12-20T01:00:00.000Z').toLocaleString('zh-CN'));
  expect(backup.textContent).toContain('数据库与配置加密留档，文章版本和媒体增量归档。');
  expect(screen.getByText('检查时间：'+new Date('2026-12-23T04:00:00.000Z').toLocaleString('zh-CN'))).toBeTruthy();
  // The figures come first, the connectors last.
  expect(Boolean(facts.compareDocumentPosition(screen.getByRole('region',{name:'外部连接'}))&Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
});

test('a Center that answers without a connector list still shows the rest, and a quiet list says so',async()=>{
  const {unmount}=render(<CenterHealth api={jest.fn(async()=>base)}/>);
  expect(await screen.findByText('作品库共有 12 件作品。自动分发已开启。')).toBeTruthy();
  expect(screen.queryByRole('region',{name:'外部连接'})).toBeNull();
  unmount();
  render(<CenterHealth api={jest.fn(async()=>({...base,connectors:[connectors[0]]}))}/>);
  expect(await screen.findByText('外部连接共 1 项，已配置 1 项，没有需要检查的。')).toBeTruthy();
  expect(screen.getAllByText('暂无记录').length).toBe(2);expect(screen.getByText('尚未连接设备')).toBeTruthy();expect(screen.getByText('最近备份已校验')).toBeTruthy();
});
