'use client';
// Where one language edition of a work went outside RSSD: what people copied, exported or marked as posted from the
// Obsidian plug-in, newest first. Copied and exported only say the work was taken out; marked says it was posted.
import { useEffect, useState } from 'react';
type Row = Record<string, any>;
const DESTINATIONS: Record<string, string> = { 'wechat-official-account': '公众号', xiaohongshu: '小红书' };
const KINDS: Record<string, string> = { copied: '复制了排版', exported: '导出了卡片', marked: '已发布', withdrawn: '撤销标记' };
const when = (value: string) => new Date(value).toLocaleString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function ExternalPosts({ api, workId, locale, revision }: { api: (path: string) => Promise<any>; workId: string; locale: string; revision?: number }) {
  const [records, setRecords] = useState<Row[] | null>(null), [error, setError] = useState('');
  useEffect(() => {
    let alive = true; setRecords(null); setError('');
    api('/external-posts?' + new URLSearchParams({ workId, locale, limit: '200' })).then(rows => { if (alive) setRecords(rows); }).catch(e => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [api, workId, locale]);
  if (error) return <p role="alert" className="cp-notice ca-error">外发记录读取失败：{error}</p>;
  if (!records?.length) return null;
  const withdrawn = new Set(records.filter(r => r.kind === 'withdrawn').map(r => r.withdraws));
  const posted = records.filter(r => r.kind === 'marked' && !withdrawn.has(r.id));
  return <details className="ca-form ca-wide" open={posted.length > 0}>
    <summary>外发记录{posted.length ? `（已发布 ${[...new Set(posted.map(r => DESTINATIONS[r.destination] || r.destination))].join('、')}）` : ''}</summary>
    <p>由 Obsidian 插件记录。“复制了排版”“导出了卡片”只说明内容被拿去用过，“已发布”是外发人员自己确认的。</p>
    <table className="cp-demands-table"><thead><tr><th>平台</th><th>情况</th><th>版本</th><th>谁</th><th>时间</th></tr></thead>
      <tbody>{records.map(r => <tr key={r.id}>
        <td>{DESTINATIONS[r.destination] || r.destination}{r.account ? ` · ${r.account}` : ''}</td>
        <td>{withdrawn.has(r.id) ? <s>{KINDS[r.kind] || r.kind}</s> : KINDS[r.kind] || r.kind}{r.url ? <> · <a href={r.url} target="_blank" rel="noopener noreferrer">链接</a></> : ''}</td>
        <td>v{r.revision}{revision && r.kind !== 'withdrawn' && r.revision < revision ? '（旧版）' : ''}</td>
        <td>{r.actorName || (r.actor?.startsWith('user:') ? '所有者' : '已删除的设备')}</td>
        <td><time>{when(r.createdAt)}</time></td>
      </tr>)}</tbody>
    </table>
  </details>;
}
