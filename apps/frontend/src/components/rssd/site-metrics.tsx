'use client';
// 站点数据: daily GA4 and Clarity aggregates archived by the Center (rssd/site-metrics.cjs).
import {useEffect,useState} from 'react';
import './center-admin.css';
type Row=Record<string,any>;
type Api=(path:string)=>Promise<any>;
const PERIODS=[7,28,90];
const STATE:Record<string,string>={healthy:'正常',partial:'部分数据（行数达上限）',stale:'已超时',failed:'最近一次失败',waiting:'等待首次拉取',not_configured:'未配置',unavailable:'无法读取'};
const host=(origin:string)=>{try{return new URL(origin).host;}catch{return origin;}};
const count=(n:number)=>Math.round(n||0).toLocaleString('zh-CN');
const duration=(seconds:number)=>{const s=Math.round(seconds||0);return s<60?`${s} 秒`:`${Math.floor(s/60)} 分 ${s%60} 秒`;};
const time=(value?:string|null)=>value?new Date(value).toLocaleString('zh-CN'):'从未';
function change(current:number,previous:number){
 if(!previous)return current?'上期无数据':'';
 const pct=Math.round((current-previous)/previous*100);return `较上期 ${pct>0?'+':''}${pct}%`;
}
export function Sparkline({values,label}:{values:number[];label:string}){
 if(values.length<2)return null;
 const max=Math.max(...values,1),step=100/(values.length-1);
 const points=values.map((v,i)=>`${(i*step).toFixed(2)},${(26-v/max*24).toFixed(2)}`).join(' ');
 return <svg className="ca-spark" viewBox="0 0 100 28" preserveAspectRatio="none" role="img" aria-label={label}><polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke"/></svg>;
}
function Freshness({value}:{value:Row|undefined}){
 if(!value)return null;
 const line=(name:string,s:Row)=>`${name}：${STATE[s?.state]||s?.state||'未知'}${s?.lastSuccessAt?' · 最近成功 '+time(s.lastSuccessAt):''}${s?.error?' · '+s.error:''}`;
 const warn=['stale','failed'].includes(value.clarity?.state);
 return <div className="ca-metrics-fresh">
  <p className="ca-note">{line('Google Analytics',value.ga4)}</p>
  <p className="ca-note">{line('Clarity',value.clarity)}</p>
  {warn&&<p role="alert" className="cp-notice ca-error">Clarity 只保留最近 3 天的数据，停摆超过 3 天的那几天将无法补回。请检查采集进程和令牌。</p>}
 </div>;
}
export function SiteMetricsPanel({api}:{api:Api}){
 const [days,setDays]=useState(7),[siteId,setSiteId]=useState<string|null>(null),[tick,setTick]=useState(0);
 const [overview,setOverview]=useState<Row|null>(null),[site,setSite]=useState<Row|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{let alive=true;setBusy(true);setError('');
  api(`/metrics/overview?days=${days}`).then(v=>{if(alive)setOverview(v);}).catch(e=>{if(alive)setError(e.message);}).finally(()=>{if(alive)setBusy(false);});
  return()=>{alive=false;};},[api,days,tick]);
 useEffect(()=>{if(!siteId){setSite(null);return;}let alive=true;setBusy(true);setError('');
  api(`/metrics/sites/${encodeURIComponent(siteId)}?days=${days}`).then(v=>{if(alive)setSite(v);}).catch(e=>{if(alive)setError(e.message);}).finally(()=>{if(alive)setBusy(false);});
  return()=>{alive=false;};},[api,siteId,days,tick]);
 const toolbar=<div className="ca-toolbar">
  <h2 className="ca-grow">{siteId&&site?<><button className="ca-link" onClick={()=>setSiteId(null)}>站点数据</button> / {host(site.origin)}</>:'站点数据'}</h2>
  <div className="cp-state-filters" aria-label="统计周期">{PERIODS.map(n=><button key={n} aria-pressed={days===n} onClick={()=>setDays(n)}>近 {n} 天</button>)}</div>
  <button onClick={()=>setTick(n=>n+1)} disabled={busy}>{busy?'正在读取…':'刷新'}</button>
 </div>;
 if(overview&&!overview.configured)return <section className="ca-panel">{toolbar}<div className="ca-card"><p>站点数据尚未配置。</p><p className="ca-note">在服务器上放好统计配置（GA4 服务账号、Clarity 令牌、站点列表）并打开采集进程后，这里会显示各站的访问汇总。</p></div></section>;
 return <section className="ca-panel ca-metrics">
  {toolbar}
  {error&&<p role="alert" className="cp-notice ca-error">{error}</p>}
  <Freshness value={overview?.freshness}/>
  {overview?.range&&<p className="ca-note">统计范围：{overview.range.start} 至 {overview.range.end}（{overview.freshness?.timezone||'站点时区'}），每日一次归档，最近两天的数字还可能小幅变化。</p>}
  {!siteId&&overview?.sites&&<>
   <div className="ca-metrics-grid">{overview.sites.map((s:Row)=><button key={s.siteId} className="ca-metrics-card" onClick={()=>setSiteId(s.siteId)} aria-label={`查看 ${host(s.origin)} 的详情`}>
    <span>{host(s.origin)}</span>
    <strong>{count(s.current.views)}</strong>
    <small>浏览量 · {change(s.current.views,s.previous.views)}</small>
    <small>日均用户 {count(s.current.usersPerDay)} · 人均互动 {duration(s.current.engagementPerUser)}</small>
    <Sparkline values={s.trend.map((d:Row)=>d.views)} label={`${host(s.origin)} 每日浏览量`}/>
   </button>)}</div>
   {overview.unknownViews>0&&<p className="ca-note">另有 {count(overview.unknownViews)} 次浏览来自未登记的域名（旧域名、预览或垃圾流量）。</p>}
  </>}
  {siteId&&site&&<>
   <p className="ca-note"><a href={site.origin} target="_blank" rel="noreferrer">{site.origin}</a></p>
   <h3>热门页面</h3>
   {site.pages.length?<div className="cp-table-wrap"><table className="cp-demands-table"><thead><tr><th>页面</th><th className="cp-fit">浏览量</th><th className="cp-fit">用户（按日累计）</th><th className="cp-fit">人均互动</th><th className="cp-fit">滚动深度</th></tr></thead><tbody>
    {site.pages.map((page:Row)=><tr key={page.path}><td>{page.work?.title?<strong>{page.work.title}</strong>:null}<a href={page.url} target="_blank" rel="noreferrer">{page.path}</a></td>
     <td>{count(page.views)}</td><td>{count(page.users)}</td><td>{duration(page.engagementPerUser)}</td><td>{page.scrollDepth===null?'—':page.scrollDepth+'%'}</td></tr>)}
   </tbody></table></div>:<p className="cp-empty">这个周期还没有页面数据。</p>}
   <h3>流量来源</h3>
   {site.channels.length?<div className="cp-table-wrap"><table className="cp-demands-table"><thead><tr><th>渠道</th><th className="cp-fit">会话</th><th className="cp-fit">用户（按日累计）</th><th className="cp-fit">浏览量</th></tr></thead><tbody>
    {site.channels.map((c:Row)=><tr key={c.channel}><td>{c.channel}</td><td>{count(c.sessions)}</td><td>{count(c.users)}</td><td>{count(c.views)}</td></tr>)}
   </tbody></table></div>:<p className="cp-empty">这个周期还没有渠道数据。</p>}
  </>}
 </section>;
}
