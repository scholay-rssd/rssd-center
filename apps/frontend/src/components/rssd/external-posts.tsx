'use client';
// External posts (docs/external-posts.md in core): the tags a language edition carries now and its whole history
// (copies, card exports, tags put on and taken off), and the organization's shared tag list. Tags are people's own
// words; a tag may carry an icon and a colour, and without an icon of its own it is drawn with its platform's mark.
import { createElement, useCallback, useEffect, useState, type CSSProperties } from 'react';
import { TAG_STYLE } from './post-tag-style';
type Row = Record<string, any>;
type Api = (path: string, method?: string, data?: unknown) => Promise<any>;
// The contract's platforms, icons and colours (rssd/external-posts.mjs), as rssd/build-post-tag-style.mjs wrote them.
type Icon = { id: string; label: string; d?: string; nodes?: [string, Record<string, string>][] };
const ICON_LIST = TAG_STYLE.icons as unknown as Icon[], ICONS: Record<string, Icon> = Object.fromEntries(ICON_LIST.map(i => [i.id, i]));
const COLOR_LIST: { id: string; label: string; hex: string }[] = TAG_STYLE.colors, COLORS: Record<string, string> = Object.fromEntries(COLOR_LIST.map(c => [c.id, c.hex]));
const PLATFORM_LIST = TAG_STYLE.platforms as Record<string, { label: string; brand?: string }>;
export const PLATFORMS: Record<string, string> = Object.fromEntries(Object.entries(PLATFORM_LIST).map(([id, p]) => [id, p.label]));
/** The icon a tag is drawn with: its own, else its platform's mark, else a plain tag (postTagIcon in the contract). */
export const tagIconId = (t?: Row) => (t?.icon && ICONS[t.icon] ? t.icon : '') || PLATFORM_LIST[t?.platform]?.brand || 'tag';
export function TagIcon({ id }: { id: string }) {
  const icon = ICONS[id] || ICONS.tag;
  return icon.d
    ? <svg className="ca-tag-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={icon.d} /></svg>
    : <svg className="ca-tag-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{(icon.nodes || []).map(([tag, attrs], i) => createElement(tag, { key: i, ...attrs }))}</svg>;
}
const tint = (color?: string) => COLORS[color || ''] ? { '--ca-tag': COLORS[color || ''] } as CSSProperties : undefined;
/** A tag as it reads everywhere: its icon, then its text, in its colour when it has one. */
export function TagChip({ tag, label }: { tag?: Row; label?: string }) {
  return <span className={'ca-tag' + (tag?.retiredAt ? ' is-retired' : '')} style={tint(tag?.color)}><TagIcon id={tagIconId(tag)} />{label ?? tag?.text ?? '已删除的标记'}</span>;
}
const OUTPUTS: Record<string, string> = { copied: '复制了排版', exported: '导出了卡片' };
const when = (value: string) => new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
// A fresh key per add, so a resent request returns the same tag; plain-HTTP pages have no crypto.randomUUID.
const requestKey = () => globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2);
const who = (r: Row) => r.actorName || (r.actor?.startsWith('user:') ? '所有者' : '已删除的设备');
export const tagName = (t?: Row) => !t ? '已删除的标记' : [t.platform ? PLATFORMS[t.platform] || t.platform : '', t.group && t.group !== PLATFORMS[t.platform] ? t.group : '', t.text].filter(Boolean).join(' · ');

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
    <summary>外发标记{current.length ? `（${current.map(r => tags[r.tagId]?.text || '已删除的标记').join('、')}）` : ''}</summary>
    {current.length > 0 && <ul className="ca-tags">{current.map(r => <li key={r.tagId}><TagChip tag={tags[r.tagId]} label={tagName(tags[r.tagId])} />{revision && r.revision < revision ? '（旧版）' : ''} <span className="cp-muted">{who(r)} · {when(r.createdAt)}</span>{r.url ? <> · <a href={r.url} target="_blank" rel="noopener noreferrer">链接</a></> : ''}</li>)}</ul>}
    <p>由 Obsidian 插件记录。标记是外发人员自己挂的；“复制了排版”“导出了卡片”只说明内容被拿去用过。</p>
    <table className="cp-demands-table"><thead><tr><th>做了什么</th><th className="cp-fit">版本</th><th className="cp-fit">谁</th><th className="cp-fit">时间</th></tr></thead>
      <tbody>{records.map(r => <tr key={r.id}>
        <td>{r.kind === 'tagged' ? '挂上 ' : r.kind === 'untagged' ? '去掉 ' : ''}{r.tagId ? tagName(tags[r.tagId]) : `${OUTPUTS[r.kind] || r.kind} · ${PLATFORMS[r.destination] || r.destination}`}{r.url ? <> · <a href={r.url} target="_blank" rel="noopener noreferrer">链接</a></> : ''}</td>
        <td>v{r.revision}{revision && r.kind === 'tagged' && r.revision < revision ? '（旧版）' : ''}</td>
        <td>{who(r)}</td>
        <td><time>{when(r.createdAt)}</time></td>
      </tr>)}</tbody>
    </table>
  </details>;
}

/** The colour swatches and the icon grid; `icon` '' means the platform's mark (or a plain tag), `color` '' none. */
function StylePicker({ icon, color, fallback, disabled, onIcon, onColor }: { icon: string; color: string; fallback: string; disabled?: boolean; onIcon: (id: string) => void; onColor: (id: string) => void }) {
  const brands = ICON_LIST.filter(i => i.d), symbols = ICON_LIST.filter(i => !i.d);
  const grid = (label: string, icons: Icon[]) => <div className="ca-icon-grid" role="group" aria-label={label}>{icons.map(i => <button type="button" key={i.id} title={i.label} aria-label={i.label} aria-pressed={icon === i.id} disabled={disabled} onClick={() => onIcon(i.id)}><TagIcon id={i.id} /></button>)}</div>;
  return <div className="ca-style-picker">
    <div className="ca-picker-row"><span>颜色</span><div className="ca-swatches" role="group" aria-label="颜色">
      <button type="button" className="ca-swatch is-none" title="不上色" aria-label="不上色" aria-pressed={!color} disabled={disabled} onClick={() => onColor('')} />
      {COLOR_LIST.map(c => <button type="button" key={c.id} className="ca-swatch" style={{ '--ca-tag': c.hex } as CSSProperties} title={c.label} aria-label={c.label} aria-pressed={color === c.id} disabled={disabled} onClick={() => onColor(c.id)} />)}
    </div></div>
    <div className="ca-picker-row"><span>图标</span><div>
      <button type="button" className="ca-icon-default" aria-pressed={!icon} disabled={disabled} onClick={() => onIcon('')}><TagIcon id={fallback} />{fallback === 'tag' ? '默认' : '跟随平台'}</button>
      <h5>平台</h5>{grid('平台图标', brands)}
      <h5>通用</h5>{grid('通用图标', symbols)}
    </div></div>
  </div>;
}

const EMPTY = { text: '', group: '', platform: '', icon: '', color: '' };
/** The shared tag list: add tags (and so groups), give each an icon and a colour, retire ones no longer used. Retired tags stay readable in history. */
export function ExternalPostTags({ api }: { api: Api }) {
  const [list, setList] = useState<Row[] | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  // What the panel under the list is for: nothing, a new tag, or the tag with this id.
  const [editing, setEditing] = useState(''), [draft, setDraft] = useState(EMPTY);
  const load = useCallback(() => api('/external-post-tags').then(setList).catch(e => setError(e.message)), [api]);
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setError(''); try { await fn(); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  const add = () => act(async () => {
    await api('/external-post-tags', 'POST', { text: draft.text, group: draft.group || undefined, platform: draft.platform || undefined, icon: draft.icon || undefined, color: draft.color || undefined, requestKey: requestKey() });
    setDraft({ ...EMPTY, group: draft.group, platform: draft.platform });
  });
  const restyle = (id: string, change: Row) => act(() => api('/external-post-tags/' + encodeURIComponent(id) + '/style', 'POST', change));
  const retire = (id: string) => act(async () => { await api('/external-post-tags/' + encodeURIComponent(id) + '/retire', 'POST', {}); setEditing(''); });
  const active = (list || []).filter(t => !t.retiredAt), retired = (list || []).filter(t => t.retiredAt);
  const groups = [...new Set(active.map(t => t.group))].sort((a, b) => (a === '') === (b === '') ? 0 : a === '' ? 1 : -1);
  const chosen = active.find(t => t.id === editing);
  const set = (change: Partial<typeof EMPTY>) => setDraft(d => ({ ...d, ...change }));
  return <details className="ca-card ca-tagboard">
    <summary>外发标记清单{list ? ` · 在用 ${active.length} 个` : ''}</summary>
    <div className="ca-tagboard-head">
      <p>兼职在 Obsidian 里给作品挂的标记从这里挑。点一个标记改它的图标和颜色，或者停用它；文字定了就不改。</p>
      <button type="button" className="cp-primary" disabled={busy} onClick={() => setEditing(editing === 'new' ? '' : 'new')}>新建标记</button>
    </div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {!list && !error && <p className="cp-muted">正在读取…</p>}
    {list && !active.length && <p className="cp-muted">还没有在用的标记。</p>}
    <div className="ca-tag-groups">
      {groups.map(group => <div className="ca-tag-group" key={group || '-'}><h4>{group || '未分组'}</h4><div className="ca-tag-row">{active.filter(t => t.group === group).map(t =>
        <button type="button" key={t.id} className="ca-tag-button" aria-pressed={editing === t.id} onClick={() => setEditing(editing === t.id ? '' : t.id)}><TagChip tag={t} /></button>)}</div></div>)}
      {retired.length > 0 && <div className="ca-tag-group"><h4>已停用</h4><div className="ca-tag-row">{retired.map(t => <TagChip key={t.id} tag={t} label={[t.group, t.text].filter(Boolean).join(' · ')} />)}</div></div>}
    </div>
    {chosen && <section className="ca-tag-editor" aria-label={'修改标记 ' + chosen.text}>
      <div className="ca-tag-editor-head">
        <TagChip tag={chosen} /><span className="cp-muted">{[...new Set([chosen.group || '未分组', PLATFORMS[chosen.platform]])].filter(Boolean).join(' · ')}</span>
        <span className="ca-spacer" />
        <button type="button" className="cp-text-button ca-error" disabled={busy} onClick={() => void retire(chosen.id)}>停用</button>
        <button type="button" disabled={busy} onClick={() => setEditing('')}>完成</button>
      </div>
      <StylePicker icon={ICONS[chosen.icon] ? chosen.icon : ''} color={COLORS[chosen.color] ? chosen.color : ''} fallback={tagIconId({ platform: chosen.platform })} disabled={busy} onIcon={icon => void restyle(chosen.id, { icon })} onColor={color => void restyle(chosen.id, { color })} />
      <p className="ca-note">选了就保存。停用的标记不能再挂，已经挂上的照样显示。</p>
    </section>}
    {editing === 'new' && <form className="ca-form ca-tag-editor" aria-label="新建标记" onSubmit={event => { event.preventDefault(); void add(); }}>
      <div className="ca-tag-fields">
        <label>标记文字<input required maxLength={20} placeholder="例如 视频待剪" value={draft.text} onChange={e => set({ text: e.target.value })} /></label>
        <label>组<input maxLength={20} placeholder="选填，例如 小红书" list="ca-tag-groups" value={draft.group} onChange={e => set({ group: e.target.value })} /></label>
        <datalist id="ca-tag-groups">{groups.filter(Boolean).map(g => <option key={g} value={g} />)}</datalist>
        <label>平台<select value={draft.platform} onChange={e => set({ platform: e.target.value })}><option value="">不选</option>{Object.entries(PLATFORMS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
      </div>
      <div className="ca-picker-row"><span>预览</span><TagChip tag={{ ...draft, text: draft.text || '标记文字' }} /></div>
      <StylePicker icon={draft.icon} color={draft.color} fallback={tagIconId({ platform: draft.platform })} disabled={busy} onIcon={icon => set({ icon })} onColor={color => set({ color })} />
      <div className="ca-actions"><button type="button" onClick={() => setEditing('')}>取消</button><button className="cp-primary" disabled={busy}>添加标记</button></div>
    </form>}
  </details>;
}
