import type { ReactNode } from "react";

export type InlineNoticeTone = "error" | "warning" | "success" | "info";

const ICON: Record<InlineNoticeTone, ReactNode> = {
  error: (
    <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14">
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6M9 9l6 6" />
    </svg>
  ),
  warning: (
    <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14">
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4M12 17h.01" />
    </svg>
  ),
  success: (
    <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14">
      <circle cx="12" cy="12" r="10" />
      <path d="m8 12 3 3 5-6" />
    </svg>
  ),
  info: (
    <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14">
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4M12 8h.01" />
    </svg>
  ),
};

/**
 * Quiet status line for the settings cards: icon, optional lead-in in bold,
 * then the message. Replaces the full-bleed coloured `.notice` blocks, whose
 * heavy border + fill read as a modal error even for a transient fetch hiccup
 * and stacked badly when several sections failed at once.
 */
export function InlineNotice({
  tone,
  title,
  children,
  action,
  className,
  testId,
}: {
  tone: InlineNoticeTone;
  /** Short bold lead-in, e.g. 「加载失败」; the message follows on the same line. */
  title?: string;
  children: ReactNode;
  /** Optional trailing control (重试 / 重新登录). */
  action?: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      className={`inline-notice ${tone}${className ? ` ${className}` : ""}`}
      data-testid={testId}
      role={tone === "error" ? "alert" : "status"}
    >
      {ICON[tone]}
      <span className="inline-notice-body">
        {title ? <strong>{title}</strong> : null}
        <span>{children}</span>
      </span>
      {action ? <span className="inline-notice-action">{action}</span> : null}
    </div>
  );
}
