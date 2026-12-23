import React from 'react';
import {randomUUID} from 'node:crypto';
import {render,screen,cleanup,fireEvent,within} from '@testing-library/react';
import {WritingTemplates,pictureRule} from '../apps/frontend/src/components/rssd/writing-templates';
import {RssdCenter} from '../apps/frontend/src/components/rssd/live-center';
// What an element says, without the decorative marks (a workspace's image or letter tile) drawn beside names.
const said=(el:Element)=>{const copy=el.cloneNode(true) as Element;copy.querySelectorAll('[aria-hidden="true"]').forEach(mark=>mark.remove());return copy.textContent;};

const mockFetch=jest.fn();
jest.mock('@gitroom/helpers/utils/custom.fetch',()=>({useFetch:()=>mockFetch}));
jest.mock('@gitroom/frontend/components/layout/user.context',()=>({useUser:()=>({orgId:'fixture'})}));
jest.mock('next/dynamic',()=>()=>()=>null);
jest.mock('../apps/frontend/src/components/rssd/configuration',()=>({WorkspacePolicy:()=>null}));
jest.mock('../apps/frontend/src/components/rssd/platform-content',()=>({PlatformContent:()=>null}));
beforeEach(()=>{mockFetch.mockReset();sessionStorage.clear();Object.defineProperty(crypto,'randomUUID',{value:randomUUID,configurable:true});});
afterEach(cleanup);

const response=(value:unknown,status=200)=>({ok:status<400,status,json:async()=>value});
const images={minimum:1,sourceMode:'source-or-illustration',dataFigures:'computed-only',altMin:20,altMax:60};
const delivery={version:2,format:'notebook-v2-flat',altLength:true,captions:true};
const catalog={schemaVersion:1,version:'2026-12-17.1',source:{repository:'scholay-rssd/rssd',commit:'c4bf60777109aa',files:[]},writingPolicy:{version:'private-notes-first-pass-v5',instructions:'…'},
 skills:[{id:'rssd-writing-base',name:'rssd-writing-base',version:'2026-12-08.1',content:'# 基础写作\n先核对来源。'},{id:'rssd-writing-dated',name:'rssd-writing-dated',version:'2026.12.17.1',content:'# 日期栏目\n日期写进记录字段。'}],
 references:[],
 workspaces:[
  {siteId:'scholay-today',workspaceId:'academic',name:'Today',sections:[{id:'calendar',name:'今日学术',mode:'calendar',scope:'一篇一个年度事项。',familyId:'dated',requiredElements:['一项年度惯例事项及依据','适用人群和官方行动入口'],skillIds:['rssd-writing-base','rssd-writing-dated'],referencePaths:['rssd-writing-base/references/images.md'],images,delivery}]},
  {siteId:'metho',workspaceId:'metho',name:'Metho',sections:[{id:'news',name:'快讯',mode:'observation',scope:'方法学进展。',familyId:'briefing',requiredElements:['原始出处'],skillIds:['rssd-writing-base'],note:{skillIds:['rssd-writing-base','rssd-writing-note'],requiredElements:['一个具体看点']},referencePaths:[],images:{...images,sourceMode:'actual-object',minimum:3},delivery}]},
  {siteId:'other',workspaceId:'other',name:'Other',sections:[]},
 ]};
const registry=[{id:'academic',name:'今日学术站',sections:[{id:'calendar',name:'今日学术',policy:{instructions:'只用官方来源的日期。'}}]},{id:'metho',name:'方法论',sections:[{id:'news',name:'快讯',policy:{instructions:''}}]}];

test('a picture rule is said in one line',()=>{
 expect(pictureRule(images)).toBe('至少 1 张；来源图片或示意图；数据图须由数据算出；替代文字 20–60 字');
 expect(pictureRule({minimum:3,sourceMode:'actual-object'})).toBe('至少 3 张；实物或原始图片');
});

test('each section shows its scope, elements, picture rule, the Center rule and its skills, read-only',async()=>{
 mockFetch.mockImplementation(async(path:string)=>path==='/rssd/public/v1/writing-defaults'?response(catalog):response({},404));
 render(<WritingTemplates registry={registry}/>);
 expect(await screen.findByText('2026-12-17.1')).toBeTruthy();
 expect(screen.getByRole('link',{name:'c4bf607'}).getAttribute('href')).toBe('https://github.com/scholay-rssd/rssd/commit/c4bf60777109aa');
 // Only the account's own workspaces, under their Center names.
 const picker=screen.getByRole('group',{name:'工作空间'});
 expect(within(picker).getAllByRole('button').map(said)).toEqual(['今日学术站','方法论']);
 const card=screen.getByRole('article',{name:'今日学术'});
 for(const text of ['一篇一个年度事项。','一项年度惯例事项及依据','适用人群和官方行动入口','只用官方来源的日期。','至少 1 张；来源图片或示意图；数据图须由数据算出；替代文字 20–60 字'])expect(within(card).getByText(text)).toBeTruthy();
 expect(within(card).getByText(/notebook-v2-flat v2/)).toBeTruthy();
 // The family is a chip beside the section's name; a short section rule is shown in full, not folded.
 expect(within(card).getByTitle('栏目类型').textContent).toBe('dated');expect(card.querySelector('details')).toBeNull();
 // A skill opens with its full text.
 fireEvent.click(within(card).getByRole('button',{name:/rssd-writing-dated/}));
 const drawer=screen.getByRole('dialog',{name:'rssd-writing-dated · 2026.12.17.1'});
 expect(drawer.textContent).toContain('日期写进记录字段。');
 // Nothing on the page writes.
 expect(screen.queryByRole('textbox')).toBeNull();
 fireEvent.click(within(picker).getByRole('button',{name:'方法论'}));
 const news=screen.getByRole('article',{name:'快讯'});
 expect(within(news).getByText('中心没有为这个栏目另写规则。')).toBeTruthy();
 expect(within(news).getByText('至少 3 张；实物或原始图片；数据图须由数据算出；替代文字 20–60 字')).toBeTruthy();
 // A section that also takes notes shows the note form's elements and skills apart from the article's.
 expect(within(news).getByText('长文要素')).toBeTruthy();
 expect(within(news).getByText('一个具体看点')).toBeTruthy();
 const missing=within(news).getByRole('button',{name:/rssd-writing-note/});
 expect(missing.textContent).toContain('目录里没有');expect((missing as HTMLButtonElement).disabled).toBe(true);
 expect(mockFetch.mock.calls.every(([,options])=>!options?.method||options.method==='GET')).toBe(true);
});

test('a Center with no published catalog says so',async()=>{
 mockFetch.mockImplementation(async()=>response({message:'Published writing defaults are unavailable'},503));
 render(<WritingTemplates registry={registry}/>);
 expect((await screen.findByRole('alert')).textContent).toBe('中心还没有已发布的写作默认值');
});

test('the page sits under 配置 and ?view=templates opens it',async()=>{
 const workspace={id:'academic',name:'今日学术站',writable:true,sections:[{id:'calendar',name:'今日学术',policy:{instructions:''}}]};
 mockFetch.mockImplementation(async(path:string)=>{
  if(path==='/rssd/public/v1/writing-defaults')return response(catalog);
  if(path.startsWith('/rssd/v1/coordination/overview'))return response({workspaces:[workspace],goals:[],counts:[],works:[],capabilities:{}});
  if(path.startsWith('/rssd/v1/coordination/channels'))return response({destinations:[],channels:[]});
  if(path.startsWith('/rssd/v1/coordination/calendar'))return response({items:[],hasNext:false});
  if(path.endsWith('/registry'))return response({workspaces:[workspace]});
  return response([]);
 });
 render(<RssdCenter initialView="templates"/>);
 const config=screen.getByRole('group',{name:'配置'});
 expect(within(config).getAllByRole('button').map(b=>b.textContent)).toEqual(['发布渠道','写作模板','插件与设备','设置']);
 expect(within(config).getByRole('button',{name:'写作模板'}).getAttribute('aria-current')).toBe('page');
 expect(await screen.findByRole('article',{name:'今日学术'})).toBeTruthy();
});
