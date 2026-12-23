import { tr } from "../../uiText";
import type { LiveCenterActions } from "./live";
import { demandLabels, type PreviewDemand, type PreviewSpace, type PreviewTab } from "./model";
import { Empty, Icon, Loading } from "./parts";
import { WorkspaceIcon } from "./PreviewIcons";
import AppIcon from "../../components/Icon";
import "../../../center-admin.css";
import "./cards-overview.css";

export default function OverviewTab({
  live,
  hasAssistant,
  spaces,
  demands,
  spaceById,
  completed,
  total,
  demandCount,
  queuedIn,
  changeTab,
  taskView,
  setScope,
  setTargetSpace,
  setSelectedTask,
}: {
  live?: LiveCenterActions;
  hasAssistant: boolean;
  spaces: PreviewSpace[];
  demands: PreviewDemand[];
  spaceById: Record<string, PreviewSpace>;
  completed: number;
  total: number;
  demandCount: (state: string) => number;
  queuedIn: (workspaceId: string) => number;
  changeTab: (tab: PreviewTab) => void;
  taskView: (state: string) => void;
  setScope: (workspaceIds: string[]) => void;
  setTargetSpace: (workspaceId: string) => void;
  setSelectedTask: (id: string) => void;
}) {
  // Until the overview answers, the figures are unknown rather than zero.
  const reading = Boolean(live?.pending?.overview) && !spaces.length;
  const figure = (value: number) =>
    reading ? <span className="cp-skeleton cp-skeleton-figure" aria-hidden="true" /> : value;
  return (
    <>
      <div className="cp-section-heading">
        <div>
          <h2>{tr("生产概览")}</h2>
          <p>{live ? tr("各目标当前周期汇总；周期与时区以中心配置为准。") : tr("演示周期 · 2026 年 11 月 2 日—8 日")}</p>
        </div>
        <button onClick={() => changeTab("calendar")}>
          {tr("查看发布日历")}
          <Icon kind="arrow" />
        </button>
      </div>
      <div className="cp-metrics" aria-busy={reading || undefined}>
        <div>
          <span>{tr("本周期交稿 / 目标")}</span>
          <strong>
            {figure(completed)}
            {!reading && <small> / {total}</small>}
          </strong>
          <p>{tr("按作品计数，分发次数单独记录")}</p>
        </div>
        <button onClick={() => taskView("queued")}>
          <span>{tr(demandLabels.queued)}</span>
          <strong>
            {figure(demandCount("queued"))}
          </strong>
          <p>{tr("已准备任务说明")}</p>
        </button>
        <button onClick={() => taskView("claimed")}>
          <span>{tr(demandLabels.claimed)}</span>
          <strong>
            {figure(demandCount("claimed"))}
          </strong>
          <p>{tr("由已认领设备继续执行")}</p>
        </button>
        <button onClick={() => taskView("blocked")}>
          <span>{tr(demandLabels.blocked)}</span>
          <strong>
            {figure(demandCount("blocked"))}
          </strong>
          <p>{tr("保留任务与已有结果")}</p>
        </button>
      </div>
      <div className="cp-overview-columns">
        <section>
          <div className="cp-section-heading">
            <h2>{tr("各工作空间")}</h2>
            <span className="cp-muted">
              {spaces.length}
              {tr("个空间 · 交稿进度")}
            </span>
          </div>
          <div className="ca-cards co-spaces" aria-label={tr("各工作空间")}>
            {spaces.map((s) => {
              const queued = queuedIn(s.id);
              return (
                <article className="ca-item" key={s.id}>
                  <header className="ca-item-head">
                    <WorkspaceIcon workspaceId={s.id} name={s.name} size={36} />
                    <div>
                      <button
                        className="ca-item-title"
                        title={tr("查看这个工作空间的需求")}
                        onClick={() => {
                          setScope([s.id]);
                          taskView("all");
                        }}
                      >
                        {s.name}
                      </button>
                      <small>
                        {s.sections.length}
                        {tr("个栏目")}
                      </small>
                    </div>
                  </header>
                  {s.sections.length > 0 && (
                    <ul className="ca-chips" aria-label={tr("栏目")}>
                      {s.sections.map((name) => (
                        <li className="ca-chip" key={name}>
                          {name}
                        </li>
                      ))}
                    </ul>
                  )}
                  {s.target ? (
                    <div className="cp-progress" aria-label={tr("完成进度")}>
                      <progress
                        value={s.completed}
                        max={Math.max(1, s.target)}
                      />
                      <span>
                        {s.completed} / {s.target}
                      </span>
                    </div>
                  ) : (
                    <span className="ca-meta">
                      <AppIcon name="circle" size={13} />
                      {tr("未设生产目标")}
                    </span>
                  )}
                  <dl className="ca-figures">
                    <div>
                      <dt>{tr("本周期目标")}</dt>
                      <dd>
                        {s.target}
                        <small>{tr("篇")}</small>
                      </dd>
                    </div>
                    <div>
                      <dt>{tr("已交稿")}</dt>
                      <dd>{s.completed}</dd>
                    </div>
                    <div>
                      <dt>{tr("待领取")}</dt>
                      <dd>{queued}</dd>
                    </div>
                  </dl>
                  <footer className="ca-item-foot">
                    <span className="ca-row-actions">
                      <button
                        className="cp-text-button"
                        onClick={() => {
                          setScope([s.id]);
                          taskView("all");
                        }}
                      >
                        <AppIcon name="inbox" size={14} />
                        {tr("查看需求")}
                      </button>
                      <button
                        className="cp-text-button"
                        onClick={() => setTargetSpace(s.id)}
                      >
                        <AppIcon name="settings" size={14} />
                        {tr("调整目标")}
                      </button>
                    </span>
                  </footer>
                </article>
              );
            })}
          </div>
          {!spaces.length && live?.pending?.overview && (
            <Loading label={tr("正在读取工作空间…")} rows={4} />
          )}
          {!spaces.length && !live?.pending?.overview && (
            <Empty
              title={tr("请选择工作空间")}
              text={tr("从右上角选择一个或多个工作空间。")}
            />
          )}
        </section>
        <aside className="cp-overview-aside">
          <div className="cp-section-heading">
            <h2>{tr("优先关注")}</h2>
            <span className="cp-dot" />
          </div>
          {demands
            .filter(
              (d) =>
                d.state === "blocked" ||
                (d.priority === "优先" && d.state === "queued"),
            )
            .slice(0, 3)
            .map((d) => (
              <button
                className="cp-attention"
                key={d.id}
                onClick={() => setSelectedTask(d.id)}
              >
                <span className={"cp-state cp-" + d.state}>
                  {tr(demandLabels[d.state])}
                </span>
                <strong>{d.title}</strong>
                <small className="co-attention-source">
                  <WorkspaceIcon workspaceId={d.workspaceId} name={spaceById[d.workspaceId].name} size={16} />
                  {spaceById[d.workspaceId].name} · {d.section}
                </small>
                <span>
                  {d.state === "blocked"
                    ? tr("查看原因与保留结果")
                    : tr("查看写作角度与任务说明")}{" "}
                  <span aria-hidden="true">↗</span>
                </span>
              </button>
            ))}
          {!demands.some(
            (d) =>
              d.state === "blocked" ||
              (d.priority === "优先" && d.state === "queued"),
          ) && (
            <p className="cp-muted">
              {live?.pending?.demands && !demands.length
                ? tr("正在读取需求…")
                : tr("当前范围没有需要优先关注的任务。")}
            </p>
          )}
          <div className="cp-aside-note">
            <span>{tr(hasAssistant ? "线上管理助手" : "生产目标")}</span>
            <strong>{tr("按目标维护需求池")}</strong>
            <p>
              {!hasAssistant
                ? tr("已启用的生产目标按周期和时区补充需求，由执行设备认领。")
                : live
                ? tr("在中心管理生产目标，选择本机智能体执行任务。退出桌面后，已启用的目标仍会继续维护。")
                : tr("这里预留最近巡检、调整理由与运行状态。实际服务由中心接入。")}
            </p>
            {hasAssistant ? (
              <button onClick={() => changeTab("assistant")}>
                {tr("查看助手界面")}
                <Icon kind="arrow" />
              </button>
            ) : (
              <button onClick={() => live!.manage("goals")}>
                {tr("维护生产目标")}
                <Icon kind="arrow" />
              </button>
            )}
          </div>
        </aside>
      </div>
    </>
  );
}
