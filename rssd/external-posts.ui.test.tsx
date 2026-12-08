import React from 'react';
import {render,screen,cleanup,within} from '@testing-library/react';
import {ExternalPosts} from '../apps/frontend/src/components/rssd/external-posts';
afterEach(cleanup);

// Made-up records as GET /external-posts lists them, newest first.
const base={workspaceId:'research',workId:'w-1',locale:'zh-CN',destination:'wechat-official-account',requestKey:'k',actor:'device:d-1',actorName:'小王-笔记本'};
const records=[
 {...base,id:'r-4',kind:'withdrawn',revision:3,withdraws:'r-3',actorName:'小李-台式机',actor:'device:d-2',createdAt:'2026-12-07T04:00:00.000Z'},
 {...base,id:'r-3',kind:'marked',revision:3,url:'https://mp.example.com/s/b',actorName:'小李-台式机',actor:'device:d-2',createdAt:'2026-12-07T03:00:00.000Z'},
 {...base,id:'r-2',kind:'marked',revision:2,url:'https://mp.example.com/s/a',account:'研究方法',createdAt:'2026-12-06T03:00:00.000Z'},
 {...base,id:'r-1',kind:'exported',revision:2,destination:'xiaohongshu',actor:'user:owner',actorName:'',createdAt:'2026-12-05T03:00:00.000Z'},
];

test('lists where the edition went, strikes withdrawn marks and flags posts of an older version',async()=>{
 const calls:string[]=[];
 render(<ExternalPosts api={async path=>{calls.push(path);return records;}} workId="w-1" locale="zh-CN" revision={3} />);
 expect(await screen.findByText('外发记录（已发布 公众号）')).toBeTruthy();
 expect(calls).toEqual(['/external-posts?workId=w-1&locale=zh-CN&limit=200']);
 const rows=screen.getAllByRole('row').slice(1);
 expect(rows).toHaveLength(4);
 expect(within(rows[1]).getByText('已发布').tagName).toBe('S');
 expect(within(rows[2]).getByText('v2（旧版）')).toBeTruthy();
 expect(within(rows[2]).getByText('公众号 · 研究方法')).toBeTruthy();
 expect(within(rows[2]).getByRole('link').getAttribute('href')).toBe('https://mp.example.com/s/a');
 expect(within(rows[3]).getByText('所有者')).toBeTruthy();
 expect(within(rows[3]).getByText('导出了卡片')).toBeTruthy();
});

test('shows nothing for an edition that went nowhere, and says so when the records cannot be read',async()=>{
 const {container}=render(<ExternalPosts api={async()=>[]} workId="w-1" locale="en" />);
 await new Promise(resolve=>setTimeout(resolve,0));
 expect(container.innerHTML).toBe('');
 cleanup();
 render(<ExternalPosts api={async()=>{throw Error('Workspace access denied');}} workId="w-1" locale="zh-CN" />);
 expect((await screen.findByRole('alert')).textContent).toBe('外发记录读取失败：Workspace access denied');
});
