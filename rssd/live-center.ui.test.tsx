import React from 'react';
import {randomUUID} from 'node:crypto';
import {render,screen,fireEvent,waitFor,cleanup,within} from '@testing-library/react';
import {RssdCenter} from '../apps/frontend/src/components/rssd/live-center';

const mockFetch=jest.fn();
jest.mock('@gitroom/helpers/utils/custom.fetch',()=>({useFetch:()=>mockFetch}));
jest.mock('@gitroom/frontend/components/layout/user.context',()=>({useUser:()=>({orgId:'fixture'})}));
jest.mock('next/dynamic',()=>()=>()=>null);
jest.mock('../apps/frontend/src/components/rssd/configuration',()=>({WorkspacePolicy:()=>null}));
jest.mock('../apps/frontend/src/components/rssd/platform-content',()=>({PlatformContent:()=>null}));

const response=(value:unknown,ok=true)=>({ok,status:ok?200:500,json:async()=>value});
const workspace={id:'one',name:'One',writable:true,sections:[{id:'methods',name:'Methods'}]};
const demand={id:'d1',workspaceId:'one',sectionId:'methods',title:'Fixture demand',kind:'write',state:'queued',priority:0,generation:3,payload:{requiredLocales:['zh-CN'],brief:'Fixture brief',dueAt:'2026-11-20T15:59:59.000Z'}};
const queued={id:'rssd:p1',source:'rssd',publicationId:'p1',workId:'w1',workspaceId:'one',title:'Fixture publication',destination:'Fixture site',destinationId:'site',locale:'zh-CN',state:'queued',scheduledAt:new Date().toISOString(),updatedAt:'2026-11-01T00:00:00.000Z',hasSchedule:true};
const center=(path:string)=>{
  if(path.startsWith('/rssd/v1/coordination/overview'))return response({workspaces:[workspace],goals:[],counts:[{workspaceId:'one',state:'queued',count:1}],works:[],capabilities:{publicationScheduling:true}});
  if(path.startsWith('/rssd/v1/coordination/channels'))return response({destinations:[],channels:[]});
  if(path.startsWith('/rssd/v1/coordination/calendar'))return response({items:[queued],hasNext:false});
  if(path.startsWith('/rssd/v1/demands?'))return response([demand]);
  if(path.endsWith('/registry'))return response({workspaces:[workspace]});
  return response([]);
};
beforeEach(()=>{mockFetch.mockReset();localStorage.clear();sessionStorage.clear();Object.defineProperty(crypto,'randomUUID',{value:randomUUID,configurable:true});});
afterEach(cleanup);

test('the work-centre view shows Center data and saves a task edit once across a lost response',async()=>{
  const edits:any[]=[];
  mockFetch.mockImplementation(async(path:string,options:any)=>{
    if(options?.method==='PATCH'){edits.push({path,body:JSON.parse(options.body)});return edits.length===1?response({message:'Response lost'},false):response({});}
    return center(path);
  });
  render(<RssdCenter/>);
  // Navigation is one sidebar; the page starts with the tab's own heading, with no title or bars above it.
  expect(screen.getByRole('navigation',{name:'中心功能'}).closest('aside')).toBeTruthy();
  expect(screen.queryByRole('heading',{level:1})).toBeNull();
  expect(screen.queryByRole('group',{name:'任务数量'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:/需求池/}));
  fireEvent.click(await screen.findByRole('button',{name:'Fixture demand'}));
  // A browser has no local worker, so the task can be edited but not started here.
  expect(screen.queryByRole('button',{name:'本机认领并执行'})).toBeNull();
  fireEvent.change(screen.getByLabelText('优先级'),{target:{value:'优先'}});
  fireEvent.click(screen.getByRole('button',{name:'保存到中心'}));
  await screen.findByText(/Response lost/);
  fireEvent.click(screen.getByRole('button',{name:'保存到中心'}));
  await screen.findByText('需求已保存到中心。');
  expect(edits).toHaveLength(2);expect(edits[0]).toEqual(edits[1]);
  expect(edits[0].path).toBe('/rssd/v1/demands/d1/definition');
  expect(edits[0].body.baseGeneration).toBe(3);expect(edits[0].body.changes.priority).toBe(10);
  expect(edits[0].body.changes.dueAt).toBe(demand.payload.dueAt);
  // The works library and settings are not loaded until they are opened.
  expect(mockFetch.mock.calls.some(([path])=>/\/works\?|\/workers$/.test(String(path)))).toBe(false);
});

test('a task the Center set aside says why it waits and can be withdrawn',async()=>{
  const reason='Section one/methods has no enabled writing defaults in the published catalog fixture.2';
  const aside={...demand,state:'blocked',workerId:null,payload:{...demand.payload,lastError:reason,setAside:'writing_defaults_scope'}},patches:any[]=[];
  mockFetch.mockImplementation(async(path:string,options:any)=>{
    if(options?.method==='PATCH'){patches.push({path,body:JSON.parse(options.body)});return response({});}
    return path.startsWith('/rssd/v1/demands?')?response([aside]):center(path);
  });
  render(<RssdCenter/>);
  fireEvent.click(screen.getByRole('button',{name:/需求池/}));
  fireEvent.click(await screen.findByRole('button',{name:'Fixture demand'}));
  // No device holds it, and the drawer gives the Center's reason and says it comes back by itself.
  expect(screen.queryByText(/等待(设备)?认领/)).toBeNull();
  expect(screen.getByText('待处理原因').nextElementSibling?.textContent).toBe(reason);
  expect(screen.getByText('本栏目恢复可用的写作配置后，此任务会自动回到需求池。')).toBeTruthy();
  expect(screen.queryByText(/已进入执行的任务/)).toBeNull();
  // Releasing it would change nothing, so the owner is offered withdrawing it instead.
  expect(screen.queryByRole('button',{name:'释放认领'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'撤销任务'}));
  await waitFor(()=>expect(patches).toEqual([{path:'/rssd/v1/demands/d1',body:{action:'cancel'}}]));
});

test('a task set aside because its section left the workspace says it returns once the section is back',async()=>{
  const reason='Section one/tutorials is no longer in its Center workspace';
  const aside={...demand,sectionId:'tutorials',state:'blocked',workerId:null,payload:{...demand.payload,lastError:reason,setAside:'section_removed'}};
  mockFetch.mockImplementation(async(path:string)=>path.startsWith('/rssd/v1/demands?')?response([aside]):center(path));
  render(<RssdCenter/>);
  fireEvent.click(screen.getByRole('button',{name:/需求池/}));
  fireEvent.click(await screen.findByRole('button',{name:'Fixture demand'}));
  expect(screen.getByText('待处理原因').nextElementSibling?.textContent).toBe(reason);
  expect(screen.getByText('本栏目已从工作空间移除。栏目重新加入工作空间后，此任务会自动回到需求池。')).toBeTruthy();
  expect(screen.queryByText(/写作配置后|写作规则已无法/)).toBeNull();
  expect(screen.getByRole('button',{name:'撤销任务'})).toBeTruthy();
});

test('earlier links open their screen in the one interface',async()=>{
  mockFetch.mockImplementation(async(path:string)=>path==='/rssd/v1/workers'?response([{id:'w1',name:'Fixture device',workspaceIds:['one'],state:'idle'}]):center(path));
  render(<RssdCenter initialTab="workers" initialWorkspace="one"/>);
  await screen.findByText('Fixture device');
  expect(screen.getByRole('button',{name:'设置'}).getAttribute('aria-current')).toBe('page');
  expect(screen.getByRole('button',{name:'执行设备'}).getAttribute('aria-pressed')).toBe('true');
  // One set of tabs, one title, and nothing that leads to another interface.
  expect(screen.getAllByRole('navigation')).toHaveLength(1);
  // Narrowing by workspace is not offered where it changes nothing.
  expect((document.querySelector('.cp-scope') as HTMLElement).hidden).toBe(true);
  for(const name of ['作品与管理','中心助手','统一日历','发布记录'])expect(screen.queryByRole('button',{name:new RegExp(name)})).toBeNull();
  expect(document.querySelector('a[href="/launches"],a[href="/media"],a[href="/analytics"],a[href="/settings"]')).toBeNull();
  cleanup();
  render(<RssdCenter initialTab="works"/>);
  expect(screen.getByRole('button',{name:'作品库'}).getAttribute('aria-current')).toBe('page');
});

test('a goal is saved from the overview once across a lost response',async()=>{
  const writes:any[]=[];
  mockFetch.mockImplementation(async(path:string,options:any)=>{
    if(options?.method==='POST'){writes.push({path,body:JSON.parse(options.body)});return writes.length===1?response({message:'Response lost'},false):response({});}
    return center(path);
  });
  render(<RssdCenter/>);
  fireEvent.click(await screen.findByRole('button',{name:/维护生产目标/}));
  await screen.findByRole('dialog',{name:'生产目标'});
  fireEvent.click(screen.getByRole('button',{name:'新增生产目标'}));
  fireEvent.change(screen.getByLabelText('栏目标识'),{target:{value:'methods'}});
  fireEvent.change(screen.getByLabelText('选题方向'),{target:{value:'Weekly methods'}});
  fireEvent.change(screen.getByLabelText('交稿目标'),{target:{value:'3'}});
  fireEvent.click(screen.getByRole('button',{name:'保存目标'}));
  expect((await screen.findByRole('alert')).textContent).toContain('Response lost');
  fireEvent.click(screen.getByRole('button',{name:'保存目标'}));
  await screen.findByText(/目标已保存/);
  expect(writes).toHaveLength(2);expect(writes[0]).toEqual(writes[1]);
  expect(writes[0].path).toBe('/rssd/v1/goals');
  expect(writes[0].body.id).toBe('goal:one:methods');expect(writes[0].body.goal.target).toBe(3);expect(writes[0].body.goal.enabled).toBe(false);
});

test('a task is added to the pool from the task list',async()=>{
  const writes:any[]=[];
  mockFetch.mockImplementation(async(path:string,options:any)=>{
    if(options?.method==='POST'){writes.push({path,body:JSON.parse(options.body)});return response({status:'created'});}
    return center(path);
  });
  render(<RssdCenter initialView="demands"/>);
  fireEvent.click(await screen.findByRole('button',{name:/新建需求/}));
  await screen.findByRole('dialog',{name:'新建需求'});
  fireEvent.change(screen.getByLabelText('选题'),{target:{value:'A new topic'}});
  fireEvent.click(screen.getByRole('button',{name:'加入需求池'}));
  await screen.findByText('需求已加入需求池');
  expect(writes).toEqual([{path:'/rssd/v1/demands',body:{workspaceId:'one',sectionId:'methods',kind:'write',title:'A new topic',brief:'',requiredLocales:['zh-CN','en']}}]);
});

test('a schedule is changed in the calendar drawer once across a lost response, and the old calendar link opens it',async()=>{
  const writes:any[]=[];
  mockFetch.mockImplementation(async(path:string,options:any)=>{
    if(options?.method==='POST'){writes.push({path,body:JSON.parse(options.body)});return writes.length===1?response({message:'Response lost'},false):response({id:'p1'});}
    return center(path);
  });
  render(<RssdCenter initialTab="publications"/>);
  expect(screen.getByRole('button',{name:/发布日历/}).getAttribute('aria-current')).toBe('page');
  fireEvent.click(await screen.findByRole('button',{name:/Fixture publication/}));
  fireEvent.change(screen.getByLabelText('日期'),{target:{value:'2026-12-01'}});
  fireEvent.change(screen.getByLabelText('时间'),{target:{value:'10:30'}});
  fireEvent.click(screen.getByRole('button',{name:'保存排期'}));
  expect((await screen.findByRole('alert')).textContent).toContain('Response lost');
  fireEvent.click(screen.getByRole('button',{name:'保存排期'}));
  await screen.findByText('排期已保存到中心，原发布身份不变。');
  expect(writes).toHaveLength(2);expect(writes[0]).toEqual(writes[1]);
  expect(writes[0].path).toBe('/rssd/v1/publications/p1/schedule');
  expect(writes[0].body.expectedUpdatedAt).toBe(queued.updatedAt);
  expect(writes[0].body.scheduledAt).toBe(new Date('2026-12-01T10:30').toISOString());
});

test('a channel shows its platform logo from the identifier the Center reports, and the sidebar carries the mark',async()=>{
  mockFetch.mockImplementation(async(path:string)=>path.startsWith('/rssd/v1/coordination/channels')
    ?response({destinations:[{id:'li',name:'Company page',kind:'postiz',integrationId:'int-li',enabled:true,workspaceIds:['one']}],channels:[{id:'int-li',name:'RSSD',providerIdentifier:'linkedin-page'},{id:'int-th',name:'Threads account',providerIdentifier:'threads'},{id:'int-new',name:'Unknown network',providerIdentifier:'not-shipped'}]})
    :center(path));
  render(<RssdCenter initialView="channels"/>);
  // An unassigned account is listed under its own name twice, as the channel and as the account.
  const logo=async(name:string)=>(await screen.findAllByText(name))[0].closest('article')!.querySelector('.ca-item-head img')?.getAttribute('src');
  expect(await logo('Company page')).toBe('/icons/platforms/linkedin-page.png');
  expect(await logo('Threads account')).toBe('/icons/platforms/threads.png');
  // A platform without a shipped icon falls back to the generic glyph instead of a broken image.
  expect(await logo('Unknown network')).toBeUndefined();
  expect(document.querySelector('.cp-side-brand svg.cp-brand-mark')).toBeTruthy();
});

test('legacy works links retain the requested workspace filter',async()=>{
  mockFetch.mockImplementation(async(path:string)=>center(path));
  render(<RssdCenter initialTab="works" initialWorkspace="one"/>);
  await screen.findByRole('option',{name:'One'});
  expect((screen.getByLabelText('工作空间') as HTMLSelectElement).value).toBe('one');
});

test('legacy demand links retain the requested workspace filter',async()=>{
  const other={...workspace,id:'two',name:'Two'};
  mockFetch.mockImplementation(async(path:string)=>{
    if(path.startsWith('/rssd/v1/coordination/overview'))return response({workspaces:[workspace,other],goals:[],counts:[],works:[],capabilities:{publicationScheduling:true}});
    if(path.startsWith('/rssd/v1/demands?'))return response([demand,{...demand,id:'d2',workspaceId:'two',title:'Other workspace demand'}]);
    return center(path);
  });
  render(<RssdCenter initialTab="demands" initialWorkspace="one"/>);
  await screen.findByRole('button',{name:'Fixture demand'});
  expect(screen.queryByRole('button',{name:'Other workspace demand'})).toBeNull();
});


test('the task list shows fifty tasks a page and returns to the first page when the state filter changes',async()=>{
  const many=Array.from({length:60},(_,i)=>({...demand,id:'m'+i,title:'Task '+String(i+1).padStart(2,'0'),state:i<55?'queued':'claimed'}));
  mockFetch.mockImplementation(async(path:string)=>path.startsWith('/rssd/v1/demands?')?response(many):center(path));
  render(<RssdCenter initialTab="demands"/>);
  await screen.findByRole('button',{name:'Task 01'});
  expect(screen.getByRole('button',{name:'Task 50'})).toBeTruthy();expect(screen.queryByRole('button',{name:'Task 51'})).toBeNull();
  const pager=within(screen.getByRole('navigation',{name:'翻页'}));
  fireEvent.click(pager.getByRole('button',{name:'下一页'}));
  expect(screen.getByRole('button',{name:'Task 60'})).toBeTruthy();expect(screen.queryByRole('button',{name:'Task 01'})).toBeNull();
  expect(pager.getByText('第 2 / 2 页')).toBeTruthy();
  fireEvent.click(within(screen.getByLabelText('按任务状态筛选')).getByRole('button',{name:/待领取/}));
  expect(screen.getByRole('button',{name:'Task 01'})).toBeTruthy();expect(screen.getByText('第 1 / 2 页')).toBeTruthy();
});
test('an unavailable workspace in a legacy link falls back to authorized workspaces',async()=>{
  mockFetch.mockImplementation(async(path:string)=>center(path));
  render(<RssdCenter initialTab="works" initialWorkspace="unavailable"/>);
  await screen.findByRole('option',{name:'One'});
  await waitFor(()=>expect((screen.getByLabelText('工作空间') as HTMLSelectElement).value).toBe(''));
  expect(screen.queryByRole('option',{name:'unavailable'})).toBeNull();
});

test('a tab that is still being read says so instead of looking empty, and nothing waits for the overview',async()=>{
  let answerOverview=()=>{},answerDemands=()=>{};
  mockFetch.mockImplementation((path:string)=>{
    if(path.startsWith('/rssd/v1/coordination/overview'))return new Promise(resolve=>{answerOverview=()=>resolve(center(path));});
    if(path.startsWith('/rssd/v1/demands?'))return new Promise(resolve=>{answerDemands=()=>resolve(response([]));});
    return Promise.resolve(center(path));
  });
  const asked=(prefix:string)=>mockFetch.mock.calls.filter(([path])=>String(path).startsWith(prefix)).length;
  render(<RssdCenter/>);
  // The tasks and the calendar are asked for while the overview is still unanswered, and the calendar once, for the week it opens on.
  await waitFor(()=>expect(asked('/rssd/v1/coordination/calendar')).toBe(1));
  expect(asked('/rssd/v1/demands?')).toBe(1);
  expect(screen.getAllByText('正在读取工作空间…').length).toBeGreaterThan(0);
  expect(screen.queryByText('请选择工作空间')).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:/需求池/}));
  expect(screen.getAllByText('正在读取需求…').length).toBeGreaterThan(0);
  expect(screen.queryByText('没有匹配的需求')).toBeNull();
  // Once the Center answers with nothing, the tab says it is empty.
  answerOverview();answerDemands();
  await screen.findByText('没有匹配的需求');
  expect(screen.queryByText('正在读取需求…')).toBeNull();
  expect(asked('/rssd/v1/coordination/calendar')).toBe(1);
});

test('moving the calendar shows that the new period is being read',async()=>{
  let answerNext=()=>{};
  mockFetch.mockImplementation((path:string)=>{
    if(path.startsWith('/rssd/v1/coordination/calendar')&&mockFetch.mock.calls.filter(([p])=>String(p).startsWith('/rssd/v1/coordination/calendar')).length>1)
      return new Promise(resolve=>{answerNext=()=>resolve(response({items:[],hasNext:false}));});
    return Promise.resolve(center(path));
  });
  render(<RssdCenter initialView="calendar"/>);
  fireEvent.click(await screen.findByRole('button',{name:'列表'}));
  await screen.findByText('Fixture publication');
  fireEvent.click(screen.getByRole('button',{name:'下一时段'}));
  expect((await screen.findAllByText('正在读取发布安排…')).length).toBeGreaterThan(0);
  expect(screen.queryByText('当前时段没有发布安排')).toBeNull();
  answerNext();
  await screen.findByText('当前时段没有发布安排');
});

test('the sidebar groups its tabs, and workspaces, personas and labels are boards of their own',async()=>{
  mockFetch.mockImplementation(async(path:string)=>path.startsWith('/rssd/v1/mounts/personas')?response({personas:[],days:30,usage:[]}):center(path));
  render(<RssdCenter initialTab="settings"/>);
  // An earlier link to the workspace settings opens the workspaces board.
  expect(screen.getByRole('button',{name:'工作空间'}).getAttribute('aria-current')).toBe('page');
  await screen.findByRole('button',{name:'栏目规则'});
  const names=(group:string)=>Array.from(screen.getByRole('group',{name:group}).querySelectorAll('button')).map(button=>button.textContent!.replace(/\d+$/,''));
  expect(names('生产')).toEqual(['全局总览','需求池','作品库','发布日历']);
  expect(names('看板')).toEqual(['工作空间','人格','RSS 源','平台热词','全网热榜','站点数据']);
  expect(names('配置')).toEqual(['发布渠道','写作模板','插件与设备','设置']);
  // A board chooses its own workspaces, so the shared filter is not offered on it.
  expect((document.querySelector('.cp-scope') as HTMLElement).hidden).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'人格'}));
  await screen.findByText('人格库是空的');
  // Settings no longer holds what became a board.
  fireEvent.click(screen.getByRole('button',{name:'设置'}));
  expect(Array.from(screen.getByLabelText('设置分类').querySelectorAll('button')).map(button=>button.textContent)).toEqual(['执行设备','运行状况','留言审核','站点服务','账号']);
  cleanup();
  render(<RssdCenter initialTab="labels"/>);
  expect(screen.getByRole('button',{name:'平台热词'}).getAttribute('aria-current')).toBe('page');
  cleanup();
  render(<RssdCenter initialView="personas"/>);
  expect(screen.getByRole('button',{name:'人格'}).getAttribute('aria-current')).toBe('page');
  cleanup();
  render(<RssdCenter initialView="hot"/>);
  expect(screen.getByRole('button',{name:'全网热榜'}).getAttribute('aria-current')).toBe('page');
});
