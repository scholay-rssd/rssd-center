'use client';
// The settings tab of the work centre: devices, workspaces, health,
// guestbook review, labels and the signed-in account.
import { useCallback, useEffect, useState } from 'react';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import { Drawer } from './view/center/preview/parts';
import type { RssdApi } from './api';
import { WorkspacePolicy } from './configuration';
import { CenterHealth } from './health';
import { GuestbookModeration } from './guestbook';
import { CenterLabels } from './labels';
import { PersonaLibrary } from './persona-voice';
import { StoreOnlyTransferPanel } from './store-only-transfer-panel';
import { OpsPermissions, opsSummary } from './ops-permissions';
import { DeviceScope, ScopePicker, emptyScope, scopeBody, scopeOf, scopeReady, scopeSummary } from './device-scope';
import './center-admin.css';

type Row = Record<string, any>;
export const settingsSections = [['devices', '执行设备'], ['workspaces', '工作空间'], ['personas', '人格库'], ['health', '运行状况'], ['guestbooks', '留言审核'], ['labels', '流量标签'], ['account', '账号']] as const;
export type SettingsSection = typeof settingsSections[number][0];
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const stateNames: Record<string, string> = { idle: '空闲', running: '工作中', paused: '已暂停', revoked: '已撤销' };
const when = (value?: string) => value ? new Date(value).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '尚未连接';

const activeSchedules = (worker: Row) => (worker.grants || []).filter((grant: Row) => grant.operation === 'publicationScheduling' && !grant.revokedAt);
function permissionSummary(worker: Row, registry: Row[]) {
  const destinations = new Set(activeSchedules(worker).flatMap((grant: Row) => grant.destinationIds));
  return scopeSummary(worker, registry) + (destinations.size ? ` · 排期 ${destinations.size} 个目的地` : '') + opsSummary(worker);
}

function Devices({ api, registry }: { api: RssdApi; registry: Row[] }) {
  const [rows, setRows] = useState<Row[] | null>(null), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const [connecting, setConnecting] = useState(false), [token, setToken] = useState(''), [scope, setScope] = useState<DeviceScope>(emptyScope), [editing, setEditing] = useState<Row | null>(null);
  const load = useCallback(() => api('/workers').then(setRows), [api]);
  useEffect(() => { load().catch(e => setError(message(e))); }, [load]);
  const action = (work: () => Promise<unknown>) => { setBusy(true); setError(''); setNotice(''); work().catch(e => setError(message(e))).finally(() => setBusy(false)); };
  return <section aria-label="执行设备">
    <div className="cp-section-heading"><div><h2>执行设备</h2><p>每台设备一把连接凭据，权限可以随时修改，不用重新发凭据。每把凭据都能在 Obsidian 里看到它范围内的 Center 内容。设备失联后保留原认领，由你恢复或释放。</p></div>
      <button className="cp-primary" disabled={busy} onClick={() => { setConnecting(true); setToken(''); setScope(emptyScope); }}>连接设备</button></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {notice && <p role="status" className="cp-notice">{notice}</p>}
    <div className="cp-table-wrap">
      <table className="cp-demands-table">
        <thead><tr><th>设备</th><th>状态</th><th>权限</th><th>最后连接</th><th>操作</th></tr></thead>
        <tbody>{(rows || []).map(row => <tr key={row.id}>
          <td><strong>{row.name}</strong>{row.details?.message && <small>{row.details.message}</small>}</td>
          <td><span className="cp-state">{row.revokedAt ? '已撤销' : stateNames[row.state] || row.state}</span></td>
          <td>{permissionSummary(row, registry)}</td>
          <td><time>{when(row.heartbeatAt)}</time></td>
          <td>{!row.revokedAt && <span className="ca-row-actions">
            <button className="cp-text-button" disabled={busy} onClick={() => { setError(''); setNotice(''); setEditing(row); }}>权限</button>
            <button className="cp-text-button" disabled={busy} onClick={() => action(async () => { await api('/workers/' + row.id + '/revoke', 'POST', {}); await load(); })}>撤销连接</button>
          </span>}</td>
        </tr>)}</tbody>
      </table>
      {rows && !rows.length && <div className="cp-empty"><h3>尚未连接执行设备</h3><p>在无头执行端或桌面端填入连接凭据后，设备会出现在这里。</p></div>}
      {!rows && !error && <div className="cp-empty"><h3>正在读取…</h3></div>}
    </div>
    {connecting && <Drawer title="连接设备" onClose={() => setConnecting(false)}>
      <div className="cp-detail-body">
        <h2>为执行设备生成连接凭据</h2>
        {token ? <>
          <p className="cp-notice"><strong>连接凭据只显示这一次。</strong></p>
          <p className="cp-muted">复制到对应设备的 RSSD 中心设置中。</p>
          <input aria-label="设备连接凭据" readOnly type="password" value={token} />
          <div className="ca-actions"><button onClick={() => void navigator.clipboard.writeText(token).then(() => setNotice('连接凭据已复制')).catch(() => setError('复制失败，请选择后复制'))}>复制凭据</button><button className="cp-primary" onClick={() => { setToken(''); setConnecting(false); }}>完成</button></div>
        </> : <form className="cp-detail-form ca-form" onSubmit={event => { event.preventDefault(); const values = new FormData(event.currentTarget); action(async () => { const worker = await api('/workers', 'POST', { name: values.get('name'), ...scopeBody(scope) }); setToken(worker.token); await load(); }); }}>
          <label>设备名称<input name="name" required placeholder="例如：Mac mini" /></label>
          <ScopePicker spaces={registry} value={scope} onChange={setScope} />
          <p className="cp-muted">排期权限在生成后从「权限」里单独授予。</p>
          <footer><button className="cp-primary" disabled={busy || !scopeReady(scope)}>生成凭据</button></footer>
        </form>}
      </div>
    </Drawer>}
    {editing && <DevicePermissions api={api} registry={registry} worker={editing} workers={rows || []} onClose={() => setEditing(null)} onSaved={async text => { await load(); setNotice(text); }} />}
    {rows && <StoreOnlyTransferPanel api={api} registry={registry} workers={rows.map(row => ({ ...row, workspaceIds: row.effectiveWorkspaceIds || row.workspaceIds }))} />}
  </section>;
}

/** One drawer for everything a device may do: name, workspace scope, publication scheduling and operations messages. */
function DevicePermissions({ api, registry, worker, workers, onClose, onSaved }: { api: RssdApi; registry: Row[]; worker: Row; workers: Row[]; onClose: () => void; onSaved: (notice: string) => Promise<void> }) {
  const [name, setName] = useState(worker.name), [scope, setScope] = useState<DeviceScope>(scopeOf(worker));
  const [destinations, setDestinations] = useState<Row[]>([]), [claims, setClaims] = useState<Row[]>([]), [confirming, setConfirming] = useState(false);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [granting, setGranting] = useState(false);
  useEffect(() => {
    Promise.all([api('/destinations'), api('/demands?states=claimed,blocked&limit=200')])
      .then(([d, demands]) => { setDestinations(d); setClaims((demands as Row[]).filter(demand => demand.workerId === worker.id)); })
      .catch(e => setError(message(e)));
  }, [api, worker.id]);
  const before: string[] = worker.effectiveWorkspaceIds || worker.workspaceIds || [];
  const after: string[] = scope.allWorkspaces ? registry.map(w => w.id) : scope.workspaceIds;
  const removed = before.filter(id => !after.includes(id)), spaceName = (id: string) => registry.find(w => w.id === id)?.name || id;
  const losingGrants = activeSchedules(worker).filter((grant: Row) => grant.workspaceIds.some((id: string) => removed.includes(id)));
  const returning = claims.filter(demand => removed.includes(demand.workspaceId));
  const run = (work: () => Promise<void>) => { setBusy(true); setError(''); work().catch(e => setError(message(e))).finally(() => setBusy(false)); };
  const save = () => run(async () => {
    const result = await api('/workers/' + worker.id, 'PATCH', { requestId: crypto.randomUUID(), expectedUpdatedAt: worker.updatedAt, name, ...scopeBody(scope) });
    const parts = ['权限已保存，设备下一次连接时生效'];
    if (result.released?.length) parts.push(`${result.released.length} 条认领已退回队列`);
    if (result.grantsRevoked?.length || result.grantsNarrowed?.length) parts.push('超出范围的排期权限已收回');
    await onSaved(parts.join('；') + '。'); onClose();
  });
  return <Drawer title="设备权限" onClose={onClose}>
    <form className="cp-detail-body cp-detail-form ca-form" onSubmit={event => { event.preventDefault(); if (removed.length && !confirming) { setConfirming(true); return; } save(); }}>
      <h2>{worker.name}</h2>
      <label>设备名称<input value={name} required onChange={event => setName(event.target.value)} /></label>
      <ScopePicker spaces={registry} value={scope} onChange={next => { setScope(next); setConfirming(false); }} disabled={busy} />
      <fieldset><legend>排期权限</legend>
        {activeSchedules(worker).map((grant: Row) => <div className="ca-row-actions" key={grant.id}>
          <span>{grant.workspaceIds.map(spaceName).join('、')} → {grant.destinationIds.map((id: string) => destinations.find(d => d.id === id)?.name || id).join('、')}</span>
          <button type="button" className="cp-text-button" disabled={busy} onClick={() => run(async () => { await api('/workers/' + worker.id + '/grants/' + grant.id + '/revoke', 'POST', { requestId: crypto.randomUUID() }); await onSaved('排期权限已收回。'); onClose(); })}>收回</button>
        </div>)}
        {!activeSchedules(worker).length && <p className="cp-muted">没有排期权限。</p>}
        <button type="button" className="cp-text-button" disabled={busy} onClick={() => setGranting(true)}>授予排期</button>
      </fieldset>
      {confirming && <div role="alert" className="cp-notice ca-error">
        <p>收窄后，这台设备不再能用：{removed.map(spaceName).join('、')}。</p>
        {returning.length > 0 && <p>{returning.length} 条已认领的需求会退回队列：{returning.map(demand => demand.title || demand.payload?.title || demand.id).join('、')}</p>}
        {losingGrants.length > 0 && <p>{losingGrants.length} 项排期权限会收回或缩小。</p>}
      </div>}
      {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
      <footer><button className="cp-primary" disabled={busy || !scopeReady(scope) || !name.trim()}>{confirming ? '确认收窄并保存' : '保存'}</button></footer>
    </form>
    {!granting && <OpsPermissions api={api} worker={worker} workers={workers} onSaved={async notice => { await onSaved(notice); onClose(); }} />}
    {granting && <GrantSchedule api={api} registry={registry} worker={worker} workspaces={before} destinations={destinations} onClose={() => setGranting(false)} onSaved={async () => { await onSaved('已授予最小排期范围。'); onClose(); }} />}
  </Drawer>;
}

function GrantSchedule({ api, registry, worker, workspaces, destinations, onClose, onSaved }: { api: RssdApi; registry: Row[]; worker: Row; workspaces: string[]; destinations: Row[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  return <form className="cp-detail-body cp-detail-form ca-form" onSubmit={event => {
    event.preventDefault(); const values = new FormData(event.currentTarget); setBusy(true); setError('');
    api('/workers/' + worker.id + '/grants', 'POST', { requestId: crypto.randomUUID(), operation: 'publicationScheduling', workspaceIds: values.getAll('spaces'), destinationIds: values.getAll('destinations') })
      .then(onSaved).catch(e => setError(message(e))).finally(() => setBusy(false));
  }}>
    <h3>授予排期</h3>
    <p className="cp-muted">必须明确选择工作空间和目的地。设备不能自行提权，也不会获得管理员身份。</p>
    <fieldset><legend>工作空间</legend>{workspaces.map(id => <label className="ca-check" key={id}><input type="checkbox" name="spaces" value={id} />{registry.find(w => w.id === id)?.name || id}</label>)}</fieldset>
    <fieldset><legend>目的地</legend>{destinations.filter(d => d.workspaceIds?.some((id: string) => workspaces.includes(id))).map(d => <label className="ca-check" key={d.id}><input type="checkbox" name="destinations" value={d.id} />{d.name}</label>)}</fieldset>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    <footer><button type="button" onClick={onClose}>取消</button><button className="cp-primary" disabled={busy}>授予</button></footer>
  </form>;
}

function Workspaces({ api, registry, reload }: { api: RssdApi; registry: Row[]; reload: () => Promise<void> }) {
  const [selected, setSelected] = useState(''), [creating, setCreating] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const active = registry.find(w => w.id === selected);
  return <section aria-label="工作空间">
    <div className="cp-section-heading"><div><h2>工作空间</h2><p>每个工作空间对应一个站点及其栏目。栏目规则决定写作要求和发布到哪些渠道。</p></div>
      <button className="cp-primary" disabled={busy} onClick={() => setCreating(true)}>新建工作空间</button></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {notice && <p role="status" className="cp-notice">{notice}</p>}
    {!active && <div className="cp-table-wrap">
      <table className="cp-demands-table">
        <thead><tr><th>工作空间</th><th>栏目</th><th>站点</th><th>操作</th></tr></thead>
        <tbody>{registry.map(w => <tr key={w.id}>
          <td><strong>{w.name}</strong><small>{w.id}{w.writable === false ? ' · 迁移核对中' : ''}</small></td>
          <td>{w.sections.map((s: Row) => s.name).join(' · ')}</td>
          <td>{w.siteId || '尚未关联站点'}</td>
          <td><button className="cp-text-button" onClick={() => { setSelected(w.id); setNotice(''); }}>栏目规则</button></td>
        </tr>)}</tbody>
      </table>
      {!registry.length && <div className="cp-empty"><h3>还没有工作空间</h3></div>}
    </div>}
    {active && <><div className="ca-toolbar"><button onClick={() => setSelected('')}>返回工作空间列表</button></div><WorkspacePolicy key={active.id} workspace={active} api={api} onSaved={reload} /></>}
    {creating && <Drawer title="新建工作空间" onClose={() => setCreating(false)}>
      <form className="cp-detail-body cp-detail-form ca-form" onSubmit={event => {
        event.preventDefault(); const values = new FormData(event.currentTarget), id = String(values.get('id')); setBusy(true); setError('');
        api('/workspaces', 'POST', { baseRevision: 0, workspace: { id, name: values.get('name'), siteId: values.get('siteId') || null, sections: [{ id: values.get('sectionId'), name: values.get('sectionName'), policy: { version: 1, instructions: values.get('instructions') || '', targets: [] } }] } })
          .then(async () => { await reload(); setCreating(false); setSelected(id); setNotice('工作空间已建立，可配置栏目与发布渠道后投入生产'); }).catch(e => setError(message(e))).finally(() => setBusy(false));
      }}>
        <h2>建立工作空间</h2>
        <label>名称<input name="name" required /></label>
        <label>稳定标识<input name="id" required pattern="[a-zA-Z0-9][a-zA-Z0-9._:-]*" /></label>
        <label>对应站点标识<input name="siteId" /></label>
        <label>首个栏目名称<input name="sectionName" required /></label>
        <label>首个栏目标识<input name="sectionId" required /></label>
        <label>写作要求<textarea name="instructions" rows={5} /></label>
        {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
        <footer><button className="cp-primary" disabled={busy}>创建</button></footer>
      </form>
    </Drawer>}
  </section>;
}

function Account() {
  const user = useUser(), fetch = useFetch(), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const logout = () => { setBusy(true); setError(''); fetch('/user/logout', { method: 'POST' }).then(() => { window.location.href = '/'; }).catch(e => { setError(message(e)); setBusy(false); }); };
  return <section aria-label="账号">
    <div className="cp-section-heading"><div><h2>账号</h2><p>这个中心只有负责人一个账号。执行设备使用各自的连接凭据，不使用账号密码。</p></div></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    <dl className="cp-facts ca-facts"><dt>登录邮箱</dt><dd>{user?.email || '—'}</dd><dt>组织编号</dt><dd>{user?.orgId || '—'}</dd></dl>
    <div className="ca-toolbar"><button disabled={busy} onClick={logout}>退出登录</button></div>
  </section>;
}

export function SettingsPanel({ api, registry, reloadRegistry, initialSection = 'devices', workspaceId }: { api: RssdApi; registry: Row[]; reloadRegistry: () => Promise<void>; initialSection?: SettingsSection; workspaceId?: string }) {
  const [section, setSection] = useState<SettingsSection>(initialSection);
  return <section className="ca-panel" aria-label="设置">
    <div className="cp-filter-row"><div className="cp-state-filters" aria-label="设置分类">{settingsSections.map(([id, name]) => <button key={id} aria-pressed={section === id} onClick={() => setSection(id)}>{name}</button>)}</div></div>
    {section === 'devices' && <Devices api={api} registry={registry} />}
    {section === 'workspaces' && <Workspaces api={api} registry={registry} reload={reloadRegistry} />}
    {section === 'personas' && <PersonaLibrary api={api} registry={registry} />}
    {section === 'health' && <CenterHealth api={api} />}
    {section === 'guestbooks' && <GuestbookModeration api={api} workspaceId={workspaceId || ''} />}
    {section === 'labels' && <CenterLabels api={api} />}
    {section === 'account' && <Account />}
  </section>;
}
