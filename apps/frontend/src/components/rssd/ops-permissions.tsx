'use client';
// Owner controls for operations messages (rssd/OPS-MESSAGES.md): whether a device receives them, which devices
// it may send them to, and the webhook that wakes the receiving routine. The webhook key is write-only.
import { useEffect, useState } from 'react';
import type { RssdApi } from './api';

type Row = Record<string, any>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const activeOps = (worker: Row, operation: 'opsReceive' | 'opsDispatch') =>
  (worker.grants || []).filter((grant: Row) => grant.operation === operation && !grant.revokedAt);
export function opsSummary(worker: Row) {
  const parts = [];
  if (activeOps(worker, 'opsReceive').length) parts.push('接收运维消息');
  const targets = new Set(activeOps(worker, 'opsDispatch').flatMap((grant: Row) => grant.destinationIds));
  if (targets.size) parts.push(`可向 ${targets.size} 台设备发运维消息`);
  return parts.length ? ' · ' + parts.join(' · ') : '';
}

export function OpsPermissions({ api, worker, workers, onSaved }: { api: RssdApi; worker: Row; workers: Row[]; onSaved: (notice: string) => Promise<void> }) {
  const [hook, setHook] = useState<Row | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const receiving = activeOps(worker, 'opsReceive'), dispatching = activeOps(worker, 'opsDispatch');
  const others = workers.filter(row => row.id !== worker.id && !row.revokedAt);
  const name = (target: string) => others.find(row => 'worker:' + row.id === target)?.name || target.replace(/^worker:/, '');
  useEffect(() => { api('/workers/' + worker.id + '/ops-webhook').then(setHook).catch(e => setError(message(e))); }, [api, worker.id]);
  const run = (work: () => Promise<void>) => { setBusy(true); setError(''); work().catch(e => setError(message(e))).finally(() => setBusy(false)); };
  const grant = (operation: string, destinationIds: string[], notice: string) => run(async () => {
    await api('/workers/' + worker.id + '/grants', 'POST', { requestId: crypto.randomUUID(), operation, workspaceIds: [], destinationIds });
    await onSaved(notice);
  });
  const revoke = (grantId: string, notice: string) => run(async () => {
    await api('/workers/' + worker.id + '/grants/' + grantId + '/revoke', 'POST', { requestId: crypto.randomUUID() });
    await onSaved(notice);
  });
  return <section className="cp-detail-body cp-detail-form ca-form" aria-label="运维消息">
    <h3>运维消息</h3>
    <p className="cp-muted">只用于固定的维护动作：安装官方包、续跑本设备认领的需求、回报状态。不能用来写稿或发布。</p>
    <fieldset><legend>接收</legend>
      {receiving.length
        ? <div className="ca-row-actions"><span>这台设备会接收发给它的运维消息。</span><button type="button" className="cp-text-button" disabled={busy} onClick={() => revoke(receiving[0].id, '已停止接收运维消息。')}>停止接收</button></div>
        : <div className="ca-row-actions"><span className="cp-muted">不接收运维消息。</span><button type="button" className="cp-text-button" disabled={busy} onClick={() => grant('opsReceive', [], '这台设备开始接收运维消息。')}>允许接收</button></div>}
    </fieldset>
    <fieldset><legend>发送</legend>
      {dispatching.map((row: Row) => <div className="ca-row-actions" key={row.id}>
        <span>可以发给：{row.destinationIds.map(name).join('、')}</span>
        <button type="button" className="cp-text-button" disabled={busy} onClick={() => revoke(row.id, '已收回发送运维消息的权限。')}>收回</button>
      </div>)}
      {!dispatching.length && <p className="cp-muted">不能发运维消息。</p>}
      <form className="ca-row-actions" onSubmit={event => {
        event.preventDefault(); const targets = new FormData(event.currentTarget).getAll('targets').map(String);
        if (targets.length) grant('opsDispatch', targets.map(id => 'worker:' + id), '已授予发送运维消息的权限。');
      }}>
        {others.filter(row => activeOps(row, 'opsReceive').length).map(row => <label className="ca-check" key={row.id}><input type="checkbox" name="targets" value={row.id} />{row.name}</label>)}
        {!others.some(row => activeOps(row, 'opsReceive').length) && <span className="cp-muted">先给接收的设备打开「允许接收」。</span>}
        <button className="cp-text-button" disabled={busy}>授予发送</button>
      </form>
    </fieldset>
    {receiving.length > 0 && <fieldset><legend>推送</legend>
      <p className="cp-muted">{hook?.hasKey ? `已设置：${hook.url}${hook.enabled ? '' : '（已停用）'}。密钥不会再显示。` : '未设置。没有推送时，设备在下一次例行运行时自己来取。'}</p>
      <form onSubmit={event => {
        event.preventDefault(); const values = new FormData(event.currentTarget);
        const body: Row = { url: values.get('url'), enabled: values.get('enabled') === 'on' };
        if (values.get('key')) body.key = values.get('key');
        run(async () => { setHook(await api('/workers/' + worker.id + '/ops-webhook', 'PUT', body)); await onSaved('推送设置已保存。'); });
      }}>
        <label>Webhook 地址<input name="url" type="url" required defaultValue={hook?.url || ''} placeholder="https://…" /></label>
        <label>密钥<input name="key" type="password" autoComplete="off" required={!hook?.hasKey} placeholder={hook?.hasKey ? '留空则保持不变' : ''} /></label>
        <label className="ca-check"><input name="enabled" type="checkbox" defaultChecked={hook ? hook.enabled !== false : true} />启用推送</label>
        <footer><button className="cp-primary" disabled={busy}>保存推送</button></footer>
      </form>
    </fieldset>}
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
  </section>;
}
