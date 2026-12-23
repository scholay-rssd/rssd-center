import AppIcon from "../../components/Icon";
import type { PreviewTab } from "./model";
import { platformImage, siteImage } from "./assets";

export function WorkspaceIcon({
  workspaceId,
  size = 28,
  name,
}: {
  workspaceId: string;
  size?: number;
  /** Shown as a one-letter tile when the workspace has no image. */
  name?: string;
}) {
  const src = siteImage(workspaceId);
  return (
    <span
      className="cp-brand cp-workspace-brand"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {src ? (
        <img src={src} alt="" draggable={false} />
      ) : name ? (
        <b className="cp-brand-letter" style={{ fontSize: Math.round(size * 0.46) }}>{Array.from(name.trim())[0]}</b>
      ) : (
        <AppIcon name="globe" size={size - 8} />
      )}
    </span>
  );
}

/** A one-letter tile for something with a name and no mark: a platform, a board, a persona. */
export function LetterTile({ name, size = 28 }: { name: string; size?: number }) {
  return (
    <span className="cp-brand cp-letter-tile" style={{ width: size, height: size }} aria-hidden="true">
      <b className="cp-brand-letter" style={{ fontSize: Math.round(size * 0.46) }}>{Array.from(name.trim())[0] || "·"}</b>
    </span>
  );
}

/** The platforms with a mark under /rssd-ui/platforms (see the README there). */
export const PLATFORM_MARKS = new Set(["36kr", "baidu", "bilibili", "cls", "coolapk", "douban", "douyin", "github", "hackernews", "hupu", "juejin", "kuaishou", "sspai", "thepaper", "tieba", "toutiao", "wallstreetcn", "weibo", "xueqiu", "zhihu"]);
const PLATFORM_FILES: Record<string, string> = { discourse: "/rssd-ui/platforms/discourse.svg" };

/** The mark of a platform a list or a set of terms comes from: its logo where the Center ships one, else a letter. A board id such as weibo-hot counts as weibo. */
export function PlatformMark({ id, name, size = 28 }: { id?: string; name: string; size?: number }) {
  const key = String(id || "").toLowerCase(), base = key.split(/[-_.\s]/)[0];
  const file = PLATFORM_FILES[key] || PLATFORM_FILES[base] || (PLATFORM_MARKS.has(key) ? key : PLATFORM_MARKS.has(base) ? base : "");
  if (!file) return <LetterTile name={name} size={size} />;
  return (
    <span className="cp-brand cp-platform-mark" style={{ width: size, height: size }} aria-hidden="true">
      <img src={file.startsWith("/") ? file : "/rssd-ui/platforms/" + file + ".png"} alt="" width={size} height={size} />
    </span>
  );
}

export function DestinationIcon({
  name,
  workspaceId,
  size = 30,
}: {
  name: string;
  workspaceId?: string;
  size?: number;
}) {
  const src = platformImage(name);
  if (!src && workspaceId)
    return <WorkspaceIcon workspaceId={workspaceId} size={size} />;
  return (
    <span
      className="cp-brand cp-platform-brand"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {src ? (
        <img src={src} alt="" draggable={false} />
      ) : (
        <AppIcon name="globe" size={size - 8} />
      )}
    </span>
  );
}

export function NavigationIcon({ tab }: { tab: PreviewTab }) {
  if (tab === "calendar")
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="3" y="5" width="18" height="16" rx="2.5" />
        <path d="M7 3v4m10-4v4M3 11h18M7 15h2m6 0h2M7 18h2" />
      </svg>
    );
  if (tab === "templates")
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6 3h9l4 4v14H6z" />
        <path d="M14 3v5h5M9 12h7M9 16h7" />
      </svg>
    );
  if (tab === "plugins")
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M9 3v5M15 3v5M6 8h12v4a6 6 0 0 1-12 0zM12 18v3" />
      </svg>
    );
  if (tab === "personas" || tab === "hot")
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {tab === "personas" ? (
          <>
            <circle cx="12" cy="8" r="3.5" />
            <path d="M5 20c.6-3.6 3.4-5.5 7-5.5s6.4 1.9 7 5.5" />
          </>
        ) : (
          <path d="M12 3c.5 3.2 4.5 5 4.5 9.5a4.5 4.5 0 0 1-9 0c0-1.6.7-2.8 1.7-3.8.3 1.3 1 2 1.8 2.3C10.5 8.5 10.8 5.5 12 3Z" />
        )}
      </svg>
    );
  return (
    <AppIcon
      name={
        {
          overview: "grid",
          demands: "inbox",
          channels: "send",
          assistant: "sparkle",
          legacy: "folder",
          works: "file",
          settings: "settings",
          metrics: "chart",
          workspaces: "home",
          sources: "rss",
          labels: "tag",
        }[tab] as "grid" | "inbox" | "send" | "sparkle" | "folder" | "file" | "settings" | "chart" | "home" | "rss" | "tag"
      }
      size={18}
    />
  );
}

/** The RSSD mark, as the desktop client draws it: orthogonal letterforms in the text colour. */
export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <svg
      className="cp-brand-mark"
      width={size}
      height={size}
      viewBox="8 12 112 104"
      fill="none"
      stroke="currentColor"
      strokeWidth="7"
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
    >
      <path d="M16.5 108V20H30.5V108M16.5 64H30.5 M57.5 20H43.5V64H57.5V108H43.5 M84.5 20H70.5V64H84.5V108H70.5 M97.5 20H111.5V108H97.5Z" />
    </svg>
  );
}
