'use client';
// External posts (docs/external-posts.md in core): the tags a language edition carries now and its whole history
// (copies, card exports, tags put on and taken off), and the organization's shared tag list. Tags are people's own
// words; a platform only gives a tag its label here and an icon in the plug-in.
import { useCallback, useEffect, useState } from 'react';
type Row = Record<string, any>;
type Api = (path: string, method?: string, data?: unknown) => Promise<any>;
// POST_PLATFORMS in the core contract (rssd/external-posts.mjs), by label.
export const PLATFORMS: Record<string, string> = { 'wechat-official-account': '公众号', 'wechat-channels': '视频号', xiaohongshu: '小红书', douyin: '抖音', kuaishou: '快手', zhihu: '知乎', bilibili: 'B站', weibo: '微博', other: '其他' };
const OUTPUTS: Record<string, string> = { copied: '复制了排版', exported: '导出了卡片' };
const when = (value: string) => new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
// A fresh key per add, so a resent request returns the same tag; plain-HTTP pages have no crypto.randomUUID.
const requestKey = () => globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2);
const who = (r: Row) => r.actorName || (r.actor?.startsWith('user:') ? '所有者' : '已删除的设备');
export const tagName = (t?: Row) => !t ? '已删除的标签' : [t.platform ? PLATFORMS[t.platform] || t.platform : '', t.group && t.group !== PLATFORMS[t.platform] ? t.group : '', t.text].filter(Boolean).join(' · ');

/** The tags carried now: for each tag the newest of its tagged and untagged records decides (as currentPostTags). */
export function currentTags(records: Row[]): Row[] {
  const seen = new Set<string>(), out: Row[] = [];
  for (const r of records) { if (!r.tagId || seen.has(r.tagId)) continue; seen.add(r.tagId); if (r.kind === 'tagged') out.push(r); }
  return out;
}

export function ExternalPosts({ api, workId, locale, revision }: { api: Api; workId: string; locale: string; revision?: number }) {
  const [records, setRecords] = useState<Row[] | null>(null), [tags, setTags] = useState<Record<string, Row>>({}), [error, setError] = useState('');
  useEffect(() => {
    let alive = true; setRecords(null); setError('');
    Promise.all([api('/external-posts?' + new URLSearchParams({ workId, locale, limit: '200' })), api('/external-post-tags')])
      .then(([rows, list]) => { if (!alive) return; setRecords(rows); setTags(Object.fromEntries(list.map((t: Row) => [t.id, t]))); })
      .catch(e => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [api, workId, locale]);
  if (error) return <p role="alert" className="cp-notice ca-error">外发记录读取失败：{error}</p>;
  if (!records?.length) return null;
  const current = currentTags(records);
  return <details className="ca-form ca-wide" open={current.length > 0}>
    <summary>外发标签{current.length ? `（${current.map(r => tags[r.tagId]?.text || '已删除的标签').join('、')}）` : ''}</summary>
    {current.length > 0 && <ul className="ca-tags">{current.map(r => <li key={r.tagId}>{tagName(tags[r.tagId])}{revision && r.revision < revision ? '（旧版）' : ''} <span className="cp-muted">{who(r)} · {when(r.createdAt)}</span>{r.url ? <> · <a href={r.url} target="_blank" rel="noopener noreferrer">链接</a></> : ''}</li>)}</ul>}
    <p>由 Obsidian 插件记录。标签是外发人员自己挂的；“复制了排版”“导出了卡片”只说明内容被拿去用过。</p>
    <table className="cp-demands-table"><thead><tr><th>做了什么</th><th>版本</th><th>谁</th><th>时间</th></tr></thead>
      <tbody>{records.map(r => <tr key={r.id}>
        <td>{r.kind === 'tagged' ? '挂上 ' : r.kind === 'untagged' ? '去掉 ' : ''}{r.tagId ? tagName(tags[r.tagId]) : `${OUTPUTS[r.kind] || r.kind} · ${PLATFORMS[r.destination] || r.destination}`}{r.url ? <> · <a href={r.url} target="_blank" rel="noopener noreferrer">链接</a></> : ''}</td>
        <td>v{r.revision}{revision && r.kind === 'tagged' && r.revision < revision ? '（旧版）' : ''}</td>
        <td>{who(r)}</td>
        <td><time>{when(r.createdAt)}</time></td>
      </tr>)}</tbody>
    </table>
  </details>;
}

/** The shared tag list: add tags (and so groups), retire ones no longer used. Retired tags stay readable in history. */
export function ExternalPostTags({ api }: { api: Api }) {
  const [list, setList] = useState<Row[] | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(() => api('/external-post-tags').then(setList).catch(e => setError(e.message)), [api]);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setError(''); try { await fn(); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  const add = (form: HTMLFormElement) => { const v = new FormData(form); return act(async () => { await api('/external-post-tags', 'POST', { text: v.get('text'), group: v.get('group') || undefined, platform: v.get('platform') || undefined, requestKey: requestKey() }); form.reset(); }); };
  const active = (list || []).filter(t => !t.retiredAt), retired = (list || []).filter(t => t.retiredAt);
  const groups = [...new Set(active.map(t => t.group))].sort((a, b) => (a === '') === (b === '') ? 0 : a === '' ? 1 : -1);
  return <details className="ca-card">
    <summary>外发标签清单</summary>
    <p>兼职在 Obsidian 里给作品挂的标签从这里挑。文字和组都自己写，平台只决定图标。停用的标签不能再挂，已挂的照样显示。</p>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {!list && !error && <p className="cp-muted">正在读取…</p>}
    {groups.map(group => <div key={group || '-'}><h4>{group || '未分组'}</h4><ul className="ca-tags">{active.filter(t => t.group === group).map(t => <li key={t.id}>{t.platform ? (PLATFORMS[t.platform] || t.platform) + ' · ' : ''}{t.text} <button className="cp-text-button" disabled={busy} onClick={() => void act(() => api('/external-post-tags/' + encodeURIComponent(t.id) + '/retire', 'POST', {}))}>停用</button></li>)}</ul></div>)}
    {retired.length > 0 && <p className="cp-muted">已停用：{retired.map(t => [t.group, t.text].filter(Boolean).join(' · ')).join('、')}</p>}
    <form className="ca-form" onSubmit={event => { event.preventDefault(); void add(event.currentTarget); }}>
      <label>标签文字<input name="text" required maxLength={20} placeholder="例如 视频待剪" /></label>
      <label>组<input name="group" maxLength={20} placeholder="选填，例如 小红书" list="ca-tag-groups" /></label>
      <datalist id="ca-tag-groups">{groups.filter(Boolean).map(g => <option key={g} value={g} />)}</datalist>
      <label>平台<select name="platform" defaultValue=""><option value="">不选</option>{Object.entries(PLATFORMS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      <div className="ca-actions"><button className="cp-primary" disabled={busy}>添加标签</button></div>
    </form>
  </details>;
}
