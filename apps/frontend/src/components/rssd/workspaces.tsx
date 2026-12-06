'use client';
// The workspaces board: every workspace with its sections and site, and the
// section rules of one. A workspace is created here.
import { useState } from 'react';
import { Drawer } from './view/center/preview/parts';
import type { RssdApi } from './api';
import { WorkspacePolicy } from './configuration';
import './center-admin.css';

type Row = Record<string, any>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function WorkspacesBoard({ api, registry, reload }: { api: RssdApi; registry: Row[]; reload: () => Promise<void> }) {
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
