'use client';
// The RSS sources board: the feeds each workspace subscribes to, from the catalogue file the owner uploads.
// The Center does not fetch the feeds, so the board says what is subscribed, not whether a source still answers.
import { useEffect, useMemo, useState } from 'react';
import { Loading } from './view/center/preview/parts';
import './center-admin.css';

type Row = Record<string, any>;
const ALL = 'all', PAGE = 100;
const kinds: Record<string, string> = { rss: 'RSS', podcast: '播客' };
const when = (value?: string | null) => value ? new Date(value).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const every = (minutes?: number | null) => !minutes ? '默认' : minutes % 60 ? `${minutes} 分钟` : `${minutes / 60} 小时`;
const readText = (file: Blob) => new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(reader.error); reader.readAsText(file); });

export function CenterSources({ api }: { api: (path: string, method?: string, data?: unknown) => Promise<any> }) {
  const [board, setBoard] = useState<Row | null>(null), [space, setSpace] = useState(ALL), [search, setSearch] = useState(''), [shown, setShown] = useState(PAGE);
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
  // Every subscription with its workspace and its folder's path, and which workspaces share an address.
  const { feeds, shared, summary, addresses } = useMemo(() => {
    const spaces: Row[] = board?.spaces || [], users = new Map<string, string[]>(), feeds: Row[] = [];
    for (const s of spaces) for (const feed of s.feeds) users.set(feed.url, [...(users.get(feed.url) || []), s.name]);
    for (const s of spaces) {
      const folders = new Map<string, Row>(s.folders.map((folder: Row) => [folder.id, folder]));
      const path = (id: string | null, depth = 0): string => { const folder = id ? folders.get(id) : null; return !folder ? '' : folder.parentId && depth < 8 ? path(folder.parentId, depth + 1) + ' / ' + folder.name : folder.name; };
      for (const feed of s.feeds) feeds.push({ ...feed, spaceId: s.spaceId, spaceName: s.name, folder: path(feed.folderId), others: (users.get(feed.url) || []).filter(name => name !== s.name) });
    }
    const summary = spaces.map(s => { const own = feeds.filter(feed => feed.spaceId === s.spaceId); return { ...s, total: own.length, podcasts: own.filter(feed => feed.sourceType === 'podcast').length,
      local: own.filter(feed => feed.connectorId).length, archived: own.filter(feed => feed.archived).length, shared: own.filter(feed => feed.others.length).length }; });
    return { feeds, shared: [...users.values()].filter(names => names.length > 1).length, summary, addresses: users.size };
  }, [board]);
  const term = search.trim().toLocaleLowerCase();
  const rows = feeds.filter(feed => (space === ALL || feed.spaceId === space) && (!term || feed.title.toLocaleLowerCase().includes(term) || feed.url.toLocaleLowerCase().includes(term) || feed.folder.toLocaleLowerCase().includes(term)));
  const choose = (id: string) => { setSpace(space === id ? ALL : id); setShown(PAGE); };
  return <section aria-label="RSS 源" className="ca-sources">
    <div className="cp-section-heading"><div><h2>RSS 源</h2><p>各工作空间订阅的源。中心只保存清单，不抓取这些源，所以这里看不到某个源是否还在更新。</p></div>
      <label className="cp-primary ca-inline">{sending ? '正在上传…' : '上传源清单'}<input aria-label="上传源清单" type="file" accept="application/json,.json" hidden disabled={sending} onChange={e => { const file = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (file) void upload(file); }} /></label></div>
    <p className="ca-note">源清单是所有工作空间共用的一个文件（<code>subscriptions.json</code>）。每次上传都会整份替换中心里的清单；文件里有一条不合格，整份都不会生效。</p>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {notice && <p role="status" className="cp-notice">{notice}</p>}
    {!board && !error && <Loading label="正在读取源清单…" rows={6} />}
    {board && !board.uploaded && <div className="cp-empty"><h3>中心里还没有源清单</h3><p>用右上角的“上传源清单”选择 subscriptions.json，各工作空间的源就会列在这里。</p></div>}
    {board?.uploaded && <>
      <dl className="ca-board-facts">
        <div><dt>订阅</dt><dd>{feeds.length}</dd><small>分属 {summary.length} 个工作空间</small></div>
        <div><dt>不同的源地址</dt><dd>{addresses}</dd><small>{shared ? `${shared} 个被不止一个工作空间订阅` : '没有工作空间共用同一个源'}</small></div>
        <div><dt>清单更新于</dt><dd>{when(board.uploadedAt)}</dd><small title={board.hash}>指纹 {String(board.hash).slice(0, 12)}</small></div>
      </dl>
      <div className="cp-table-wrap">
        <table className="cp-demands-table" aria-label="各工作空间的源">
          <thead><tr><th>工作空间</th><th>分组</th><th>订阅</th><th>播客</th><th>本地连接器</th><th>与其他空间共用</th><th>已归档</th></tr></thead>
          <tbody>{summary.map((s: Row) => <tr key={s.spaceId}>
            <td><button className="cp-task-title" aria-pressed={space === s.spaceId} onClick={() => choose(s.spaceId)}>{s.name}</button><small>{s.siteId}</small></td>
            <td>{s.folders.length}</td><td>{s.total}</td><td>{s.podcasts || '—'}</td><td>{s.local || '—'}</td><td>{s.shared || '—'}</td><td>{s.archived || '—'}</td>
          </tr>)}</tbody>
        </table>
      </div>
      <div className="cp-filter-row">
        <div className="cp-state-filters" aria-label="按工作空间筛选">
          <button aria-pressed={space === ALL} onClick={() => choose(ALL)}>全部工作空间</button>
          {summary.map((s: Row) => <button key={s.spaceId} aria-pressed={space === s.spaceId} onClick={() => choose(s.spaceId)}>{s.name}</button>)}
        </div>
        <label className="cp-search"><input aria-label="查找源" type="search" placeholder="查找名称、地址或分组…" value={search} onChange={e => { setSearch(e.target.value); setShown(PAGE); }} /></label>
      </div>
      <div className="cp-table-wrap">
        <table className="cp-demands-table" aria-label="源">
          <thead><tr><th>源</th><th>工作空间</th><th>分组</th><th>类型</th><th>刷新间隔</th><th>共用</th></tr></thead>
          <tbody>{rows.slice(0, shown).map((feed: Row) => <tr key={feed.spaceId + ':' + feed.id}>
            <td>{feed.siteUrl ? <a href={feed.siteUrl} target="_blank" rel="noreferrer"><strong>{feed.title}</strong></a> : <strong>{feed.title}</strong>}{feed.archived && <span className="cp-state"> 已归档</span>}<small>{feed.url}</small></td>
            <td>{feed.spaceName}</td>
            <td>{feed.folder || '—'}</td>
            <td>{kinds[feed.sourceType] || feed.sourceType}{feed.connectorId && <small title="这个源由写作设备上的本地连接器提供">本地连接器 {feed.connectorId}</small>}</td>
            <td>{every(feed.refreshIntervalMin)}</td>
            <td>{feed.others.length ? feed.others.join('、') : '—'}</td>
          </tr>)}</tbody>
        </table>
        {!rows.length && <div className="cp-empty"><h3>没有匹配的源</h3><p>试试其他工作空间或搜索词。</p></div>}
      </div>
      {rows.length > shown && <p className="ca-sources-more"><button className="cp-text-button" onClick={() => setShown(n => n + PAGE)}>再显示 {Math.min(PAGE, rows.length - shown)} 条</button><span>已显示 {shown} / {rows.length}</span></p>}
    </>}
  </section>;
}
