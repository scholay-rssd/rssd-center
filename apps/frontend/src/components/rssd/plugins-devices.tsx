'use client';
// 插件与设备: the signed Obsidian plugin releases this Center serves, and what each connected device says it runs.
// Releases come from the public /rssd/public/v1/obsidian-plugin/releases; devices from the owner's /workers, where
// a device's `client` is what it last reported (POST /rssd/v1/client). Read-only: connecting devices and their
// permissions stay under 设置 → 执行设备, and releases are published from rssd-obsidian under the deploy lock.
import { useCallback, useEffect, useState } from 'react';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import type { RssdApi } from './api';
import { Loading } from './view/center/preview/parts';
import Icon from './view/components/Icon';
import { DEVICE_KINDS as KINDS, DeviceMark } from './device-mark';
import './center-admin.css';
import './cards-devices.css';

type Row = Record<string, any>;
const PLUGIN_REPOSITORY = 'scholay-rssd/rssd-obsidian', CORE_REPOSITORY = 'scholay-rssd/rssd';
const PLATFORMS: Record<string, string> = { desktop: '桌面版', mobile: '移动版' };
const when = (value?: string) => value ? new Date(value).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const day = (value?: string) => value ? new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' }) : '—';
/** Numeric comparison of x.y.z versions; anything else compares as unknown (NaN). */
export function compareVersions(a: string, b: string): number {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  if (x.length !== 3 || y.length !== 3 || [...x, ...y].some(n => !Number.isInteger(n))) return NaN;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
/** Where a device's plugin stands against the latest release. */
export function pluginStanding(version: string, latest: string | null): string {
  if (!latest) return '';
  const order = compareVersions(version, latest);
  return order === 0 ? '最新' : order < 0 ? `可更新到 ${latest}` : order > 0 ? '比中心发布的新' : '';
}
const commitLink = (repository: string, commit?: string) => commit
  ? <a href={`https://github.com/${repository}/commit/${commit}`} target="_blank" rel="noreferrer"><code>{commit.slice(0, 7)}</code></a> : '—';

export function PluginsDevices({ api }: { api: RssdApi }) {
  const fetch = useFetch();
  const [history, setHistory] = useState<{ latest: string | null; releases: Row[] } | null>(null), [devices, setDevices] = useState<Row[] | null>(null);
  const [error, setError] = useState(''), [busy, setBusy] = useState(true);
  const load = useCallback(async () => {
    setBusy(true); setError('');
    const releases = fetch('/rssd/public/v1/obsidian-plugin/releases').then(async response => {
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw Error(body.message || '读取插件版本失败');
      return body;
    });
    const [plugin, workers] = await Promise.allSettled([releases, api('/workers')]);
    if (plugin.status === 'fulfilled') setHistory(plugin.value); else setHistory({ latest: null, releases: [] });
    if (workers.status === 'fulfilled') setDevices(workers.value.filter((w: Row) => !w.revokedAt));
    const failed = [plugin, workers].find(result => result.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failed) setError(failed.reason instanceof Error ? failed.reason.message : String(failed.reason));
    setBusy(false);
  }, [fetch, api]);
  useEffect(() => { void load(); }, [load]);
  const latest = history?.latest || null;
  const plugins = (devices || []).filter(d => d.client?.kind === 'obsidian');
  const current = plugins.filter(d => latest && compareVersions(d.client.version, latest) === 0).length;
  const silent = (devices || []).filter(d => !d.client).length;
  const using = (version: string) => plugins.filter(d => d.client.version === version).length;
  const newest = history?.releases.find(r => r.version === latest);
  return <section aria-label="插件与设备">
    <div className="cp-section-heading"><div><h2>插件与设备</h2><p>Obsidian 插件由中心发布签名版本，各台设备自行检查更新。这里列出已发布的版本，以及每台设备上报的程序和版本。连接设备和修改权限在「设置 → 执行设备」里。</p></div>
      <button disabled={busy} onClick={() => void load()}>{busy ? '正在读取…' : '刷新'}</button></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {!history && !devices && !error && <Loading label="正在读取插件和设备…" rows={5} />}
    {history && devices && <>
      <dl className="ca-board-facts">
        <div><dt>最新插件版本</dt><dd>{latest || '—'}</dd><small>{newest ? <>{day(newest.publishedAt)} 发布 · {commitLink(PLUGIN_REPOSITORY, newest.commit)}</> : '中心还没有发布插件'}</small></div>
        <div><dt>Obsidian 插件</dt><dd>{plugins.length}</dd><small>{latest ? `${current} 台已是最新` : '台设备上报了插件版本'}</small></div>
        <div><dt>未上报</dt><dd>{silent}</dd><small>旧版插件、桌面端和无头执行端还不上报版本</small></div>
      </dl>
      <h3 className="ca-subheading">设备</h3>
      {devices.length ? <ul className="ca-cards cd-devices" aria-label="设备">{devices.map(device => {
        const client = device.client, standing = client?.kind === 'obsidian' ? pluginStanding(client.version, latest) : '';
        const version = client ? client.version : device.details?.version || '';
        return <li className="ca-item" key={device.id}>
          <header className="ca-item-head"><DeviceMark kind={client?.kind} />
            <div><h3>{device.name}</h3><small>{client ? [KINDS[client.kind] || client.kind, client.platform && (PLATFORMS[client.platform] || client.platform), client.app && `Obsidian ${client.app}`].filter(Boolean).join(' · ') : '程序未上报'}</small></div>
            {client ? standing && <span className={'cp-state' + (standing === '最新' ? '' : ' ca-state-attention')}>{standing}</span> : <span className="cp-state">未上报</span>}</header>
          <div className="cd-lines"><span className="ca-meta"><Icon name="tag" size={13} /><span>版本 {version ? <strong>{version}</strong> : '—'}</span></span></div>
          <footer className="ca-item-foot cd-foot-meta">
            <span className="ca-meta"><Icon name="arrow-up" size={13} />上报 <time>{when(client?.reportedAt)}</time></span>
            <span className="ca-meta"><Icon name="clock" size={13} />心跳 <time>{when(device.heartbeatAt)}</time></span>
          </footer>
        </li>;
      })}</ul> : <div className="cp-empty"><h3>尚未连接设备</h3><p>在 Obsidian、桌面端或无头执行端登录中心后，设备会出现在这里。</p></div>}
      <h3 className="ca-subheading">已发布的插件版本</h3>
      {history.releases.length ? <div className="cp-table-wrap">
        <table className="cp-demands-table ca-plugin-releases" aria-label="已发布的插件版本">
          <thead><tr><th>版本</th><th className="cp-fit">发布时间</th><th className="cp-fit">插件提交</th><th className="cp-fit">rssd 提交</th><th className="cp-fit">最低 Obsidian 版本</th><th className="cp-fit">使用中</th></tr></thead>
          <tbody>{history.releases.map(release => <tr key={release.version}>
            <td><strong>{release.version}</strong>{release.version === latest && <span className="cp-state">最新</span>}</td>
            <td><time>{when(release.publishedAt)}</time></td>
            <td>{commitLink(PLUGIN_REPOSITORY, release.commit)}</td>
            <td>{commitLink(CORE_REPOSITORY, release.coreCommit)}</td>
            <td>{release.minAppVersion}</td>
            <td>{using(release.version) || '—'}</td>
          </tr>)}</tbody>
        </table>
      </div> : <div className="cp-empty"><h3>中心还没有发布插件</h3><p>插件在 rssd-obsidian 仓库用 <code>node release.mjs publish</code> 签名发布到中心。</p></div>}
    </>}
  </section>;
}
