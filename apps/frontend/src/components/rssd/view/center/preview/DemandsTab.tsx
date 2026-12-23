import { tr } from "../../uiText";
import type { LiveCenterActions } from "./live";
import { demandLabels, type PreviewDemand, type PreviewSpace, type PreviewTab } from "./model";
import { Empty, Loading, Icon, shortDate, usePaged } from "./parts";
import { WorkspaceIcon } from "./PreviewIcons";
import AppIcon from "../../components/Icon";
import { Languages } from "../../../cards-tables";

const kindIcons = { 写作: "text", 翻译: "globe", 补充更新: "refresh" } as const;
/** A worker id short enough to read in a column; the whole id stays in the title. */
const shortWorker = (id: string) => (id.length > 18 ? id.slice(0, 10) + "…" + id.slice(-4) : id);

export default function DemandsTab({
  live,
  filteredDemands,
  spaceById,
  state,
  setState,
  search,
  setSearch,
  term,
  demandCount,
  changeTab,
  setMessage,
  setSelectedTask,
  hasAssistant,
  onNew,
}: {
  /** Opens the form that adds a task; absent in the sample preview. */
  onNew?: () => void;
  live?: LiveCenterActions;
  /** The rows to list: already narrowed by workspace, state and search. */
  filteredDemands: PreviewDemand[];
  spaceById: Record<string, PreviewSpace>;
  state: string;
  setState: (state: string) => void;
  search: string;
  setSearch: (text: string) => void;
  term: string;
  demandCount: (state: string) => number;
  hasAssistant: boolean;
  changeTab: (tab: PreviewTab) => void;
  setMessage: (text: string) => void;
  setSelectedTask: (id: string) => void;
}) {
  // The pool is read 200 at a time; the page shows 50 of what has been read.
  const paged = usePaged(filteredDemands, state + "\n" + term);
  return (
    <>
      <div className="cp-section-heading">
        <div>
          <h2>{tr("需求池")}</h2>
          <p>{tr("每条需求包含初始写法，认领后按原要求执行。")}</p>
        </div>
        {onNew && (
          <button className="cp-primary" onClick={onNew}>
            {tr("新建需求")}
            <Icon kind="plus" />
          </button>
        )}
        {hasAssistant && (
          <button
            className="cp-primary"
            onClick={() => {
              changeTab("assistant");
              setMessage(tr("根据当前目标，检查需求缺口并准备新的选题。"));
            }}
          >
            {tr("让助手补充选题")}
            <Icon kind="plus" />
          </button>
        )}
      </div>
      <div className="cp-filter-row">
        <div
          className="cp-state-filters"
          aria-label={tr("按任务状态筛选")}
        >
          {[["all", "全部"], ...Object.entries(demandLabels)].map(
            ([id, label]) => (
              <button
                key={id}
                aria-pressed={state === id}
                onClick={() => setState(id)}
              >
                {tr(label)}
                <span>
                  {id === "all"
                    ? demandCount("all")
                    : demandCount(id)}
                </span>
              </button>
            ),
          )}
        </div>
        <label className="cp-search">
          <Icon kind="search" />
          <input
            aria-label={tr("搜索需求")}
            type="search"
            placeholder={tr("搜索选题、栏目…")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
      </div>
      <div className="cp-table-wrap">
        <table className="cp-demands-table">
          <thead>
            <tr>
              <th>{tr("选题与栏目")}</th>
              <th className="cp-fit">{tr("任务")}</th>
              <th className="cp-fit">{tr("状态")}</th>
              <th className="cp-fit">{tr("计划交稿")}</th>
              <th className="cp-fit">{tr("执行设备")}</th>
              <th className="cp-fit">{tr("优先级")}</th>
            </tr>
          </thead>
          <tbody>
            {paged.rows.map((d) => (
              <tr key={d.id}>
                <td>
                  <button
                    className="cp-task-title"
                    onClick={() => setSelectedTask(d.id)}
                  >
                    {d.title}
                  </button>
                  <small className="ct-under">
                    <WorkspaceIcon workspaceId={d.workspaceId} name={spaceById[d.workspaceId].name} size={18} />
                    <span>
                      {spaceById[d.workspaceId].name} / {d.section}
                    </span>
                    <Languages items={d.languages.map((locale) => ({ locale }))} />
                  </small>
                </td>
                <td>
                  <span className="ct-kind">
                    <AppIcon name={kindIcons[d.kind] || "file"} size={14} />
                    {tr(d.kind)}
                  </span>
                </td>
                <td>
                  <span className={"cp-state cp-" + d.state}>
                    {tr(demandLabels[d.state])}
                  </span>
                </td>
                <td>
                  <time dateTime={d.due}>{shortDate(d.due)}</time>
                </td>
                <td>
                  {d.owner ? (
                    <span className="ct-device" title={d.owner}>
                      {shortWorker(d.owner)}
                    </span>
                  ) : (
                    <span className="cp-muted">{tr(d.state === "blocked" ? "无" : "等待认领")}</span>
                  )}
                </td>
                <td>
                  <span
                    className={d.priority === "优先" ? "cp-priority" : ""}
                  >
                    {tr(d.priority)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!filteredDemands.length && live?.pending?.demands && (
          <Loading label={tr("正在读取需求…")} />
        )}
        {!filteredDemands.length && !live?.pending?.demands && (
          <Empty
            title={tr("没有匹配的需求")}
            text={tr("试试其他工作空间、状态或搜索词。")}
          />
        )}
      </div>
      {paged.pager}
      {live?.loadMore && (
        <p className="cp-list-footer">
          {term
            ? tr("已显示 {{shown}} 条匹配的需求，中心还有更多。", { shown: filteredDemands.length })
            : tr("已显示 {{shown}} / {{total}} 条", { shown: filteredDemands.length, total: demandCount(state) })}
          <button disabled={live.loading} onClick={live.loadMore}>
            {tr("加载更多")}
          </button>
        </p>
      )}
    </>
  );
}
