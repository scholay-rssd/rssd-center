'use client';
// The "site services" section of settings: the sites that reach the Center
// through their own domain, the AI upstream they share, each site's AI
// settings and usage, its accounts, the device relay and storage its clients
// use, its compliance records, and how long all of them keep their records.
// See rssd/SITE-SERVICES.md.
import { useCallback, useEffect, useState } from 'react';
import { Drawer } from './view/center/preview/parts';
import type { RssdApi } from './api';
import { SiteAccounts } from './site-accounts';
import { callers, SiteCompliance } from './site-compliance';

type Row = Record<string, any>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const lines = (text: string) => text.split(/[\n,]/).map(line => line.trim()).filter(Boolean);
const limits: [string, string, number][] = [
  ['dailySignedIn', '登录用户每天', 0], ['dailyMember', '会员每天', 0], ['dailyAnonymous', '匿名访客每天', 0], ['dailyAnonymousPerAddress', '同一地址的匿名访客每天合计', 0],
  ['perMinute', '每人每分钟', 1], ['maxOutputTokens', '单次回答最多 token', 1], ['maxConcurrent', '本站同时进行的回答', 1],
];
// Who a count of requests belongs to. A row from before callers had a kind says only whether an account asked.
const callerOf = (row: Row) => (row.ownKey ? '自带密钥 · ' : '') + (callers[row.callerKind || (row.signedIn ? 'account' : 'visitor')] || row.callerKind);
const defaults: Row = { dailySignedIn: 30, dailyMember: 200, dailyAnonymous: 3, dailyAnonymousPerAddress: 30, perMinute: 10, maxOutputTokens: 8192, maxConcurrent: 10, ownKey: false };
// Allowances counted over a period of the caller's own instead of over the site's day. Left empty, one is not in use.
const periods: [string, string][] = [['monthlySignedIn', '登录用户每月（30 天）'], ['memberFiveHours', '会员每 5 小时'], ['memberWeekly', '会员每周（7 天）'], ['memberMonthly', '会员每月（30 天）']];
const memberPeriods: [string, string][] = [['memberFiveHours', '5 小时'], ['memberWeekly', '周'], ['memberMonthly', '月']];
const nesting = '会员的三个周期一层套一层：每 5 小时的次数不能比每周的多，每周的不能比每月的多。';
// Marks a member period that allows less than a shorter one does, as the owner types, so the browser refuses the form at that field.
const checkPeriods = (form: HTMLFormElement) => {
  const fields = memberPeriods.map(([key]) => form.elements.namedItem(key) as HTMLInputElement), set = fields.filter(field => field.value.trim() !== '');
  fields.forEach(field => field.setCustomValidity(set.slice(0, Math.max(0, set.indexOf(field))).some(shorter => Number(shorter.value) > Number(field.value)) ? nesting : ''));
};
// How a site counts its callers, as the list says it: the periods in use, else the day.
const allowance = (s: Row) => {
  const set = (key: string) => s[key] ?? null, monthly = set('monthlySignedIn');
  const member = memberPeriods.filter(([key]) => set(key) !== null).map(([key, unit]) => `${key === 'memberMonthly' && monthly !== null ? Math.max(set(key), monthly) : set(key)}/${unit}`);
  return `登录 ${monthly === null ? s.dailySignedIn + '/天' : monthly + '/月'} · 会员 ${member.length ? member.join(' ') : Math.max(s.dailyMember ?? defaults.dailyMember, s.dailySignedIn) + '/天'} · 匿名 ${s.dailyAnonymous}/天`;
};

// The two services a site's clients use for their signed-in user: the device relay and storage. Each is a
// switch and a few whole numbers. A size is typed in KiB and sent in bytes.
type CloudName = 'relay' | 'storage';
type CloudField = [key: string, label: string, min: number, max: number, unit: number, hint?: string];
const cloud: Record<CloudName, { title: string; button: string; intro: string; fields: CloudField[]; notes: string[]; defaults: Row }> = {
  relay: {
    title: '设备间传递', button: '传递设置',
    intro: '同一个账号的设备之间互相传内容。内容由设备加密，Center 只暂存到对方设备取走，读不了。',
    fields: [
      ['maxEnvelopeBytes', '单条内容上限（KiB）', 1, 256, 1024],
      ['inboxEnvelopes', '每台设备最多暂存的条数', 1, 5000, 1],
      ['inboxBytes', '每台设备最多暂存的总量（KiB）', 1, 262144, 1024],
      ['keepDays', '最长暂存天数', 1, 7, 1],
      ['sendsPerMinute', '每个账号每分钟发送', 1, 600, 1],
      ['sendsPerDay', '每个账号每天发送', 1, 100000, 1],
    ],
    notes: ['对方设备取走并确认后，暂存的内容立即删除；没有取走的到期删除。', '发送需要会员。会员到期后不能再发，已经暂存的内容对方设备仍然可以取走。'],
    defaults: { maxEnvelopeBytes: 98304, inboxEnvelopes: 200, inboxBytes: 8388608, keepDays: 7, sendsPerMinute: 60, sendsPerDay: 2000 },
  },
  storage: {
    title: '同步存储', button: '同步设置',
    intro: '客户端把自己加密过的数据存在这里，同一个账号的其他设备取回。Center 只保存密文，读不了。',
    fields: [
      ['maxObjectBytes', '单个对象上限（KiB）', 1, 2048, 1024],
      ['maxObjects', '每个账号最多对象数', 1, 100000, 1],
      ['maxBytes', '每个账号最多占用（KiB）', 1, 1048576, 1024],
      ['keepLapsedDays', '会员到期后保留的天数', 0, 3650, 1, '到期后不能再写入，仍然可以读取；过了这些天，云端的密文全部删除。'],
      ['writesPerMinute', '每个账号每分钟写入', 1, 600, 1],
    ],
    notes: ['写入需要会员。删除的对象留 90 天记号，让其他设备知道它删了。', '用户可以在客户端清空自己的云端数据。'],
    defaults: { maxObjectBytes: 262144, maxObjects: 5000, maxBytes: 33554432, keepLapsedDays: 90, writesPerMinute: 60 },
  },
};
const stateOf = (service?: Row | null) => (!service ? '未设置' : service.enabled ? '已开通' : '未开通');
const sizeOf = (bytes: number) => (bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MiB' : Math.ceil(bytes / 1024) + ' KiB');

/** A credential the Center shows once: the owner copies it to where it is used. */
function Credential({ token, onDone }: { token: string; onDone: () => void }) {
  const [copied, setCopied] = useState('');
  return <>
    <p className="cp-notice"><strong>站点令牌只显示这一次。</strong></p>
    <p className="cp-muted">把它写进站点服务器的反向代理配置，由代理在转发 <code>/api/</code> 时附上。不要放进网页或应用。</p>
    <input aria-label="站点令牌" readOnly type="password" value={token} />
    {copied && <p role="status" className="cp-muted">{copied}</p>}
    <div className="ca-actions"><button onClick={() => void navigator.clipboard.writeText(token).then(() => setCopied('站点令牌已复制')).catch(() => setCopied('复制失败，请选择后复制'))}>复制令牌</button><button className="cp-primary" onClick={onDone}>完成</button></div>
  </>;
}

function AccessDrawer({ api, site, onClose, onSaved }: { api: RssdApi; site?: Row; onClose: () => void; onSaved: () => Promise<unknown> }) {
  const [token, setToken] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false), [rotate, setRotate] = useState(false);
  const submit = (values: FormData) => {
    setBusy(true); setError('');
    api('/site-services/' + encodeURIComponent(String(site?.siteId || values.get('siteId'))) + '/access', 'POST', { home: values.get('home'), timezone: values.get('timezone'), ...(rotate ? { rotate: true } : {}) })
      .then(async saved => { await onSaved(); if (saved.token) setToken(saved.token); else onClose(); })
      .catch(e => setError(message(e))).finally(() => setBusy(false));
  };
  return <Drawer title={site ? '站点登记' : '登记站点'} onClose={onClose}>
    <div className="cp-detail-body">
      <h2>{site ? site.siteId : '登记一个站点'}</h2>
      {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
      {token ? <Credential token={token} onDone={onClose} /> : <form className="cp-detail-form ca-form" onSubmit={event => { event.preventDefault(); submit(new FormData(event.currentTarget)); }}>
        {!site && <label>站点标识<input name="siteId" required pattern="[a-z0-9][a-z0-9-]{0,62}" placeholder="例如：xsiching" /><small>和站点配置里的 id 一致。</small></label>}
        <label>站点主页<input name="home" type="url" required defaultValue={site?.home} placeholder="https://example.com" /><small>只接受从这个地址的页面发来的请求。</small></label>
        <label>时区<input name="timezone" required defaultValue={site?.timezone || 'Asia/Shanghai'} /><small>每日次数按这个时区的零点重置。</small></label>
        {site && <label className="ca-check"><input type="checkbox" checked={rotate} onChange={event => setRotate(event.target.checked)} />同时更换站点令牌（旧令牌立即失效）</label>}
        <footer><button className="cp-primary" disabled={busy}>{site ? '保存' : '登记并生成令牌'}</button></footer>
      </form>}
    </div>
  </Drawer>;
}

function AiDrawer({ api, site, registry, upstream, onClose, onSaved }: { api: RssdApi; site: Row; registry: Row[]; upstream: Row | null; onClose: () => void; onSaved: (notice: string) => Promise<unknown> }) {
  const ai: Row | null = site.ai, saved: Row = { ...defaults, ...(ai?.settings || {}) }, linuxdo: Row = { enabled: false, appId: '', sandbox: false, daily: 100, ...(saved.platforms?.linuxdo || {}) };
  const [models, setModels] = useState<string>((saved.models || []).join('\n')), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const list = [...new Set(lines(models))];
  const submit = (values: FormData) => {
    const token = String(values.get('upstreamToken') || '');
    // A period left empty is sent as null: the site does not use it.
    const given = Object.fromEntries(periods.map(([key]) => { const text = String(values.get(key) ?? '').trim(); return [key, text === '' ? null : Number(text)]; })) as Row;
    const text = (key: string) => String(values.get(key) || '').trim() || null;
    const settings = { models: list, defaultModel: values.get('defaultModel'), visionModel: values.get('visionModel') || null, identity: text('identity'), disclosedModel: text('disclosedModel'), disclosedFiling: text('disclosedFiling'), ...Object.fromEntries(limits.map(([key]) => [key, Number(values.get(key))])), ...given, ownKey: values.get('ownKey') === 'on', promptScan: values.get('promptScan') === 'on' } as Row;
    // The platform is sent once the owner has given its application ID; until then the site has none.
    const appId = String(values.get('linuxdoAppId') || '').trim().toLowerCase();
    if (appId) settings.platforms = { linuxdo: { enabled: values.get('linuxdoEnabled') === 'on', appId, sandbox: values.get('linuxdoSandbox') === 'on', daily: Number(values.get('linuxdoDaily')) } };
    setBusy(true); setError('');
    api('/site-services/' + encodeURIComponent(site.siteId) + '/ai', 'POST', { workspaceId: values.get('workspaceId'), enabled: values.get('enabled') === 'on', settings, ...(token ? { upstreamToken: token } : {}) })
      .then(async result => { await onSaved(`${site.siteId} 的 AI 服务已${result.enabled ? '开通' : '保存，尚未开通'}`); onClose(); })
      .catch(e => setError(message(e))).finally(() => setBusy(false));
  };
  return <Drawer title="AI 服务" onClose={onClose}>
    <div className="cp-detail-body">
      <h2>{site.siteId} 的 AI 服务</h2>
      {!upstream && <p className="cp-notice">还没有设置 AI 上游，可以先保存设置，设好上游后再开通。</p>}
      {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
      <form className="cp-detail-form ca-form" onSubmit={event => { event.preventDefault(); submit(new FormData(event.currentTarget)); }}>
        <label className="ca-check"><input type="checkbox" name="enabled" defaultChecked={Boolean(ai?.enabled)} />开通</label>
        <label>所属工作空间<select name="workspaceId" required defaultValue={ai?.workspaceId || ''}><option value="" disabled>请选择</option>{registry.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
        <label>本站的上游令牌<input name="upstreamToken" type="password" autoComplete="off" required={!ai?.hasUpstreamToken} placeholder={ai?.hasUpstreamToken ? '已保存，留空则不改' : '上游为本站签发的密钥'} /><small>加密保存，保存后不再显示。本站的花费上限由上游按这把令牌控制。</small></label>
        <label>可用的模型<textarea name="models" required rows={3} value={models} onChange={event => setModels(event.target.value)} placeholder="每行一个上游的模型名" /></label>
        <label>默认模型<select name="defaultModel" required defaultValue={saved.defaultModel || ''} key={list.join('|')}>{list.map(model => <option key={model} value={model}>{model}</option>)}</select><small>请求没有指定模型，或指定了清单以外的模型时用它。</small></label>
        <label>识图模型<select name="visionModel" defaultValue={saved.visionModel || ''} key={'vision|' + list.join('|')}><option value="">不单独设置</option>{list.map(model => <option key={model} value={model}>{model}</option>)}</select><small>设了以后，带图片的请求一律用它，不带图片的请求不会用到它。</small></label>
        <label>身份说明<textarea name="identity" rows={3} maxLength={4000} defaultValue={saved.identity || ''} placeholder="例如：你是犀术AI。被问到身份时只说自己是犀术AI。" /><small>作为第一条系统说明放进本站每个请求，模型被问到“你是谁”时按它回答。访客自带密钥的请求不加。留空则不加。</small></label>
        <fieldset><legend>向用户公示的信息</legend>
          <label>模型名称<input name="disclosedModel" maxLength={100} defaultValue={saved.disclosedModel || ''} placeholder="留空表示没有" /></label>
          <label>备案号<input name="disclosedFiling" maxLength={100} defaultValue={saved.disclosedFiling || ''} placeholder="留空表示没有" /></label>
          <small>这两项是给用户看的文字，由本站的应用显示在自己的界面里。它们和上面实际使用的模型没有关联，Center 不核对，也不会把上面的模型名告诉应用。换了模型的提供方，或换成别家的模型，要把这两项一起换掉。</small>
        </fieldset>
        <fieldset><legend>次数和上限</legend>
          {limits.map(([key, label, min]) => <label key={key}>{label}<input name={key} type="number" required min={min} step={1} defaultValue={saved[key]} /></label>)}
          <small>匿名访客每天填 0 表示必须登录后才能使用。</small>
          <small>会员在“账号”里按站点手动发放。会员每天的次数不会比登录用户少：填得比登录用户小，就按登录用户的算。</small>
          <small>“次”指一次模型请求，不是一个问题。会调用工具的智能体应用回答一个问题要发好几次请求，这类站点要把每天和每分钟的次数设宽。</small>
        </fieldset>
        <fieldset onInput={event => checkPeriods(event.currentTarget.form!)}><legend>按周期计的次数</legend>
          {periods.map(([key, label]) => <label key={key}>{label}<input name={key} type="number" min={0} step={1} defaultValue={saved[key] ?? ''} placeholder="留空表示不用" /></label>)}
          <small>周期从这个人在周期里的第一次请求算起；时间到了，下一次请求开始新的周期。不按自然周、自然月。</small>
          <small>填了“登录用户每月”，没有会员的登录用户只按月计，不再按天。</small>
          <small>{nesting}一次请求要每个周期都有余量才放行。三个里填了任何一个，会员就只按填了的周期计，不再按天。会员每月的次数不会比登录用户每月的少。</small>
          <small>匿名访客始终按天计。</small>
        </fieldset>
        <fieldset><legend>LINUX DO 微应用</legend>
          <label className="ca-check"><input type="checkbox" name="linuxdoEnabled" defaultChecked={Boolean(linuxdo.enabled)} />接受本站在 LINUX DO 上的微应用调用</label>
          <label>微应用 ID<input name="linuxdoAppId" defaultValue={linuxdo.appId} pattern="[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}" placeholder="论坛分配的应用 ID，原样粘贴" autoComplete="off" /><small>留空表示本站没有微应用。微应用的接口地址要填本站主页下的 /api/ai/platform/linuxdo/chat。</small></label>
          <label>论坛用户每天<input name="linuxdoDaily" type="number" required min={0} step={1} defaultValue={linuxdo.daily} /><small>按论坛用户计，和登录用户、匿名访客各算各的。填 0 表示不代付，只接受自带密钥的请求。</small></label>
          <label className="ca-check"><input type="checkbox" name="linuxdoSandbox" defaultChecked={Boolean(linuxdo.sandbox)} />放行沙箱里的调用（只在调试和提审期间打开）</label>
        </fieldset>
        <label className="ca-check"><input type="checkbox" name="ownKey" defaultChecked={Boolean(saved.ownKey)} />允许访客使用自己的密钥（只发往上游设置里列出的地址，不占本站次数）</label>
        <label className="ca-check"><input type="checkbox" name="promptScan" defaultChecked={Boolean(saved.promptScan)} />提问先过支付平台的内容扫描（Waffo Pancake）</label>
        <p className="cp-muted">打开后，凡是走本站上游的请求，都先把提问的最后一句发给支付平台扫描，放行了才交给模型；被拦下的按内容不合规拒答，扫描不通时不生成，也不扣次数。自带密钥的请求不扫描。要先在"账号"里的会员设置填好平台的商户号和 API 私钥，并在隐私说明里写明这一步。</p>
        <footer><button className="cp-primary" disabled={busy || !list.length}>保存</button></footer>
      </form>
    </div>
  </Drawer>;
}

function CloudDrawer({ api, site, name, registry, onClose, onSaved }: { api: RssdApi; site: Row; name: CloudName; registry: Row[]; onClose: () => void; onSaved: (notice: string) => Promise<unknown> }) {
  const spec = cloud[name], service: Row | null = site[name] || null, saved: Row = { ...spec.defaults, ...(service?.settings || {}) };
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const submit = (values: FormData) => {
    setBusy(true); setError('');
    api('/site-services/' + encodeURIComponent(site.siteId) + '/' + name, 'POST', { workspaceId: values.get('workspaceId'), enabled: values.get('enabled') === 'on', settings: Object.fromEntries(spec.fields.map(([key, , , , unit]) => [key, Number(values.get(key)) * unit])) })
      .then(async result => { await onSaved(`${site.siteId} 的${spec.title}已${result.enabled ? '开通' : '保存，尚未开通'}`); onClose(); })
      .catch(e => setError(message(e))).finally(() => setBusy(false));
  };
  return <Drawer title={spec.title} onClose={onClose}>
    <div className="cp-detail-body">
      <h2>{site.siteId} 的{spec.title}</h2>
      <p className="cp-muted">{spec.intro}</p>
      {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
      <form className="cp-detail-form ca-form" onSubmit={event => { event.preventDefault(); submit(new FormData(event.currentTarget)); }}>
        <label className="ca-check"><input type="checkbox" name="enabled" defaultChecked={Boolean(service?.enabled)} />开通</label>
        <label>所属工作空间<select name="workspaceId" required defaultValue={service?.workspaceId || site.ai?.workspaceId || ''}><option value="" disabled>请选择</option>{registry.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</select><small>开通前，本站的账号服务要先开通。</small></label>
        <fieldset><legend>上限</legend>
          {spec.fields.map(([key, label, min, max, unit, hint]) => <label key={key}>{label}<input name={key} type="number" required min={min} max={max} step={1} defaultValue={Math.max(min, Math.round(saved[key] / unit))} />{hint && <small>{hint}</small>}</label>)}
          {spec.notes.map(note => <small key={note}>{note}</small>)}
        </fieldset>
        <footer><button className="cp-primary" disabled={busy}>保存</button></footer>
      </form>
    </div>
  </Drawer>;
}

function UsageDrawer({ api, site, onClose }: { api: RssdApi; site: Row; onClose: () => void }) {
  const [rows, setRows] = useState<Row[] | null>(null), [error, setError] = useState('');
  useEffect(() => { let live = true; api('/site-services/' + encodeURIComponent(site.siteId) + '/ai/usage?days=30').then(result => { if (live) setRows(result.usage); }).catch(e => { if (live) setError(message(e)); }); return () => { live = false; }; }, [api, site.siteId]);
  const total = (rows || []).reduce((sum, row) => ({ requests: sum.requests + row.requests, inputTokens: sum.inputTokens + row.inputTokens, outputTokens: sum.outputTokens + row.outputTokens }), { requests: 0, inputTokens: 0, outputTokens: 0 });
  return <Drawer title="AI 用量" onClose={onClose}>
    <div className="cp-detail-body">
      <h2>{site.siteId} 近 30 天的 AI 用量</h2>
      <p className="cp-muted">这里只有次数和 token 数。花费以上游的账单为准。</p>
      {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
      {rows && rows.length > 0 && <p>共 {total.requests.toLocaleString('zh-CN')} 次请求，输入 {total.inputTokens.toLocaleString('zh-CN')}、输出 {total.outputTokens.toLocaleString('zh-CN')} token。</p>}
      <div className="cp-table-wrap">
        {rows && rows.length > 0 && <table className="cp-demands-table">
          <thead><tr><th>日期</th><th>模型</th><th className="cp-fit">来源</th><th className="cp-fit">请求</th><th className="cp-fit">人数</th><th className="cp-fit">输入</th><th className="cp-fit">输出</th></tr></thead>
          <tbody>{rows.map(row => <tr key={[row.day, row.model, row.callerKind, row.signedIn, row.ownKey].join('|')}>
            <td><time>{row.day}</time></td><td>{row.model}</td><td>{callerOf(row)}</td>
            <td>{row.requests.toLocaleString('zh-CN')}</td><td>{row.callers.toLocaleString('zh-CN')}</td><td>{row.inputTokens.toLocaleString('zh-CN')}</td><td>{row.outputTokens.toLocaleString('zh-CN')}</td>
          </tr>)}</tbody>
        </table>}
        {rows && !rows.length && <div className="cp-empty"><h3>这 30 天还没有请求</h3></div>}
        {!rows && !error && <div className="cp-empty"><h3>正在读取…</h3></div>}
      </div>
    </div>
  </Drawer>;
}

function Upstream({ api, upstream, onSaved }: { api: RssdApi; upstream: Row | null; onSaved: (notice: string) => Promise<unknown> }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const submit = (values: FormData) => {
    setBusy(true); setError('');
    api('/site-services/upstream', 'POST', { baseUrl: values.get('baseUrl'), ownKeyEndpoints: lines(String(values.get('ownKeyEndpoints') || '')) })
      .then(() => onSaved('AI 上游已保存')).catch(e => setError(message(e))).finally(() => setBusy(false));
  };
  return <form className="ca-form ca-wide" aria-label="AI 上游" onSubmit={event => { event.preventDefault(); submit(new FormData(event.currentTarget)); }}>
    <h3>AI 上游</h3>
    <p>所有站点的 AI 请求都转给这一个兼容 OpenAI 接口的地址，通常是自己部署的聚合服务。各家模型的密钥放在那里，不放在 Center。</p>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    <label>上游地址<input name="baseUrl" type="url" required defaultValue={upstream?.baseUrl} key={upstream?.baseUrl} placeholder="https://…/v1" /></label>
    <label>访客自带密钥时可以发往的地址<textarea name="ownKeyEndpoints" rows={2} defaultValue={(upstream?.ownKeyEndpoints || []).join('\n')} key={(upstream?.ownKeyEndpoints || []).join('|')} placeholder="每行一个 https 地址；没有就留空" /></label>
    <div className="ca-actions"><button className="cp-primary" disabled={busy}>保存上游</button></div>
  </form>;
}

/** How long the Center keeps what its site services record of accounts and callers. Until the owner sets a period nothing is deleted. */
function Records({ api, records, onSaved }: { api: RssdApi; records: Row; onSaved: (notice: string, records: Row) => void }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [asked, setAsked] = useState(false), running = records.days !== null;
  const save = (days: number | null) => {
    setBusy(true); setError(''); setAsked(false);
    api('/site-services/records', 'POST', { days }).then(result => onSaved(days === null ? '记录不再清理' : `记录保存 ${days} 天，更早的会在几分钟内删除`, result))
      .catch(e => setError(message(e))).finally(() => setBusy(false));
  };
  // A first period, or a shorter one, deletes what is older and nothing brings it back: that is said before it is sent.
  const submit = (days: number) => { if (!asked && (!running || days < records.days)) setAsked(true); else save(days); };
  // A site with compliance records on needs a period, and one of six months at least.
  const least: number = records.least ?? 30, needed = least > 30;
  // `counted`: the Center counts no further than this.
  const amount = (item: Row, oldest = item.oldest) => `${item.count.toLocaleString('zh-CN')} 条${item.count === records.counted ? '以上' : ''}${item.count ? '，最早的是 ' + new Date(oldest).toLocaleDateString('zh-CN') : ''}`;
  return <form className="ca-form ca-wide" aria-label="记录的保存期限" onSubmit={event => { event.preventDefault(); submit(Number(new FormData(event.currentTarget).get('days'))); }}>
    <h3>记录的保存期限</h3>
    <p>账号的操作记录（注册、登录、发放会员、添加和移除设备、注销等）、AI 用量计数，以及打开了合规记录的站点的拒答记录和调用日志。账号注销以后它们还在，到期才删。审核副本不按这个期限，固定留 30 天。</p>
    <p className="cp-muted">现有操作记录 {amount(records.audit)}；用量计数 {amount(records.usage, records.usage.oldest + 'T00:00')}；拒答记录 {amount(records.refusals)}；调用日志 {amount(records.calls)}。</p>
    {!running && <p className="cp-notice">还没有定期限：操作记录和用量计数现在一条都不删，拒答记录和调用日志留 {records.suggested} 天。</p>}
    {needed && <p className="cp-muted">有站点打开了合规记录，期限不能少于 {least} 天，也不能停止清理。</p>}
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    <label>保存天数<input name="days" type="number" required min={least} max={3650} step={1} defaultValue={records.days ?? records.suggested} key={String(records.days)} onChange={() => setAsked(false)} /><small>超过这个天数的永久删除，每小时清理一次。加密备份里的最多再留 8 周。</small></label>
    {asked && <p role="alert" className="cp-notice ca-error">比这个天数更早的记录，会在几分钟内永久删除，找不回来。</p>}
    <div className="ca-actions">{running && !needed && <button type="button" disabled={busy} onClick={() => save(null)}>停止清理</button>}<button className="cp-primary" disabled={busy}>{asked ? '确认删除更早的记录' : running ? '保存期限' : '保存并开始清理'}</button></div>
  </form>;
}

export function SiteServices({ api, registry }: { api: RssdApi; registry: Row[] }) {
  const [data, setData] = useState<{ upstream: Row | null; sites: Row[]; records?: Row } | null>(null), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [open, setOpen] = useState<{ kind: 'access' | 'ai' | 'usage' | CloudName; siteId?: string } | null>(null);
  const load = useCallback(() => api('/site-services').then(setData), [api]);
  useEffect(() => { load().catch(e => setError(message(e))); }, [load]);
  // The account a compliance record leads to, shown among the accounts.
  const [account, setAccount] = useState<{ id: string } | null>(null);
  const site = data?.sites.find(item => item.siteId === open?.siteId);
  const saved = async (text: string) => { setNotice(text); await load(); };
  const spaceName = (id: string) => registry.find(w => w.id === id)?.name || id;
  return <section aria-label="站点服务">
    <div className="cp-section-heading"><div><h2>站点服务</h2><p>站点上的应用通过站点自己的域名使用 Center 的能力。先登记站点、把站点令牌配进它的反向代理，再为它开通服务。现在有 AI、账号、设备间传递和同步存储四项。</p></div>
      <button className="cp-primary" onClick={() => { setNotice(''); setOpen({ kind: 'access' }); }}>登记站点</button></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {notice && <p role="status" className="cp-notice">{notice}</p>}
    <div className="cp-table-wrap">
      <table className="cp-demands-table">
        <thead><tr><th>站点</th><th className="cp-fit">AI</th><th>模型</th><th className="cp-fit">次数</th><th className="cp-fit">操作</th></tr></thead>
        <tbody>{(data?.sites || []).map(row => <tr key={row.siteId}>
          <td><strong>{row.siteId}</strong><small>{row.home} · {row.timezone}</small></td>
          <td><span className="cp-state">{!row.ai ? '未设置' : row.ai.enabled ? '已开通' : '未开通'}</span>{row.ai && <small>{spaceName(row.ai.workspaceId)}</small>}</td>
          <td>{row.ai ? <>{row.ai.settings.defaultModel}{row.ai.settings.visionModel ? <small>识图 {row.ai.settings.visionModel}</small> : row.ai.settings.models.length > 1 && <small>共 {row.ai.settings.models.length} 个</small>}</> : '—'}</td>
          <td>{row.ai ? allowance(row.ai.settings) : '—'}</td>
          <td><span className="ca-row-actions">
            <button className="cp-text-button" onClick={() => { setNotice(''); setOpen({ kind: 'ai', siteId: row.siteId }); }}>AI 设置</button>
            {row.ai && <button className="cp-text-button" onClick={() => setOpen({ kind: 'usage', siteId: row.siteId })}>用量</button>}
            <button className="cp-text-button" onClick={() => { setNotice(''); setOpen({ kind: 'access', siteId: row.siteId }); }}>登记信息</button>
          </span></td>
        </tr>)}</tbody>
      </table>
      {data && !data.sites.length && <div className="cp-empty"><h3>还没有登记站点</h3><p>登记后会得到一把站点令牌，配进站点服务器的反向代理。</p></div>}
      {!data && !error && <div className="cp-empty"><h3>正在读取…</h3></div>}
    </div>
    {data && <Upstream api={api} upstream={data.upstream} onSaved={saved} />}
    {data && <SiteAccounts api={api} registry={registry} withAi={data.sites.filter(item => item.ai).map(item => item.siteId)} wanted={account} key={data.sites.map(item => item.siteId).join('|')} />}
    {data && data.sites.length > 0 && <section aria-label="设备间传递和同步存储">
      <div className="cp-section-heading"><div><h3>设备间传递和同步存储</h3><p>给站点的客户端用：同一个账号的设备之间传内容，以及把客户端加密过的数据存在云端。两项都建在本站的账号服务上，存的内容 Center 读不了。</p></div></div>
      <div className="cp-table-wrap">
        <table className="cp-demands-table">
          <thead><tr><th>站点</th><th className="cp-fit">设备间传递</th><th className="cp-fit">等对方取走</th><th className="cp-fit">同步存储</th><th className="cp-fit">占用</th><th className="cp-fit">操作</th></tr></thead>
          <tbody>{data.sites.map(row => <tr key={row.siteId}>
            <td><strong>{row.siteId}</strong></td>
            <td><span className="cp-state">{stateOf(row.relay)}</span>{row.relay && <small>{spaceName(row.relay.workspaceId)}</small>}</td>
            <td>{row.relay ? <>{row.relay.waiting.toLocaleString('zh-CN')} 条<small>{sizeOf(row.relay.bytes)}</small></> : '—'}</td>
            <td><span className="cp-state">{stateOf(row.storage)}</span>{row.storage && <small>{spaceName(row.storage.workspaceId)}</small>}</td>
            <td>{row.storage ? <>{row.storage.accounts.toLocaleString('zh-CN')} 个账号<small>{row.storage.objects.toLocaleString('zh-CN')} 个对象 · {sizeOf(row.storage.bytes)}</small></> : '—'}</td>
            <td><span className="ca-row-actions">{(['relay', 'storage'] as CloudName[]).map(name => <button key={name} className="cp-text-button" onClick={() => { setNotice(''); setOpen({ kind: name, siteId: row.siteId }); }}>{cloud[name].button}</button>)}</span></td>
          </tr>)}</tbody>
        </table>
      </div>
    </section>}
    {data?.records && data.sites.length > 0 && <SiteCompliance api={api} sites={data.sites} days={data.records.days} onSaved={saved} onAccount={id => setAccount({ id })} />}
    {data?.records && data.sites.length > 0 && <Records api={api} records={data.records} onSaved={(text, records) => { setNotice(text); setData(now => now && { ...now, records }); }} />}
    {open?.kind === 'access' && (!open.siteId || site) && <AccessDrawer api={api} site={site} onClose={() => setOpen(null)} onSaved={() => { setAccount(null); return load(); }} />}
    {open?.kind === 'ai' && site && data && <AiDrawer api={api} site={site} registry={registry} upstream={data.upstream} onClose={() => setOpen(null)} onSaved={saved} />}
    {open?.kind === 'usage' && site && <UsageDrawer api={api} site={site} onClose={() => setOpen(null)} />}
    {(open?.kind === 'relay' || open?.kind === 'storage') && site && <CloudDrawer api={api} site={site} name={open.kind} registry={registry} onClose={() => setOpen(null)} onSaved={saved} />}
  </section>;
}
