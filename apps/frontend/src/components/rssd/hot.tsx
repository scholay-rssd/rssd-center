'use client';
// The hot list board: the trending boards of other sites as the Center last
// read them from its NewsNow service. It reads what the Center has stored;
// nothing here asks NewsNow or the sites for anything.
import { useEffect, useState } from 'react';
import { Loading } from './view/center/preview/parts';
import { PlatformMark } from './view/center/preview/PreviewIcons';
import './center-admin.css';

type Row = Record<string, any>;
const ALL = 'all', TOP = 10;
const states: Record<string, string> = { ready: '已更新', stale: '等待更新', failed: '读取失败', waiting: '尚未读取' };
const when = (value?: string | null) => value ? new Date(value).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
// The Center stores why a read failed in its own words; the board says it in Chinese.
const reasons: Array<[RegExp, (m: RegExpMatchArray) => string]> = [
  [/^NewsNow answered HTTP (\d+)$/, m => `NewsNow 返回了 HTTP ${m[1]}`],
  [/^NewsNow could not be reached$/, () => '连接不上 NewsNow'],
  [/^NewsNow did not answer in time$/, () => 'NewsNow 响应超时'],
  [/^NewsNow returned an empty list$/, () => 'NewsNow 返回了空榜单'],
  [/^NewsNow returned too much$/, () => 'NewsNow 返回的内容过大'],
  [/^NewsNow returned an unreadable list$/, () => 'NewsNow 返回的内容读不出榜单'],
];
const reason = (error: string) => { for (const [pattern, say] of reasons) { const m = error.match(pattern); if (m) return say(m); } return error; };

export function CenterHot({ api }: { api: (path: string, method?: string, data?: unknown) => Promise<any> }) {
  const [feed, setFeed] = useState<Row | null>(null), [source, setSource] = useState(ALL), [search, setSearch] = useState(''), [onlyFresh, setOnlyFresh] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({}), [error, setError] = useState(''), [tick, setTick] = useState(0), [busy, setBusy] = useState(true);
  useEffect(() => {
    let live = true; setError(''); setBusy(true);
    api('/hot').then(value => { if (live) setFeed(value); }).catch(e => { if (live) setError(e.message); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [api, tick]);
  const sources: Row[] = feed?.sources || [];
  const lists = new Map<string, Row[]>((feed?.lists || []).map((list: Row) => [list.sourceId, list.items]));
  const term = search.trim().toLocaleLowerCase(), narrowed = Boolean(term) || onlyFresh;
  const match = (item: Row) => (!term || item.title.toLocaleLowerCase().includes(term)) && (!onlyFresh || item.fresh);
  const cards = sources.filter(s => source === ALL || s.id === source).map((s): Row => ({ ...s, all: lists.get(s.id) || [], rows: (lists.get(s.id) || []).filter(match) }))
    .filter(card => !narrowed || card.rows.length);
  const latest = sources.map(s => s.lastSuccessAt).filter(Boolean).sort().pop();
  const troubled = sources.filter(s => s.state === 'failed' || s.state === 'stale').length;
  const fresh = [...lists.values()].reduce((n, items) => n + items.filter(item => item.fresh).length, 0);
  return <section aria-label="全网热榜">
    <div className="cp-section-heading"><div><h2>全网热榜</h2><p>各平台热榜在中心的存档。这里只读取中心已经存下的榜单，不会去访问各平台。</p></div>
      <button disabled={busy} onClick={() => setTick(n => n + 1)}>{busy ? '正在读取…' : '刷新'}</button></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {!feed && !error && <Loading label="正在读取热榜…" rows={6} />}
    {feed && !feed.configured && <div className="cp-empty"><h3>热榜采集还没有开启</h3><p>在中心服务器上启动 NewsNow 并配置采集进程后，榜单会出现在这里。步骤见 rssd/HOT.md。</p></div>}
    {feed?.configured && <>
      <dl className="ca-board-facts">
        <div><dt>有内容的榜单</dt><dd>{lists.size} <span>/ {sources.length}</span></dd><small>每 {feed.intervalMinutes} 分钟读取一次{troubled ? `，${troubled} 个需要检查` : ''}</small></div>
        <div><dt>最近读取</dt><dd>{when(latest)}</dd><small>离开榜单的标题保留 {feed.keepDays} 天</small></div>
        <div><dt>新上榜</dt><dd>{fresh}</dd><small>最近两次读取之间进榜的标题</small></div>
      </dl>
      <div className="cp-filter-row">
        <div className="cp-state-filters" aria-label="按榜单筛选">
          <button aria-pressed={source === ALL} onClick={() => setSource(ALL)}>全部榜单</button>
          {sources.map(s => <button key={s.id} aria-pressed={source === s.id} onClick={() => setSource(source === s.id ? ALL : s.id)}>{s.name}</button>)}
        </div>
        <div className="ca-hot-tools">
          <div className="cp-state-filters"><button aria-pressed={onlyFresh} onClick={() => setOnlyFresh(value => !value)}>只看新上榜</button></div>
          <label className="cp-search"><input aria-label="查找标题" type="search" placeholder="查找标题…" value={search} onChange={e => setSearch(e.target.value)} /></label>
        </div>
      </div>
      <div className="ca-hot-grid">
        {cards.map(card => {
          const expanded = narrowed || open[card.id], rows = expanded ? card.rows : card.rows.slice(0, TOP);
          return <article key={card.id} className="ca-hot-card" aria-label={card.name}>
            <header><PlatformMark id={card.id} name={card.name} size={22} /><h3>{card.name}</h3><span className={'cp-state' + (card.state === 'ready' ? ' cp-claimed' : card.state === 'failed' ? ' cp-blocked' : '')}>{states[card.state] || card.state}</span>
              <time title="中心最近一次读到这个榜单的时间">{when(card.lastSuccessAt)}</time></header>
            {card.error && <p className="ca-note ca-error">{reason(card.error)}{card.all.length ? '，下面是上一次读到的榜单。' : ''}</p>}
            {!card.all.length && !card.error && <p className="ca-note">{card.state === 'waiting' ? '等待第一次读取。' : '这个榜单还没有内容。'}</p>}
            {rows.length > 0 && <ol>{rows.map((item: Row) => <li key={item.id}>
              <span className="ca-hot-rank" data-top={item.rank <= 3 || undefined}>{item.rank}</span>
              {item.url ? <a href={item.url} target="_blank" rel="noreferrer" title={item.title}>{item.title}</a> : <span title={item.title}>{item.title}</span>}
              {item.fresh && <em title={'首次上榜：' + when(item.firstSeenAt)}>新</em>}
              {item.info && <small>{item.info}</small>}
            </li>)}</ol>}
            {!narrowed && card.rows.length > TOP && <button className="cp-text-button" aria-expanded={Boolean(open[card.id])} onClick={() => setOpen(value => ({ ...value, [card.id]: !value[card.id] }))}>
              {open[card.id] ? '收起' : `展开全部 ${card.rows.length} 条`}</button>}
          </article>;
        })}
      </div>
      {!cards.length && <div className="cp-empty"><h3>没有匹配的标题</h3><p>试试其他榜单或搜索词。</p></div>}
    </>}
  </section>;
}
