'use client';
// The labels board: the hot terms the Center has collected from each platform,
// with the state of the collection and this month's budget. It reads the
// cached feed only; nothing here starts a collection.
import { useEffect, useMemo, useRef, useState } from 'react';
import './center-admin.css';
import './cards-labels.css';
import { usePaged } from './view/center/preview/parts';
import { PlatformMark } from './view/center/preview/PreviewIcons';
import Icon from './view/components/Icon';

type Row = Record<string, any>;
const ALL = 'all', TOP = 10;
const states: Record<string, string> = { ready: '已更新', stale: '等待更新', collecting: '采集中', error: '需要检查', budget_exhausted: '预算用尽', pending: '尚未采集' };
const when = (value?: string | null) => value ? new Date(value).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const usd = (micros: number) => '$' + (micros / 1e6).toFixed(2);

export function CenterLabels({ api }: { api: (path: string, method?: string, data?: unknown) => Promise<any> }) {
  const [feed, setFeed] = useState<Row | null>(null), [platform, setPlatform] = useState(ALL), [search, setSearch] = useState('');
  const [error, setError] = useState(''), [tick, setTick] = useState(0), [busy, setBusy] = useState(true), [notice, setNotice] = useState('');
  useEffect(() => {
    let live = true; setError(''); setBusy(true);
    api('/labels').then(value => { if (live) setFeed(value); }).catch(e => { if (live) setError(e.message); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [api, tick]);
  // How often a term was on its platform's board in the snapshots the Center still holds.
  const seen = useMemo(() => {
    const counts = new Map<string, number>(), totals = new Map<string, number>();
    for (const snapshot of feed?.history || []) {
      totals.set(snapshot.platformId, (totals.get(snapshot.platformId) || 0) + 1);
      for (const row of snapshot.rows) counts.set(snapshot.platformId + ':' + row.id, (counts.get(snapshot.platformId + ':' + row.id) || 0) + 1);
    }
    return { counts, totals };
  }, [feed]);
  const term = search.trim().toLocaleLowerCase();
  const rows: Row[] = (feed?.latest || []).filter((s: Row) => platform === ALL || s.platformId === platform)
    .flatMap((s: Row) => s.rows.map((row: Row) => ({ ...row, platformId: s.platformId })))
    .filter((row: Row) => !term || row.term.toLocaleLowerCase().includes(term));
  // Where the terms begin: choosing a platform in the table below them brings the terms back into view.
  const list = useRef<HTMLDivElement>(null);
  // All platforms: one card each with its first terms. One platform: its whole list, a page at a time.
  const single = platform !== ALL ? (feed?.platforms || []).find((p: Row) => p.id === platform) : null;
  const paged = usePaged(single ? rows : [], platform + '\n' + term);
  const cards: Row[] = single ? [] : (feed?.platforms || []).map((p: Row): Row => ({ ...p, snapshot: (feed?.latest || []).find((s: Row) => s.platformId === p.id) }))
    .map((card: Row): Row => ({ ...card, rows: rows.filter(row => row.platformId === card.id) })).filter((card: Row) => term ? card.rows.length : true);
  const kinds = new Set(rows.map(row => row.kind));
  const stateClass = (status: string) => 'cp-state' + (status === 'ready' ? ' cp-claimed' : status === 'error' || status === 'budget_exhausted' ? ' cp-blocked' : '');
  const item = (row: Row, full: boolean) => <li key={row.platformId + ':' + row.id}>
    <span className="ca-hot-rank" data-top={(row.rank != null && row.rank <= 3) || undefined}>{row.rank ?? '—'}</span>
    {row.url ? <a href={row.url} target="_blank" rel="noreferrer" title={row.term}>{row.term}</a> : <span title={row.term}>{row.term}</span>}
    {full && kinds.size > 1 && <small>{row.kind}</small>}
    {row.metric && <small className="cl-heat" title={row.metric.label}>{row.metric.value}{row.metric.unit || ''}</small>}
    {full && <small className="cl-seen" title="这个热词在中心保留的最近几次快照里出现的次数">在榜 {seen.counts.get(row.platformId + ':' + row.id) || 1} / {seen.totals.get(row.platformId) || 1}</small>}
    <button className="cp-text-button cl-copy" aria-label={'复制 ' + row.term} title="复制" onClick={() => copy(row.term)}><Icon name="copy" size={13} /></button>
  </li>;
  const copy = (text: string) => { navigator.clipboard.writeText(text).then(() => setNotice('已复制：' + text)).catch(() => setNotice('复制失败，请手动选择热词文字')); };
  const budget = feed?.budget, collection = feed?.collection;
  return <section aria-label="平台热词">
    <div className="cp-section-heading"><div><h2>平台热词</h2><p>各平台热搜词与话题的云端缓存。这里只读取已有缓存，不会启动采集。</p></div>
      <button disabled={busy} onClick={() => setTick(n => n + 1)}>{busy ? '正在读取…' : '刷新缓存'}</button></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {notice && <p role="status" className="cp-notice">{notice}</p>}
    {!feed && !error && <div className="cp-empty"><h3>正在读取…</h3></div>}
    {feed && <>
      <dl className="ca-board-facts">
        <div><dt>采集服务</dt><dd>{collection.configured ? '已配置' : '未启动'}</dd><small>{collection.message}{collection.lastWorkerAt ? ' · ' + when(collection.lastWorkerAt) : ''}</small></div>
        <div><dt>本月预算（{budget.month}）</dt><dd>{usd(budget.spentMicros)} <span>/ {usd(budget.limitMicros)}</span></dd><small>{budget.blocked ? '本月额度已用完，保留已有缓存' : `剩余 ${usd(budget.remainingMicros)}` + (budget.reservedMicros ? `，其中预留 ${usd(budget.reservedMicros)}` : '')}</small></div>
        <div><dt>有缓存的平台</dt><dd>{feed.latest.length} <span>/ {feed.platforms.length}</span></dd><small>共 {feed.latest.reduce((n: number, s: Row) => n + s.rows.length, 0)} 个热词</small></div>
      </dl>
      <div className="cp-filter-row" ref={list}>
        <div className="cp-state-filters" aria-label="按平台筛选">
          <button aria-pressed={platform === ALL} onClick={() => setPlatform(ALL)}>全部平台</button>
          {feed.platforms.map((p: Row) => <button key={p.id} aria-pressed={platform === p.id} onClick={() => setPlatform(p.id)}>{p.name}</button>)}
        </div>
        <label className="cp-search"><input aria-label="查找热词" type="search" placeholder="查找热词…" value={search} onChange={e => setSearch(e.target.value)} /></label>
      </div>
      <div className="cl-terms" role="region" aria-label="热词">
        {!single && feed.latest.length > 0 && cards.length > 0 && <div className="ca-hot-grid">
          {cards.map(card => <article key={card.id} className="ca-hot-card cl-card" aria-label={card.name}>
            <header><PlatformMark id={card.id} name={card.name} size={30} />
              <div><h3>{card.name}</h3><small>{card.boardLabel}</small></div>
              <span className={stateClass(card.status)}>{states[card.status] || card.status}</span></header>
            {card.snapshot ? <p className="ca-meta" title="这份热词的采集时间"><Icon name="clock" size={13} /><time>{when(card.snapshot.observedAt)}</time><span>采集 · 共 {card.snapshot.rows.length} 个</span></p>
              : <p className="ca-note">{card.message || '这个平台还没有缓存。'}</p>}
            {card.rows.length > 0 && <ol>{card.rows.slice(0, TOP).map((row: Row) => item(row, false))}</ol>}
            {card.snapshot && <button className="cp-text-button cl-more" onClick={() => setPlatform(card.id)}>
              {term ? `查看 ${card.rows.length} 个匹配的热词` : `查看全部 ${card.rows.length} 个`}<Icon name="chevron-right" size={12} /></button>}
          </article>)}
        </div>}
        {single && rows.length > 0 && <article className="ca-hot-card cl-card cl-full" aria-label={single.name}>
          <header><PlatformMark id={single.id} name={single.name} size={34} />
            <div><h3>{single.name}</h3><small>{single.boardLabel}{kinds.size === 1 ? ' · ' + [...kinds][0] : ''}</small></div>
            <span className={stateClass(single.status)}>{states[single.status] || single.status}</span>
            <span className="ca-meta" title="这份热词的采集时间"><Icon name="clock" size={13} /><time>{when(feed.latest.find((s: Row) => s.platformId === single.id)?.observedAt)}</time><span>采集 · {term ? `${rows.length} 个匹配` : `共 ${rows.length} 个`}</span></span>
            <button className="cp-text-button" onClick={() => setPlatform(ALL)}>返回全部平台</button></header>
          <ol className="cl-columns">{paged.rows.map((row: Row) => item(row, true))}</ol>
        </article>}
        {!(single ? rows.length : feed.latest.length && cards.length) && <div className="cp-empty"><h3>{feed.latest.length ? '没有匹配的热词' : '还没有可用的缓存'}</h3><p>{feed.latest.length ? '试试其他平台或搜索词。' : '采集服务启动并完成第一次采集后，热词会出现在这里。'}</p></div>}
      </div>
      {paged.pager}
      <h3 className="ca-subheading">各平台采集状态</h3>
      <div className="cp-table-wrap">
        <table className="cp-demands-table" aria-label="各平台采集状态">
          <thead><tr><th>平台</th><th className="cp-fit">榜单</th><th>状态</th><th className="cp-fit">最近更新</th><th className="cp-fit">下次更新</th><th className="cp-fit">热词数</th></tr></thead>
          <tbody>{feed.platforms.map((p: Row) => <tr key={p.id}>
            <td><button className="cp-task-title" aria-pressed={platform === p.id} onClick={() => { setPlatform(platform === p.id ? ALL : p.id); list.current?.scrollIntoView?.({ block: 'start' }); }}>{p.name}</button></td>
            <td>{p.boardLabel}</td>
            <td><span className={stateClass(p.status)}>{states[p.status] || p.status}</span><small>{p.message}</small></td>
            <td><time>{when(p.lastObservedAt)}</time></td>
            <td><time>{when(p.nextDueAt)}</time></td>
            <td>{feed.latest.find((s: Row) => s.platformId === p.id)?.rows.length ?? '—'}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </>}
  </section>;
}
