import React from 'react';
import {randomUUID} from 'node:crypto';
import {render,screen,cleanup,fireEvent,within,waitFor} from '@testing-library/react';
import CalendarTab,{agendaDayName} from '../apps/frontend/src/components/rssd/view/center/preview/CalendarTab';
import {addDays,createPreviewData,dayKey,type PreviewDemand,type PreviewPublication} from '../apps/frontend/src/components/rssd/view/center/preview/model';
import {RssdCenter} from '../apps/frontend/src/components/rssd/live-center';

const mockFetch=jest.fn();
jest.mock('@gitroom/helpers/utils/custom.fetch',()=>({useFetch:()=>mockFetch}));
jest.mock('@gitroom/frontend/components/layout/user.context',()=>({useUser:()=>({orgId:'fixture'})}));
jest.mock('next/dynamic',()=>()=>()=>null);
jest.mock('../apps/frontend/src/components/rssd/configuration',()=>({WorkspacePolicy:()=>null}));
jest.mock('../apps/frontend/src/components/rssd/platform-content',()=>({PlatformContent:()=>null}));
beforeEach(()=>{mockFetch.mockReset();sessionStorage.clear();Object.defineProperty(crypto,'randomUUID',{value:randomUUID,configurable:true});});
afterEach(cleanup);

const today=dayKey(new Date()),days=Array.from({length:7},(_,i)=>addDays(today,i));
const task=(id:string,title:string,due:string,state:PreviewDemand['state']='queued'):PreviewDemand=>({id,workspaceId:'metho',section:'快讯',title,kind:'写作',state,priority:'常规',due,languages:['zh-CN','en'],angle:'',outline:[],requirements:'',sources:[]});
const publication=(id:string,title:string,date:string,time:string):PreviewPublication=>({id,workId:id,workspaceId:'metho',title,destination:'公众号',locale:'zh-CN',date,time,state:'scheduled'});

test('the agenda names today, tomorrow and the day after, then weekdays',()=>{
 expect(agendaDayName('2026-12-17','2026-12-17')).toBe('今天');
 expect(agendaDayName('2026-12-18','2026-12-17')).toBe('明天');
 expect(agendaDayName('2026-12-19','2026-12-17')).toBe('后天');
 expect(agendaDayName('2026-12-20','2026-12-17')).toBe('周日');
 expect(agendaDayName('2026-12-16','2026-12-17')).toBe('周三');
});

test('each day lists its publications, then the tasks due that day; late tasks head the list',()=>{
 const openTask=jest.fn(),openPublication=jest.fn(),setLength=jest.fn();
 const items=[publication('p1','明天的外发',days[1],'08:30'),publication('p0','今天的发布',today,'12:00')];
 const open=[task('late','过了交稿日的需求',addDays(today,-2),'claimed'),task('next','明天交稿的需求',days[1]),task('none','没有交稿日的需求',''),task('far','十天后交稿的需求',addDays(today,10))];
 render(<CalendarTab data={createPreviewData()} calendarItems={items} days={days} date={today} setDate={()=>{}} calendarView="agenda" setCalendarView={()=>{}}
  destination="all" setDestination={()=>{}} moveCalendar={()=>{}} setSelectedPublication={openPublication}
  openDemands={open} spaceNames={{metho:'方法论'}} agendaLength={7} setAgendaLength={setLength} setSelectedTask={openTask}/>);
 const late=screen.getByRole('region',{name:'已过计划交稿'});
 expect(within(late).getByText('过了交稿日的需求')).toBeTruthy();
 expect(within(late).getByText('进行中')).toBeTruthy();
 const tomorrow=screen.getByRole('region',{name:days[1]});
 expect(within(tomorrow).getByText('明天')).toBeTruthy();
 const rows=within(tomorrow).getAllByRole('button').map(b=>b.textContent||'');
 expect(rows[0]).toContain('明天的外发');expect(rows[1]).toContain('明天交稿的需求');expect(rows[1]).toContain('方法论 / 快讯');
 expect(within(screen.getByRole('region',{name:today})).getByText('今天的发布')).toBeTruthy();
 expect(within(screen.getByRole('region',{name:days[2]})).getByText('没有安排')).toBeTruthy();
 // A task with no planned day, or one past the shown days, is not placed.
 expect(screen.queryByText('没有交稿日的需求')).toBeNull();
 expect(screen.queryByText('十天后交稿的需求')).toBeNull();
 fireEvent.click(screen.getByText('明天交稿的需求'));expect(openTask).toHaveBeenCalledWith('next');
 fireEvent.click(screen.getByText('明天的外发'));expect(openPublication).toHaveBeenCalledWith('p1');
 fireEvent.click(screen.getByRole('button',{name:'14 天'}));expect(setLength).toHaveBeenCalledWith(14);
});

test('?calendar=agenda opens on today and reads every open task, whatever the pool list holds',async()=>{
 const workspace={id:'metho',name:'方法论',writable:true,sections:[{id:'news',name:'快讯'}]};
 const due={id:'d9',workspaceId:'metho',sectionId:'news',title:'明天交稿的旧需求',kind:'write',state:'queued',priority:0,generation:2,payload:{requiredLocales:['zh-CN'],brief:'',dueAt:new Date(days[1]+'T23:59:59').toISOString()}};
 mockFetch.mockImplementation(async(path:string)=>{
  const ok=(value:unknown)=>({ok:true,status:200,json:async()=>value});
  if(path.startsWith('/rssd/v1/coordination/overview'))return ok({workspaces:[workspace],goals:[],counts:[],works:[],capabilities:{}});
  if(path.startsWith('/rssd/v1/coordination/channels'))return ok({destinations:[],channels:[]});
  if(path.startsWith('/rssd/v1/coordination/calendar'))return ok({items:[],hasNext:false});
  // The pool's first page holds older finished tasks; the open task comes only with states=.
  if(path.startsWith('/rssd/v1/demands?'))return ok(new URLSearchParams(path.split('?')[1]).get('states')==='queued,claimed,blocked'?[due]:[]);
  if(path.endsWith('/registry'))return ok({workspaces:[workspace]});
  return ok([]);
 });
 render(<RssdCenter initialView="calendar" initialCalendar="agenda"/>);
 const tomorrow=await screen.findByRole('region',{name:days[1]});
 await waitFor(()=>expect(within(tomorrow).getByText('明天交稿的旧需求')).toBeTruthy());
 expect(screen.getByRole('button',{name:'日程'}).getAttribute('aria-pressed')).toBe('true');
 // The calendar asked for the shown days, from today.
 expect(mockFetch.mock.calls.some(([p])=>String(p).startsWith('/rssd/v1/coordination/calendar')&&String(p).includes('from='+encodeURIComponent(new Date(today+'T00:00:00').toISOString())))).toBe(true);
 fireEvent.click(within(tomorrow).getByText('明天交稿的旧需求'));
 expect(await screen.findByRole('button',{name:'保存到中心'})).toBeTruthy();
});
