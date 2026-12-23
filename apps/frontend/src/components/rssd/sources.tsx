'use client';
// The RSS sources board: the feeds each workspace subscribes to, from the catalogue file the owner uploads,
// with what the Center has learned about each address: whether it still answers and how recently it had an
// entry. Sources only. The Center keeps no entry of a feed, so there is nothing of a source's content here.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Loading, usePaged } from './view/center/preview/parts';
import { WorkspaceIcon } from './view/center/preview/PreviewIcons';
import { SpaceName } from './cards-tables';
import './center-admin.css';

type Row = Record<string, any>;
const ALL = 'all', DAY = 86400000;
const when = (value?: string | null) => value ? new Date(value).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const day = (value: string) => new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' });
const ago = (value: string) => { const days = Math.floor((Date.now() - Date.parse(value)) / DAY); return days <= 0 ? '今天' : days < 60 ? `${days} 天前` : days < 730 ? `${Math.floor(days / 30)} 个月前` : `${Math.floor(days / 365)} 年前`; };
const readText = (file: Blob) => new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error); reader.readAsText(file); });
// How a source stands. The first six come from the Center's checks. The rest say why there is no check.
const states: Record<string, string> = { active: '活跃', quiet: '更新较少', dormant: '久未更新', undated: '无日期', failed: '读取失败', refused: '被拦截', unchecked: '尚未探测', local: '本地连接器', archived: '已归档' };
const hints: Record<string, string> = { active: '最近 30 天内有新条目', quiet: '最近一条在 30 到 180 天前', dormant: '最近一条在 180 天以前', undated: '能读取，但条目没有可用的日期',
  failed: '最近一次探测没有读到订阅源', refused: '源拒绝了中心服务器的访问，多半是防爬虫服务拦下了服务器的地址。中心看不到它现在的状态，写作设备上可能仍能读取', unchecked: '还没有轮到这个源', local: '由写作设备上的连接器提供，中心探测不到', archived: '已归档的订阅不探测' };
const filters = ['active', 'quiet', 'dormant', 'failed', 'refused', 'unchecked'];
// The Center stores why a check failed in its own words. The board says it in Chinese.
const reasons: Array<[RegExp, (m: RegExpMatchArray) => string]> = [
  [/^The source answered HTTP (\d+)$/, m => `源返回了 HTTP ${m[1]}`],
  [/^The source could not be reached$/, () => '连接不上这个源'],
  [/^The source did not answer in time$/, () => '源响应超时'],
  [/^The source did not return a feed$/, () => '返回的内容不是订阅源'],
  [/^The source returned too much$/, () => '源返回的内容过大'],
  [/^The source redirected too many times$/, () => '跳转次数过多'],
  [/^The address is not on the public internet$/, () => '地址不在公网上，中心不会访问'],
];
const reason = (error?: string | null) => { for (const [pattern, say] of reasons) { const m = (error || '').match(pattern); if (m) return say(m); } return error || '读取失败'; };

export function CenterSources({ api }: { api: (path: string, method?: string, data?: unknown) => Promise<any> }) {
  const [board, setBoard] = useState<Row | null>(null), [space, setSpace] = useState(ALL), [state, setState] = useState(ALL), [search, setSearch] = useState('');
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [tick, setTick] = useState(0), [busy, setBusy] = useState(true), [sending, setSending] = useState(false);
  useEffect(() => {
    let live = true; setError(''); setBusy(true);
    api('/sources').then(value => { if (live) setBoard(value); }).catch(e => { if (live) setError(e.message); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [api, tick]);
  const upload = async (file: File) => {
    setSending(true); setError(''); setNotice('');
    try {
      let parsed: Row; try { parsed = JSON.parse(await readText(file)); } catch { throw Error('这个文件不是 JSON。请选择源清单文件 subscriptions.json。'); }
      if (parsed?.version !== 1 || !Array.isArray(parsed.workspaces)) throw Error('这个文件不是源清单。请选择源清单文件 subscriptions.json。');
      const saved = await api('/sources/catalog', 'POST', parsed);
      setNotice(saved.changed ? `源清单已更新：${saved.spaces} 个工作空间，${saved.feeds} 条订阅。` : '清单内容和中心里的一样，没有改动。');
      setTick(n => n + 1);
    } catch (e: any) { setError(e.message); } finally { setSending(false); }
  };
  // Every subscription with its workspace, its folder's path, which workspaces share its address and how the address stands.
  const { feeds, shared, summary, addresses, checks } = useMemo(() => {
    const spaces: Row[] = board?.spaces || [], users = new Map<string, Row[]>(), feeds: Row[] = [];
    const known = new Map<string, Row>((board?.activity?.addresses || []).map((item: Row) => [item.url, item]));
    for (const s of spaces) for (const feed of s.feeds) users.set(feed.url, [...(users.get(feed.url) || []), { id: s.spaceId, name: s.name }]);
    for (const s of spaces) {
      const folders = new Map<string, Row>(s.folders.map((folder: Row) => [folder.id, folder]));
      const path = (id: string | null, depth = 0): string => { const folder = id ? folders.get(id) : null; return !folder ? '' : folder.parentId && depth < 8 ? path(folder.parentId, depth + 1) + ' / ' + folder.name : folder.name; };
      for (const feed of s.feeds) {
        const check = feed.connectorId ? null : known.get(feed.url) || null;
        feeds.push({ ...feed, spaceId: s.spaceId, spaceName: s.name, folder: path(feed.folderId), others: (users.get(feed.url) || []).filter(other => other.id !== s.spaceId), check,
          state: feed.connectorId ? 'local' : check ? check.state : feed.archived ? 'archived' : 'unchecked' });
      }
    }
    const count = (rows: Row[], name: string) => rows.filter(feed => feed.state === name).length;
    const summary = spaces.map(s => { const own = feeds.filter(feed => feed.spaceId === s.spaceId); return { ...s, total: own.length, active: count(own, 'active'), quiet: count(own, 'quiet'), dormant: count(own, 'dormant'),
      failed: count(own, 'failed'), refused: count(own, 'refused'), local: count(own, 'local'), archived: own.filter(feed => feed.archived).length, shared: own.filter(feed => feed.others.length).length }; });
    const checks = [...known.values()];
    return { feeds, shared: [...users.values()].filter(names => names.length > 1).length, summary, addresses: users.size, checks };
  }, [board]);
  const term = search.trim().toLocaleLowerCase();
  const inSpace = feeds.filter(feed => space === ALL || feed.spaceId === space);
  const rows = inSpace.filter(feed => (state === ALL || feed.state === state) && (!term || feed.title.toLocaleLowerCase().includes(term) || feed.url.toLocaleLowerCase().includes(term) || feed.folder.toLocaleLowerCase().includes(term)));
  // Where the list of sources begins: choosing a workspace in the table below it brings the list back into view.
  const list = useRef<HTMLDivElement>(null);
  const paged = usePaged(rows, [space, state, search].join('\n'));
  const choose = (id: string) => { setSpace(space === id ? ALL : id); };
  const activity = board?.activity, latest = checks.map(item => item.checkedAt).filter(Boolean).sort().pop();
  const tally = (name: string) => checks.filter(item => item.state === name).length;
  return <section aria-label="RSS 源" className="ca-sources">
    <div className="cp-section-heading"><div><h2>RSS 源</h2><p>各工作空间订阅的源，以及每个源是否还能读取、最近有没有更新。中心只记录这些指标，不保存源里的文章。</p></div>
      <div className="ca-sources-actions"><button disabled={busy} onClick={() => setTick(n => n + 1)}>{busy ? '正在读取…' : '刷新'}</button>
        <label className="cp-primary ca-inline">{sending ? '正在上传…' : '上传源清单'}<input aria-label="上传源清单" type="file" accept="application/json,.json" hidden disabled={sending} onChange={e => { const file = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (file) void upload(file); }} /></label></div></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {notice && <p role="status" className="cp-notice">{notice}</p>}
    {!board && !error && <Loading label="正在读取源清单…" rows={6} />}
    {board && !board.uploaded && <div className="cp-empty"><h3>中心里还没有源清单</h3><p>用右上角的“上传源清单”选择 subscriptions.json，各工作空间的源就会列在这里。</p></div>}
    {board?.uploaded && <>
      {activity && !activity.enabled && <p className="ca-note">{checks.length ? '活性探测现在是关闭的，下面的状态停在最后一次探测。' : '活性探测还没有开启，所以每个源都显示“尚未探测”。'}在中心服务器上设置 <code>RSSD_SOURCES_PROBE_ENABLED=1</code> 后会定期探测，步骤见 rssd/SOURCES.md。</p>}
      <dl className="ca-board-facts">
        <div><dt>订阅</dt><dd>{feeds.length}</dd><small>分属 {summary.length} 个工作空间</small></div>
        <div><dt>不同的源地址</dt><dd>{addresses}</dd><small>{shared ? `${shared} 个被不止一个工作空间订阅` : '没有工作空间共用同一个源'}</small></div>
        <div><dt>活跃的源</dt><dd>{tally('active')} <span>/ {checks.length}</span></dd><small>{checks.length ? `${tally('failed')} 个读取失败，${tally('refused') ? `${tally('refused')} 个被拦截，` : ''}${tally('dormant')} 个久未更新` : '还没有探测结果'}</small></div>
        <div><dt>最近探测</dt><dd>{when(latest)}</dd><small>{activity?.enabled && activity.intervalHours ? `每个源约 ${activity.intervalHours} 小时探测一次` : '探测未开启'}</small></div>
        <div><dt>清单更新于</dt><dd>{when(board.uploadedAt)}</dd><small title={board.hash}>指纹 {String(board.hash).slice(0, 12)}</small></div>
      </dl>
      <div className="cp-filter-row" ref={list}>
        <div className="cp-state-filters" aria-label="按工作空间筛选">
          <button aria-pressed={space === ALL} onClick={() => choose(ALL)}>全部工作空间</button>
          {summary.map((s: Row) => <button key={s.spaceId} className="ct-tab" aria-pressed={space === s.spaceId} onClick={() => choose(s.spaceId)}><WorkspaceIcon workspaceId={s.spaceId} name={s.name} size={18} />{s.name}</button>)}
        </div>
        <label className="cp-search"><input aria-label="查找源" type="search" placeholder="查找名称、地址或分组…" value={search} onChange={e => { setSearch(e.target.value); }} /></label>
      </div>
      <div className="cp-filter-row">
        <div className="cp-state-filters" aria-label="按活性筛选">
          <button aria-pressed={state === ALL} onClick={() => { setState(ALL); }}>全部状态</button>
          {filters.map(name => <button key={name} aria-pressed={state === name} title={hints[name]} onClick={() => { setState(state === name ? ALL : name); }}>{states[name]} {inSpace.filter(feed => feed.state === name).length}</button>)}
        </div>
      </div>
      <div className="cp-table-wrap">
        <table className="cp-demands-table ca-sources-list" aria-label="源">
          <thead><tr><th>源</th><th className="cp-fit">工作空间</th><th className="cp-fit">分组</th><th className="cp-fit">活性</th><th className="cp-fit">最近更新</th><th className="cp-fit">近 30 天</th><th>共用</th></tr></thead>
          <tbody>{paged.rows.map((feed: Row) => { const check: Row | null = feed.check; return <tr key={feed.spaceId + ':' + feed.id}>
            <td>{feed.siteUrl ? <a href={feed.siteUrl} target="_blank" rel="noreferrer"><strong>{feed.title}</strong></a> : <strong>{feed.title}</strong>}{feed.sourceType === 'podcast' && <span className="cp-state"> 播客</span>}{feed.archived && <span className="cp-state"> 已归档</span>}<small>{feed.url}</small></td>
            <td><SpaceName id={feed.spaceId} name={feed.spaceName} /></td>
            <td>{feed.folder || '—'}</td>
            <td><span className={'cp-state' + (feed.state === 'active' ? ' cp-claimed' : feed.state === 'failed' ? ' cp-blocked' : '')} title={hints[feed.state] + (check ? `。最近探测：${when(check.checkedAt)}` : '')}>{states[feed.state] || feed.state}</span>
              {(feed.state === 'failed' || feed.state === 'refused') && <small>{reason(check?.error)}{check && check.failures > 1 ? `，已连续 ${check.failures} 次` : ''}{check?.okAt ? `；上次读到是 ${when(check.okAt)}` : ''}</small>}
              {feed.state === 'local' && <small>连接器 {feed.connectorId}</small>}</td>
            <td>{check?.latestEntryAt ? <>{ago(check.latestEntryAt)}<small>{day(check.latestEntryAt)}</small></> : '—'}</td>
            <td>{check && check.entries != null && check.latestEntryAt ? <>{check.recent30} 条<small>近 7 天 {check.recent7} 条</small></> : '—'}</td>
            <td>{feed.others.length ? <ul className={'ca-chips ct-shared' + (feed.others.length > 2 ? ' ct-shared-marks' : '')} aria-label="共用的工作空间">{feed.others.map((other: Row, i: number) => feed.others.length > 2
              ? <li key={other.id + ':' + i} title={other.name} aria-label={other.name}><WorkspaceIcon workspaceId={other.id} name={other.name} size={20} /></li>
              : <li className="ca-chip" key={other.id + ':' + i}><WorkspaceIcon workspaceId={other.id} name={other.name} size={16} />{other.name}</li>)}
              {feed.others.length > 2 && <li className="ct-shared-count">{feed.others.length} 个</li>}</ul> : '—'}</td>
          </tr>; })}</tbody>
        </table>
        {!rows.length && <div className="cp-empty"><h3>没有匹配的源</h3><p>试试其他工作空间、状态或搜索词。</p></div>}
      </div>
      {paged.pager}
      <p className="ca-note">探测从中心服务器发出，每次只读取订阅源本身，用来数条目和它们的日期。“读取失败”说的是中心读不到，写作设备上不一定读不到；“被拦截”是源明确拒绝了中心服务器，常见于拦截数据中心地址的防爬虫服务。“近 30 天”按源当前列出的条目计算，源只列最近几条时会偏少。</p>
      <h3 className="ca-subheading">各工作空间</h3>
      <div className="cp-table-wrap">
        <table className="cp-demands-table" aria-label="各工作空间的源">
          <thead><tr><th>工作空间</th><th className="cp-fit">订阅</th><th className="cp-fit">活跃</th><th className="cp-fit">更新较少</th><th className="cp-fit">久未更新</th><th className="cp-fit">读取失败</th><th className="cp-fit">被拦截</th><th className="cp-fit">本地连接器</th><th className="cp-fit">与其他空间共用</th><th className="cp-fit">已归档</th></tr></thead>
          <tbody>{summary.map((s: Row) => <tr key={s.spaceId}>
            <td><div className="ct-space-cell"><WorkspaceIcon workspaceId={s.spaceId} name={s.name} size={26} /><div><button className="cp-task-title" aria-pressed={space === s.spaceId} onClick={() => { choose(s.spaceId); list.current?.scrollIntoView?.({ block: 'start' }); }}>{s.name}</button><small>{s.siteId}</small></div></div></td>
            <td>{s.total}</td><td>{s.active || '—'}</td><td>{s.quiet || '—'}</td><td>{s.dormant || '—'}</td><td>{s.failed || '—'}</td><td>{s.refused || '—'}</td><td>{s.local || '—'}</td><td>{s.shared || '—'}</td><td>{s.archived || '—'}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <p className="ca-note">源清单是所有工作空间共用的一个文件（<code>subscriptions.json</code>）。每次上传都会整份替换中心里的清单；文件里有一条不合格，整份都不会生效。</p>
    </>}
  </section>;
}
