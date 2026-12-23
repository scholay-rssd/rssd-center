'use client';
// The /rssd page: the whole Center in one interface. The work-centre view
// (./view) draws the tabs; this file supplies the Center's data and actions
// and the screens the view leaves to it (works, settings, drawers).
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import './view/fonts.css';
import './view/tokens.css';
import './live-center.css';
import CenterPreview from './view/center/preview/CenterPreview';
import { calendarViews, type CalendarView } from './view/center/preview/CalendarTab';
import { emptyLiveCenter, mapLiveCenter } from './view/center/preview/mapLive';
import { addDays, dayKey, monday, type PreviewDemand, type PreviewDestination, type PreviewPublication, type PreviewTab } from './view/center/preview/model';
import { useRssdApi } from './api';
import { type Mode, useShellMode } from './mode';
import { useEmbed, useNavigation } from './embed';
import { WorksPanel, type DemandSource } from './works';
import { SettingsPanel, type SettingsSection } from './settings';
import { WorkspacesBoard } from './workspaces';
import { PersonaLibrary } from './persona-voice';
import { CenterLabels } from './labels';
import { CenterHot } from './hot';
import { CenterSources } from './sources';
import { SiteMetricsPanel } from './site-metrics';
import { WritingTemplates } from './writing-templates';
import { PluginsDevices } from './plugins-devices';
import { GoalsDrawer, NewDemandDrawer } from './planning';
import { AccountsDrawer, DestinationDrawer } from './channels-admin';

type Row = Record<string, any>;
type Kind = 'overview' | 'demands' | 'calendar';
type Overlay = { kind: 'demand'; source?: DemandSource } | { kind: 'goals'; workspaceId?: string } | { kind: 'destination'; destinationId?: string } | { kind: 'accounts'; focusId?: string } | null;
const PAGE = 200;
/** The agenda reads every open task up to this many, apart from the pool's pages (which list oldest first). */
const OPEN_LIMIT = 1000;
const views: PreviewTab[] = ['overview', 'demands', 'works', 'calendar', 'channels', 'workspaces', 'personas', 'sources', 'labels', 'hot', 'metrics', 'templates', 'plugins', 'settings'];
/** Where each earlier `?tab=` link leads now that its screen is part of the one interface. */
const movedTabs: Record<string, { view: PreviewTab; section?: SettingsSection; overlay?: 'goals' }> = {
  overview: { view: 'overview' }, goals: { view: 'overview', overlay: 'goals' }, demands: { view: 'demands' }, works: { view: 'works' },
  calendar: { view: 'calendar' }, publications: { view: 'calendar' }, destinations: { view: 'channels' },
  workers: { view: 'settings', section: 'devices' }, settings: { view: 'workspaces' }, health: { view: 'settings', section: 'health' }, guestbooks: { view: 'settings', section: 'guestbooks' }, labels: { view: 'labels' },
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function RssdCenter({ initialTab, initialView, initialWorkspace, initialMode = 'dark', accountsAdded, embed: embedRequest, nav, initialCalendar }: { initialTab?: string; initialView?: string; initialWorkspace?: string; initialMode?: Mode; /** Set when the browser has just returned from a platform's sign-in page. */ accountsAdded?: boolean; /** ?embed=: the application this page is shown inside (embed.ts). */ embed?: string; /** ?nav=hidden|ribbon|full: how much navigation the page draws (embed.ts). */ nav?: string; /** ?calendar=: the calendar's starting mode. */ initialCalendar?: string } = {}) {
  const api = useRssdApi(), [mode, toggleMode] = useShellMode(initialMode), embed = useEmbed(embedRequest), navigation = useNavigation(nav);
  const moved = movedTabs[initialTab || ''];
  const view: PreviewTab = moved?.view || (views.includes(initialView as PreviewTab) ? initialView as PreviewTab : 'overview');
  // Each kind of Center data loads on its own, so moving the calendar or searching does not re-read the rest.
  const [base, setBase] = useState<{ overview: Row; channels: Row } | null>(null), [demands, setDemands] = useState<Row[]>([]), [open, setOpen] = useState<{ items: Row[]; truncated: boolean } | null>(null), [calendar, setCalendar] = useState<Row>({ items: [] }), [registry, setRegistry] = useState<Row[]>([]);
  const [limit, setLimit] = useState(PAGE), [search, setSearch] = useState(''), [applied, setApplied] = useState(''), [more, setMore] = useState(false);
  // Starts on the week the calendar opens with, so its first request is the one the view shows.
  const [range, setRange] = useState(() => { const from = monday(dayKey(new Date())); return { from: new Date(from + 'T00:00:00').toISOString(), to: new Date(addDays(from, 7) + 'T00:00:00').toISOString() }; });
  // What is being read, and what has answered at least once: until then a tab shows that it is reading, not that it is empty.
  const [flight, setFlight] = useState({ overview: 0, demands: 0, calendar: 0 }), [settled, setSettled] = useState({ overview: false, demands: false, calendar: false });
  const during = useCallback(async <T,>(kind: Kind, work: () => Promise<T>): Promise<T> => {
    setFlight(f => ({ ...f, [kind]: f[kind] + 1 }));
    try { return await work(); } finally { setFlight(f => ({ ...f, [kind]: f[kind] - 1 })); setSettled(s => s[kind] ? s : { ...s, [kind]: true }); }
  }, []);
  const [busy, setBusy] = useState(0), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [overlay, setOverlay] = useState<Overlay>(accountsAdded ? { kind: 'accounts' } : moved?.overlay === 'goals' ? { kind: 'goals', workspaceId: initialWorkspace } : null);
  const seq = useRef({ base: 0, demands: 0, calendar: 0 }), opened = useRef<Record<string, boolean>>({});
  // A retry of the same change reuses its request id, so the Center applies it once.
  const pending = useRef<{ fingerprint: string; requestId: string } | null>(null);
  const requestId = (fingerprint: string) => { if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, requestId: crypto.randomUUID() }; return pending.current.requestId; };
  const track = useCallback(async (work: () => Promise<unknown>) => { setBusy(n => n + 1); setError(''); try { await work(); } catch (e) { setError(message(e)); } finally { setBusy(n => n - 1); } }, []);
  const loadRegistry = useCallback(async () => { setRegistry((await api('/registry')).workspaces); }, [api]);
  const loadBase = useCallback(() => during('overview', async () => {
    const id = ++seq.current.base;
    try {
      const [overview, channels] = await Promise.all([api('/coordination/overview'), api('/coordination/channels')]);
      if (id === seq.current.base) setBase({ overview, channels });
    } catch (e) { if (id === seq.current.base) { setBase(null); setDemands([]); setCalendar({ items: [] }); } throw e; }
  }), [api, during]);
  const loadDemands = useCallback(() => during('demands', async () => {
    const id = ++seq.current.demands, all: Row[] = []; let full = true;
    try {
      for (let offset = 0; offset < limit && full; offset += PAGE) {
        const page = await api('/demands?' + new URLSearchParams({ limit: String(PAGE), offset: String(offset), ...(search ? { search } : {}) }));
        all.push(...page); full = page.length === PAGE;
      }
      if (id === seq.current.demands) { setDemands(all); setMore(full); setApplied(search); }
    } catch (e) { if (id === seq.current.demands) { setDemands([]); setMore(false); } throw e; }
  }), [api, during, limit, search]);
  const loadCalendar = useCallback(() => during('calendar', async () => {
    const id = ++seq.current.calendar;
    try { const result = await api('/coordination/calendar?' + new URLSearchParams({ limit: '200', ...range })); if (id === seq.current.calendar) setCalendar(result); }
    catch (e) { if (id === seq.current.calendar) setCalendar({ items: [] }); throw e; }
  }), [api, during, range]);
  // Open tasks for the agenda: waiting, in progress or set aside, whatever their age. Read once the agenda is
  // first shown, then with every refresh.
  const agendaShown = useRef(false), [agendaWanted, setAgendaWanted] = useState(false);
  const loadOpen = useCallback(async () => {
    if (!agendaShown.current) return;
    const all: Row[] = []; let full = true;
    for (let offset = 0; offset < OPEN_LIMIT && full; offset += PAGE) {
      const page = await api('/demands?' + new URLSearchParams({ states: 'queued,claimed,blocked', limit: String(PAGE), offset: String(offset) }));
      all.push(...page); full = page.length === PAGE;
    }
    setOpen({ items: all, truncated: full });
  }, [api]);
  const latest = useRef({ loadDemands, loadCalendar }); latest.current = { loadDemands, loadCalendar };
  // Each kind is asked for at once: the calendar and the tasks do not wait for the overview to answer.
  const loadShared = useCallback(() => track(() => Promise.all([loadBase(), loadRegistry()])), [track, loadBase, loadRegistry]);
  const refresh = useCallback(() => track(() => Promise.all([loadBase(), latest.current.loadDemands(), latest.current.loadCalendar(), loadRegistry(), loadOpen()])), [track, loadBase, loadRegistry, loadOpen]);
  useEffect(() => { void loadShared(); const current = seq.current; return () => { current.base++; current.demands++; current.calendar++; }; }, [loadShared]);
  useEffect(() => { void track(loadDemands); }, [loadDemands, track]);
  useEffect(() => { void track(loadCalendar); }, [loadCalendar, track]);
  useEffect(() => { if (agendaWanted) void track(loadOpen); }, [agendaWanted, loadOpen, track]);
  const reading = useMemo(() => ({ overview: !settled.overview || flight.overview > 0, demands: !settled.demands || flight.demands > 0, calendar: !settled.calendar || flight.calendar > 0 }), [flight, settled]);
  const mapped = useMemo(() => {
    if (!base) return { data: emptyLiveCenter(), error: '' };
    try { return { data: mapLiveCenter(base.overview, demands, calendar, base.channels, open), error: '' }; }
    catch (e) { return { data: emptyLiveCenter(), error: message(e) }; }
  }, [base, demands, calendar, open]);
  const updateDemand = async (task: PreviewDemand) => {
    const old = demands.find(d => d.id === task.id) || open?.items.find(d => d.id === task.id); if (!old) throw Error('请重新加载需求');
    const changes = { title: task.title, brief: task.requirements, priority: task.priority === (old.priority > 0 ? '优先' : '常规') ? old.priority : task.priority === '优先' ? 10 : 0, requiredLocales: task.languages, dueAt: task.due && old.payload.dueAt && task.due === dayKey(new Date(old.payload.dueAt)) ? old.payload.dueAt : task.due ? new Date(task.due + 'T23:59:59').toISOString() : null };
    await api('/demands/' + encodeURIComponent(task.id) + '/definition', 'PATCH', { requestId: requestId(JSON.stringify([task.id, old.generation, changes])), baseGeneration: old.generation, changes }); pending.current = null; await track(() => Promise.all([loadDemands(), loadOpen()]));
  };
  const releaseDemand = async (task: PreviewDemand) => { await api('/demands/' + encodeURIComponent(task.id), 'PATCH', { action: 'release' }); await refresh(); };
  const cancelDemand = async (task: PreviewDemand) => { await api('/demands/' + encodeURIComponent(task.id), 'PATCH', { action: 'cancel' }); await refresh(); };
  const schedule = async (item: PreviewPublication, scheduledAt: string) => {
    const record = item.record; if (!record) throw Error('请重新加载发布日历');
    const body = { expectedUpdatedAt: record.updatedAt, scheduledAt };
    await api('/publications/' + encodeURIComponent(record.publicationId) + '/schedule', 'POST', { ...body, requestId: requestId(JSON.stringify([record.publicationId, body])) }); pending.current = null; await track(loadCalendar);
  };
  const retry = async (item: PreviewPublication) => {
    if (!item.record) throw Error('请重新加载发布日历');
    await api('/publications/' + encodeURIComponent(item.record.publicationId) + '/retry', 'POST', {}); await track(loadCalendar);
  };
  // The view asks for a place by its old name; goals are a drawer here, the rest are tabs it already has.
  const manage = (tab: string, workspaceId?: string) => { if (tab === 'goals') setOverlay({ kind: 'goals', workspaceId: workspaceId && workspaceId !== '__postiz__' ? workspaceId : undefined }); };
  const manageChannel = (destination: PreviewDestination) => setOverlay(destination.record?.destinationId ? { kind: 'destination', destinationId: destination.record.destinationId } : { kind: 'accounts', focusId: destination.record?.integrationId });
  const close = () => setOverlay(null);
  // A tab's screen is mounted on first visit, then kept so an open manuscript or form survives a look at another tab.
  const keep = (id: string, shown: boolean, screen: () => ReactNode) => { if (shown) opened.current[id] = true; return opened.current[id] ? screen() : null; };
  const overlays = <>
    {notice && <p className="cp-notice ca-toast" role="status">{notice}<button onClick={() => setNotice('')}>知道了</button></p>}
    {overlay?.kind === 'demand' && base && <NewDemandDrawer api={api} workspaces={base.overview.workspaces} source={overlay.source} onClose={close} onCreated={text => { close(); setNotice(text); void refresh(); }} />}
    {overlay?.kind === 'goals' && base && <GoalsDrawer api={api} overview={base.overview} workspaceId={overlay.workspaceId} onClose={close} onSaved={refresh} />}
    {overlay?.kind === 'destination' && <DestinationDrawer api={api} workspaces={registry} destinationId={overlay.destinationId} onClose={close} onSaved={refresh} />}
    {overlay?.kind === 'accounts' && <AccountsDrawer focusId={overlay.focusId} onClose={close} onChanged={refresh} />}
  </>;
  // Embedded, the page takes the window's colours and leaves light/dark to it.
  return <div className="rssd-desktop" data-mode={mode} data-embed={embed.host || undefined} style={embed.variables as CSSProperties}>
    <CenterPreview navigation={navigation} initialTab={view} initialWorkspace={initialWorkspace} initialCalendarView={calendarViews.includes(initialCalendar as CalendarView) ? initialCalendar as CalendarView : undefined} live={{
      data: mapped.data, loading: busy > 0, pending: reading, error: error || mapped.error, refresh: () => void refresh(), updateDemand, manage, schedule, retry, overlays,
      tools: embed.host ? undefined : <button onClick={toggleMode}>{mode === 'dark' ? '浅色' : '深色'}</button>,
      newDemand: base ? () => setOverlay({ kind: 'demand' }) : undefined, releaseDemand, cancelDemand,
      channelTools: <><button onClick={() => setOverlay({ kind: 'accounts' })}>社交账号</button><button className="cp-primary" onClick={() => setOverlay({ kind: 'destination' })}>添加发布渠道</button></>,
      manageChannel,
      works: shown => keep('works', shown, () => <WorksPanel api={api} registry={registry} initialWorkspace={initialWorkspace} onDeriveDemand={source => setOverlay({ kind: 'demand', source })} />),
      boards: [
        { id: 'workspaces', label: '工作空间', render: shown => keep('workspaces', shown, () => <section className="ca-panel" aria-label="工作空间看板"><WorkspacesBoard api={api} registry={registry} overview={base?.overview || null} reload={loadRegistry} onGoals={workspaceId => setOverlay({ kind: 'goals', workspaceId })} initialWorkspace={initialWorkspace} /></section>) },
        { id: 'personas', label: '人格', render: shown => keep('personas', shown, () => <section className="ca-panel" aria-label="人格看板"><PersonaLibrary api={api} registry={registry} /></section>) },
        { id: 'sources', label: 'RSS 源', render: shown => keep('sources', shown, () => <section className="ca-panel" aria-label="RSS 源看板"><CenterSources api={api} /></section>) },
        { id: 'labels', label: '平台热词', render: shown => keep('labels', shown, () => <section className="ca-panel" aria-label="平台热词看板"><CenterLabels api={api} /></section>) },
        { id: 'hot', label: '全网热榜', render: shown => keep('hot', shown, () => <section className="ca-panel" aria-label="全网热榜看板"><CenterHot api={api} /></section>) },
      ],
      configs: [
        { id: 'templates', label: '写作模板', render: shown => keep('templates', shown, () => <section className="ca-panel" aria-label="写作模板看板"><WritingTemplates registry={registry} /></section>) },
        { id: 'plugins', label: '插件与设备', render: shown => keep('plugins', shown, () => <section className="ca-panel" aria-label="插件与设备看板"><PluginsDevices api={api} /></section>) },
      ],
      settings: shown => keep('settings', shown, () => <SettingsPanel api={api} registry={registry} initialSection={moved?.section} workspaceId={initialWorkspace} />),
      metrics: shown => keep('metrics', shown, () => <SiteMetricsPanel api={api} />),
      search: setSearch, appliedSearch: applied, loadMore: more ? () => setLimit(n => n + PAGE) : undefined, calendarTruncated: Boolean(calendar.hasNext),
      agenda: () => { agendaShown.current = true; setAgendaWanted(true); },
      calendarRange: (from, to) => setRange(old => { const next = { from: new Date(from + 'T00:00:00').toISOString(), to: new Date(to + 'T00:00:00').toISOString() }; return old.from === next.from && old.to === next.to ? old : next; }),
    }} />
  </div>;
}
