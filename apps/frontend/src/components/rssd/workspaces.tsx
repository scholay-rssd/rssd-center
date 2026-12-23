'use client';
// The workspaces board: every workspace with where its work stands, one
// workspace's own board (sections, work in hand, recent publications, its
// site), and its section rules. A workspace is created here.
import { useEffect, useState } from 'react';
import { Drawer } from './view/center/preview/parts';
import { WorkspaceIcon } from './view/center/preview/PreviewIcons';
import Icon from './view/components/Icon';
import type { RssdApi } from './api';
import { WorkspacePolicy } from './configuration';
import { VOICE_MODE_NAMES, voiceModeOf } from './persona-voice';
import './center-admin.css';

type Row = Record<string, any>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const when = (value?: string) => value ? new Date(value).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const count = (n: number) => Math.round(n || 0).toLocaleString('zh-CN');
const demandStates: Record<string, string> = { queued: '待领取', claimed: '进行中', blocked: '待处理', completed: '已交稿' };
const publicationStates: Record<string, string> = { queued: '已排期', dispatching: '发布中', published: '已发布', legacy_published: '已发布', failed: '发布失败' };

/** Where one workspace's work stands, from the overview the Center already gave. */
function standing(overview: Row | null, id: string) {
  const of = (state: string) => (overview?.counts || []).filter((r: Row) => r.workspaceId === id && r.state === state).reduce((n: number, r: Row) => n + r.count, 0);
  const goals: Row[] = (overview?.goals || []).filter((g: Row) => g.workspaceId === id);
  return { queued: of('queued'), claimed: of('claimed'), blocked: of('blocked'), goals,
    target: goals.reduce((n, g) => n + g.payload.target, 0), completed: goals.reduce((n, g) => n + g.completed, 0),
    works: (overview?.works || []).find((w: Row) => w.workspaceId === id)?.count || 0 };
}

/** One workspace's board. Each part is read on its own, so one that cannot be read does not hide the rest. */
function WorkspaceBoard({ api, workspace, overview, onGoals }: { api: RssdApi; workspace: Row; overview: Row | null; onGoals?: (workspaceId: string) => void }) {
  const [hand, setHand] = useState<Row[] | null>(null), [published, setPublished] = useState<Row[] | null>(null), [site, setSite] = useState<Row | null>(null), [error, setError] = useState('');
  useEffect(() => {
    let live = true; setHand(null); setPublished(null); setSite(null); setError('');
    const id = encodeURIComponent(workspace.id), fail = (e: unknown) => { if (live) setError(message(e)); };
    api(`/demands?workspaceId=${id}&states=claimed,blocked&limit=20`).then(rows => { if (live) setHand(rows); }).catch(e => { fail(e); if (live) setHand([]); });
    api(`/publications?workspaceId=${id}&limit=8`).then(rows => { if (live) setPublished(rows); }).catch(e => { fail(e); if (live) setPublished([]); });
    // Site figures are an extra: a Center without metrics simply shows none.
    if (workspace.siteId) api('/metrics/overview?days=7').then(value => { if (live) setSite((value.sites || []).find((s: Row) => s.siteId === workspace.siteId) || null); }).catch(() => {});
    return () => { live = false; };
  }, [api, workspace.id, workspace.siteId]);
  const state = standing(overview, workspace.id), sectionName = (id: string) => workspace.sections.find((s: Row) => s.id === id)?.name || id;
  return <>
    <dl className="ca-board-facts">
      <div><dt>本周期交稿 / 目标</dt><dd>{state.completed} <span>/ {state.target}</span></dd><small>{state.goals.length ? `${state.goals.filter(g => g.payload.enabled).length} 个目标已启用，共 ${state.goals.length} 个` : '尚未设置生产目标'}</small></div>
      <div><dt>待领取</dt><dd>{state.queued}</dd><small>已准备任务说明</small></div>
      <div><dt>进行中 / 待处理</dt><dd>{state.claimed} <span>/ {state.blocked}</span></dd><small>已认领的需求，和停下等处理的需求</small></div>
      <div><dt>作品</dt><dd>{count(state.works)}</dd><small>{site ? `站点近 7 天浏览 ${count(site.current.views)}` : workspace.siteId ? `站点 ${workspace.siteId}` : '尚未关联站点'}</small></div>
    </dl>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    <div className="cp-section-heading"><h3>栏目</h3>{onGoals && <button className="cp-text-button" onClick={() => onGoals(workspace.id)}>调整生产目标</button>}</div>
    <div className="cp-table-wrap">
      <table className="cp-demands-table" aria-label="栏目">
        <thead><tr><th>栏目</th><th className="cp-fit">本周期目标</th><th className="cp-fit">已交稿</th><th className="cp-fit">在途</th><th className="cp-fit">人格</th><th>发布去向</th></tr></thead>
        <tbody>{workspace.sections.map((s: Row) => {
          const goals = state.goals.filter(g => g.sectionId === s.id), sum = (key: string) => goals.reduce((n, g) => n + (g[key] || 0), 0);
          return <tr key={s.id}>
            <td><strong>{s.name}</strong><small>{s.id}</small></td>
            <td>{goals.length ? <>{goals.reduce((n, g) => n + g.payload.target, 0)} 篇{goals.every(g => !g.payload.enabled) && <small>已暂停</small>}</> : <span className="cp-muted">未设目标</span>}</td>
            <td>{goals.length ? sum('completed') : '—'}</td>
            <td>{goals.length ? sum('pending') : '—'}</td>
            <td>{VOICE_MODE_NAMES[voiceModeOf(s.policy)]}</td>
            <td>{s.policy?.targets?.length ? `${s.policy.targets.length} 个去向` : <span className="cp-muted">未设置</span>}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    <div className="cp-section-heading"><h3>正在进行的需求</h3></div>
    <div className="cp-table-wrap">
      <table className="cp-demands-table" aria-label="正在进行的需求">
        <thead><tr><th>选题</th><th className="cp-fit">栏目</th><th className="cp-fit">状态</th><th className="cp-fit">执行设备</th><th className="cp-fit">最近变动</th></tr></thead>
        <tbody>{(hand || []).map(d => <tr key={d.id}>
          <td><strong>{d.title}</strong></td><td>{sectionName(d.sectionId)}</td>
          <td><span className={'cp-state cp-' + d.state}>{demandStates[d.state] || d.state}</span></td>
          <td>{d.workerId || '—'}</td><td><time>{when(d.updatedAt)}</time></td>
        </tr>)}</tbody>
      </table>
      {!hand && <div className="cp-empty"><h3>正在读取…</h3></div>}
      {hand && !hand.length && <p className="cp-empty">没有已认领或待处理的需求。</p>}
    </div>
    <div className="cp-section-heading"><h3>最近发布</h3></div>
    <div className="cp-table-wrap">
      <table className="cp-demands-table" aria-label="最近发布">
        <thead><tr><th>作品</th><th className="cp-fit">语言</th><th className="cp-fit">去向</th><th className="cp-fit">状态</th><th className="cp-fit">时间</th></tr></thead>
        <tbody>{(published || []).map(row => <tr key={row.id}>
          <td><strong>{row.title || row.workId}</strong>{row.error && <small>{typeof row.error === 'string' ? row.error : row.error.message}</small>}</td><td>{row.locale}</td><td>{row.destinationId}</td>
          <td><span className={'cp-state' + (row.state === 'failed' ? ' cp-blocked' : '')}>{publicationStates[row.state] || row.state}</span></td>
          <td><time>{when(row.updatedAt || row.createdAt)}</time></td>
        </tr>)}</tbody>
      </table>
      {!published && <div className="cp-empty"><h3>正在读取…</h3></div>}
      {published && !published.length && <p className="cp-empty">这个工作空间还没有发布记录。</p>}
    </div>
  </>;
}

export function WorkspacesBoard({ api, registry, overview = null, reload, onGoals, initialWorkspace = '' }: { api: RssdApi; registry: Row[]; /** The Center's overview; without it the list shows no figures. */ overview?: Row | null; reload: () => Promise<void>; /** Open the goals of one workspace. */ onGoals?: (workspaceId: string) => void; initialWorkspace?: string }) {
  // One workspace is shown either as its board or as its section rules.
  const [selected, setSelected] = useState(initialWorkspace), [rules, setRules] = useState(false), [creating, setCreating] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const active = registry.find(w => w.id === selected);
  return <section aria-label="工作空间">
    <div className="cp-section-heading"><div><h2>{active ? active.name : '工作空间'}</h2><p>{active ? `${active.id} · ${active.siteId ? '站点 ' + active.siteId : '尚未关联站点'}${active.writable === false ? ' · 迁移核对中' : ''}` : '每个工作空间对应一个站点及其栏目。点开一个工作空间看它的进度、在途需求和最近发布；栏目规则决定写作要求和发布到哪些渠道。'}</p></div>
      <button className="cp-primary" disabled={busy} onClick={() => setCreating(true)}>新建工作空间</button></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {notice && <p role="status" className="cp-notice">{notice}</p>}
    {!active && <div className="ca-cards" aria-label="工作空间">
      {registry.map(w => {
        const state = standing(overview, w.id), figure = (n: number | string) => overview ? n : '…', open = (rules: boolean) => { setSelected(w.id); setRules(rules); setNotice(''); };
        return <article className="ca-item" key={w.id}>
          <header className="ca-item-head"><WorkspaceIcon workspaceId={w.id} name={w.name} size={36} />
            <div><button className="ca-item-title" onClick={() => open(false)}>{w.name}</button><small>{w.id}{w.siteId ? ' · ' + w.siteId : ''}</small></div>
            {w.writable === false && <span className="cp-state">迁移核对中</span>}</header>
          <ul className="ca-chips" aria-label="栏目">{w.sections.map((s: Row) => <li className="ca-chip" key={s.id}>{s.name}</li>)}</ul>
          {overview && (state.target ? <div className="cp-progress" aria-label="本周期交稿"><progress value={state.completed} max={Math.max(1, state.target)} /><span>{state.completed} / {state.target}</span></div> : <span className="ca-meta"><Icon name="circle" size={13} />未设生产目标</span>)}
          <dl className="ca-figures">
            <div><dt>待领取</dt><dd>{figure(state.queued)}</dd></div><div><dt>进行中</dt><dd>{figure(state.claimed)}</dd></div>
            <div><dt>待处理</dt><dd className={state.blocked > 0 ? 'ca-figure-alert' : undefined}>{figure(state.blocked)}</dd></div><div><dt>作品</dt><dd>{figure(count(state.works))}</dd></div>
          </dl>
          <footer className="ca-item-foot"><span className="ca-row-actions"><button className="cp-text-button" onClick={() => open(false)}>看板</button><button className="cp-text-button" onClick={() => open(true)}>栏目规则</button></span></footer>
        </article>;
      })}
      {!registry.length && <div className="cp-empty"><h3>还没有工作空间</h3></div>}
    </div>}
    {active && <>
      <div className="ca-toolbar"><button onClick={() => setSelected('')}>返回工作空间列表</button>
        <div className="cp-state-filters" aria-label="工作空间视图"><button aria-pressed={!rules} onClick={() => setRules(false)}>看板</button><button aria-pressed={rules} onClick={() => setRules(true)}>栏目规则</button></div></div>
      {rules ? <WorkspacePolicy key={active.id} workspace={active} api={api} onSaved={reload} /> : <WorkspaceBoard key={active.id} api={api} workspace={active} overview={overview} onGoals={onGoals} />}
    </>}
    {creating && <Drawer title="新建工作空间" onClose={() => setCreating(false)}>
      <form className="cp-detail-body cp-detail-form ca-form" onSubmit={event => {
        event.preventDefault(); const values = new FormData(event.currentTarget), id = String(values.get('id')); setBusy(true); setError('');
        api('/workspaces', 'POST', { baseRevision: 0, workspace: { id, name: values.get('name'), siteId: values.get('siteId') || null, sections: [{ id: values.get('sectionId'), name: values.get('sectionName'), policy: { version: 1, instructions: values.get('instructions') || '', targets: [] } }] } })
          .then(async () => { await reload(); setCreating(false); setSelected(id); setRules(true); setNotice('工作空间已建立，可配置栏目与发布渠道后投入生产'); }).catch(e => setError(message(e))).finally(() => setBusy(false));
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
