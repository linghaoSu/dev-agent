export interface WorkspaceChangeEntry {
  raw: string;
  status: string;
  path: string;
}

export interface WorkspaceChangeSummary {
  entries: WorkspaceChangeEntry[];
  headChanged: boolean;
  preparedHeadSha: string;
  currentHeadSha: string;
}

export interface IssuePlanWorkspaceChangeNotice extends WorkspaceChangeSummary {
  omittedEntries: number;
}

const ISSUE_PLAN_WORKSPACE_CHANGES_PREFIX = "Issue plan workspace changes detected:";
const DEFAULT_LOG_ENTRY_LIMIT = 50;
const DEFAULT_RENDER_ENTRY_LIMIT = 12;

export function parseGitStatusPorcelain(output: string): WorkspaceChangeEntry[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .map((raw) => ({
      raw,
      status: raw.slice(0, 2).trim() || raw.slice(0, 2),
      path: raw.length > 3 ? raw.slice(3) : raw,
    }));
}

export function hasWorkspaceChanges(summary: WorkspaceChangeSummary): boolean {
  return summary.entries.length > 0 || summary.headChanged;
}

export function formatIssuePlanWorkspaceChangesLog(
  summary: WorkspaceChangeSummary,
  entryLimit = DEFAULT_LOG_ENTRY_LIMIT,
): string {
  const notice: IssuePlanWorkspaceChangeNotice = {
    entries: summary.entries.slice(0, entryLimit),
    headChanged: summary.headChanged,
    preparedHeadSha: summary.preparedHeadSha,
    currentHeadSha: summary.currentHeadSha,
    omittedEntries: Math.max(0, summary.entries.length - entryLimit),
  };
  return `${ISSUE_PLAN_WORKSPACE_CHANGES_PREFIX} ${JSON.stringify(notice)}`;
}

export function isIssuePlanWorkspaceChangesLog(message: string): boolean {
  return message.startsWith(ISSUE_PLAN_WORKSPACE_CHANGES_PREFIX);
}

export function extractLatestIssuePlanWorkspaceChanges(
  logs: readonly { message: string }[],
): IssuePlanWorkspaceChangeNotice | undefined {
  for (const log of [...logs].reverse()) {
    const notice = parseIssuePlanWorkspaceChangesLog(log.message);
    if (notice) {
      return notice;
    }
  }
  return undefined;
}

export function renderIssuePlanWorkspaceChangesMarkdown(
  notice: IssuePlanWorkspaceChangeNotice,
  options: { heading?: string; entryLimit?: number } = {},
): string[] {
  const entryLimit = options.entryLimit ?? DEFAULT_RENDER_ENTRY_LIMIT;
  const entries = notice.entries.slice(0, entryLimit);
  const omitted = notice.omittedEntries + Math.max(0, notice.entries.length - entryLimit);
  const lines = [
    options.heading ?? "## 计划阶段工作区变更",
    "",
    "计划任务完成后检测到以下工作区变化。CI Agent 未提交或推送这些变化；它们仅用于审查计划生成过程。",
    "",
  ];
  if (notice.headChanged) {
    lines.push(
      `- HEAD: \`${shortSha(notice.preparedHeadSha)}\` -> \`${shortSha(notice.currentHeadSha)}\``,
    );
  }
  for (const entry of entries) {
    lines.push(`- \`${escapeInlineCode(entry.raw)}\``);
  }
  if (omitted > 0) {
    lines.push(`- 还有 ${omitted} 项未显示。`);
  }
  return lines;
}

function parseIssuePlanWorkspaceChangesLog(message: string): IssuePlanWorkspaceChangeNotice | undefined {
  if (!isIssuePlanWorkspaceChangesLog(message)) {
    return undefined;
  }
  try {
    const value = JSON.parse(message.slice(ISSUE_PLAN_WORKSPACE_CHANGES_PREFIX.length).trim());
    if (!isIssuePlanWorkspaceChangeNotice(value)) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

function isIssuePlanWorkspaceChangeNotice(value: unknown): value is IssuePlanWorkspaceChangeNotice {
  if (!isRecord(value) || !Array.isArray(value.entries)) {
    return false;
  }
  return (
    value.entries.every(isWorkspaceChangeEntry) &&
    typeof value.headChanged === "boolean" &&
    typeof value.preparedHeadSha === "string" &&
    typeof value.currentHeadSha === "string" &&
    typeof value.omittedEntries === "number"
  );
}

function isWorkspaceChangeEntry(value: unknown): value is WorkspaceChangeEntry {
  return (
    isRecord(value) &&
    typeof value.raw === "string" &&
    typeof value.status === "string" &&
    typeof value.path === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shortSha(value: string): string {
  return value.length > 12 ? value.slice(0, 12) : value;
}

function escapeInlineCode(value: string): string {
  return value.replace(/`/g, "\\`");
}
