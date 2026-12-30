'use client';
// The accounts part of "site services": which sites let their visitors sign
// in, the pools those accounts live in, and what the owner may do to one
// account, a membership on one of its sites and the deletion of what a site's
// AI kept of its questions among them. Nothing about a password is ever
// shown. See rssd/SITE-SERVICES.md.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Drawer, usePaged } from './view/center/preview/parts';
import { dayKey } from './view/center/preview/model';
import type { RssdApi } from './api';

// The clients of a site, one per line: id | name | redirect URIs separated by spaces.
const clientLines = (list?: Row[]) => (list || []).map(c => [c.id, c.name, c.redirectUris.join(' ')].join(' | ')).join('\n');
const clientList = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
  const [id = '', name = '', uris = ''] = line.split('|').map(part => part.trim());
  return { id, name, redirectUris: uris.split(/\s+/).filter(Boolean) };
});

type Row = Record<string, any>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
// Platforms a visitor may sign in with, by the id the Center knows them by.
const platforms: Row = { linuxdo: 'LINUX DO' };
const identityText = (list?: Row[]) => (list || []).map(item => `${platforms[item.platform] || item.platform}：${item.label}`).join('、');
// An account that came in through a platform may have no address: it is named by who it is there.
const nameOf = (account: Row) => account.email || identityText(account.identities) || account.id;
/** A time by the owner's own clock, or by that of a place such as Asia/Shanghai. */
export const when = (value?: string | null, timeZone?: string) => (value ? new Date(value).toLocaleString('zh-CN', { hour12: false, timeZone }) : '—');
const memberText = (held?: Row) => (!held ? '不是会员' : !held.live ? `会员已于 ${when(held.until)} 到期` : held.until ? `会员，到 ${when(held.until)} 为止` : '会员，长期有效');

function AccountDrawer({ api, site, registry, pools, mail, onClose, onSaved }: { api: RssdApi; site: Row; registry: Row[]; pools: Row[]; mail: boolean; onClose: () => void; onSaved: (notice: string) => Promise<unknown> }) {
  const account: Row | null = site.account, pool: string | undefined = account?.settings.pool;
  const linuxdo: Row = { enabled: false, clientId: '', create: true, ...(account?.settings.identities?.linuxdo || {}) }, hasSecret = Boolean(account?.hasIdentitySecret?.linuxdo);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const submit = (values: FormData) => {
    setBusy(true); setError('');
    const settings: Row = { pool: pool || values.get('pool'), registration: values.get('registration') === 'on', emailCodes: values.get('emailCodes') === 'on', mailName: String(values.get('mailName') || '').trim() || null, clients: clientList(String(values.get('clients') || '')) };
    // Nothing about the platform is sent for a site that has no application there. The secret is sent only when typed: it is never shown again.
    const clientId = String(values.get('linuxdoClientId') || '').trim(), secret = String(values.get('linuxdoSecret') || '').trim();
    if (clientId || account?.settings.identities?.linuxdo) settings.identities = { linuxdo: { enabled: values.get('linuxdoEnabled') === 'on', clientId, create: values.get('linuxdoCreate') === 'on' } };
    api('/site-services/' + encodeURIComponent(site.siteId) + '/account', 'POST', { workspaceId: values.get('workspaceId'), enabled: values.get('enabled') === 'on', settings, ...(secret ? { identitySecrets: { linuxdo: secret } } : {}) })
      .then(async result => { await onSaved(`${site.siteId} 的账号服务已${result.enabled ? '开通' : '保存，尚未开通'}`); onClose(); })
      .catch(e => setError(message(e))).finally(() => setBusy(false));
  };
  return <Drawer title="账号服务" onClose={onClose}>
    <div className="cp-detail-body">
      <h2>{site.siteId} 的账号服务</h2>
      <p className="cp-muted">访客用邮箱和密码在站点上注册、登录。打开"邮箱验证码"后，注册和找回密码都要先收一封带六位验证码的邮件；不打开时邮箱不做验证。无论开不开，你都可以在这里生成一次性的重置码交给忘记密码的人。</p>
      {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
      <form className="cp-detail-form ca-form" onSubmit={event => { event.preventDefault(); submit(new FormData(event.currentTarget)); }}>
        <label className="ca-check"><input type="checkbox" name="enabled" defaultChecked={Boolean(account?.enabled)} />开通</label>
        <label>所属工作空间<select name="workspaceId" required defaultValue={account?.workspaceId || ''}><option value="" disabled>请选择</option>{registry.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
        {pool ? <p>用户池：<strong>{pool}</strong><small>　站点开通后不能换用户池。</small></p>
          : <label>用户池<input name="pool" required pattern="[a-z][a-z0-9-]{1,48}" list="rssd-account-pools" placeholder="例如：scholay" /><datalist id="rssd-account-pools">{pools.map(pool => <option key={pool.id} value={pool.id} />)}</datalist><small>填同一个用户池的站点共用账号；不同用户池互不相通。保存后不能更改。</small></label>}
        <label className="ca-check"><input type="checkbox" name="registration" defaultChecked={account ? Boolean(account.settings.registration) : true} />允许访客自行注册</label>
        <label className="ca-check"><input type="checkbox" name="emailCodes" disabled={!mail} defaultChecked={Boolean(account?.settings.emailCodes)} />注册和找回密码用邮箱验证码</label>
        {!mail && <p className="cp-muted">Center 还没有配置发信（服务器上的 EMAIL_* 设置），这一项暂时不能打开。</p>}
        <label>邮件里的站点名称<input name="mailName" maxLength={40} defaultValue={account?.settings.mailName || ''} placeholder="例如：犀术国学" />
          <small>验证码邮件的发件人名称和正文里的站点名。不填就用站点域名。</small></label>
        <label>客户端应用<textarea name="clients" rows={3} spellCheck={false} defaultValue={clientLines(account?.settings.clients)} placeholder="ime | 输入法 | xsime://sign-in" />
          <small>不是网页的应用（输入法、手机应用）让用户在本站登录时用。每行一个：标识 | 名称 | 回调地址，多个回调地址用空格分开。回调地址只能是应用自己的协议，或本机地址（http://127.0.0.1）。从这里删掉一个应用，它已有的登录在下次续期时失效。</small></label>
        <fieldset>
          <legend>用 LINUX DO 登录</legend>
          <p className="cp-muted">访客在登录页点"用 LINUX DO 登录"，到论坛上同意后回到本站。第一次这样登录的人会得到一个没有邮箱和密码的账号，之后可以在账号页补上。先在 LINUX DO Connect 申请一个应用，回调地址填：<code>{(site.home || '本站主页地址') + '/api/account/oauth/linuxdo/callback'}</code></p>
          <label className="ca-check"><input type="checkbox" name="linuxdoEnabled" defaultChecked={Boolean(linuxdo.enabled)} />在本站提供"用 LINUX DO 登录"</label>
          <label>应用标识（Client ID）<input name="linuxdoClientId" defaultValue={linuxdo.clientId} maxLength={200} autoComplete="off" spellCheck={false} /><small>Connect 分配的应用标识，不是微应用的应用 ID。留空表示本站不用这种登录。</small></label>
          <label>应用密钥（Client Secret）<input name="linuxdoSecret" type="password" minLength={8} maxLength={512} autoComplete="new-password" placeholder={hasSecret ? '已保存。留空表示不更改' : '还没有保存'} /><small>加密保存在 Center，保存后不再显示，只能整个换掉。</small></label>
          <label className="ca-check"><input type="checkbox" name="linuxdoCreate" defaultChecked={Boolean(linuxdo.create)} />没有本站账号的人第一次登录时为他建一个</label>
          <p className="cp-muted">去掉这一项后，只有已经绑定过 LINUX DO 的账号能这样登录。"允许访客自行注册"关着时也不会建号。</p>
        </fieldset>
        <footer><button className="cp-primary" disabled={busy}>保存</button></footer>
      </form>
    </div>
  </Drawer>;
}

// Where a membership comes from, as the Center names the sources.
const sources: Row = { grant: '手动发放', trial: '试用', waffo: '网页购买', apple: 'App Store 订阅' };
const periods: Row = { month: '一个月', year: '一年' }, paymentStates: Row = { paid: '已支付', refunded: '已退款', disputed: '拒付争议中' };
// The plans a site sells, one per line: id | product id at the platform | month or year.
const planLines = (list?: Row[]) => (list || []).map(plan => [plan.id, plan.productId, plan.period].join(' | ')).join('\n');
const planList = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
  const [id = '', productId = '', period = ''] = line.split('|').map(part => part.trim());
  return { id, productId, period };
});
const membershipOf = (account?: Row | null): Row => { const set = account?.settings.membership || {}; return { gate: true, trialDays: 0, ...set, waffo: { enabled: false, mode: 'test', merchantId: null, storeId: null, currency: 'USD', successUrl: null, plans: [], ...(set.waffo || {}) } }; };

/** What a membership of the site is: whether its services ask for one, the trial, and selling it through the payment platform. */
function MembershipDrawer({ api, site, onClose, onSaved }: { api: RssdApi; site: Row; onClose: () => void; onSaved: (notice: string) => Promise<unknown> }) {
  const set = membershipOf(site.account), has: Row = site.account?.hasPaymentSecret?.waffo || {};
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [mode, setMode] = useState<string>(set.waffo.mode);
  const submit = (values: FormData) => {
    const text = (key: string) => String(values.get(key) || '').trim();
    const membership = { gate: values.get('gate') === 'on', trialDays: Number(values.get('trialDays')), waffo: { enabled: values.get('selling') === 'on', mode, merchantId: text('merchantId') || null, storeId: text('storeId') || null, currency: text('currency'), successUrl: text('successUrl') || null, plans: planList(text('plans')) } };
    // A key is sent only when pasted: it is never shown again.
    const keys = Object.fromEntries([['apiKey', text('apiKey')], ['webhookKey', text('webhookKey')]].filter(([, value]) => value));
    setBusy(true); setError('');
    api('/site-services/' + encodeURIComponent(site.siteId) + '/account', 'POST', { settings: { membership }, ...(Object.keys(keys).length ? { paymentSecrets: { waffo: { [mode]: keys } } } : {}) })
      .then(async () => { await onSaved(`${site.siteId} 的会员设置已保存`); onClose(); })
      .catch(e => setError(message(e))).finally(() => setBusy(false));
  };
  const kept = (key: string) => (has[mode]?.[key] ? '已保存。留空表示不更改' : '还没有保存');
  return <Drawer title="会员设置" onClose={onClose}>
    <div className="cp-detail-body">
      <h2>{site.siteId} 的会员</h2>
      <p className="cp-muted">一个账号的会员可以有几个来源：你手动发放的、试用、网页购买。只要有一个来源没到期就是会员，到期时间取最晚的那个。手动发放照旧在下面按账号操作，这里的设置不会动已经发放的会员。</p>
      {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
      <form className="cp-detail-form ca-form" onSubmit={event => { event.preventDefault(); submit(new FormData(event.currentTarget)); }}>
        <label className="ca-check"><input type="checkbox" name="gate" defaultChecked={Boolean(set.gate)} />设备间传递和设置同步只给会员用</label>
        <p className="cp-muted">去掉这一项，登录的账号都能用这两项服务。勾上时，不是会员的账号发送和写入会被拒绝，已经在路上的内容照常能收。</p>
        <label>试用天数<input name="trialDays" type="number" required min={0} max={90} step={1} defaultValue={set.trialDays} /><small>每个账号一次，从第一次发送或写入设置那一刻算起。填 0 表示不提供试用；常见的是 14。</small></label>
        <fieldset>
          <legend>网页购买（Waffo Pancake）</legend>
          <p className="cp-muted">月卡和年卡都是一次性商品，到期后再买一次。买了就从当前到期时间往后顺延一个月或一年，退款或拒付会把那一段收回。在平台后台登记的 Webhook 地址：<code>{'Center 对外地址/rssd/public/v1/sites/' + site.siteId + '/account/membership/waffo/webhook'}</code></p>
          <label className="ca-check"><input type="checkbox" name="selling" defaultChecked={Boolean(set.waffo.enabled)} />在本站出售会员</label>
          <label>环境<select value={mode} onChange={event => setMode(event.target.value)}><option value="test">测试</option><option value="live">正式</option></select><small>测试环境里的付款不算数；换环境后，另一个环境里买到的会员时间不再计入。</small></label>
          <label>商户号（Merchant ID）<input name="merchantId" defaultValue={set.waffo.merchantId || ''} maxLength={80} autoComplete="off" spellCheck={false} /></label>
          <label>店铺编号（Store ID）<input name="storeId" defaultValue={set.waffo.storeId || ''} maxLength={80} autoComplete="off" spellCheck={false} /><small>只处理这家店铺的通知。</small></label>
          <label>币种<select name="currency" defaultValue={set.waffo.currency}>{['USD', 'EUR', 'GBP', 'HKD', 'JPY', 'CNY'].map(code => <option key={code} value={code}>{code}</option>)}</select><small>微信支付和支付宝只支持 CNY 或 USD 的一次性商品。</small></label>
          <label>付款成功后回到的页面<input name="successUrl" type="url" defaultValue={set.waffo.successUrl || ''} maxLength={500} placeholder="https:// 开头，例如本站的账号页" /><small>平台不会自动跳转，只在付款完成页上给一个返回的链接。可以不填。</small></label>
          <label>套餐<textarea name="plans" rows={3} spellCheck={false} defaultValue={planLines(set.waffo.plans)} placeholder={'month | PROD_… | month\nyear | PROD_… | year'} /><small>每行一个：标识 | 平台上的商品 ID | month 或 year。价格在平台的商品上设置。</small></label>
          <label>{mode === 'live' ? '正式' : '测试'}环境的 API 私钥<textarea name="apiKey" rows={3} spellCheck={false} autoComplete="off" placeholder={kept('apiKey')} /><small>平台生成 API Key 时给的 RSA 私钥（PEM）。加密保存在 Center，保存后不再显示，只能整个换掉。</small></label>
          <label>{mode === 'live' ? '正式' : '测试'}环境的 Webhook 公钥<textarea name="webhookKey" rows={3} spellCheck={false} autoComplete="off" placeholder={kept('webhookKey')} /><small>平台后台 Webhooks 设置里的公钥（PEM），用来验证通知确实来自平台。</small></label>
        </fieldset>
        <footer><button className="cp-primary" disabled={busy}>保存</button></footer>
      </form>
    </div>
  </Drawer>;
}

type Act = (path: string, body: Row | undefined, done: (result: Row) => string | void) => void;

/** An account's membership on one site of its pool: the owner grants it, changes when it runs out, or ends it. */
function Membership({ name, siteId, held, others = [], busy, act }: { name: string; siteId: string; held?: Row; others?: Row[]; busy: boolean; act: Act }) {
  const live = Boolean(held?.live), was = { day: live && held!.until ? dayKey(new Date(held!.until)) : '', forever: live && !held!.until, note: held?.note || '' };
  const [day, setDay] = useState(was.day), [forever, setForever] = useState(was.forever), [note, setNote] = useState(was.note);
  // A membership runs to the end of the day the owner picks, by the clock of the owner's own browser, as every time on this page is shown.
  // Only what the owner changed is sent, so a time set to the minute elsewhere is not rounded to the end of its day by saving a note.
  const until = forever !== was.forever || (!forever && day !== was.day), remark = note.trim() !== was.note;
  const submit = () => act('/membership', { siteId, ...(!live || until ? { until: forever ? null : new Date(day + 'T23:59:59').toISOString() } : {}), ...((live ? remark : note.trim()) ? { note: note.trim() || null } : {}) },
    () => `${name} 在 ${siteId} 的会员已${live ? '更新' : '发放'}`);
  return <form onSubmit={event => { event.preventDefault(); submit(); }}>
    <fieldset>
      <legend>{siteId} 的会员</legend>
      <p>{memberText(held)}{held && <small>　发放于 {when(held.grantedAt)}</small>}</p>
      {others.length > 0 && <p className="cp-muted">其他来源：{others.map(item => `${sources[item.source] || item.source}，${!item.live ? `已于 ${when(item.until)} 到期` : item.until ? `到 ${when(item.until)} 为止` : '长期有效'}`).join('；')}。下面的发放、更改和结束只管手动发放的这一份。</p>}
      <label>到期日<input type="date" required={!forever} disabled={forever} min={dayKey(new Date())} value={day} onChange={event => setDay(event.target.value)} /><small>到这一天结束为止。</small></label>
      <label className="ca-check"><input type="checkbox" checked={forever} onChange={event => setForever(event.target.checked)} />长期有效</label>
      <label>备注<input maxLength={200} value={note} onChange={event => setNote(event.target.value)} placeholder="例如：内测用户" /><small>只有你能看到，不会发给站点。</small></label>
      <div className="ca-actions">
        {held && <button type="button" disabled={busy} onClick={() => act('/membership/end', { siteId }, () => `${name} 在 ${siteId} 的会员${live ? '已结束' : '记录已清除'}`)}>{live ? '结束会员' : '清除记录'}</button>}
        <button className="cp-primary" disabled={busy || (!forever && !day) || (live && !until && !remark)}>{live ? '保存更改' : '发放会员'}</button>
      </div>
    </fieldset>
  </form>;
}

/** One account the owner looked up, with what the owner may do to it. `sites`: the sites of its pool, each with its own membership. `withAi`: those of them that have an AI service. */
function Found({ api, account, sites, withAi, onChanged }: { api: RssdApi; account: Row; sites: string[]; withAi: string[]; onChanged: (notice: string) => Promise<unknown> }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [reset, setReset] = useState<Row | null>(null), [copied, setCopied] = useState(''), [asked, setAsked] = useState('');
  const run = (request: Promise<Row>, done: (result: Row) => string | void) => {
    setBusy(true); setError('');
    request.then(async result => { const text = done(result); if (text) await onChanged(text); }).catch(e => setError(message(e))).finally(() => setBusy(false));
  };
  const act: Act = (path, body, done) => run(api('/site-accounts/' + encodeURIComponent(account.id) + path, 'POST', body), done);
  // Deleting brings nothing back, so it is asked about first.
  const forget = (siteId: string) => {
    if (asked !== siteId) { setAsked(siteId); return; }
    setAsked('');
    run(api('/site-services/' + encodeURIComponent(siteId) + '/ai/conversations/forget', 'POST', { accountId: account.id }),
      ({ deleted }) => (deleted ? `${name} 在 ${siteId} 已保存的 AI 对话删除了 ${deleted.toLocaleString('zh-CN')} 条` : `${name} 在 ${siteId} 没有已保存的 AI 对话`));
  };
  const disabled = account.status === 'disabled', name = nameOf(account), linked = identityText(account.identities);
  return <div className="ca-form ca-wide" role="group" aria-label={name + '（' + account.poolId + '）'}>
    <p><strong>{name}</strong>　用户池 {account.poolId} · <span className="cp-state">{disabled ? '已停用' : '正常'}</span></p>
    {account.email ? linked && <p className="cp-muted">已绑定 {linked}</p>
      : <p className="cp-muted">这个账号没有邮箱和密码，只能用 LINUX DO 登录，所以没有重置码可发。本人可以在站点的账号页补上邮箱和密码。</p>}
    <p className="cp-muted">注册于 {when(account.createdAt)}（{account.createdSiteId}）· 最近登录 {when(account.lastSignInAt)} · 有效会话 {account.sessions} 个</p>
    <p className="cp-muted">账号编号 {account.id}</p>
    {account.notices?.length > 0 && <p className="cp-muted">同意过的隐私说明：{account.notices.map((item: Row) => `${item.siteId} 版本 ${item.version}（${when(item.firstAt)}）`).join('、')}</p>}
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {reset && <>
      <p className="cp-notice"><strong>重置码只显示这一次，24 小时内有效，只能用一次。</strong></p>
      <p className="cp-muted">交给账号本人，对方在站点的登录页选择"用重置码设新密码"。设好后这个账号的所有会话都会退出。</p>
      <input aria-label="重置码" readOnly value={reset.code} />
      {copied && <p role="status" className="cp-muted">{copied}</p>}
      <div className="ca-actions"><button onClick={() => void navigator.clipboard.writeText(reset.code).then(() => setCopied('重置码已复制')).catch(() => setCopied('复制失败，请选择后复制'))}>复制重置码</button><button onClick={() => { setReset(null); setCopied(''); }}>收起</button></div>
    </>}
    <div className="ca-actions">
      <button disabled={busy} onClick={() => act('/status', { status: disabled ? 'active' : 'disabled' }, () => `${name} 已${disabled ? '恢复' : '停用'}`)}>{disabled ? '恢复账号' : '停用账号'}</button>
      <button disabled={busy || !account.sessions} onClick={() => act('/revoke', undefined, result => `${name} 的 ${result.revoked} 个会话已退出`)}>退出所有会话</button>
      <button disabled={busy || disabled || !account.email} onClick={() => act('/reset-code', undefined, result => { setReset(result); })}>生成重置码</button>
    </div>
    {sites.length > 0 && <p className="cp-muted">会员可以由你在这里手动发放，也可以来自试用或购买；都只在那个站点有效，同一个用户池的其他站点不受影响。</p>}
    {sites.map(siteId => {
      const held = (account.memberships || []).find((item: Row) => item.siteId === siteId);
      // Remounted when the record changes, so the fields show what was saved.
      return <Membership key={siteId + '|' + (held?.updatedAt || '')} name={name} siteId={siteId} held={held} others={(account.periods || []).filter((item: Row) => item.siteId === siteId)} busy={busy} act={act} />;
    })}
    {account.payments?.length > 0 && <div className="cp-table-wrap"><table className="cp-demands-table" aria-label={name + ' 的付款'}>
      <thead><tr><th>付款</th><th className="cp-fit">站点</th><th className="cp-fit">套餐</th><th className="cp-fit">金额</th><th className="cp-fit">状态</th><th className="cp-fit">时间</th></tr></thead>
      <tbody>{account.payments.map((row: Row) => <tr key={[row.siteId, row.mode, row.paymentId].join('|')}>
        <td>{row.paymentId}{row.mode === 'test' && <small>测试环境</small>}</td><td>{row.siteId}</td><td>{periods[row.period] || row.plan || '—'}</td>
        <td>{row.amount ? `${row.amount} ${row.currency || ''}` : '—'}</td><td>{paymentStates[row.status] || row.status}</td><td><time>{when(row.paidAt)}</time></td>
      </tr>)}</tbody>
    </table></div>}
    {withAi.map(siteId => <fieldset key={siteId}>
      <legend>{siteId} 已保存的 AI 对话</legend>
      <p>为改进 AI 留下的对话。拒答记录和审核副本不算在内，它们到期自动删除。</p>
      {asked === siteId && <p role="alert" className="cp-notice ca-error">{name} 在 {siteId} 已保存的 AI 对话会永久删除，找不回来。</p>}
      <div className="ca-actions">{asked === siteId && <button disabled={busy} onClick={() => setAsked('')}>取消</button>}<button className={asked === siteId ? 'cp-primary' : undefined} disabled={busy} onClick={() => forget(siteId)}>{asked === siteId ? '确认删除' : '删除已保存的 AI 对话'}</button></div>
    </fieldset>)}
  </div>;
}

/** `withAi`: the sites that have an AI service. `wanted`: the account another part of the page asks to see. */
export function SiteAccounts({ api, registry, withAi = [], wanted = null }: { api: RssdApi; registry: Row[]; withAi?: string[]; wanted?: { id: string } | null }) {
  const [data, setData] = useState<{ mail?: boolean; memberships?: Row[]; membershipCount?: number; memberSources?: Row[]; pools: Row[]; recent: Row[]; sites: Row[] } | null>(null), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [open, setOpen] = useState<string | null>(null), [selling, setSelling] = useState<string | null>(null), [query, setQuery] = useState(''), [by, setBy] = useState('email'), [found, setFound] = useState<Row[] | null>(null);
  const load = useCallback(() => api('/site-accounts').then(setData), [api]);
  useEffect(() => { load().catch(e => setError(message(e))); }, [load]);
  // By address, by the id a record names it by, or for an account that has no address, by its name or number on the platform it signs in with.
  const search = useCallback((text: string, how: string) => api('/site-accounts/search?' + (how === 'email' || how === 'id' ? how + '=' + encodeURIComponent(text.trim()) : 'platform=' + how + '&name=' + encodeURIComponent(text.trim()))).then(result => setFound(result.accounts)), [api]);
  const site = data?.sites.find(item => item.siteId === open);
  const saved = async (text: string) => { setNotice(text); await load(); if (found && query) await search(query, by); };
  const spaceName = (id: string) => registry.find(w => w.id === id)?.name || id;
  const sitesOf = (account: Row): string[] => data?.pools.find(pool => pool.id === account.poolId)?.sites || [];
  const members = usePaged(data?.memberships || [], ''), finder = useRef<HTMLFormElement>(null);
  // From the list of members to the account itself, looked up as the owner would type it.
  const lookup = (row: Row): [string, string] | null => (row.email ? [row.email, 'email'] : row.identities?.[0] ? [row.identities[0].label, row.identities[0].platform] : null);
  const show = useCallback((text: string, how: string) => { setNotice(''); setError(''); setBy(how); setQuery(text); search(text, how).then(() => finder.current?.scrollIntoView?.({ block: 'start' })).catch(e => setError(message(e))); }, [search]);
  useEffect(() => { if (wanted) show(wanted.id, 'id'); }, [wanted, show]);
  return <section aria-label="站点账号">
    <div className="cp-section-heading"><div><h3>账号</h3><p>让站点的访客注册和登录。账号属于用户池，同一个用户池的站点共用账号。这些账号进不了 Center 后台。</p></div></div>
    {error && <p role="alert" className="cp-notice ca-error">{error}</p>}
    {notice && <p role="status" className="cp-notice">{notice}</p>}
    <div className="cp-table-wrap">
      <table className="cp-demands-table">
        <thead><tr><th>站点</th><th className="cp-fit">账号服务</th><th className="cp-fit">用户池</th><th className="cp-fit">注册</th><th className="cp-fit">邮箱验证码</th><th className="cp-fit">第三方登录</th><th className="cp-fit">会员</th><th className="cp-fit">操作</th></tr></thead>
        <tbody>{(data?.sites || []).map(row => <tr key={row.siteId}>
          <td><strong>{row.siteId}</strong></td>
          <td><span className="cp-state">{!row.account ? '未设置' : row.account.enabled ? '已开通' : '未开通'}</span>{row.account && <small>{spaceName(row.account.workspaceId)}</small>}</td>
          <td>{row.account ? <>{row.account.settings.pool}<small>{data!.pools.find(pool => pool.id === row.account.settings.pool)?.accounts ?? 0} 个账号</small></> : '—'}</td>
          <td>{row.account ? (row.account.settings.registration ? '开放' : '关闭') : '—'}</td>
          <td>{row.account ? (row.account.settings.emailCodes ? (data!.mail ? '开' : '开（Center 未配置发信）') : '关') : '—'}</td>
          <td>{row.account ? Object.entries<Row>(row.account.settings.identities || {}).filter(([, item]) => item.enabled).map(([id]) => platforms[id] || id).join('、') || '关' : '—'}</td>
          <td>{row.account ? (() => { const set = membershipOf(row.account); return <>{set.gate ? '传递和同步需会员' : '传递和同步对所有账号开放'}<small>{set.trialDays ? `试用 ${set.trialDays} 天` : '无试用'} · {set.waffo.enabled ? `出售中（${set.waffo.mode === 'live' ? '正式' : '测试'}环境）` : '不出售'}</small></>; })() : '—'}</td>
          <td><button className="cp-text-button" onClick={() => { setNotice(''); setOpen(row.siteId); }}>账号设置</button>{row.account && <button className="cp-text-button" onClick={() => { setNotice(''); setSelling(row.siteId); }}>会员设置</button>}</td>
        </tr>)}</tbody>
      </table>
      {data && !data.sites.length && <div className="cp-empty"><h3>先登记站点，再为它开通账号服务</h3></div>}
      {!data && !error && <div className="cp-empty"><h3>正在读取…</h3></div>}
    </div>
    {data && data.recent.length > 0 && <>
      <h4 className="ca-subheading">最近注册</h4>
      <div className="cp-table-wrap"><table className="cp-demands-table">
        <thead><tr><th>账号</th><th className="cp-fit">用户池</th><th className="cp-fit">注册站点</th><th className="cp-fit">时间</th><th className="cp-fit">状态</th></tr></thead>
        <tbody>{data.recent.map(row => <tr key={row.id}><td>{row.email || '（没有邮箱）'}{identityText(row.identities) && <small>{identityText(row.identities)}</small>}</td><td>{row.poolId}</td><td>{row.createdSiteId}</td><td><time>{when(row.createdAt)}</time></td><td>{row.status === 'disabled' ? '已停用' : '正常'}</td></tr>)}</tbody>
      </table></div>
    </>}
    {data && data.pools.length > 0 && <>
      <h4 className="ca-subheading">会员</h4>
      {(data.memberSources || []).length > 0 && <p className="cp-muted">现在有效的会员，按来源：{[...new Set((data.memberSources || []).map(row => row.siteId))].map(siteId => `${siteId} ` + (data.memberSources || []).filter(row => row.siteId === siteId).map(row => `${sources[row.source] || row.source} ${row.count}`).join('、')).join('；')}。下表只列手动发放的；试用和购买的在下面按账号查找时能看到。</p>}
      {members.rows.length > 0 ? <div className="cp-table-wrap"><table className="cp-demands-table">
          <thead><tr><th>账号</th><th className="cp-fit">站点</th><th className="cp-fit">到期</th><th>备注</th><th className="cp-fit">发放时间</th></tr></thead>
          <tbody>{members.rows.map(row => { const find = lookup(row); return <tr key={row.siteId + '|' + row.accountId}>
            <td>{find ? <button className="cp-task-title" onClick={() => show(...find)}>{row.email || '（没有邮箱）'}</button> : row.accountId}{identityText(row.identities) && <small>{identityText(row.identities)}</small>}</td>
            <td>{row.siteId}</td>
            <td>{row.until ? <time>{when(row.until)}</time> : '长期有效'}{!row.live && <small>已到期</small>}</td>
            <td>{row.note || '—'}</td>
            <td><time>{when(row.grantedAt)}</time></td>
          </tr>; })}</tbody>
        </table></div>
        : <div className="cp-empty"><h3>还没有会员</h3><p>在下面找到账号后，可以为它发放某个站点的会员。</p></div>}
      {members.pager}
      {(data.membershipCount || 0) > (data.memberships || []).length && <p className="cp-muted">共有 {data.membershipCount} 条会员记录，这里只列出前 {(data.memberships || []).length} 条。其余的请在下面按账号查找。</p>}
    </>}
    {data && data.pools.length > 0 && <form ref={finder} className="ca-form ca-wide" aria-label="查找账号" onSubmit={event => { event.preventDefault(); setNotice(''); setError(''); search(query, by).catch(e => setError(message(e))); }}>
      <label>查找方式<select value={by} onChange={event => { setBy(event.target.value); setQuery(''); setFound(null); }}><option value="email">邮箱</option><option value="linuxdo">LINUX DO 用户名</option><option value="id">账号编号</option></select></label>
      {by === 'email' ? <label>按邮箱查找账号<input type="email" required value={query} onChange={event => { setQuery(event.target.value); setFound(null); }} placeholder="完整的邮箱地址" /></label>
        : by === 'id' ? <label>按账号编号查找账号<input required maxLength={100} value={query} onChange={event => { setQuery(event.target.value); setFound(null); }} placeholder="合规记录和导出文件里的编号" /></label>
        : <label>按 LINUX DO 用户名查找账号<input required maxLength={100} value={query} onChange={event => { setQuery(event.target.value); setFound(null); }} placeholder="论坛上的用户名，或用户编号" /><small>用户名是对方最近一次登录时的。没有邮箱的账号只能这样找。</small></label>}
      <div className="ca-actions"><button className="cp-primary">查找</button></div>
    </form>}
    {found && !found.length && <p className="cp-muted" role="status">{by === 'email' ? '没有这个邮箱的账号。' : by === 'id' ? '没有这个编号的账号，可能已经注销。' : '没有绑定这个 LINUX DO 用户的账号。'}</p>}
    {found?.map(account => <Found key={account.id} api={api} account={account} sites={sitesOf(account)} withAi={sitesOf(account).filter(siteId => withAi.includes(siteId))} onChanged={saved} />)}
    {data?.sites.find(item => item.siteId === selling)?.account && <MembershipDrawer api={api} site={data.sites.find(item => item.siteId === selling)!} onClose={() => setSelling(null)} onSaved={saved} />}
    {site && data && <AccountDrawer api={api} site={site} registry={registry} pools={data.pools} mail={Boolean(data.mail)} onClose={() => setOpen(null)} onSaved={saved} />}
  </section>;
}
