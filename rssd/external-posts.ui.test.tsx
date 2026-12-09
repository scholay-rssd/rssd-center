import React from 'react';
import {render,screen,cleanup,within,fireEvent,waitFor} from '@testing-library/react';
import {ExternalPosts,ExternalPostTags,currentTags,tagName,tagIconId} from '../apps/frontend/src/components/rssd/external-posts';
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
 expect(tagName(tags[0])).toBe('公众号 · 文章已发');expect(tagName(tags[2])).toBe('小红书 · 视频待剪');expect(tagName(tags[3])).toBe('第二轮');expect(tagName(undefined)).toBe('已删除的标记');
});

test('an edition shows its tags, flags those put on an older version, and lists its whole history',async()=>{
 const calls:string[]=[];
 render(<ExternalPosts api={async path=>{calls.push(path);return path.startsWith('/external-post-tags')?tags:records;}} workId="w-1" locale="zh-CN" revision={3} />);
 expect(await screen.findByText('外发标记（视频待剪、文章已发）')).toBeTruthy();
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

test('the tag list groups tags as chips, adds one with an icon and a colour, and retires the chosen one',async()=>{
 const calls:any[]=[];
 const api=async(path:string,method='GET',body?:any)=>{calls.push([path,method,body]);return method==='GET'?tags:{};};
 render(<ExternalPostTags api={api} />);
 expect(await screen.findByText('未分组')).toBeTruthy();
 expect(screen.getByText('外发标记清单 · 在用 4 个')).toBeTruthy();
 expect(screen.getAllByRole('heading',{level:4}).map(h=>h.textContent)).toEqual(['公众号','小红书','未分组','已停用']);
 expect(screen.getByText('公众号 · 旧说法').className).toContain('is-retired');
 // A tag with no icon of its own is drawn with its platform's mark; one with neither gets the plain tag.
 expect(tagIconId(tags[0])).toBe('brand-wechat');expect(tagIconId(tags[3])).toBe('tag');expect(tagIconId({platform:'douyin',icon:'rocket'})).toBe('rocket');
 fireEvent.click(screen.getByText('新建标记'));
 const form=within(screen.getByRole('form',{name:'新建标记'}));
 fireEvent.change(form.getByLabelText('标记文字'),{target:{value:'视频已剪'}});
 fireEvent.change(form.getByLabelText('组'),{target:{value:'小红书'}});
 fireEvent.change(form.getByLabelText('平台'),{target:{value:'xiaohongshu'}});
 expect(form.getByText('跟随平台').getAttribute('aria-pressed')).toBe('true');
 fireEvent.click(form.getByRole('button',{name:'剪辑'}));fireEvent.click(form.getByRole('button',{name:'绿'}));
 expect(form.getByRole('button',{name:'剪辑'}).getAttribute('aria-pressed')).toBe('true');
 fireEvent.click(form.getByText('添加标记'));
 await waitFor(()=>expect(calls.some(c=>c[1]==='POST'&&c[0]==='/external-post-tags')).toBe(true));
 expect(calls.find(c=>c[1]==='POST')[2]).toEqual({text:'视频已剪',group:'小红书',platform:'xiaohongshu',icon:'scissors',color:'green',requestKey:expect.any(String)});
 // The form keeps the group and platform for the next tag of the same kind.
 await waitFor(()=>expect((form.getByLabelText('标记文字') as HTMLInputElement).value).toBe(''));
 expect((form.getByLabelText('组') as HTMLInputElement).value).toBe('小红书');
 fireEvent.click(screen.getByRole('button',{name:'文章已发'}));
 const editor=within(screen.getByRole('region',{name:'修改标记 文章已发'}));
 expect(screen.queryByRole('form',{name:'新建标记'})).toBeNull();
 fireEvent.click(editor.getByText('停用'));
 await waitFor(()=>expect(calls.some(c=>c[0]==='/external-post-tags/seed-wechat-1/retire')).toBe(true));
});

test('choosing an icon or a colour for a tag saves it at once; the default icon clears it',async()=>{
 const calls:any[]=[];
 const styled=[{...tags[2],icon:'rocket',color:'red'},tags[3]];
 render(<ExternalPostTags api={async(path:string,method='GET',body?:any)=>{calls.push([path,method,body]);return method==='GET'?styled:{};}} />);
 const chip=await screen.findByRole('button',{name:'视频待剪'});
 expect((chip.firstElementChild as HTMLElement).style.getPropertyValue('--ca-tag')).toBe('#e5484d');
 fireEvent.click(chip);
 const editor=within(screen.getByRole('region',{name:'修改标记 视频待剪'}));
 expect(editor.getByRole('button',{name:'上线'}).getAttribute('aria-pressed')).toBe('true');
 expect(editor.getByRole('button',{name:'红'}).getAttribute('aria-pressed')).toBe('true');
 const posts=()=>calls.filter(c=>c[1]==='POST');
 const settled=()=>waitFor(()=>expect((editor.getByRole('button',{name:'蓝'}) as HTMLButtonElement).disabled).toBe(false));
 fireEvent.click(editor.getByRole('button',{name:'抖音'}));
 await waitFor(()=>expect(posts()).toHaveLength(1));await settled();
 fireEvent.click(editor.getByRole('button',{name:'蓝'}));
 await waitFor(()=>expect(posts()).toHaveLength(2));await settled();
 fireEvent.click(editor.getByRole('button',{name:'不上色'}));
 await waitFor(()=>expect(posts()).toHaveLength(3));await settled();
 fireEvent.click(editor.getByText('跟随平台'));
 await waitFor(()=>expect(posts()).toHaveLength(4));
 expect(posts().map(c=>[c[0],c[2]])).toEqual([['/external-post-tags/t-1/style',{icon:'brand-douyin'}],['/external-post-tags/t-1/style',{color:'blue'}],['/external-post-tags/t-1/style',{color:''}],['/external-post-tags/t-1/style',{icon:''}]]);
});
