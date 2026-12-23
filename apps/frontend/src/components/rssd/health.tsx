'use client';
import {useEffect,useState} from 'react';
import Icon,{type IconName} from './view/components/Icon';
import {PlatformMark} from './view/center/preview/PreviewIcons';
import './center-admin.css';
import './cards-devices.css';
type Row=Record<string,any>;
const labels:Record<string,string>={queued:'等待处理',claimed:'正在生产',blocked:'需要处理',completed:'已交稿',cancelled:'已取消',dispatching:'正在发布',published:'已发布',legacy_published:'原系统已发布',superseded:'已被新版替代',healthy:'最近备份已校验',stale:'备份已超时',failed:'最近备份失败',running:'正在备份',not_configured:'尚未配置自动备份',unavailable:'无法读取备份状态',idle:'空闲',running_worker:'工作中',paused:'已暂停'};
// The connector list (rssd/connectors.cjs): every outside service the Center calls, one card each.
const connectorStates:Record<string,string>={healthy:'正常',partial:'部分失败',failed:'失败',stale:'已过期',waiting:'等待首次运行',disabled:'已配置，未开启',not_configured:'未配置',unavailable:'无法读取状态',running:'正在运行'};
const connectorModes:Record<string,string>={scheduled:'定时',on_demand:'按需',outbound:'发布队列',inbound:'对方回调',host:'主机定时'};
const configKinds:Record<string,string>={private_file:'私有文件',environment:'环境变量',database:'在界面上设置'};
const modeIcons:Record<string,IconName>={scheduled:'clock',on_demand:'play',outbound:'send',inbound:'inbox',host:'clock'};
const needsAttention=(row:Row)=>['failed','partial','stale','unavailable'].includes(row.state);
const when=(value?:string|null)=>value?new Date(value).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):'—';
function configSource(row:Row){
 const names=(row.config?.variables||[]).join('、'),kind=configKinds[row.config?.kind]||row.config?.kind||'';
 return '配置：'+kind+(names?'（'+names+'）':'')+(row.switch?'；开关：'+row.switch:'');
}
const full=(value:string)=>new Date(value).toLocaleString('zh-CN');
function Connectors({rows}:{rows:Row[]}){
 // The ones that need a look come first; the rest keep the Center's order.
 const sorted=[...rows.filter(needsAttention),...rows.filter(row=>!needsAttention(row))];
 return <section aria-label="外部连接"><h3 className="ca-subheading">外部连接</h3>
  <ul className="ca-cards cd-connectors" aria-label="连接器">
   {sorted.map(row=>{const attention=needsAttention(row);return <li className={'ca-item'+(attention?' cd-attention':'')} key={row.id}>
    <header className="ca-item-head"><PlatformMark id={row.service} name={row.service||row.name} size={34}/>
     <div><h3>{row.name}</h3><small>{row.service}{row.detail?' · '+row.detail:''}</small></div>
     <span className={'cp-state'+(attention?' ca-state-attention':'')}>{connectorStates[row.state]||row.state}</span></header>
    <div className="cd-lines">
     <span className="ca-meta"><Icon name={modeIcons[row.mode]||'circle'} size={13}/><span>{connectorModes[row.mode]||row.mode}{row.schedule?' · '+row.schedule:''}</span></span>
     <span className="ca-meta"><Icon name="check" size={13}/><span>上次成功 {when(row.lastSuccessAt)}</span></span>
     <span className="ca-meta"><Icon name="alert" size={13}/><span>上次失败 {when(row.lastFailureAt)}</span></span>
    </div>
    {row.lastError&&<p className="cd-reason">{row.lastError}</p>}
    <footer className="ca-item-foot cd-config"><Icon name="settings" size={13}/><span>{configSource(row)}</span></footer>
   </li>;})}
  </ul>
  <p className="ca-note">状态取自各连接器已有的记录，打开本页不会调用外部服务。这里只显示变量名，不显示变量的值、地址和密钥。</p>
 </section>;
}
function connectorSummary(rows:Row[]){
 const configured=rows.filter(row=>row.configured),attention=rows.filter(needsAttention);
 return `外部连接共 ${rows.length} 项，已配置 ${configured.length} 项，`+(attention.length?`${attention.length} 项需要检查：${attention.map(row=>row.name+'（'+row.service+'）').join('、')}。`:'没有需要检查的。');
}
const backupAttention=['stale','failed','unavailable'];
/** One cell of the figures row: the counts of 需求 or 发布 by state. */
function Counts({name,rows}:{name:string;rows:Row[]}){
 return <div><dt>{name}</dt>{rows.length?<dd><dl className="ca-figures" aria-label={name}>{rows.map(row=><div key={row.state}><dt>{labels[row.state]||row.state}</dt><dd className={row.state==='blocked'&&row.count>0?'ca-figure-alert':undefined}>{row.count}</dd></div>)}</dl></dd>:<dd className="cd-fact-empty">暂无记录</dd>}</div>;
}
export function CenterHealth({api}:{api:(path:string)=>Promise<any>}){
 const [value,setValue]=useState<Row|null>(null),[error,setError]=useState('');
 useEffect(()=>{let alive=true;const load=()=>api('/health').then(result=>{if(alive){setValue(result);setError('');}}).catch(e=>{if(alive)setError(e.message);});void load();const timer=setInterval(load,30000);return()=>{alive=false;clearInterval(timer);};},[api]);
 const workers:Row[]=value?.workers||[],online=workers.filter(worker=>worker.online).length;
 const connectors:Row[]|null=value&&Array.isArray(value.connectors)?value.connectors:null,attention=(connectors||[]).filter(needsAttention).length;
 return <section aria-label="运行状况">
  <div className="cp-section-heading"><div><h2>运行状况</h2>{value&&<><p>作品库共有 {value.works} 件作品。自动分发{value.dispatchEnabled?'已开启':'已暂停'}。</p>{connectors&&<p>{connectorSummary(connectors)}</p>}</>}</div></div>
  {error&&<p role="alert" className="cp-notice ca-error">{error}</p>}
  {!value?<p className="ca-note">正在读取…</p>:<>
   <dl className="ca-board-facts cd-facts" aria-label="需求与发布">
    <Counts name="需求" rows={value.demands||[]}/><Counts name="发布" rows={value.publications||[]}/>
    <div><dt>执行设备</dt><dd>{online}<span> / {workers.length} 在线</span></dd></div>
    {connectors&&<div><dt>外部连接</dt><dd>{connectors.filter(row=>row.configured).length}<span> / {connectors.length} 已配置</span></dd><small>{attention?<span className="cd-alert">{attention} 项需要检查</span>:'没有需要检查的'}</small></div>}
   </dl>
   <div className="cd-split">
    <div role="group" aria-label="执行设备"><h3 className="ca-subheading">执行设备</h3>
     {workers.length?<ul className="cd-workers">{workers.map(worker=><li className="cd-worker" data-online={worker.online?'true':'false'} key={worker.id}>
      <span className="cd-dot" aria-hidden="true"/><strong>{worker.name}</strong>
      <span className="cd-worker-state">{worker.online?'在线':'未连接'} · {labels[worker.state==='running'?'running_worker':worker.state]||worker.state}</span>
      <span className="ca-meta"><Icon name="clock" size={12}/>{worker.heartbeatAt?'最后连接 '+when(worker.heartbeatAt):'尚未连接过'}</span>
     </li>)}</ul>:<p className="ca-note">尚未连接设备</p>}
     <p className="ca-note">设备失联后保留原认领，由你恢复或释放。</p></div>
    <div role="group" aria-label="恢复备份"><h3 className="ca-subheading">恢复备份</h3>
     <article className={'ca-item'+(backupAttention.includes(value.backup.state)?' cd-attention':'')}>
      <header className="ca-item-head"><span className="cp-brand cd-mark" style={{width:34,height:34}} aria-hidden="true"><Icon name="folder" size={17}/></span>
       <div><h3>最近一次备份</h3></div>
       <span className={'cp-state'+(backupAttention.includes(value.backup.state)?' ca-state-attention':'')}>{labels[value.backup.state]||value.backup.state}</span></header>
      <div className="cd-lines"><span className="ca-meta"><Icon name="check" size={13}/><span>{value.backup.lastVerifiedAt?'最近成功校验：'+full(value.backup.lastVerifiedAt):'还没有校验成功的备份'}</span></span></div>
      <p>数据库与配置加密留档，文章版本和媒体增量归档。</p>
     </article></div>
   </div>
   {connectors&&<Connectors rows={connectors}/>}
   <p className="ca-note cd-checked"><span className="ca-meta"><Icon name="clock" size={13}/>检查时间：{full(value.checkedAt)}</span></p>
  </>}</section>;
}
