import { tr } from "../../uiText";
import { useState, type ReactNode } from "react";
import { Loading } from "./parts";
import { DestinationIcon, WorkspaceIcon } from "./PreviewIcons";
import AppIcon, { type IconName } from "../../components/Icon";
import "../../../center-admin.css";
import "./cards-overview.css";
import type {
  PreviewDestination,
  PreviewPublication,
  PreviewSpace,
} from "./model";

// Forums and communities, as the Center names their platforms; every other external platform is a social account.
const COMMUNITY = new Set(["discourse", "lemmy", "reddit", "skool"]);
const GROUPS: { id: string; label: string; icon: IconName }[] = [
  { id: "owned", label: "自家站点", icon: "home" },
  { id: "social", label: "社交账号", icon: "share" },
  { id: "community", label: "社区与论坛", icon: "globe" },
];
const groupOf = (d: PreviewDestination) =>
  d.kind === "owned" ? "owned" : COMMUNITY.has(d.platform.toLowerCase()) ? "community" : "social";
// Within a group, the ones that need a look come first, then the unconnected ones.
const ORDER = { needs_attention: 0, not_connected: 1, connected: 2 };

export default function ChannelsPreview({
  spaces,
  liveMode=false,
  loading=false,
  destinations,
  publications,
  onManage,
  onCalendar,
  tools,
}: {
  liveMode?:boolean;
  /** The channels have not answered yet. */
  loading?:boolean;
  /** Channel actions of a real Center; replaces the note that management happens elsewhere. */
  tools?: ReactNode;
  spaces: PreviewSpace[];
  destinations: PreviewDestination[];
  publications: PreviewPublication[];
  onManage: (destination: PreviewDestination) => void;
  onCalendar: (name: string) => void;
}) {
  const [kind, setKind] = useState("all");
  const scoped = destinations.filter((d) =>
    d.workspaceIds.some((id) => spaces.some((s) => s.id === id)),
  );
  const visible = scoped.filter((d) => kind === "all" || d.kind === kind);
  const counts = (name: string) =>
    publications.filter((p) => p.destination === name);
  const groups = GROUPS.map((group) => ({
    ...group,
    items: visible
      .filter((d) => groupOf(d) === group.id)
      .sort((a, b) => ORDER[a.state] - ORDER[b.state]),
  })).filter((group) => group.items.length);
  return (
    <section>
      <div className="cp-section-heading">
        <div>
          <h2>{tr("发布渠道")}</h2>
          <p>{tr("自家站点、社交账号与论坛，都是作品的发布目的地。")}</p>
        </div>
        {!liveMode && <span className="cp-muted">{tr("账号与授权状态均为示例")}</span>}
      </div>
      <div className="cp-filter-row">
        <div className="cp-state-filters" aria-label={tr("按渠道类型筛选")}>
          {[
            ["all", "全部渠道"],
            ["owned", "自家站点"],
            ["external", "外部平台"],
          ].map(([id, label]) => (
            <button
              key={id}
              aria-pressed={kind === id}
              onClick={() => setKind(id)}
            >
              <AppIcon
                name={
                  id === "owned" ? "home" : id === "external" ? "globe" : "grid"
                }
                size={15}
              />
              {tr(label)}
              <span>
                {scoped.filter((d) => id === "all" || d.kind === id).length}
              </span>
            </button>
          ))}
        </div>
        {tools ? (
          <div className="cp-channel-tools">{tools}</div>
        ) : (
          <span className="cp-muted">
            {tr("管理操作在浏览器中的线上中心完成")}
          </span>
        )}
      </div>
      {groups.map((group) => (
        <section className="co-channel-group" key={group.id} aria-label={tr(group.label)}>
          <h3 className="co-group-heading">
            <AppIcon name={group.icon} size={14} />
            {tr(group.label)}
            <span>{group.items.length}</span>
          </h3>
          <div className="ca-cards">
            {group.items.map((d) => {
              const own = counts(d.name);
              const pending = own.filter(
                (p) => p.state === "planned" || p.state === "scheduled",
              ).length;
              const blocked = own.filter((p) => p.state === "blocked").length;
              const sources = d.workspaceIds
                .map((id) => spaces.find((s) => s.id === id))
                .filter((s): s is PreviewSpace => Boolean(s));
              return (
                <article
                  className={"ca-item co-channel" + (d.state === "needs_attention" ? " co-attention" : "")}
                  key={d.name}
                >
                  <header className="ca-item-head">
                    <DestinationIcon
                      name={d.platform}
                      workspaceId={
                        d.kind === "owned" ? d.workspaceIds[0] : undefined
                      }
                      size={36}
                    />
                    <div>
                      <h3 title={d.name}>{d.name}</h3>
                      <small title={d.account}>{d.account}</small>
                    </div>
                    <span
                      className={
                        "cp-state " +
                        (d.state === "connected"
                          ? "cp-claimed"
                          : d.state === "needs_attention"
                            ? "cp-blocked"
                            : "")
                      }
                    >
                      {d.state === "connected"
                        ? tr("已连接")
                        : d.state === "needs_attention"
                          ? tr("需要检查")
                          : tr("未连接")}
                    </span>
                  </header>
                  <span className="ca-meta">
                    <AppIcon name={d.state === "needs_attention" ? "alert" : "link"} size={13} />
                    {d.auth}
                  </span>
                  <div className="co-sources">
                    <span className="co-label">{tr("内容来源")}</span>
                    {sources.length ? (
                      <ul className="ca-chips" aria-label={tr("内容来源")}>
                        {sources.map((s) => (
                          <li className="ca-chip" key={s.id}>
                            <WorkspaceIcon workspaceId={s.id} name={s.name} size={16} />
                            {s.name}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span className="cp-muted">—</span>
                    )}
                  </div>
                  <dl className="ca-figures">
                    <div>
                      <dt>{tr("待发布")}</dt>
                      <dd>{pending}</dd>
                    </div>
                    <div>
                      <dt>{tr("待处理")}</dt>
                      <dd className={blocked > 0 ? "ca-figure-alert" : undefined}>
                        {blocked || "—"}
                      </dd>
                    </div>
                  </dl>
                  <footer className="ca-item-foot">
                    <span className="ca-row-actions">
                      <button
                        className="cp-text-button"
                        onClick={() => onCalendar(d.name)}
                      >
                        <AppIcon name="clock" size={14} />
                        {tr("查看排期")}
                      </button>
                      <button
                        className="cp-text-button"
                        onClick={() => onManage(d)}
                      >
                        <AppIcon name="settings" size={14} />
                        {tr(tools ? "管理" : "管理入口 ↗")}
                      </button>
                    </span>
                  </footer>
                </article>
              );
            })}
          </div>
        </section>
      ))}
      {!visible.length && loading && (
        <Loading label={tr("正在读取发布渠道…")} rows={4} />
      )}
      {!visible.length && !loading && (
        <p className="cp-empty">{tr("当前范围没有对应渠道。")}</p>
      )}
      <p className="cp-channels-note">
        {tr(
          "工作空间决定内容归属，渠道决定发到哪里。同一工作空间可以发布到多个账号，同一渠道也可以承接多个工作空间。",
        )}
      </p>
    </section>
  );
}
