'use client';
import {useEffect,useState} from 'react';
type Row=Record<string,any>;
const labels:Record<string,string>={queued:'等待处理',claimed:'正在生产',blocked:'需要处理',completed:'已交稿',cancelled:'已取消',dispatching:'正在发布',published:'已发布',legacy_published:'原系统已发布',superseded:'已被新版替代',healthy:'最近备份已校验',stale:'备份已超时',failed:'最近备份失败',running:'正在备份',not_configured:'尚未配置自动备份',unavailable:'无法读取备份状态',idle:'空闲',running_worker:'工作中',paused:'已暂停'};
// The connector list (rssd/connectors.cjs): every outside service the Center calls, one row each.
const connectorStates:Record<string,string>={healthy:'正常',partial:'部分失败',failed:'失败',stale:'已过期',waiting:'等待首次运行',disabled:'已配置，未开启',not_configured:'未配置',unavailable:'无法读取状态',running:'正在运行'};
const connectorModes:Record<string,string>={scheduled:'定时',on_demand:'按需',outbound:'发布队列',inbound:'对方回调',host:'主机定时'};
const configKinds:Record<string,string>={private_file:'私有文件',environment:'环境变量',database:'在界面上设置'};
const needsAttention=(row:Row)=>['failed','partial','stale','unavailable'].includes(row.state);
const when=(value?:string|null)=>value?new Date(value).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}):'—';
function configSource(row:Row){
 const names=(row.config?.variables||[]).join('、'),kind=configKinds[row.config?.kind]||row.config?.kind||'';
 return '配置：'+kind+(names?'（'+names+'）':'')+(row.switch?'；开关：'+row.switch:'');
}
function Connectors({rows}:{rows:Row[]}){
 return <section aria-label="外部连接"><h3 className="ca-subheading">外部连接</h3>
  <div className="cp-table-wrap"><table className="cp-demands-table ca-connectors"><thead><tr><th>连接器</th><th className="cp-fit">方式</th><th className="cp-fit">状态</th><th className="cp-fit">上次成功</th><th>上次失败</th></tr></thead><tbody>
   {rows.map(row=><tr key={row.id}>
    <td><strong>{row.name}</strong><small>{row.service}{row.detail?' · '+row.detail:''}</small><small>{configSource(row)}</small></td>
    <td>{connectorModes[row.mode]||row.mode}{row.schedule&&<small>{row.schedule}</small>}</td>
    <td><span className={'cp-state'+(needsAttention(row)?' ca-state-attention':'')}>{connectorStates[row.state]||row.state}</span></td>
    <td>{when(row.lastSuccessAt)}</td>
    <td>{when(row.lastFailureAt)}{row.lastError&&<small>{row.lastError}</small>}</td>
   </tr>)}
  </tbody></table></div>
  <p className="ca-note">状态取自各连接器已有的记录，打开本页不会调用外部服务。这里只显示变量名，不显示变量的值、地址和密钥。</p>
 </section>;
}
function connectorSummary(rows:Row[]){
 const configured=rows.filter(row=>row.configured),attention=rows.filter(needsAttention);
 return `外部连接共 ${rows.length} 项，已配置 ${configured.length} 项，`+(attention.length?`${attention.length} 项需要检查：${attention.map(row=>row.name+'（'+row.service+'）').join('、')}。`:'没有需要检查的。');
}
export function CenterHealth({api}:{api:(path:string)=>Promise<any>}){
 const [value,setValue]=useState<Row|null>(null),[error,setError]=useState('');
 useEffect(()=>{let alive=true;const load=()=>api('/health').then(result=>{if(alive){setValue(result);setError('');}}).catch(e=>{if(alive)setError(e.message);});void load();const timer=setInterval(load,30000);return()=>{alive=false;clearInterval(timer);};},[api]);
 return <section><div className="ca-form ca-wide"><h2>运行状况</h2>{error&&<p role="alert" className="cp-notice ca-error">{error}</p>}{!value?<p>正在读取…</p>:<>
  <p>作品库共有 {value.works} 件作品。自动分发{value.dispatchEnabled?'已开启':'已暂停'}。</p>
  {Array.isArray(value.connectors)&&<p>{connectorSummary(value.connectors)}</p>}
  <fieldset><legend>需求与发布</legend>{[['需求',value.demands],['发布',value.publications]].map(([name,rows])=><div key={name as string}><h3>{name as string}</h3>{(rows as Row[]).length?(rows as Row[]).map(row=><p key={row.state}>{labels[row.state]||row.state}：{row.count}</p>):<p>暂无记录</p>}</div>)}</fieldset>
  <fieldset><legend>执行设备</legend>{value.workers.length?value.workers.map((worker:Row)=><p key={worker.id}>{worker.name} · {worker.online?'在线':'未连接'} · {labels[worker.state==='running'?'running_worker':worker.state]||worker.state}{worker.heartbeatAt?' · 最后连接 '+new Date(worker.heartbeatAt).toLocaleString('zh-CN'):''}</p>):<p>尚未连接设备</p>}<p>设备失联后保留原认领，由你恢复或释放。</p></fieldset>
  <fieldset><legend>恢复备份</legend><p>{labels[value.backup.state]||value.backup.state}</p>{value.backup.lastVerifiedAt&&<p>最近成功校验：{new Date(value.backup.lastVerifiedAt).toLocaleString('zh-CN')}</p>}<p>数据库与配置加密留档，文章版本和媒体增量归档。</p></fieldset>
  <p>检查时间：{new Date(value.checkedAt).toLocaleString('zh-CN')}</p>
 </>}</div>{value&&Array.isArray(value.connectors)&&<Connectors rows={value.connectors}/>}</section>;
}
