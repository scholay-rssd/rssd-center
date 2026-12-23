import React from 'react';
import {randomUUID} from 'node:crypto';
import {render,screen,cleanup,act,waitFor} from '@testing-library/react';
import {RssdCenter} from '../apps/frontend/src/components/rssd/live-center';
import {embedTheme,EMBED_THEME_MESSAGE} from '../apps/frontend/src/components/rssd/embed';

const mockFetch=jest.fn();
jest.mock('@gitroom/helpers/utils/custom.fetch',()=>({useFetch:()=>mockFetch}));
jest.mock('@gitroom/frontend/components/layout/user.context',()=>({useUser:()=>({orgId:'fixture'})}));
jest.mock('next/dynamic',()=>()=>()=>null);
jest.mock('../apps/frontend/src/components/rssd/configuration',()=>({WorkspacePolicy:()=>null}));
jest.mock('../apps/frontend/src/components/rssd/platform-content',()=>({PlatformContent:()=>null}));

const response=(value:unknown)=>({ok:true,status:200,json:async()=>value});
const workspace={id:'one',name:'One',writable:true,sections:[{id:'methods',name:'Methods'}]};
const center=(path:string)=>{
  if(path.startsWith('/rssd/v1/coordination/overview'))return response({workspaces:[workspace],goals:[],counts:[],works:[],capabilities:{}});
  if(path.startsWith('/rssd/v1/coordination/channels'))return response({destinations:[],channels:[]});
  if(path.startsWith('/rssd/v1/coordination/calendar'))return response({items:[],hasNext:false});
  if(path.endsWith('/registry'))return response({workspaces:[workspace]});
  return response([]);
};
const theme={mode:'light',background:'rgb(255, 255, 255)',sidebar:'#f6f6f6',text:'hsl(0, 0%, 13%)',accent:'hsl(258, 88%, 66%)',font:'"Inter", -apple-system, "Segoe UI", sans-serif'};
const post=(data:unknown,source:unknown=window)=>act(()=>{window.dispatchEvent(new MessageEvent('message',{data,origin:window.location.origin,source:source as Window}));});
beforeEach(()=>{mockFetch.mockReset();mockFetch.mockImplementation(async(path:string)=>center(path));sessionStorage.clear();document.body.className='';Object.defineProperty(crypto,'randomUUID',{value:randomUUID,configurable:true});});
afterEach(cleanup);

test('a theme keeps only known fields and values that cannot leave the declaration',()=>{
  expect(embedTheme(theme)).toEqual({mode:'light',variables:{
    '--panel':'rgb(255, 255, 255)','--reader':'rgb(255, 255, 255)','--resize-backing':'rgb(255, 255, 255)','--paper':'#f6f6f6',
    '--ink':'hsl(0, 0%, 13%)','--ink-2':'hsl(0, 0%, 13%)','--accent':'hsl(258, 88%, 66%)','--ui':'"Inter", -apple-system, "Segoe UI", sans-serif',
  }});
  // A value that would load something, end the declaration or open a rule is dropped; unknown fields and modes are ignored.
  expect(embedTheme({mode:'sepia',background:'url(https://example.org/x.png)',text:'red; color: blue',accent:'red}',font:'x{}',other:'#fff'})).toEqual({mode:undefined,variables:{}});
  expect(embedTheme(null)).toEqual({mode:undefined,variables:{}});
});

test('embedded in Obsidian, the page hides its own light/dark switch and takes the window theme',async()=>{
  const {container}=render(<RssdCenter embed="obsidian" initialMode="dark"/>);
  const root=container.querySelector('.rssd-desktop') as HTMLElement;
  expect(root.dataset.embed).toBe('obsidian');
  await screen.findByRole('navigation',{name:'中心功能'});
  expect(screen.queryByRole('button',{name:'浅色'})).toBeNull();
  expect(screen.queryByRole('button',{name:'深色'})).toBeNull();
  // A message from a frame the page shows is not the host's.
  post({type:EMBED_THEME_MESSAGE,theme},{});
  expect(root.style.getPropertyValue('--accent')).toBe('');
  post({type:EMBED_THEME_MESSAGE,theme});
  await waitFor(()=>expect(root.style.getPropertyValue('--accent')).toBe('hsl(258, 88%, 66%)'));
  expect(root.style.getPropertyValue('--paper')).toBe('#f6f6f6');
  expect(document.body.classList.contains('light')).toBe(true);
  expect(root.dataset.mode).toBe('light');
  // Light/dark followed the window without being remembered as this browser's choice.
  expect(document.cookie).not.toMatch(/mode=/);
});

test('the tab stays embedded after a reload without ?embed=, with the last theme it was sent',async()=>{
  const first=render(<RssdCenter embed="obsidian"/>);
  post({type:EMBED_THEME_MESSAGE,theme});
  await waitFor(()=>expect((first.container.querySelector('.rssd-desktop') as HTMLElement).style.getPropertyValue('--accent')).not.toBe(''));
  first.unmount();
  const {container}=render(<RssdCenter/>);
  const root=container.querySelector('.rssd-desktop') as HTMLElement;
  await waitFor(()=>expect(root.dataset.embed).toBe('obsidian'));
  expect(root.style.getPropertyValue('--accent')).toBe('hsl(258, 88%, 66%)');
});

test('outside an embedding window the page keeps its own switch and ignores theme messages',async()=>{
  const {container}=render(<RssdCenter embed="somewhere-else" initialMode="dark"/>);
  const root=container.querySelector('.rssd-desktop') as HTMLElement;
  expect(root.dataset.embed).toBeUndefined();
  await screen.findByRole('button',{name:'浅色'});
  post({type:EMBED_THEME_MESSAGE,theme});
  expect(root.style.getPropertyValue('--accent')).toBe('');
});

test('?nav=hidden leaves only the panel and the tab remembers it; ?nav=full brings the sidebar back',async()=>{
  const first=render(<RssdCenter nav="hidden" initialView="workspaces"/>);
  await screen.findByRole('heading',{name:'工作空间'});
  expect(screen.queryByRole('navigation',{name:'中心功能'})).toBeNull();
  expect((first.container.querySelector('.cp-shell') as HTMLElement).dataset.nav).toBe('hidden');
  first.unmount();
  const second=render(<RssdCenter initialView="workspaces"/>);
  await waitFor(()=>expect((second.container.querySelector('.cp-shell') as HTMLElement).dataset.nav).toBe('hidden'));
  second.unmount();
  render(<RssdCenter nav="full"/>);
  await screen.findByRole('navigation',{name:'中心功能'});
});

test('the sidebar folds to icons and remembers it in this browser',async()=>{
  localStorage.clear();
  const first=render(<RssdCenter/>);
  const shell=()=>document.querySelector('.cp-shell') as HTMLElement;
  await screen.findByRole('navigation',{name:'中心功能'});
  expect(shell().dataset.nav).toBeUndefined();
  act(()=>{screen.getByRole('button',{name:'收起侧边栏'}).click();});
  expect(shell().dataset.nav).toBe('ribbon');
  // Every tab keeps its name for a pointer and a screen reader.
  expect(screen.getByRole('button',{name:'工作空间'}).getAttribute('title')).toBe('工作空间');
  first.unmount();
  render(<RssdCenter/>);
  await waitFor(()=>expect(shell().dataset.nav).toBe('ribbon'));
  act(()=>{screen.getByRole('button',{name:'展开侧边栏'}).click();});
  expect(shell().dataset.nav).toBeUndefined();
  localStorage.clear();
});
