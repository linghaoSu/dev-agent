// HTML-escaping and URL-path joining shared by the server-rendered pages
// (plan archive, terminal). Moved verbatim out of plan-archive.ts so
// operator-auth.ts no longer imports the plan archive for them
// (consolidation-plan-2026-11 §5 1.1).
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function joinUrlPath(basePath: string, ...parts: string[]): string {
  const base = basePath.replace(/\/+$/, "");
  const suffix = parts.map((part) => part ? encodeURIComponent(part) : "").join("/");
  return `${base}/${suffix}`.replace(/^\/?/, "/");
}
