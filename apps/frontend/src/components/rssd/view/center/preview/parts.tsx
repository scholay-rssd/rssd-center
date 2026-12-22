// Small pieces shared by the Center tabs and drawers.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { tr } from "../../uiText";

export const shortDate = (date: string) => date.slice(5).replace("-", "/");
export const Icon = ({
  kind,
}: {
  kind: "arrow" | "plus" | "close" | "send" | "search" | "calendar";
}) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {kind === "arrow" ? (
      <path d="m9 5 7 7-7 7" />
    ) : kind === "plus" ? (
      <path d="M12 5v14M5 12h14" />
    ) : kind === "close" ? (
      <path d="m6 6 12 12M6 18 18 6" />
    ) : kind === "send" ? (
      <path d="m12 20 0-16m-6 6 6-6 6 6" />
    ) : kind === "search" ? (
      <>
        <circle cx="10.5" cy="10.5" r="6.5" />
        <path d="m16 16 4 4" />
      </>
    ) : (
      <>
        <rect x="3" y="5" width="18" height="16" rx="2" />
        <path d="M7 3v4m10-4v4M3 11h18" />
      </>
    )}
  </svg>
);

export function Drawer({
  title,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    const focused = document.activeElement as HTMLElement | null;
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute("open", "");
    return () => {
      dialog.close?.();
      focused?.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="center-preview-drawer"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div>
        <header>
          <span>{title}</span>
          <button onClick={onClose} aria-label={tr("关闭详情")}>
            <Icon kind="close" />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

export const PAGE_ROWS = 50;
/** Pages through rows that are already in the browser: the rows of the current page, and the control
    that turns it (nothing when one page holds them all); the control goes right after the list. A change of `reset` goes back to the first
    page; rows arriving or leaving only keep the page within range. Turning a page brings the top of
    the list into view. */
export function usePaged<T>(rows: T[], reset: string, size = PAGE_ROWS): { rows: T[]; pager: ReactNode } {
  const [at, setAt] = useState({ reset, page: 0 });
  const anchor = useRef<HTMLDivElement>(null);
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const page = Math.min(at.reset === reset ? at.page : 0, pages - 1);
  const turn = (next: number) => {
    setAt({ reset, page: next });
    anchor.current?.previousElementSibling?.scrollIntoView?.({ block: "start" });
  };
  return {
    rows: pages > 1 ? rows.slice(page * size, (page + 1) * size) : rows,
    pager: pages > 1 ? (
      <div ref={anchor} className="ca-actions ca-pager" role="navigation" aria-label={tr("翻页")}>
        <button disabled={page === 0} onClick={() => turn(page - 1)}>{tr("上一页")}</button>
        <span>{tr("第 {{page}} / {{pages}} 页", { page: page + 1, pages })}</span>
        <button disabled={page >= pages - 1} onClick={() => turn(page + 1)}>{tr("下一页")}</button>
      </div>
    ) : null,
  };
}

/** Placeholder rows for a list that is still being read, so a slow answer is not mistaken for an empty one. */
export function Loading({ label, rows = 5 }: { label: string; rows?: number }) {
  return (
    <div className="cp-loading" role="status" aria-live="polite">
      <span className="cp-sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="cp-skeleton" aria-hidden="true" />
      ))}
      <p aria-hidden="true">{label}</p>
    </div>
  );
}
export function Empty({ title, text }: { title: string; text: string }) {
  return (
    <div className="cp-empty">
      <Icon kind="calendar" />
      <h3>{title}</h3>
      <p>{text}</p>
    </div>
  );
}
