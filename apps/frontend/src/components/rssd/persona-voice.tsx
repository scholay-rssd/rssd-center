'use client';
// The owner's side of persona voices (rssd/MOUNTS.md): the persona board with the library, and in a section's
// rules how a new work gets the persona that writes it and whose name signs it.
import {useCallback,useEffect,useState} from 'react';
import Icon from './view/components/Icon';
import {WorkspaceIcon} from './view/center/preview/PreviewIcons';
import {PersonaMark,avatarDataUrl,usePersonaAvatars} from './persona-avatar';
import './cards-personas.css';
type Row=Record<string,any>;
type Api=(path:string,method?:string,data?:unknown)=>Promise<any>;
const message=(error:unknown)=>error instanceof Error?error.message:String(error);

/** How a section gets its persona. `persona` is the earlier byline-only setting, kept only where a section has it. */
export type VoiceMode='none'|'persona'|'fixed'|'choose'|'random'|'balanced';
export const VOICE_MODE_NAMES:Record<VoiceMode,string>={none:'不用人格，署站点名',persona:'只署名（旧设置）',fixed:'固定一位人格',choose:'写作方按题目从范围里挑选',random:'中心随机抽取',balanced:'中心轮换，优先用得最少的'};
export const voiceModeOf=(policy:Row):VoiceMode=>policy?.voice?.mode||(policy?.persona?'persona':'none');

/** The section policy with its voice set as the form describes it. Every other rule of the policy is kept. */
export function withVoice(policy:Row,form:{mode:VoiceMode;persona?:string;range?:'all'|string[];fallback?:string;byline?:'persona'|'site'}):Row{
  const {voice:_v,persona:_p,...rest}=policy;
  if(form.mode==='none')return rest;
  if(form.mode==='persona')return {...rest,...(policy.persona?{persona:policy.persona}:{})};
  const byline=form.byline||'persona';
  if(form.mode==='fixed')return {...rest,voice:{mode:'fixed',persona:form.persona||'',byline}};
  return {...rest,voice:{mode:form.mode,range:form.range||'all',...(form.fallback?{fallback:form.fallback}:{}),byline}};
}

/** What is wrong with a section's voice, or ''. Checked before the rules are saved. */
export function voiceProblem(policy:Row):string{
  const voice=policy?.voice;if(!voice)return '';
  if(voice.mode==='fixed')return voice.persona?'':'选一位固定的人格。';
  if(Array.isArray(voice.range)&&!voice.range.length)return '范围里至少选一位人格，或者改成全部人格。';
  return '';
}

/** The library, in the form the section editor and the library page read: one row per persona. */
export function usePersonaLibrary(api:Api){
  const [personas,setPersonas]=useState<Row[]|null>(null),[error,setError]=useState('');
  const load=useCallback(()=>api('/mounts/personas').then((result:Row)=>{setPersonas(result.personas||[]);setError('');}).catch(e=>{setPersonas([]);setError(message(e));}),[api]);
  useEffect(()=>{void load();},[load]);
  return {personas,error,reload:load};
}

const label=(p:Row)=>(p.founder?.name?p.founder.name+' · ':'')+p.id+(p.missing?'（库里没有）':p.active===false?'（已停用）':'');

/** One section's persona settings, inside the section's fieldset of the rules form. */
export function SectionVoice({section,personas,avatars,onChange}:{section:Row;personas:Row[];avatars?:Map<string,string>;onChange:(policy:Row)=>void}){
  const policy=section.policy,mode=voiceModeOf(policy),voice=policy.voice||{};
  const byline:'persona'|'site'=voice.byline||'persona',range:'all'|string[]=voice.range||'all';
  const set=(change:Partial<{mode:VoiceMode;persona:string;range:'all'|string[];fallback:string;byline:'persona'|'site'}>)=>onChange(withVoice(policy,{mode,persona:voice.persona,range,fallback:voice.fallback,byline,...change}));
  // Only personas in use are offered; one the section already names stays listed, retired or missing, so the
  // owner sees it and can remove it.
  const active=personas.filter(p=>p.active!==false),offered=new Set(active.map(p=>p.id));
  const named=[...new Set([voice.persona,voice.fallback,...(Array.isArray(range)?range:[])].filter((id:any)=>id&&!offered.has(id)))] as string[];
  const options=[...active,...named.map(id=>personas.find(p=>p.id===id)||{id,missing:true,active:false})];
  const modes=(Object.keys(VOICE_MODE_NAMES) as VoiceMode[]).filter(m=>m!=='persona'||mode==='persona');
  return <div className="ca-stack" role="group" aria-label={section.name+'的人格'}>
    <label>人格<select value={mode} onChange={e=>set({mode:e.target.value as VoiceMode})}>{modes.map(m=><option key={m} value={m}>{VOICE_MODE_NAMES[m]}</option>)}</select></label>
    {mode==='persona'&&<small>这个栏目用的是旧设置：署名 {policy.persona?.name}（{policy.persona?.id}），不影响写法。改成其他方式后旧设置会被替换。</small>}
    {mode==='fixed'&&<label>固定的人格<select value={voice.persona||''} onChange={e=>set({persona:e.target.value})}><option value="">请选择</option>{options.map(p=><option key={p.id} value={p.id}>{label(p)}</option>)}</select></label>}
    {['choose','random','balanced'].includes(mode)&&<>
      <fieldset><legend>范围</legend>
        <label className="ca-check"><input type="radio" name={'range-'+section.id} checked={range==='all'} onChange={()=>set({range:'all'})}/>人格库里全部在用的人格，新加入的自动包括</label>
        <label className="ca-check"><input type="radio" name={'range-'+section.id} checked={Array.isArray(range)} onChange={()=>set({range:Array.isArray(range)?range:[]})}/>只用下面勾选的</label>
        {Array.isArray(range)&&options.map(p=><label className="ca-check" key={p.id}><input type="checkbox" checked={range.includes(p.id)} onChange={e=>set({range:e.target.checked?[...range,p.id]:range.filter(id=>id!==p.id)})}/><PersonaMark id={p.id} name={p.founder?.name||p.id} size={18} avatars={avatars}/>{label(p)}</label>)}
      </fieldset>
      <label>兜底人格<select value={voice.fallback||''} onChange={e=>set({fallback:e.target.value})}><option value="">不设：选不出时不用人格</option>{options.map(p=><option key={p.id} value={p.id}>{label(p)}</option>)}</select></label>
      {mode==='choose'&&<small>写作方动笔前从范围里看到最多 5 位候选的简介，按题目选一位并写明理由；没选出时用兜底人格。</small>}
    </>}
    {!['none','persona'].includes(mode)&&<>
      <label>署名<select value={byline} onChange={e=>set({byline:e.target.value as 'persona'|'site'})}><option value="persona">署人格的名字（所属创始人格的英文名）</option><option value="site">署站点名，人格只影响写法</option></select></label>
      {!active.length&&<small className="ca-error">人格库里没有在用的人格。先在“人格”看板上传人格，否则这个栏目的新作品不会用上人格。</small>}
    </>}
  </div>;
}

/** Up to 30 personas and well under the default body limit per request. */
export function uploadBatches(personas:Row[],{count=30,bytes=80000}:{count?:number;bytes?:number}={}):Row[][]{
  const batches:Row[][]=[];let current:Row[]=[],size=0;
  for(const item of personas){
    const length=JSON.stringify(item).length;
    if(current.length&&(current.length>=count||size+length>bytes)){batches.push(current);current=[];size=0;}
    current.push(item);size+=length;
  }
  if(current.length)batches.push(current);
  return batches;
}

const readText=(file:Blob)=>new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(reader.error);reader.readAsText(file);});

/** One section that uses a persona. */
type Use={key:string;workspaceId:string;workspace:string;section:string};
/** The sections that name a persona, by the persona's ID, and those that take every persona in use. */
function usedBy(registry:Row[]){
  const map=new Map<string,Use[]>(),all:Use[]=[];
  for(const workspace of registry)for(const section of workspace.sections||[]){
    const voice=section.policy?.voice;if(!voice)continue;
    const where:Use={key:workspace.id+'/'+section.id,workspaceId:workspace.id,workspace:workspace.name,section:section.name};
    const ids=voice.mode==='fixed'?[voice.persona]:[...(Array.isArray(voice.range)?voice.range:[]),...(voice.fallback?[voice.fallback]:[])];
    for(const id of new Set(ids))map.set(id,[...(map.get(id)||[]),where]);
    if(voice.mode!=='fixed'&&(voice.range==null||voice.range==='all'))all.push(where);
  }
  return {named:map,all};
}

/** How many sections a card lists before the rest fold behind "+N". */
const SHOWN_SECTIONS=6;

/** Settings → persona library: what the Center keeps, uploading the file `rssd center personas-export` writes, retiring. */
export function PersonaLibrary({api,registry}:{api:Api;registry:Row[]}){
  const {personas,error:loadError,reload}=usePersonaLibrary(api);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  // The cards whose full list of sections is open.
  const [open,setOpen]=useState<Set<string>>(new Set());
  const toggle=(id:string)=>setOpen(current=>{const next=new Set(current);if(!next.delete(id))next.add(id);return next;});
  // How much each persona was used. The library is still shown when this cannot be read.
  const [usage,setUsage]=useState<{days:number;by:Map<string,Row>}|null>(null),[usageError,setUsageError]=useState('');
  const loadUsage=useCallback(()=>api('/mounts/personas/usage').then((result:Row)=>{setUsage({days:result.days,by:new Map((result.usage||[]).map((row:Row)=>[row.id,row]))});setUsageError('');}).catch(e=>setUsageError(message(e))),[api]);
  useEffect(()=>{void loadUsage();},[loadUsage]);
  const {avatars,reload:reloadAvatars}=usePersonaAvatars(api);
  // A picture is the owner's to supply; null takes it away.
  const picture=async(row:Row,file:File|null)=>{
    setBusy(true);setError('');setNotice('');
    try{
      await api('/mounts/personas/'+encodeURIComponent(row.id)+'/avatar','PUT',{dataUrl:file?await avatarDataUrl(file):null});
      setNotice((row.founder?.name||row.id)+(file?' 的头像已保存。':' 的头像已移除。'));await reloadAvatars();
    }catch(e){setError(message(e));}finally{setBusy(false);}
  };
  const {named,all}=usedBy(registry);
  const active=(personas||[]).filter(row=>row.active),total=(key:string)=>[...(usage?.by.values()||[])].reduce((n,row)=>n+(row[key]||0),0);
  const day=(value:string)=>new Date(value).toLocaleDateString('zh-CN',{month:'short',day:'numeric'});
  const upload=async(file:File)=>{
    setBusy(true);setError('');setNotice('');
    try{
      let parsed:Row;try{parsed=JSON.parse(await readText(file));}catch{throw Error('这个文件不是 JSON。请选择 rssd center personas-export 生成的文件。');}
      if(parsed?.schemaVersion!=='rssd.persona-upload.v1'||!Array.isArray(parsed.personas)||!parsed.personas.length)throw Error('这个文件不是人格库的上传文件。请用 rssd center personas-export 生成。');
      const results:Row[]=[];
      for(const batch of uploadBatches(parsed.personas))results.push(...(await api('/mounts/personas','POST',{personas:batch})).personas);
      const created=results.filter(r=>r.status==='created').length;
      setNotice('已上传 '+results.length+' 个人格版本：新增 '+created+' 个，'+(results.length-created)+' 个已存在未改动。');
      await reload();
    }catch(e){setError(message(e));await reload();}
    finally{setBusy(false);}
  };
  const retire=async(row:Row,retired:boolean)=>{
    setBusy(true);setError('');setNotice('');
    try{await api('/mounts/personas/'+encodeURIComponent(row.id)+'/retire','POST',{retired});setNotice(row.id+(retired?' 已停用，新作品不再选它；已写完的作品不受影响。':' 已恢复。'));await reload();}
    catch(e){setError(message(e));}finally{setBusy(false);}
  };
  return <section aria-label="人格库">
    <div className="cp-section-heading"><div><h2>人格库</h2><p>写作时可以套用的人格。栏目在“工作空间 → 栏目规则”里选择怎么用。人格的内容只存在中心，写作设备每篇只拿到认领时定下的那一位。</p></div>
      <label className="cp-primary ca-inline">{busy?'正在上传…':'上传人格文件'}<input aria-label="上传人格文件" type="file" accept="application/json,.json" hidden disabled={busy} onChange={e=>{const file=e.currentTarget.files?.[0];e.currentTarget.value='';if(file)void upload(file);}}/></label></div>
    {(error||loadError)&&<p role="alert" className="cp-notice ca-error">{error||loadError}</p>}
    {notice&&<p role="status" className="cp-notice">{notice}</p>}
    {usageError&&<p role="alert" className="cp-notice ca-error">使用统计读取失败：{usageError}</p>}
    {personas&&usage&&<dl className="ca-board-facts">
      <div><dt>在用人格</dt><dd>{active.length} <span>/ {personas.length}</span></dd><small>{personas.length-active.length} 位已停用</small></div>
      <div><dt>近 {usage.days} 天写作</dt><dd>{total('recent')}</dd><small>按认领时定下的人格计数</small></div>
      <div><dt>正在写</dt><dd>{total('writing')}</dd><small>已认领、尚未交稿的作品</small></div>
      <div><dt>从未用过</dt><dd>{active.filter(row=>!usage.by.has(row.id)).length}</dd><small>在用但还没写过作品的人格</small></div>
    </dl>}
    <div className="ca-cards pv-cards" aria-label="人格">
      {(personas||[]).map(row=>{
        // A section that names the persona and also takes every persona is listed once.
        const uses=[...(named.get(row.id)||[]),...(row.active?all:[])].filter((use,i,list)=>list.findIndex(other=>other.key===use.key)===i);
        const shown=open.has(row.id)?uses:uses.slice(0,SHOWN_SECTIONS),hidden=uses.length-shown.length;
        const used=usage?.by.get(row.id),name=row.founder?.name||row.id;
        return <article className={'ca-item pv-card'+(row.active?'':' pv-retired')} key={row.id} aria-label={row.id}>
          <header className="ca-item-head"><PersonaMark id={row.id} name={name} size={40} avatars={avatars}/>
            <div><h3 title="署名">{name}</h3><small>{row.id}</small></div>
            <span className="cp-state">{row.active?'在用':'已停用'}</span></header>
          {row.summary?.core&&<p className="pv-core" title={row.summary.core}>{row.summary.core}</p>}
          <div className="pv-uses"><span className="ca-meta"><Icon name="folder" size={13}/>使用的栏目{uses.length>0&&' '+uses.length}</span>
            {uses.length?<ul className="ca-chips" aria-label="使用的栏目">
              {shown.map(use=><li className="ca-chip" key={use.key} title={use.workspace+' / '+use.section}><WorkspaceIcon workspaceId={use.workspaceId} name={use.workspace} size={14}/><span>{use.workspace+' / '+use.section}</span></li>)}
              {(hidden>0||uses.length>SHOWN_SECTIONS)&&<li><button className="ca-chip pv-more" aria-expanded={open.has(row.id)} title={uses.slice(SHOWN_SECTIONS).map(use=>use.workspace+' / '+use.section).join('、')} onClick={()=>toggle(row.id)}>{hidden>0?'+'+hidden:'收起'}</button></li>}
            </ul>:<span className="cp-muted">—</span>}</div>
          {usage&&(used
            ?<><dl className="ca-figures" aria-label="使用情况">
                <div><dt>已写</dt><dd>{used.completed}<span>篇</span></dd></div>
                <div><dt>在写</dt><dd>{used.writing||0}<span>篇</span></dd></div>
                <div><dt>近 {usage.days} 天</dt><dd>{used.recent}<span>篇</span></dd></div>
              </dl>
              <span className="ca-meta"><Icon name="clock" size={13}/>最近 {day(used.lastUsedAt)}</span></>
            :<span className="ca-meta" aria-label="使用情况"><Icon name="circle" size={13}/>尚未使用</span>)}
          <footer className="ca-item-foot"><span className="ca-meta" title="当前版本"><Icon name="tag" size={13}/>{row.revision}{row.revisions?.length>1&&<> · 共 {row.revisions.length} 个版本</>}</span>
            <span className="ca-row-actions">
              <label className={'cp-text-button pv-picture'+(busy?' pv-disabled':'')}>{avatars.has(row.id)?'换头像':'加头像'}<input type="file" accept="image/png,image/jpeg,image/webp" aria-label={'选择 '+name+' 的头像'} disabled={busy} onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)void picture(row,file);}}/></label>
              {avatars.has(row.id)&&<button className="cp-text-button" disabled={busy} onClick={()=>void picture(row,null)}>移除头像</button>}
              <button className="cp-text-button" disabled={busy} onClick={()=>void retire(row,row.active)}>{row.active?'停用':'恢复'}</button></span></footer>
        </article>;
      })}
    </div>
    {personas&&!personas.length&&!loadError&&<div className="cp-empty"><h3>人格库是空的</h3><p>上传 personas-export 生成的文件后，人格会出现在这里。</p></div>}
    {!personas&&<div className="cp-empty"><h3>正在读取…</h3></div>}
    <p className="ca-note">上传文件用 <code>rssd center personas-export --library &lt;人格库目录&gt; --out &lt;文件&gt;</code> 生成。已存的版本不会被改写；人格有修改时要在人格库里升一个版本再上传。</p>
  </section>;
}
