'use client';
// Compliance records (合规记录) of the sites' AI, as the owner reads them: what the model service refused for its
// content, the copies kept for security review, and one line for each call. The lists carry nobody's words. Those are
// read one record at a time, and the Center records each reading. See "Compliance records" in rssd/SITE-SERVICES.md.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Drawer } from './view/center/preview/parts';
import type { RssdApi } from './api';
import { when } from './site-accounts';

type Row = Record<string, any>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
// Who a request came from, by the kind the Center records.
export const callers: Row = { visitor: '匿名访客', account: '登录用户', 'platform:linuxdo': 'LINUX DO 微应用用户' };
// How long the records have to be kept while a site has them on. The Center refuses less (rssd/site-records.cjs).
const LEAST = 183;

type Kind = 'refusals' | 'reviews' | 'calls';
const kinds: Record<Kind, { title: string; note: string }> = {
  refusals: { title: '拒答记录', note: '没通过内容审核的提问，和已经生成的那部分回答。每次打开正文都会记下是谁、什么时候、看了哪条。选好起止日期可以导出成表格文件（CSV）。' },
  reviews: { title: '审核副本', note: '只有最近 30 天的。意识流输入不留正文，自带密钥的请求也不留，所以这里没有它们。账号注销时，它的副本一起删除。每次打开正文都会记下是谁、什么时候、看了哪条。' },
  calls: { title: '调用日志', note: '每次调用模型记一行，没有正文。被次数上限挡下的请求没有到模型那里，这里没有。' },
};
const stages: Row = { input: '提问', output: '回答', unknown: '服务没有说明' };
const outcomes: Row = { answered: '已回答', refused: '拒答', failed: '失败', interrupted: '中断' };
const causes: Row = { caller_left: '对方离开了', upstream_stopped: '模型服务中断', upstream_silent: '模型服务没有响应', time_limit: '超过时限', too_large: '回答太大' };
const count = (value: number | null) => (value === null ? '—' : value.toLocaleString('zh-CN'));
const gone = (row: Row) => row.account?.status === 'gone';
const nameOf = (row: Row) => (gone(row) ? '已注销的账号' : row.account ? row.account.email || row.account.label || row.account.id : `${callers[row.callerKind] || row.callerKind} ${row.caller}`);
const asideOf = (row: Row) => [gone(row) && row.account.id, row.account?.status === 'disabled' && '已停用', row.account && (row.client ? '客户端 ' + row.client : '网页'), row.source === 'typing' && '意识流输入', row.ownKey && '自带密钥'].filter(Boolean).join(' · ');

// The columns of an exported file. Its times are those of the site, as on this page, and once more in UTC.
const columns = (timezone: string): [string, (row: Row) => unknown][] => [
  ['编号', row => row.id], [`时间（${timezone}）`, row => when(row.at, timezone)], ['时间（UTC）', row => row.at], ['来自', row => (gone(row) ? '已注销的账号' : callers[row.callerKind] || row.callerKind)],
  ['账号编号', row => row.account?.id], ['邮箱', row => row.account?.email], ['第三方登录名', row => row.account?.label], ['访客标识', row => row.caller], ['客户端', row => row.client],
  ['IP', row => row.ip], ['源端口', row => row.port], ['模型', row => row.model], ['自带密钥', row => (row.ownKey ? '是' : '否')], ['意识流输入', row => (row.source === 'typing' ? '是' : '否')],
  ['没通过的是', row => stages[row.stage]], ['错误码', row => row.code], ['提问', row => row.question], ['已经生成的回答', row => row.answer],
];
// These are strangers' words, and a spreadsheet runs a cell that begins like a formula. An apostrophe in front keeps it text.
const cell = (value: unknown) => { const text = String(value ?? ''); return '"' + (/^[=+\-@＝＋－＠\t\r\n]/.test(text) ? "'" : '') + text.replace(/"/g, '""') + '"'; };
/** Refusals as a file for a spreadsheet. It opens with the mark by which Excel knows UTF-8. */
export const refusalsFile = (rows: Row[], timezone: string) => '\uFEFF' + [columns(timezone).map(([title]) => title), ...rows.map(row => columns(timezone).map(([, value]) => value(row)))].map(line => line.map(cell).join(',') + '\r\n').join('');
function saveFile(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' })), link = document.createElement('a');
  link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
// Asks for refusals with their words until the Center has no more of them, and hands them over as one file.
async function exportRefusals(api: RssdApi, { siteId, timezone }: Row, wanted: Row, name: string) {
  const rows: Row[] = [];
  for (let after: string | null | undefined; after !== null; ) {
    const page: Row = await api('/site-services/' + encodeURIComponent(siteId) + '/compliance/refusals/export', 'POST', { ...wanted, ...(after ? { after } : {}) });
    rows.push(...page.items); after = page.next;
  }
  if (rows.length) saveFile(`${siteId}-拒答记录-${name}.csv`, refusalsFile(rows, timezone));
  return rows.length;
}

/** The switch of one site, with what it starts. */
function SwitchDrawer({ api, site, days, onClose, onSaved }: { api: RssdApi; site: Row; days: number | null; onClose: () => void; onSaved: (notice: string) => Promise<unknown> }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), short = !site.compliance && (days === null || days < LEAST);
  const submit = (enabled: boolean) => {
    setBusy(true); setError('');
    api('/site-services/' + encodeURIComponent(site.siteId) + '/compliance', 'POST', { enabled })
      .then(async () => { await onSaved(`${site.siteId} 的合规记录已${enabled ? '打开' : '关闭'}`); onClose(); })
      .catch(e => setError(message(e))).finally(() => setBusy(false));
  };
  return <Drawer title="合规记录" onClose={onClose}>
    <div className="cp-detail-body">
      <h2>{site.siteId} 的合规记录</h2>
      <p>打开以后，本站的 AI 会留下三样记录：</p>
      <ul>
        <li>拒答记录：没通过内容审核的提问，和已经生成的那部分回答。</li>
        <li>审核副本：每次的提问和回答，固定留 30 天，不进备份。</li>
        <li>调用日志：每次调用的时间、账号、IP、端口、模型、结果和用量，没有正文。</li>
      </ul>
      {short && <p className="cp-notice">{days === null ? '还没有定保存期限' : `现在的保存期限是 ${days} 天`}。先把它设成 {LEAST} 天或更长，再来打开。</p>}
      {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
      <form className="cp-detail-form ca-form" onSubmit={event => { event.preventDefault(); submit(new FormData(event.currentTarget).get('enabled') === 'on'); }}>
        <fieldset><legend>开关</legend>
          <label className="ca-check"><input type="checkbox" name="enabled" defaultChecked={Boolean(site.compliance)} disabled={short} />打开合规记录</label>
          <small>新版隐私说明公开以后再打开。关掉以后不再写新的，已有的到期删除。</small>
          <small>拒答记录和调用日志留多久，由本页最下面的“记录的保存期限”决定，不能少于 {LEAST} 天。</small>
        </fieldset>
        <footer><button className="cp-primary" disabled={busy || short}>保存</button></footer>
      </form>
    </div>
  </Drawer>;
}

/** One refusal or one review copy with its words. */
function RecordDrawer({ api, site, kind, id, onAccount, onClose }: { api: RssdApi; site: Row; kind: Kind; id: number; onAccount: (id: string) => void; onClose: () => void }) {
  const [row, setRow] = useState<Row | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), refusal = kind === 'refusals', siteId: string = site.siteId;
  useEffect(() => {
    let live = true;
    api('/site-services/' + encodeURIComponent(siteId) + '/compliance/' + kind + '/' + id).then(result => { if (live) setRow(result.item); }).catch(e => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [api, siteId, kind, id]);
  const save = () => { setBusy(true); setError(''); exportRefusals(api, site, { id }, String(id)).catch(e => setError(message(e))).finally(() => setBusy(false)); };
  const said = (text: string, none: string) => (text ? <p className="ca-said">{text}</p> : <p className="cp-muted">{none}</p>);
  return <Drawer title={kinds[kind].title} onClose={onClose}>
    <div className="cp-detail-body">
      <h2>{siteId} · 第 {id} 条</h2>
      {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
      {!row && !error && <p className="cp-muted">正在读取…</p>}
      {row && <>
        <dl className="cp-facts">
          <dt>时间</dt><dd>{when(row.at, site.timezone)}</dd>
          <dt>来自</dt><dd>{nameOf(row)}{asideOf(row) && ' · ' + asideOf(row)}</dd>
          {refusal && <><dt>IP</dt><dd>{row.ip}{row.port !== null && ` · 端口 ${row.port}`}</dd></>}
          <dt>模型</dt><dd>{row.model}</dd>
          {refusal && <><dt>没通过的是</dt><dd>{stages[row.stage] || row.stage}</dd><dt>错误码</dt><dd>{row.code}</dd></>}
        </dl>
        <section><h3>提问</h3>{said(row.question, row.ownKey ? '自带密钥的请求不留正文。' : '没有文字。')}</section>
        <section><h3>{refusal ? '已经生成的回答' : '回答'}</h3>{said(row.answer, row.ownKey ? '自带密钥的请求不留正文。' : refusal ? '还没有生成。' : '没有文字。')}</section>
        <div className="ca-actions">
          {refusal && <button disabled={busy} onClick={save}>导出这一条</button>}
          {row.account && !gone(row) && <button onClick={() => { onClose(); onAccount(row.account.id); }}>查看账号</button>}
        </div>
      </>}
    </div>
  </Drawer>;
}

/** The records of one site: one list at a time, the newest first, fifty to a page as the Center gives them. */
function Lists({ api, site, onAccount, onClose }: { api: RssdApi; site: Row; onAccount: (id: string) => void; onClose: () => void }) {
  const siteId = site.siteId, base = '/site-services/' + encodeURIComponent(siteId) + '/compliance/';
  // `turned`: where each page after the first begins, as the Center gave it.
  const [kind, setKind] = useState<Kind>('refusals'), [wanted, setWanted] = useState<Row>({}), [turned, setTurned] = useState<string[]>([]);
  const [read, setRead] = useState<{ path: string; page?: Row; error?: string } | null>(null), [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), top = useRef<HTMLElement>(null);
  const query = String(new URLSearchParams([...Object.entries(wanted), ...turned.slice(-1).map(before => ['before', before])] as [string, string][])), path = base + kind + (query && '?' + query);
  useEffect(() => {
    let live = true;
    api(path).then(page => { if (live) setRead({ path, page }); }).catch(e => { if (live) setRead({ path, error: message(e) }); });
    return () => { live = false; };
  }, [api, path]);
  // What was read for another list, filter or page is not shown under this one's name.
  const now = read?.path === path ? read : null, rows: Row[] = now?.page?.items || [], next = now?.page?.next;
  const filled = (form: HTMLFormElement): Row => { const values = new FormData(form); return Object.fromEntries(['account', 'from', 'to'].map(key => [key, String(values.get(key) || '').trim()]).filter(([, value]) => value)); };
  const show = (change: () => void) => { setNotice(''); setError(''); setTurned([]); change(); };
  const turn = (to: string[]) => { setTurned(to); top.current?.scrollIntoView?.({ block: 'start' }); };
  const save = (form: HTMLFormElement) => {
    const range = filled(form); setNotice(''); setError('');
    if (!range.from || !range.to) { setError('先选好起止日期，再导出。'); return; }
    setBusy(true);
    exportRefusals(api, site, range, range.from + '至' + range.to).then(saved => setNotice(saved ? `已导出 ${saved.toLocaleString('zh-CN')} 条拒答记录` : '这段时间没有拒答记录，没有可以导出的。')).catch(e => setError(message(e))).finally(() => setBusy(false));
  };
  const person = (row: Row) => <>{row.account && !gone(row) ? <button className="cp-task-title" onClick={() => onAccount(row.account.id)}>{nameOf(row)}</button> : nameOf(row)}{asideOf(row) && <small>{asideOf(row)}</small>}</>;
  const time = (row: Row) => <time>{when(row.at, site.timezone)}</time>;
  const address = (row: Row) => <>{row.ip}{row.port !== null && <small>端口 {row.port}</small>}</>;
  const reader = (row: Row) => <button className="cp-text-button" aria-label={`查看第 ${row.id} 条`} onClick={() => setOpen(row.id)}>查看</button>;
  // Each list's columns: the title, whether it is as wide as its content, and the cell.
  const tables: Record<Kind, [string, boolean, (row: Row) => ReactNode][]> = {
    refusals: [['来自', false, person], ['时间', true, time], ['IP', true, address], ['模型', true, row => row.model], ['没通过的是', true, row => <>{stages[row.stage] || row.stage}<small>{row.code}</small></>], ['提问字数', true, row => count(row.questionChars)], ['操作', true, reader]],
    reviews: [['来自', false, person], ['时间', true, time], ['模型', true, row => row.model], ['提问字数', true, row => count(row.questionChars)], ['回答字数', true, row => count(row.answerChars)], ['操作', true, reader]],
    calls: [['来自', false, person], ['时间', true, time], ['IP', true, address], ['模型', true, row => row.model], ['结果', true, row => <>{outcomes[row.outcome] || row.outcome}{row.code && <small>{causes[row.code] || row.code}</small>}</>], ['输入 token', true, row => count(row.inputTokens)], ['输出 token', true, row => count(row.outputTokens)], ['耗时', true, row => (row.ms / 1000).toFixed(1) + ' 秒']],
  };
  return <section aria-label={siteId + ' 的合规记录'} ref={top}>
    <div className="cp-section-heading"><div><h4>{siteId} 的合规记录</h4><p>日期和时间按本站的时区（{site.timezone}）。</p></div><button onClick={onClose}>收起</button></div>
    <div className="cp-filter-row">
      <div className="cp-state-filters" aria-label="记录的种类">{(Object.keys(kinds) as Kind[]).map(id => <button key={id} aria-pressed={kind === id} onClick={() => show(() => setKind(id))}>{kinds[id].title}</button>)}</div>
      <form className="ca-record-filter" aria-label="查找记录" onSubmit={event => { event.preventDefault(); const range = filled(event.currentTarget); show(() => setWanted(range)); }}>
        <label className="cp-search"><input name="account" type="search" aria-label="账号" maxLength={254} placeholder="邮箱或账号编号" /></label>
        <input name="from" type="date" aria-label="从哪天" /><span>至</span><input name="to" type="date" aria-label="到哪天" />
        <button>查找</button>
        {kind === 'refusals' && <button type="button" disabled={busy} onClick={event => save(event.currentTarget.form!)}>{busy ? '正在导出…' : '导出'}</button>}
      </form>
    </div>
    {(error || now?.error) && <p role="alert" className="cp-notice ca-error">{error || now?.error}</p>}
    {notice && <p role="status" className="cp-notice">{notice}</p>}
    <div className="cp-table-wrap">
      {rows.length > 0 && <table className="cp-demands-table">
        <thead><tr>{tables[kind].map(([title, fit]) => <th key={title} className={fit ? 'cp-fit' : undefined}>{title}</th>)}</tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}>{tables[kind].map(([title, , render]) => <td key={title}>{render(row)}</td>)}</tr>)}</tbody>
      </table>}
      {now?.page && !rows.length && <div className="cp-empty"><h3>{query ? '没有符合条件的' : '还没有'}{kinds[kind].title}</h3>{!site.compliance && <p>本站没有打开合规记录。</p>}</div>}
      {!now && <div className="cp-empty"><h3>正在读取…</h3></div>}
    </div>
    {(turned.length > 0 || next) && <div className="ca-actions ca-pager" role="navigation" aria-label="翻页">
      <button disabled={!turned.length} onClick={() => turn(turned.slice(0, -1))}>上一页</button><span>第 {turned.length + 1} 页</span><button disabled={!next} onClick={() => turn([...turned, next])}>下一页</button>
    </div>}
    <p className="ca-note">{kinds[kind].note}</p>
    {open !== null && <RecordDrawer api={api} site={site} kind={kind} id={open} onAccount={onAccount} onClose={() => setOpen(null)} />}
  </section>;
}

/** `days`: how long the organization keeps its records, or null. `onAccount` shows an account by its id. */
export function SiteCompliance({ api, sites, days, onSaved, onAccount }: { api: RssdApi; sites: Row[]; days: number | null; onSaved: (notice: string) => Promise<unknown>; onAccount: (id: string) => void }) {
  const [setting, setSetting] = useState<string | null>(null), [reading, setReading] = useState<string | null>(null);
  const find = (id: string | null) => sites.find(site => site.siteId === id), changed = find(setting), read = find(reading);
  return <section aria-label="合规记录">
    <div className="cp-section-heading"><div><h3>合规记录</h3><p>给安全审核和查故障用：没通过内容审核的提问、最近 30 天的问答副本、每次调用的时间和地址。按站点打开，只有你能看。</p></div></div>
    <div className="cp-table-wrap">
      <table className="cp-demands-table">
        <thead><tr><th>站点</th><th className="cp-fit">合规记录</th><th className="cp-fit">操作</th></tr></thead>
        <tbody>{sites.map(site => <tr key={site.siteId}>
          <td><strong>{site.siteId}</strong></td>
          <td><span className="cp-state">{site.compliance ? '已打开' : '没有打开'}</span></td>
          <td><span className="ca-row-actions"><button className="cp-text-button" aria-expanded={reading === site.siteId} onClick={() => setReading(reading === site.siteId ? null : site.siteId)}>查看记录</button><button className="cp-text-button" onClick={() => setSetting(site.siteId)}>记录设置</button></span></td>
        </tr>)}</tbody>
      </table>
    </div>
    {read && <Lists key={read.siteId} api={api} site={read} onAccount={onAccount} onClose={() => setReading(null)} />}
    {changed && <SwitchDrawer api={api} site={changed} days={days} onClose={() => setSetting(null)} onSaved={onSaved} />}
  </section>;
}
