import React from 'react';
import {render,screen,cleanup,fireEvent,within} from '@testing-library/react';
import CalendarTab,{plainTitle,type CalendarView} from '../apps/frontend/src/components/rssd/view/center/preview/CalendarTab';
import {addDays,createPreviewData,type PreviewPublication} from '../apps/frontend/src/components/rssd/view/center/preview/model';

const body='<p>Cognitive Interviewing: Turning Think-Aloud &amp; Probing into Evidence</p><p>https://metho.scholay.com/en/news/22c8f319 https://www.scholay.com/</p>';
const week='2026-11-30',days=Array.from({length:7},(_,i)=>addDays(week,i));
const items:PreviewPublication[]=[
 {id:'a',workId:'a',workspaceId:'__postiz__',title:body,destination:'landisaac1',locale:'Postiz',date:week,time:'09:00',state:'published'},
 {id:'b',workId:'b',workspaceId:'help',title:'单因素方差分析回答什么问题',destination:'Scholay 帮助中心',locale:'zh-CN',date:'2026-12-03',time:'05:40',state:'published'},
];
// jsdom has no layout: report long text as taller than its two-line box.
const height=Object.getOwnPropertyDescriptor(HTMLElement.prototype,'scrollHeight');
beforeAll(()=>Object.defineProperty(HTMLElement.prototype,'scrollHeight',{configurable:true,get(){return (this.textContent||'').length>40?200:0;}}));
afterAll(()=>{if(height)Object.defineProperty(HTMLElement.prototype,'scrollHeight',height);});
afterEach(cleanup);

const show=(calendarView:CalendarView,open=jest.fn())=>{
 render(<CalendarTab data={createPreviewData()} calendarItems={items} days={days} date={week} setDate={()=>{}} calendarView={calendarView}
  setCalendarView={()=>{}} destination="all" setDestination={()=>{}} moveCalendar={()=>{}} setSelectedPublication={open}/>);
 return open;
};

test('calendar text drops markup and decodes entities',()=>{
 expect(plainTitle(body)).toBe('Cognitive Interviewing: Turning Think-Aloud & Probing into Evidence https://metho.scholay.com/en/news/22c8f319 https://www.scholay.com/');
 expect(plainTitle('a&#39;b&#x4e2d;&bogus; <br/>c')).toBe("a'b中&bogus; c");
});

for(const view of ['week','month','list'] as CalendarView[])test(`${view} entries start clamped, toggle on their own and keep opening the publication`,()=>{
 const open=show(view);
 expect(document.body.textContent).not.toContain('<p>');
 const toggles=screen.getAllByRole('button',{name:'展开全文'});
 expect(toggles).toHaveLength(1);// the short title is not cut off, so it has no toggle
 const toggle=toggles[0];
 const text=document.getElementById(toggle.getAttribute('aria-controls')!)!;
 expect(text.textContent).toContain('Cognitive Interviewing');
 expect(toggle.getAttribute('aria-expanded')).toBe('false');
 fireEvent.click(toggle);
 expect(open).not.toHaveBeenCalled();
 expect(toggle.getAttribute('aria-expanded')).toBe('true');
 expect(toggle.getAttribute('aria-label')).toBe('收起全文');
 expect(toggle.parentElement!.hasAttribute('data-expanded')).toBe(true);
 fireEvent.click(toggle);
 expect(toggle.getAttribute('aria-expanded')).toBe('false');
 fireEvent.click(within(toggle.parentElement!).getAllByRole('button')[0]);
 expect(open).toHaveBeenCalledWith('a');
});

test('expand all and collapse all reset each card to the shared state',()=>{
 show('week');
 fireEvent.click(screen.getByRole('button',{name:'全部展开'}));
 expect(document.querySelectorAll('.cp-event[data-expanded]')).toHaveLength(2);
 fireEvent.click(screen.getAllByRole('button',{name:'收起全文'})[0]);
 // One card is still open, so the shared control collapses.
 fireEvent.click(screen.getByRole('button',{name:'全部收起'}));
 expect(document.querySelectorAll('.cp-event[data-expanded]')).toHaveLength(0);
 expect(screen.getByRole('button',{name:'全部展开'})).toBeTruthy();
});

test('a busy day shows its first entries and opens the rest on request',()=>{
 const busy:PreviewPublication[]=Array.from({length:7},(_,i)=>({id:'d'+i,workId:'d'+i,workspaceId:'help',title:'短标题 '+i,destination:'metho',locale:'zh-CN',date:week,time:'0'+i+':00',state:'scheduled'}));
 const render2=(calendarView:CalendarView)=>render(<CalendarTab data={createPreviewData()} calendarItems={busy} days={days} date={week} setDate={()=>{}} calendarView={calendarView}
  setCalendarView={()=>{}} destination="all" setDestination={()=>{}} moveCalendar={()=>{}} setSelectedPublication={()=>{}}/>);
 render2('week');
 expect(document.querySelectorAll('.cp-event')).toHaveLength(4);
 const more=screen.getByRole('button',{name:'还有 3 条'});
 expect(more.getAttribute('aria-expanded')).toBe('false');
 fireEvent.click(more);
 expect(document.querySelectorAll('.cp-event')).toHaveLength(7);
 fireEvent.click(screen.getByRole('button',{name:'收起'}));
 expect(document.querySelectorAll('.cp-event')).toHaveLength(4);
 fireEvent.click(screen.getByRole('button',{name:'全部展开'}));
 expect(document.querySelectorAll('.cp-event')).toHaveLength(7);
 fireEvent.click(screen.getByRole('button',{name:'全部收起'}));
 expect(document.querySelectorAll('.cp-event')).toHaveLength(4);
 cleanup();
 render2('month');
 expect(document.querySelectorAll('.cp-event')).toHaveLength(2);
 expect(screen.getByRole('button',{name:'还有 5 条'})).toBeTruthy();
 cleanup();
 render(<CalendarTab data={createPreviewData()} calendarItems={busy.slice(0,5)} days={days} date={week} setDate={()=>{}} calendarView="week"
  setCalendarView={()=>{}} destination="all" setDestination={()=>{}} moveCalendar={()=>{}} setSelectedPublication={()=>{}}/>);
 expect(document.querySelectorAll('.cp-event')).toHaveLength(5);// one extra entry is shown, not hidden
 expect(document.querySelector('.cp-day-more')).toBeNull();
 cleanup();
 render2('list');
 expect(document.querySelectorAll('.cp-calendar-row')).toHaveLength(7);
});
