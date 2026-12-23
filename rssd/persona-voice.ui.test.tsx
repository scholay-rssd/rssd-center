import React from 'react';
import {render,screen,fireEvent,waitFor,cleanup,within} from '@testing-library/react';
import {WorkspacePolicy} from '../apps/frontend/src/components/rssd/configuration';
import {PersonaLibrary,uploadBatches,withVoice} from '../apps/frontend/src/components/rssd/persona-voice';
afterEach(cleanup);
// The rules form copies the workspace with structuredClone, which this jsdom lacks; the data here is plain JSON.
if(typeof structuredClone!=='function')(globalThis as any).structuredClone=(value:unknown)=>JSON.parse(JSON.stringify(value));

// Made-up personas as GET /mounts/personas lists them.
const persona=(n:number,active=true)=>({id:'P000'+n,revision:'p000'+n+'.v1',revisions:['p000'+n+'.v1'],founder:{id:'M0'+n,name:'Founder'+n},summary:{core:'Core '+n,communicationStyle:'Plain',strengths:['Checks']},active});
const library=[persona(1),persona(2),persona(3,false)];
const workspace=(policy:Record<string,unknown>={})=>({id:'research',name:'Research',revision:4,sections:[{id:'methods',name:'Methods',policy:{version:2,instructions:'Rules',brand:{},targets:[],...policy}}]});
function center(personas=library){
 const calls:any[]=[],pictures=new Map<string,string>(),avatarCalls:any[]=[];
 const api=async(path:string,method='GET',body?:any)=>{
  calls.push([path,method,body]);
  if(path==='/destinations')return [];
  if(path==='/mounts/personas'&&method==='GET')return {personas};
  if(path==='/mounts/personas/avatars')return {avatars:[...pictures].map(([id,dataUrl])=>({id,hash:'h',dataUrl}))};
  if(/^\/mounts\/personas\/[^/]+\/avatar$/.test(path)&&method==='PUT'){const id=path.split('/')[3];avatarCalls.push({id,body});if(body.dataUrl)pictures.set(id,body.dataUrl);else pictures.delete(id);return {id,avatar:body.dataUrl?'h':null};}
  if(path==='/mounts/personas/usage')return {days:30,usage:[{id:'P0001',completed:4,writing:1,recent:3,lastUsedAt:'2026-12-03T02:00:00.000Z'},{id:'P0003',completed:2,writing:0,recent:0,lastUsedAt:'2026-10-01T02:00:00.000Z'}]};
  if(path==='/mounts/personas'&&method==='POST')return {personas:body.personas.map((p:any)=>({id:p.snapshot.preset.id,revision:p.snapshot.preset.revision,status:p.snapshot.preset.id==='P0001'?'existing':'created'}))};
  if(path.endsWith('/retire'))return {id:path.split('/')[3],retired:body.retired};
  if(path==='/workspaces')return {};
  throw Error('unexpected '+path);
 };
 return {api,calls,saved:()=>calls.filter(([path,method])=>path==='/workspaces'&&method==='POST').map(([,,body])=>body),pictures,avatarCalls};
}
const saveRules=()=>fireEvent.click(screen.getByRole('button',{name:'保存栏目规则'}));
const voiceGroup=()=>within(screen.getByRole('group',{name:'Methods的人格'}));

test('a section can be given a fixed persona that signs, and saving sends exactly that voice',async()=>{
 const f=center();render(<WorkspacePolicy workspace={workspace()} api={f.api} onSaved={async()=>{}}/>);
 const group=voiceGroup();
 expect((group.getByLabelText('人格') as HTMLSelectElement).value).toBe('none');
 expect(group.queryByRole('option',{name:'只署名（旧设置）'})).toBeNull();
 fireEvent.change(group.getByLabelText('人格'),{target:{value:'fixed'}});
 await waitFor(()=>expect(group.getByRole('option',{name:'Founder2 · P0002'})).toBeTruthy());
 saveRules();
 await screen.findByText(/选一位固定的人格/);expect(f.saved()).toHaveLength(0);
 fireEvent.change(group.getByLabelText('固定的人格'),{target:{value:'P0002'}});
 saveRules();
 await screen.findByText(/栏目规则已保存/);
 const [body]=f.saved();
 expect(body.baseRevision).toBe(4);
 expect(body.workspace.sections[0].policy).toEqual({version:3,instructions:'Rules',brand:{},targets:[],voice:{mode:'fixed',persona:'P0002',byline:'persona'}});
});

test('a range, a fallback and the site byline; choosing none removes the voice',async()=>{
 const f=center();render(<WorkspacePolicy workspace={workspace({voice:{mode:'random',range:'all',byline:'persona'}})} api={f.api} onSaved={async()=>{}}/>);
 const group=voiceGroup();
 fireEvent.change(group.getByLabelText('人格'),{target:{value:'choose'}});
 fireEvent.click(group.getByLabelText('只用下面勾选的'));
 saveRules();await screen.findByText(/至少选一位人格/);
 await waitFor(()=>expect(group.getByLabelText(/Founder1 · P0001$/)).toBeTruthy());
 fireEvent.click(group.getByLabelText(/Founder1 · P0001$/));fireEvent.click(group.getByLabelText(/Founder2 · P0002$/));
 fireEvent.change(group.getByLabelText('兜底人格'),{target:{value:'P0002'}});
 fireEvent.change(group.getByLabelText('署名'),{target:{value:'site'}});
 saveRules();await screen.findByText(/栏目规则已保存/);
 expect(f.saved()[0].workspace.sections[0].policy.voice).toEqual({mode:'choose',range:['P0001','P0002'],fallback:'P0002',byline:'site'});
 fireEvent.change(group.getByLabelText('人格'),{target:{value:'none'}});
 saveRules();await waitFor(()=>expect(f.saved()).toHaveLength(2));
 expect('voice' in f.saved()[1].workspace.sections[0].policy).toBe(false);
});

test('a persona the section names but the library no longer offers stays visible, and an empty library is said plainly',async()=>{
 const f=center([persona(1)]);render(<WorkspacePolicy workspace={workspace({voice:{mode:'balanced',range:['P0001','P0009'],byline:'persona'}})} api={f.api} onSaved={async()=>{}}/>);
 const group=voiceGroup();
 await waitFor(()=>expect(group.getByLabelText(/P0009（库里没有）$/)).toBeTruthy());
 expect((group.getByLabelText(/P0009（库里没有）$/) as HTMLInputElement).checked).toBe(true);
 cleanup();
 const empty=center([]);render(<WorkspacePolicy workspace={workspace({voice:{mode:'fixed',persona:'P0001',byline:'site'}})} api={empty.api} onSaved={async()=>{}}/>);
 await screen.findByText(/人格库里没有在用的人格/);
});

test('the earlier byline-only setting is kept as it is until the owner picks another way',async()=>{
 const f=center();render(<WorkspacePolicy workspace={workspace({persona:{id:'M01',name:'Kiya'}})} api={f.api} onSaved={async()=>{}}/>);
 const group=voiceGroup();
 expect((group.getByLabelText('人格') as HTMLSelectElement).value).toBe('persona');
 expect((screen.getByLabelText('署名人格名字') as HTMLInputElement).value).toBe('Kiya');
 saveRules();await screen.findByText(/栏目规则已保存/);
 expect(f.saved()[0].workspace.sections[0].policy.persona).toEqual({id:'M01',name:'Kiya'});
 fireEvent.change(group.getByLabelText('人格'),{target:{value:'fixed'}});
 expect(screen.queryByLabelText('署名人格名字')).toBeNull();
 fireEvent.change(group.getByLabelText('固定的人格'),{target:{value:'P0001'}});
 saveRules();await waitFor(()=>expect(f.saved()).toHaveLength(2));
 const policy=f.saved()[1].workspace.sections[0].policy;
 expect('persona' in policy).toBe(false);expect(policy.voice).toEqual({mode:'fixed',persona:'P0001',byline:'persona'});
});

test('withVoice keeps every other rule and never leaves both settings',()=>{
 const base={version:1,instructions:'x',brand:{name:'b'},targets:[{destinationId:'d',locale:'en'}],persona:{id:'M01',name:'K'}};
 expect(withVoice(base,{mode:'none'})).toEqual({version:1,instructions:'x',brand:{name:'b'},targets:[{destinationId:'d',locale:'en'}]});
 expect(withVoice(base,{mode:'persona'})).toEqual(base);
 expect(withVoice(base,{mode:'random',range:'all',fallback:'',byline:'site'}).voice).toEqual({mode:'random',range:'all',byline:'site'});
 expect('persona' in withVoice(base,{mode:'fixed',persona:'P0001'})).toBe(false);
});

test('the library lists personas, uploads an export file in batches, and retires one',async()=>{
 const f=center();
 const registry=[{id:'research',name:'Research',sections:[{id:'methods',name:'Methods',policy:{voice:{mode:'fixed',persona:'P0002',byline:'persona'}}},{id:'notes',name:'Notes',policy:{voice:{mode:'choose',range:'all',byline:'site'}}}]}];
 render(<PersonaLibrary api={f.api} registry={registry}/>);
 // One card per persona, named by its ID; the founder's name is its title.
 const row=(id:string)=>within(screen.getByRole('article',{name:id}));
 // A chip is the workspace's mark, then the text.
 const sections=(id:string)=>row(id).queryAllByRole('listitem').map(item=>item.lastElementChild!.textContent);
 const figure=(id:string,name:string)=>row(id).getByText(name).parentElement!.textContent;
 await screen.findByText('P0002');
 expect(screen.getAllByRole('article').map(card=>card.getAttribute('aria-label'))).toEqual(['P0001','P0002','P0003']);
 expect(row('P0002').getByRole('heading',{name:'Founder2'})).toBeTruthy();
 expect(row('P0002').getByText('Core 2')).toBeTruthy();
 expect(row('P0002').getByText('p0002.v1')).toBeTruthy();
 expect(sections('P0002')).toEqual(['Research / Methods','Research / Notes']);
 expect(sections('P0001')).toEqual(['Research / Notes']);
 expect(row('P0003').getByText('已停用')).toBeTruthy();expect(row('P0003').getByText('—')).toBeTruthy();expect(sections('P0003')).toEqual([]);
 expect(row('P0001').getByText('在用')).toBeTruthy();
 // The board counts what each persona wrote; one that never wrote says so.
 expect(figure('P0001','已写')).toBe('已写4篇');expect(figure('P0001','在写')).toBe('在写1篇');expect(figure('P0001','近 30 天')).toBe('近 30 天3篇');
 expect(row('P0001').getByText(/最近 12月3日/)).toBeTruthy();
 expect(row('P0002').getByText('尚未使用')).toBeTruthy();
 const fact=(name:string)=>screen.getByText(name).parentElement!.textContent;
 expect(fact('在用人格')).toContain('2 / 3');expect(fact('近 30 天写作')).toContain('3');expect(fact('正在写')).toContain('1');expect(fact('从未用过')).toContain('1');
 const snapshot=(n:number)=>({preset:{id:'P00'+String(n).padStart(2,'0'),revision:'p00'+String(n).padStart(2,'0')+'.v1'},pad:'x'.repeat(1800)});
 const file=new File([JSON.stringify({schemaVersion:'rssd.persona-upload.v1',personas:Array.from({length:45},(_,i)=>({snapshot:snapshot(i+1),founderName:'F'}))})],'personas.json',{type:'application/json'});
 fireEvent.change(screen.getByLabelText('上传人格文件'),{target:{files:[file]}});
 await screen.findByText('已上传 45 个人格版本：新增 44 个，1 个已存在未改动。');
 const posts=f.calls.filter(([path,method])=>path==='/mounts/personas'&&method==='POST');
 expect(posts.map(([,,body])=>body.personas.length)).toEqual([30,15]);
 fireEvent.change(screen.getByLabelText('上传人格文件'),{target:{files:[new File(['{"personas":[]}'],'other.json')]}});
 await screen.findByText(/不是人格库的上传文件/);
 fireEvent.click(row('P0002').getByRole('button',{name:'停用'}));
 await screen.findByText(/P0002 已停用/);
 expect(f.calls.some(([path,method,body])=>path==='/mounts/personas/P0002/retire'&&method==='POST'&&body.retired===true)).toBe(true);
 fireEvent.click(row('P0003').getByRole('button',{name:'恢复'}));
 await waitFor(()=>expect(f.calls.some(([path,,body])=>path==='/mounts/personas/P0003/retire'&&body?.retired===false)).toBe(true));
});

test('a card shows six sections, folds the rest behind a count, and opens them on request',async()=>{
 const f=center([persona(1)]);
 const registry=[{id:'research',name:'Research',sections:Array.from({length:9},(_,i)=>({id:'s'+i,name:'Section'+i,policy:{voice:{mode:'random',range:'all',fallback:'P0001',byline:'persona'}}}))}];
 render(<PersonaLibrary api={f.api} registry={registry}/>);
 const card=within(await screen.findByRole('article',{name:'P0001'}));
 // A section that names the persona as its fallback and also takes every persona is listed once.
 const listed=()=>card.getAllByRole('listitem').map(item=>item.lastElementChild!.textContent);
 expect(listed()).toEqual([...Array.from({length:6},(_,i)=>'Research / Section'+i),'+3']);
 fireEvent.click(card.getByRole('button',{name:'+3'}));
 expect(listed()).toEqual([...Array.from({length:9},(_,i)=>'Research / Section'+i),'收起']);
 fireEvent.click(card.getByRole('button',{name:'收起'}));
 expect(listed()).toHaveLength(7);
});

test('upload batches stay under the count and the size of one request',()=>{
 const item=(n:number)=>({n,pad:'x'.repeat(n)});
 expect(uploadBatches(Array.from({length:61},()=>item(10))).map(b=>b.length)).toEqual([30,30,1]);
 expect(uploadBatches([item(50000),item(50000),item(10)]).map(b=>b.length)).toEqual([1,2]);
 expect(uploadBatches([])).toEqual([]);
});

test('a persona shows its picture where it has one, and the owner sets and removes it on its card',async()=>{
 const f=center();f.pictures.set('P0002','data:image/png;base64,AAAA');
 render(<PersonaLibrary api={f.api} registry={[]}/>);
 const card=(id:string)=>screen.getByRole('article',{name:id});
 await waitFor(()=>expect(card('P0002').querySelector('.ca-item-head img.pv-avatar')?.getAttribute('src')).toBe('data:image/png;base64,AAAA'));
 // No picture: the letter tile, and the card offers to add one.
 expect(card('P0001').querySelector('.ca-item-head img')).toBeNull();
 expect(card('P0001').querySelector('.ca-item-head .cp-brand-letter')?.textContent).toBe('F');
 expect(within(card('P0001')).queryByRole('button',{name:'移除头像'})).toBeNull();
 // jsdom draws nothing, so the file goes as it is.
 fireEvent.change(within(card('P0001')).getByLabelText('选择 Founder1 的头像'),{target:{files:[new File([new Uint8Array([1,2,3])],'a.png',{type:'image/png'})]}});
 await waitFor(()=>expect(f.avatarCalls).toEqual([{id:'P0001',body:{dataUrl:'data:image/png;base64,AQID'}}]));
 await waitFor(()=>expect(card('P0001').querySelector('img.pv-avatar')).toBeTruthy());
 expect(screen.getByText('Founder1 的头像已保存。')).toBeTruthy();
 // Not a picture: refused before anything is sent.
 fireEvent.change(within(card('P0003')).getByLabelText('选择 Founder3 的头像'),{target:{files:[new File(['x'],'a.svg',{type:'image/svg+xml'})]}});
 await screen.findByText('请选择 PNG、JPEG 或 WebP 图片。');expect(f.avatarCalls).toHaveLength(1);
 fireEvent.click(within(card('P0002')).getByRole('button',{name:'移除头像'}));
 await waitFor(()=>expect(f.avatarCalls[1]).toEqual({id:'P0002',body:{dataUrl:null}}));
 await waitFor(()=>expect(card('P0002').querySelector('img.pv-avatar')).toBeNull());
});
