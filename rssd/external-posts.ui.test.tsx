import React from 'react';
import {render,screen,cleanup,within,fireEvent,waitFor} from '@testing-library/react';
import {ExternalPosts,ExternalPostTags,currentTags,tagName} from '../apps/frontend/src/components/rssd/external-posts';
afterEach(cleanup);

// Made-up tags and records as GET /external-post-tags and GET /external-posts list them (records newest first).
const tags=[
 {id:'seed-wechat-1',text:'文章已发',group:'公众号',platform:'wechat-official-account',retiredAt:''},
 {id:'seed-wechat-3',text:'贴图已发',group:'公众号',platform:'wechat-official-account',retiredAt:''},
 {id:'t-1',text:'视频待剪',group:'小红书',platform:'xiaohongshu',retiredAt:''},
 {id:'t-2',text:'第二轮',group:'',platform:'',retiredAt:''},
 {id:'t-old',text:'旧说法',group:'公众号',platform:'',retiredAt:'2026-12-08T00:00:00.000Z'},
];
const base={workspaceId:'research',workId:'w-1',locale:'zh-CN',requestKey:'k',actor:'device:d-1',actorName:'小王-笔记本'};
const records=[
 {...base,id:'r-5',kind:'untagged',tagId:'seed-wechat-3',revision:3,actorName:'小李-台式机',createdAt:'2026-12-08T05:00:00.000Z'},
 {...base,id:'r-4',kind:'tagged',tagId:'t-1',revision:3,actorName:'小李-台式机',createdAt:'2026-12-08T04:00:00.000Z'},
 {...base,id:'r-3',kind:'tagged',tagId:'seed-wechat-3',revision:3,createdAt:'2026-12-08T03:00:00.000Z'},
 {...base,id:'r-2',kind:'tagged',tagId:'seed-wechat-1',revision:2,url:'https://mp.example.com/s/a',createdAt:'2026-12-07T03:00:00.000Z'},
 {...base,id:'r-1',kind:'copied',destination:'wechat-official-account',revision:2,actor:'user:owner',actorName:'',createdAt:'2026-12-06T03:00:00.000Z'},
];

test('the current tags are the ones whose newest record put them on',()=>{
 expect(currentTags(records).map(r=>r.tagId)).toEqual(['t-1','seed-wechat-1']);
 expect(tagName(tags[0])).toBe('公众号 · 文章已发');expect(tagName(tags[2])).toBe('小红书 · 视频待剪');expect(tagName(tags[3])).toBe('第二轮');expect(tagName(undefined)).toBe('已删除的标签');
});

test('an edition shows its tags, flags those put on an older version, and lists its whole history',async()=>{
 const calls:string[]=[];
 render(<ExternalPosts api={async path=>{calls.push(path);return path.startsWith('/external-post-tags')?tags:records;}} workId="w-1" locale="zh-CN" revision={3} />);
 expect(await screen.findByText('外发标签（视频待剪、文章已发）')).toBeTruthy();
 expect(calls).toEqual(['/external-posts?workId=w-1&locale=zh-CN&limit=200','/external-post-tags']);
 const items=screen.getAllByRole('listitem');
 expect(items[0].textContent).toContain('小红书 · 视频待剪');expect(items[1].textContent).toContain('公众号 · 文章已发（旧版）');
 const rows=screen.getAllByRole('row').slice(1);
 expect(rows).toHaveLength(5);
 expect(rows[0].textContent).toContain('去掉 公众号 · 贴图已发');
 expect(within(rows[3]).getByRole('link').getAttribute('href')).toBe('https://mp.example.com/s/a');
 expect(rows[4].textContent).toContain('复制了排版 · 公众号');expect(within(rows[4]).getByText('所有者')).toBeTruthy();
});

test('shows nothing for an edition with no records, and says so when they cannot be read',async()=>{
 const {container}=render(<ExternalPosts api={async()=>[]} workId="w-1" locale="en" />);
 await new Promise(resolve=>setTimeout(resolve,0));
 expect(container.innerHTML).toBe('');
 cleanup();
 render(<ExternalPosts api={async()=>{throw Error('Workspace access denied');}} workId="w-1" locale="zh-CN" />);
 expect((await screen.findByRole('alert')).textContent).toBe('外发记录读取失败：Workspace access denied');
});

test('the tag list groups tags, adds one with a new request key, and retires one',async()=>{
 const calls:any[]=[];
 const api=async(path:string,method='GET',body?:any)=>{calls.push([path,method,body]);return method==='GET'?tags:{};};
 render(<ExternalPostTags api={api} />);
 expect(await screen.findByText('未分组')).toBeTruthy();
 expect(screen.getAllByRole('heading',{level:4}).map(h=>h.textContent)).toEqual(['公众号','小红书','未分组']);
 expect(screen.getByText(/已停用：公众号 · 旧说法/)).toBeTruthy();
 fireEvent.change(screen.getByLabelText('标签文字'),{target:{value:'视频已剪'}});
 fireEvent.change(screen.getByLabelText('组'),{target:{value:'小红书'}});
 fireEvent.change(screen.getByLabelText('平台'),{target:{value:'xiaohongshu'}});
 fireEvent.click(screen.getByText('添加标签'));
 await waitFor(()=>expect(calls.some(c=>c[1]==='POST'&&c[0]==='/external-post-tags')).toBe(true));
 const post=calls.find(c=>c[1]==='POST');
 expect(post[2]).toEqual({text:'视频已剪',group:'小红书',platform:'xiaohongshu',requestKey:expect.any(String)});
 // Buttons stay off until the list has been read again after the add.
 await waitFor(()=>expect((screen.getAllByText('停用')[0] as HTMLButtonElement).disabled).toBe(false));
 fireEvent.click(screen.getAllByText('停用')[0]);
 await waitFor(()=>expect(calls.some(c=>c[0]==='/external-post-tags/seed-wechat-1/retire')).toBe(true));
});
