import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { tr } from "../../uiText";
import type { LiveCenterActions } from "./live";
import { dayKey, demandLabels, monday, publicationLabels, type PreviewData, type PreviewDemand, type PreviewPublication } from "./model";
import { Empty, Loading, shortDate } from "./parts";
import { DestinationIcon } from "./PreviewIcons";

export type CalendarView = "agenda" | "week" | "month" | "list";
export const calendarViews: CalendarView[] = ["agenda", "week", "month", "list"];

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
/** How the agenda names a day: today, tomorrow and the day after by name, any other day by its weekday. */
export function agendaDayName(day: string, today: string): string {
  const offset = Math.round((Date.parse(day + "T12:00:00") - Date.parse(today + "T12:00:00")) / 86400000);
  return ["今天", "明天", "后天"][offset] || WEEKDAYS[new Date(day + "T12:00:00").getDay()];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** Calendar text as plain words: Postiz bodies arrive as HTML, which a card shows as text, not markup. */
export function plainTitle(title: string): string {
  return title
    .replace(/<(br|\/p|\/div|\/li)\b[^>]*>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
      if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? match;
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * One calendar entry: the main button opens the publication, and a separate
 * toggle shows or clamps its full text. The toggle appears only when the
 * text is longer than the clamp allows.
 */
function Entry({
  id,
  className,
  title,
  expanded,
  onToggle,
  onOpen,
  children,
}: {
  id: string;
  className: string;
  title: string;
  expanded: boolean;
  onToggle: () => void;
  onOpen: () => void;
  children: (title: ReactNode) => ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    // Collapsed: is the text cut off, by the clamp or by the single row? Expanded: is it taller than two lines?
    const measure = () => {
      if (!expanded)
        return setClipped(node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1);
      const line = parseFloat(getComputedStyle(node).lineHeight);
      setClipped(!(line > 0) || node.clientHeight > line * 2 + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded, title]);
  const textId = "cp-entry-text-" + id;
  return (
    <div className={className} data-expanded={expanded || undefined}>
      <button type="button" className="cp-entry-open" onClick={onOpen}>
        {children(
          <strong id={textId} ref={ref} className="cp-entry-title" title={expanded ? undefined : title}>
            {title}
          </strong>
        )}
      </button>
      {clipped && (
        <button
          type="button"
          className="cp-entry-toggle"
          aria-expanded={expanded}
          aria-controls={textId}
          aria-label={tr(expanded ? "收起全文" : "展开全文")}
          title={tr(expanded ? "收起全文" : "展开全文")}
          onClick={onToggle}
        >
          <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
            <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
    </div>
  );
}
export default function CalendarTab({
  live,
  data,
  calendarItems,
  days,
  date,
  setDate,
  calendarView,
  setCalendarView,
  destination,
  setDestination,
  moveCalendar,
  setSelectedPublication,
  openDemands = [],
  openTruncated = false,
  spaceNames = {},
  agendaLength = 7,
  setAgendaLength,
  setSelectedTask,
}: {
  live?: LiveCenterActions;
  data: PreviewData;
  /** Publications in the shown period, already narrowed by workspace and destination. */
  calendarItems: PreviewPublication[];
  days: string[];
  date: string;
  setDate: (day: string) => void;
  calendarView: CalendarView;
  setCalendarView: (view: CalendarView) => void;
  destination: string;
  setDestination: (name: string) => void;
  moveCalendar: (direction: number) => void;
  setSelectedPublication: (id: string) => void;
  /** Open tasks in the chosen workspaces; the agenda places them on their planned delivery day. */
  openDemands?: PreviewDemand[];
  openTruncated?: boolean;
  spaceNames?: Record<string, string>;
  agendaLength?: number;
  setAgendaLength?: (days: number) => void;
  setSelectedTask?: (id: string) => void;
}) {
  const today = dayKey(new Date());
  // An entry names its destination; the icon belongs to that destination's platform.
  const platformOf = (destination: string) =>
    data.destinations.find((d) => d.name === destination)?.platform || destination;
  // Entries start clamped; "expand all" flips the default and a card's own toggle overrides it.
  const [expandAll, setExpandAll] = useState(false);
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const isExpanded = (id: string) => overrides[id] ?? expandAll;
  const toggle = (id: string) => setOverrides((o) => ({ ...o, [id]: !isExpanded(id) }));
  // A day cell shows its first few entries so a whole week fits on screen; the rest open on request.
  const [openDays, setOpenDays] = useState<Record<string, boolean>>({});
  const dayLimit = calendarView === "month" ? 2 : 4;
  const isDayOpen = (day: string) => openDays[day] ?? expandAll;
  const setAll = (value: boolean) => {
    setExpandAll(value);
    setOverrides({});
    setOpenDays({});
  };
  // A period that is still being read shows placeholders, so it is not mistaken for one with nothing planned.
  const reading = Boolean(live?.pending?.calendar);
  const blank = reading && !calendarItems.length;
  const anyExpanded =
    calendarItems.some((p) => isExpanded(p.id)) ||
    days.some((day) => openDays[day]);
  // The agenda: a day's publications by time, then the tasks planned for delivery that day. Tasks whose day
  // has passed head the list while today is shown.
  const overdue = openDemands.filter((d) => d.due && d.due < today).sort((a, b) => a.due.localeCompare(b.due));
  const publicationRow = (p: PreviewPublication) => (
    <Entry
      key={p.id}
      id={p.id}
      className="cp-calendar-row cp-agenda-row"
      title={plainTitle(p.title)}
      expanded={isExpanded(p.id)}
      onToggle={() => toggle(p.id)}
      onOpen={() => setSelectedPublication(p.id)}
    >
      {(title) => (
        <>
          <time>{p.time}</time>
          <span>
            {title}
            <small className="cp-destination-label">
              <DestinationIcon name={platformOf(p.destination)} workspaceId={p.workspaceId} size={20} />
              {p.destination} · {p.locale}
            </small>
          </span>
          <span className={"cp-state cp-" + p.state}>{tr(publicationLabels[p.state])}</span>
        </>
      )}
    </Entry>
  );
  const taskRow = (d: PreviewDemand, late: boolean) => (
    <Entry
      key={"task:" + d.id}
      id={"task-" + d.id}
      className="cp-calendar-row cp-agenda-row cp-agenda-task"
      title={d.title}
      expanded={isExpanded("task:" + d.id)}
      onToggle={() => toggle("task:" + d.id)}
      onOpen={() => setSelectedTask?.(d.id)}
    >
      {(title) => (
        <>
          <time>
            {tr("交稿")}
            {late && <b>{shortDate(d.due)}</b>}
          </time>
          <span>
            {title}
            <small>
              {spaceNames[d.workspaceId] || d.workspaceId} / {d.section} · {d.languages.join(" / ")}
              {d.priority === "优先" ? " · " + tr("优先") : ""}
            </small>
          </span>
          <span className={"cp-state cp-" + d.state}>{tr(demandLabels[d.state])}</span>
        </>
      )}
    </Entry>
  );
  return (
    <>
      <div className="cp-section-heading">
        <div>
          <h2>{tr("发布日历")}</h2>
          <p>
            {tr("自家站点与外部渠道统一查看，每次发布关联同一件作品。")}
          </p>
        </div>
        <label className="cp-destination">
          {tr("目的地")}
          <select
            value={destination}
            onChange={(e) => setDestination(e.target.value)}
          >
            <option value="all">{tr("全部目的地")}</option>
            <option value="owned">{tr("自家站点")}</option>
            <option value="external">{tr("外部平台")}</option>
            {[
              ...new Set(data.publications.map((p) => p.destination)),
            ].map((d) => (
              <option key={d}>{d}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="cp-calendar-toolbar">
        <div className="cp-calendar-date">
          <button
            aria-label={tr("上一时段")}
            onClick={() => moveCalendar(-1)}
          >
            ‹
          </button>
          <strong>
            {calendarView === "month"
              ? `${date.slice(0, 4)} / ${Number(date.slice(5, 7))}`
              : `${shortDate(days[0])} — ${shortDate(days[days.length - 1])}`}
          </strong>
          <button
            aria-label={tr("下一时段")}
            onClick={() => moveCalendar(1)}
          >
            ›
          </button>
          {calendarView === "agenda" ? (
            <button onClick={() => setDate(today)}>{tr("今天")}</button>
          ) : (
            <button onClick={() => setDate(data.weekStart)}>
              {tr(live ? "本周" : "演示周")}
            </button>
          )}
          {reading && (
            <span className="cp-calendar-reading" role="status">
              {tr("正在读取…")}
            </span>
          )}
        </div>
        <div className="cp-calendar-tools">
        <button
          type="button"
          className="cp-expand-all"
          disabled={!calendarItems.length}
          onClick={() => setAll(!anyExpanded)}
        >
          {tr(anyExpanded ? "全部收起" : "全部展开")}
        </button>
        {calendarView === "agenda" && setAgendaLength && (
          <div className="cp-view-switch" aria-label={tr("日程天数")}>
            {[7, 14].map((n) => (
              <button key={n} aria-pressed={agendaLength === n} onClick={() => setAgendaLength(n)}>
                {tr("{{count}} 天", { count: n })}
              </button>
            ))}
          </div>
        )}
        <div className="cp-view-switch" aria-label={tr("日历视图")}>
          {[
            ["agenda", "日程"],
            ["week", "周"],
            ["month", "月"],
            ["list", "列表"],
          ].map(([id, label]) => (
            <button
              key={id}
              aria-pressed={calendarView === id}
              onClick={() => {
                setCalendarView(id as typeof calendarView);
                // The agenda looks ahead from today; the week and the list start on a Monday.
                if (id === "agenda") setDate(today);
                else if (id !== "month") setDate(monday(date));
              }}
            >
              {tr(label)}
            </button>
          ))}
        </div>
        </div>
      </div>
      {calendarView === "agenda" ? (
        <div className="cp-calendar-list cp-agenda">
          {days[0] <= today && today <= days[days.length - 1] && overdue.length > 0 && (
            <section className="cp-agenda-day cp-agenda-overdue" aria-label={tr("已过计划交稿")}>
              <header>
                <strong>{tr("已过计划交稿")}</strong>
                <span>{overdue.length}</span>
              </header>
              {overdue.map((d) => taskRow(d, true))}
            </section>
          )}
          {days.map((day) => {
            const dayItems = calendarItems.filter((p) => p.date === day),
              due = openDemands.filter((d) => d.due === day);
            return (
              <section key={day} className={"cp-agenda-day" + (day === today ? " cp-agenda-today" : "")} aria-label={day}>
                <header>
                  <strong>{tr(agendaDayName(day, today))}</strong>
                  <time dateTime={day}>{shortDate(day)}</time>
                  <span>{dayItems.length + due.length || ""}</span>
                </header>
                {dayItems.map(publicationRow)}
                {due.map((d) => taskRow(d, false))}
                {blank && <span className="cp-skeleton cp-skeleton-event" aria-hidden="true" />}
                {!dayItems.length && !due.length && !blank && <p className="cp-agenda-none">{tr("没有安排")}</p>}
              </section>
            );
          })}
          {openTruncated && (
            <p className="cp-list-footer">{tr("未完成的需求超过 1000 条，日程只含前 1000 条。")}</p>
          )}
        </div>
      ) : calendarView === "list" ? (
        <div className="cp-calendar-list">
          {calendarItems.map((p) => (
            <Entry
              key={p.id}
              id={p.id}
              className="cp-calendar-row"
              title={plainTitle(p.title)}
              expanded={isExpanded(p.id)}
              onToggle={() => toggle(p.id)}
              onOpen={() => setSelectedPublication(p.id)}
            >
              {(title) => (
                <>
                  <time>
                    {shortDate(p.date)}
                    <b>{p.time}</b>
                  </time>
                  <span>
                    {title}
                    <small className="cp-destination-label">
                      <DestinationIcon
                        name={platformOf(p.destination)}
                        workspaceId={p.workspaceId}
                        size={20}
                      />
                      {p.destination} · {p.locale}
                    </small>
                  </span>
                  <span className={"cp-state cp-" + p.state}>
                    {tr(publicationLabels[p.state])}
                  </span>
                </>
              )}
            </Entry>
          ))}
          {blank && <Loading label={tr("正在读取发布安排…")} />}
          {!calendarItems.length && !blank && (
            <Empty
              title={tr("当前时段没有发布安排")}
              text={tr("可切换日期、目的地或工作空间。")}
            />
          )}
        </div>
      ) : (
        <div className="cp-calendar-scroll">
          <div className={"cp-calendar cp-calendar-" + calendarView}>
            <div className="cp-weekdays">
              {[
                "周一",
                "周二",
                "周三",
                "周四",
                "周五",
                "周六",
                "周日",
              ].map((day) => (
                <span key={day}>{tr(day)}</span>
              ))}
            </div>
            <div className="cp-calendar-grid" aria-busy={blank || undefined}>
              {days.map((day) => {
                const dayItems = calendarItems.filter((p) => p.date === day);
                const open = isDayOpen(day);
                // Hiding a single entry behind a button of the same height saves nothing.
                const hidden = dayItems.length > dayLimit + 1 ? dayItems.length - dayLimit : 0;
                return (
                <section
                  key={day}
                  className={
                    day.slice(0, 7) !== date.slice(0, 7)
                      ? "cp-outside-month"
                      : ""
                  }
                  aria-label={day}
                >
                  <header>
                    <time dateTime={day}>{Number(day.slice(8))}</time>
                    <span>
                      {dayItems.length || ""}
                    </span>
                  </header>
                  {(open || !hidden ? dayItems : dayItems.slice(0, dayLimit)).map((p) => (
                      <Entry
                        key={p.id}
                        id={p.id}
                        className={"cp-event cp-event-" + p.state}
                        title={plainTitle(p.title)}
                        expanded={isExpanded(p.id)}
                        onToggle={() => toggle(p.id)}
                        onOpen={() => setSelectedPublication(p.id)}
                      >
                        {(title) => (
                          <>
                            <span>
                              <time>{p.time}</time>
                              <small>{tr(publicationLabels[p.state])}</small>
                            </span>
                            {title}
                            <small className="cp-destination-label">
                              <DestinationIcon
                                name={platformOf(p.destination)}
                                workspaceId={p.workspaceId}
                                size={16}
                              />
                              <span>{p.destination}</span>
                            </small>
                            <em>{p.locale}</em>
                          </>
                        )}
                      </Entry>
                    ))}
                  {blank &&
                    Array.from({ length: calendarView === "month" ? 1 : 2 }, (_, i) => (
                      <span key={i} className="cp-skeleton cp-skeleton-event" aria-hidden="true" />
                    ))}
                  {hidden > 0 && (
                    <button
                      type="button"
                      className="cp-day-more"
                      aria-expanded={open}
                      onClick={() => setOpenDays((o) => ({ ...o, [day]: !open }))}
                    >
                      {open ? tr("收起") : tr("还有 {{count}} 条", { count: hidden })}
                    </button>
                  )}
                </section>
                );
              })}
            </div>
          </div>
        </div>
      )}
      <div className="cp-calendar-legend">
        {calendarView === "agenda" && <span className="cp-agenda-legend-task">{tr("交稿：需求的计划交稿日")}</span>}
        <span>
          <i className="planned" />
          {tr("待生产")}
        </span>
        <span>
          <i />
          {tr("已排期")}
        </span>
        <span>
          <i className="published" />
          {tr("已发布")}
        </span>
        <span>
          <i className="blocked" />
          {tr("待处理")}
        </span>
        <small>{live
          ? tr("展示时区：{{timezone}} · 中心真实数据", { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone })
          : tr("展示时区：Asia/Shanghai · 数据为示例")}</small>
      </div>
      {live?.calendarTruncated && (
        <p className="cp-list-footer">
          {tr("当前显示前 200 条发布记录，缩短时间范围可查看其余记录。")}
        </p>
      )}
    </>
  );
}
