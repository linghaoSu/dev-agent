import type { EvidenceKind } from "@ci-agent/shared";

/**
 * The review view's glyphs use a 20×20 grid.
 * Stroke, size and colour come from `.review-view svg.rv-icon` in styles.css.
 */
const paths = {
  source: <path d="m7 5-5 5 5 5M13 5l5 5-5 5M11 4l-2 12" />,
  /** §18.14: collapse (») / expand («, mirrored) the unit sidebar. */
  "double-chevron": <path d="m5 5 5 5-5 5M10 5l5 5-5 5" />,
  /** §18.14: the unit sidebar itself — a window with a right-hand panel. */
  aside: (
    <>
      <rect height="13" rx="2" width="15" x="2.5" y="3.5" />
      <path d="M12.5 3.5v13" />
    </>
  ),
  list: <path d="M7 5h10M7 10h10M7 15h10M3 5h.01M3 10h.01M3 15h.01" />,
  doc: <path d="M5 2.5h7l3 3V17H5zM12 2.5V6h3M8 9h4M8 12h4" />,
  history: <path d="M3 8a7 7 0 1 1 1 7M3 3v5h5M10 6v4l3 2" />,
  ticket: <path d="M3 5h14v4a2 2 0 0 0 0 4v3H3v-3a2 2 0 0 0 0-4zM8 7v7" />,
  graph: (
    <>
      <circle cx="10" cy="4" r="2" />
      <circle cx="4" cy="15" r="2" />
      <circle cx="16" cy="15" r="2" />
      <path d="M10 6v4M4 13v-3h12v3" />
    </>
  ),
  finding: <path d="M3 3h14v10H9l-4 4v-4H3zM7 7h6M7 10h4" />,
  gap: (
    <>
      <circle cx="10" cy="10" r="7" strokeDasharray="2 3" />
      <path d="M10 6v4M10 13h.01" />
    </>
  ),
  /** §18.4.7: a real test run or screenshot — a play triangle in a circle. */
  run: (
    <>
      <circle cx="10" cy="10" r="7" />
      <path d="m8 6.5 5 3.5-5 3.5z" />
    </>
  ),
  check: <path d="m5 10 3 3 7-7" />,
  close: <path d="m5 5 10 10M15 5 5 15" />,
  chevron: <path d="m8 5 5 5-5 5" />,
  down: <path d="m5 8 5 5 5-5" />,
  arrow: <path d="M3 10h14M13 6l4 4-4 4" />,
  /** §13.11「← 返回」after a jump. */
  back: <path d="M17 10H3M7 6l-4 4 4 4" />,
  external: <path d="M11 3h6v6M17 3l-9 9M8 4H4v12h12v-4" />,
  lock: (
    <>
      <rect x="4" y="9" width="12" height="8" rx="2" />
      <path d="M6 9V6a4 4 0 0 1 8 0v3" />
    </>
  ),
  agent: <path d="m10 2 7 4v8l-7 4-7-4V6zM3 6l7 4 7-4M10 10v8" />,
  branch: (
    <>
      <circle cx="5" cy="4" r="2" />
      <circle cx="5" cy="16" r="2" />
      <circle cx="15" cy="4" r="2" />
      <path d="M5 6v8M15 6v3c0 3-10 1-10 5" />
    </>
  ),
  sun: (
    <>
      <circle cx="10" cy="10" r="3" />
      <path d="M10 1v2M10 17v2M1 10h2M17 10h2M4 4l1 1M15 15l1 1M4 16l1-1M15 5l1-1" />
    </>
  ),
  moon: <path d="M16.5 12.5A7 7 0 0 1 7.5 3.5a7 7 0 1 0 9 9z" />,
  layers: (
    <>
      <rect x="3" y="3" width="14" height="6" rx="1" />
      <rect x="3" y="11" width="14" height="6" rx="1" />
    </>
  ),
  split: (
    <>
      <rect x="3" y="3" width="6" height="14" rx="1" />
      <rect x="11" y="3" width="6" height="14" rx="1" />
    </>
  ),
  wrap: <path d="M3 5h14M3 9h10a3 3 0 0 1 0 6h-3M12 13l-2 2 2 2M3 13h3" />,
  refresh: <path d="M3 8a7 7 0 0 1 12-3l2 2M17 2v5h-5M17 12a7 7 0 0 1-12 3l-2-2M3 18v-5h5" />,
  conflict: <path d="M3 6h14M14 3l3 3-3 3M17 14H3M6 11l-3 3 3 3" />,
  info: (
    <>
      <circle cx="10" cy="10" r="7" />
      <path d="M10 9v5M10 6h.01" />
    </>
  ),
  warning: <path d="m10 2 8 15H2zM10 7v4M10 14h.01" />,
  /** §18.8 a new compile error shown as a circled exclamation. */
  error: (
    <>
      <circle cx="10" cy="10" r="7" />
      <path d="M10 6.5v4.5M10 13.5h.01" />
    </>
  ),
  /** §18.8 a pinned type card. */
  pin: <path d="M7.5 2.5h5l-1 4 3 3v1.5h-9V9.5l3-3zM10 11v6.5" />,
  file: <path d="M5 2h7l4 4v12H5zM12 2v5h4" />,
  bars: <path d="M3 14v3M7 11v6M11 7v10M15 3v14" />,
  diamond: <path d="m10 3 7 7-7 7-7-7z" />,
  bold: <path d="M6 4h5a3 3 0 0 1 0 6H6zM6 10h6a3 3 0 0 1 0 6H6z" />,
  link: <path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.8-2.8a3 3 0 0 0-4.2-4.2l-1 1M11.5 8.5a3 3 0 0 0-4.2 0l-2.8 2.8a3 3 0 0 0 4.2 4.2l1-1" />,
  attachment: <path d="m15 9-5.6 5.6a3.2 3.2 0 0 1-4.5-4.5L10.6 4.4a2.1 2.1 0 0 1 3 3L8 13a1 1 0 0 1-1.5-1.5L11.8 6.2" />,
  suggest: <path d="M4 16h3l8.5-8.5a2.1 2.1 0 0 0-3-3L4 13zM11.5 5.5l3 3" />,
  more: (
    <>
      <circle cx="5" cy="10" r="1" />
      <circle cx="10" cy="10" r="1" />
      <circle cx="15" cy="10" r="1" />
    </>
  ),
  plus: <path d="M10 4v12M4 10h12" />,
  move: <path d="M3 7h12M12 4l3 3-3 3M17 13H5M8 10l-3 3 3 3" />,
  /** §13.9「显示原始 diff」: angle brackets. */
  code: <path d="M7 6l-4 4 4 4M13 6l4 4-4 4" />,
  /** §13.9 the smart view: lines with an indent arrow. */
  indent: <path d="M3 4h14M9 8h8M9 12h8M3 16h14M3 7.5l3 2.5-3 2.5" />,
  /** §13.9 the wrap badge: a layer of brackets around lines. */
  enclose: <path d="M7 3H4v14h3M13 3h3v14h-3M8 8h4M8 12h4" />,
  /** §18.9 expand buttons in the fold bar's line-number column. */
  "expand-up": <path d="M10 16V4M5 9l5-5 5 5" />,
  "expand-down": <path d="M10 4v12M5 11l5 5 5-5" />,
  "expand-all": <path d="M10 3v14M6 7l4-4 4 4M6 13l4 4 4-4" />,
  /** §18.10.2 the full-screen diff: corners out, and corners in to leave. */
  maximize: <path d="M3 8V3h5M12 3h5v5M17 12v5h-5M8 17H3v-5" />,
  minimize: <path d="M8 3v5H3M17 8h-5V3M12 17v-5h5M3 12h5v5" />,
  /** §18.8.16 copy a path: two overlapping sheets. */
  copy: <path d="M7 7h9v10H7zM4 13V3h9" />,
  /** §13.4.2 the file tree: a folder, and file-type glyphs by extension. */
  folder: <path d="M2.5 5.5V4h5l2 2h8v10h-15z" />,
  "file-vue": <path d="M2.5 4h4l3.5 6L13.5 4h4L10 17zM6.5 4 10 10l3.5-6" />,
  "file-ts": <path d="M2.5 4h7M6 4v12M16.5 5a3.3 3.3 0 0 0-5 1.5c-1 3 5.5 3 5.5 6a3.4 3.4 0 0 1-6 2" />,
  "file-json": <path d="M7 3H5v5l-2 2 2 2v5h2M13 3h2v5l2 2-2 2v5h-2M10 8v.1M10 12v.1" />,
  "file-md": <path d="M2 15V5l4 5 4-5v10M15 5v10M12 12l3 3 3-3" />,
  "file-yaml": <path d="M4 4h12M4 8h3M10 8h6M4 12h3M10 12h6M4 16h12" />,
  /** The brand mark uses a 24×24 grid. */
  brand: <path d="m9 5-6 7 6 7M15 5l6 7-6 7M14 7l-4 10" />,
} satisfies Record<string, JSX.Element>;

export type IconName = keyof typeof paths;

export function Icon({ name, className }: { name: IconName | EvidenceKind; className?: string }) {
  return (
    <svg aria-hidden="true" className={className ? `rv-icon ${className}` : "rv-icon"} viewBox={name === "brand" ? "0 0 24 24" : "0 0 20 20"}>
      {paths[name]}
    </svg>
  );
}
