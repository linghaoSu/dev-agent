/**
 * Project profile phase 3 (design §2.5.10, §2.6.7): the `upstream-notice`
 * block of a downstream review / fix task — published change notices of the
 * internal packages this project depends on, when the MR touches a changed
 * element or upgrades the package. 800 tokens at most; dropped notices are
 * named in the block's last line.
 */
import { estimateProfileTokens, type ChangeNoticeRecord, type ProjectDependencyRecord } from "@ci-agent/shared";

import { generatedNames } from "./proto-surface.ts";
import type { DependencyStore } from "../../store-dependency-tables.ts";

/** §2.5.10: notices older than this are not injected. */
export const NOTICE_MAX_AGE_DAYS = 180;
/** `PROFILE_NOTICE_TOKEN_BUDGET` default, about 4 characters a token. */
export const DEFAULT_NOTICE_TOKEN_BUDGET = 800;

export interface MergeRequestFileDiff {
  old_path: string;
  new_path: string;
  /** Unified diff text, as GitLab returns it. */
  diff?: string;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Added lines of the diffs (the text a review sees as new code). */
function addedText(diffs: readonly MergeRequestFileDiff[], filter?: (path: string) => boolean): string {
  return diffs
    .filter((diff) => !filter || filter(diff.new_path))
    .flatMap((diff) => (diff.diff ?? "").split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")).map((line) => line.slice(1)))
    .join("\n");
}

/** Whether the MR changes the version of `packageName` in a package.json or go.mod. */
export function bumpsPackage(diffs: readonly MergeRequestFileDiff[], packageName: string): boolean {
  return versionChange(diffs, packageName) !== undefined;
}

/**
 * The versions of `packageName` the MR moves between (`from` on removed lines, `to` on added ones);
 * undefined when it does not touch them. A `replace` counts with unknown versions.
 */
export function versionChange(diffs: readonly MergeRequestFileDiff[], packageName: string): { from?: string; to?: string } | undefined {
  const name = escapeRegExp(packageName);
  const npm = new RegExp(`^([+-])\\s*"${name}"\\s*:\\s*"([^"]*)"`, "gm");
  const go = new RegExp(`^([+-])\\s*(?:require\\s+)?${name}\\s+(v\\S+)`, "gm");
  const goReplace = new RegExp(`^[+-]\\s*(?:replace\\s+)?${name}\\s*(?:v\\S+\\s*)?=>`, "m");
  // `replace x => mirror v0.52.0`: the version in effect is the replacement's.
  const goReplaced = new RegExp(`^([+-])\\s*(?:replace\\s+)?${name}\\s*(?:v\\S+\\s*)?=>\\s*\\S+\\s+(v\\S+)`, "gm");
  let found: { from?: string; to?: string } | undefined;
  for (const diff of diffs) {
    const file = diff.new_path.split("/").pop();
    const text = diff.diff ?? "";
    const pattern = file === "package.json" ? npm : file === "go.mod" ? go : undefined;
    if (!pattern) continue;
    for (const match of text.matchAll(pattern)) {
      found ??= {};
      if (match[1] === "-") found.from ??= match[2];
      else found.to ??= match[2];
    }
    if (file === "go.mod" && goReplace.test(text)) {
      const replaced = [...text.matchAll(goReplaced)];
      // The replacement's versions win over the `require` placeholder (`v0.0.0`).
      if (replaced.length > 0) found = {};
      else found ??= {};
      for (const match of replaced) {
        if (match[1] === "-") found.from ??= match[2];
        else found.to ??= match[2];
      }
    }
  }
  return found;
}

/** `^1.2.3` / `v1.2.3` / `1.2.3-beta` → [1, 2, 3]; undefined when there is no version number. */
function versionNumbers(text: string | null | undefined): [number, number, number] | undefined {
  const match = text ? /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : undefined;
}

const compareVersions = (a: [number, number, number], b: [number, number, number]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * Whether a notice belongs to this upgrade: with comparable versions, only a notice
 * after the old version and up to the new one; a downgrade is no upgrade; otherwise (a version
 * missing on either side) the notice applies, as §2.5.10 orders them by publish time.
 */
export function noticeInUpgrade(change: { from?: string; to?: string }, noticeVersion: string | null): boolean {
  const from = versionNumbers(change.from);
  const to = versionNumbers(change.to);
  // A downgrade, or the same version, is no upgrade, whatever the notice's version.
  if (from && to && (compareVersions(to, from) < 0 || (compareVersions(to, from) === 0 && change.from === change.to))) return false;
  // Pre-release versions (`1.2.3-rc.1`, `0.50.0-dev5`) are not compared by number: publish time decides.
  if ([change.from, change.to, noticeVersion].some((text) => text && /\d+\.\d+(?:\.\d+)?-/.test(text))) return true;
  const version = versionNumbers(noticeVersion);
  if (!version) return true;
  if (from && compareVersions(version, from) <= 0) return false;
  if (to && compareVersions(version, to) > 0) return false;
  return true;
}

/**
 * Whether the MR's new code uses an element the notice changed. Text match
 * (§2.5.10 fallback, marked in the composition record): an RPC by its method
 * name, a type by its name, a field / enum value only together with its type
 * name in the same file's added lines (`email` alone is too common).
 */
export function touchesNotice(diffs: readonly MergeRequestFileDiff[], notice: Pick<ChangeNoticeRecord, "items">): boolean {
  return touchedItems(diffs, notice).length > 0;
}

/** The indexes of the notice's items the MR's new code uses (same text match as `touchesNotice`). */
export function touchedItems(diffs: readonly MergeRequestFileDiff[], notice: Pick<ChangeNoticeRecord, "items">): number[] {
  const texts = diffs.map((diff) => addedText([diff])).filter(Boolean);
  const hits: number[] = [];
  notice.items.forEach((item, index) => {
    // The names upstream's analysis recorded (a custom `json_name` included), else derived.
    const names = item.generatedNames ?? (item.schemaRef ? generatedNames({ schemaRef: item.schemaRef }) : { ts: [item.exportName], go: [] });
    const hit = [...names.ts, ...names.go].some((qualified) => {
      const [owner, member] = qualified.includes(".") ? qualified.split(".") as [string, string] : [qualified, undefined];
      return texts.some((text) => {
        const ownerUsed = new RegExp(`\\b${escapeRegExp(owner)}\\b`).test(text);
        if (!member) return ownerUsed;
        // `Users.ListUsers(` / `client.ListUsers(`: the method name is distinctive enough on its own.
        if (item.schemaRef?.startsWith("rpc:") && new RegExp(`\\.${escapeRegExp(member)}\\s*\\(`).test(text)) return true;
        return ownerUsed && new RegExp(`\\b${escapeRegExp(member)}\\b`).test(text);
      });
    });
    if (hit) hits.push(index);
  });
  return hits;
}

export interface UpstreamNoticeSelection {
  text: string;
  injected: Array<{ id: string; updatedAt: string; reason: "touched" | "upgrade" }>;
  omitted: string[];
}

function renderNotice(notice: ChangeNoticeRecord, withExamples: boolean, only?: ReadonlySet<number>): string {
  const lines = [`[${notice.packageName}${notice.version ? ` ${notice.version}` : ""}] ${notice.summary}`];
  for (const [index, item] of notice.items.entries()) {
    if (only && !only.has(index)) continue;
    const live = item.effect === "deploy" ? ", live" : "";
    const parts = [item.wire, item.upgrade ? `After upgrading: ${item.upgrade}` : undefined].filter(Boolean).join(" ");
    lines.push(`- ${item.exportName} (${item.change}${live}): ${parts || [item.before, item.after].filter(Boolean).join(" → ")}`);
    if (withExamples && item.examples?.ts) lines.push(`  TS: ${item.examples.ts.replace(/\n/g, "\n      ")}`);
    if (withExamples && item.examples?.go) lines.push(`  Go: ${item.examples.go.replace(/\n/g, "\n      ")}`);
  }
  return lines.join("\n");
}

/** Picks and renders the notices within `budgetTokens` (§2.5.10); undefined when none applies. */
export function selectUpstreamNotices(
  candidates: ReadonlyArray<{ notice: ChangeNoticeRecord; reason: "touched" | "upgrade"; touched?: readonly number[] }>,
  budgetTokens = DEFAULT_NOTICE_TOKEN_BUDGET,
): UpstreamNoticeSelection | undefined {
  if (candidates.length === 0) return undefined;
  const header = "Upstream change notices for APIs this change uses (published by the maintainers of those projects; follow them when reviewing or changing code that uses these APIs; \"live\" means deployed callers are already affected):";
  // Counted as the profile block counts (a CJK character a token): Chinese notes cost what they
  // cost; the omission line is reserved within the budget too.
  const reserve = estimateProfileTokens("(99 more notices matched but were omitted by the size budget.)");
  const budget = budgetTokens - reserve;
  const ordered = [...candidates].sort((a, b) =>
    Number(a.reason !== "touched") - Number(b.reason !== "touched") || (b.notice.publishedAt ?? "").localeCompare(a.notice.publishedAt ?? ""));
  const parts: string[] = [];
  const injected: UpstreamNoticeSelection["injected"] = [];
  const omitted: string[] = [];
  let size = estimateProfileTokens(header);
  for (const { notice, reason, touched } of ordered) {
    // Examples are dropped first, then the notice is cut to its summary and the items the MR
    // touches (its first item when none is known).
    const full = renderNotice(notice, true);
    const lean = renderNotice(notice, false);
    const minimal = renderNotice(notice, false, new Set(touched?.length ? touched : [0]));
    const pick = [full, lean, minimal].find((text) => size + estimateProfileTokens(text) + 1 <= budget);
    if (!pick) {
      omitted.push(`${notice.packageName}${notice.version ? ` ${notice.version}` : ""} (!${notice.mergeRequestIid})`);
      continue;
    }
    parts.push(pick);
    size += estimateProfileTokens(pick) + 1;
    injected.push({ id: notice.id, updatedAt: notice.updatedAt, reason });
  }
  if (parts.length === 0) return undefined;
  const lines = [header, ...parts];
  // Names stay in the task log, not the prompt: a long list would not fit the budget.
  if (omitted.length > 0) lines.push(`(${omitted.length} more notice${omitted.length > 1 ? "s" : ""} matched but ${omitted.length > 1 ? "were" : "was"} omitted by the size budget.)`);
  return { text: lines.join("\n"), injected, omitted };
}

/** The candidates for a consumer's MR (§2.5.10 + §2.6.7): published, recent, of its internal dependencies, touched or upgraded. */
export async function upstreamNoticeCandidates(
  store: Pick<DependencyStore, "listProjectDependencies" | "listChangeNotices">,
  input: { projectId: number; diffs: readonly MergeRequestFileDiff[]; now: Date },
): Promise<Array<{ notice: ChangeNoticeRecord; reason: "touched" | "upgrade"; touched: number[] }>> {
  const dependencies = await store.listProjectDependencies({ consumerProjectId: input.projectId });
  if (dependencies.length === 0) return [];
  const byProvider = new Map<number, ProjectDependencyRecord[]>();
  for (const dep of dependencies) byProvider.set(dep.providerProjectId, [...(byProvider.get(dep.providerProjectId) ?? []), dep]);
  const since = new Date(input.now.getTime() - NOTICE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  // A revised notice of the same MR and package replaces the earlier one.
  // Withdrawn ones count when picking the latest: withdrawing a revision does not bring back the one it replaced.
  const notices = latestNotices((await store.listChangeNotices({ providerProjectIds: [...byProvider.keys()], statuses: ["published", "withdrawn"] }))
    .filter((notice) => (notice.publishedAt ?? "") >= since))
    .filter((notice) => notice.status === "published");
  const out: Array<{ notice: ChangeNoticeRecord; reason: "touched" | "upgrade"; touched: number[] }> = [];
  for (const notice of notices) {
    const deps = (byProvider.get(notice.providerProjectId) ?? []).filter((dep) => dep.packageName === notice.packageName || dep.packageName === notice.goModule);
    if (deps.length === 0) continue;
    const touched = touchedItems(input.diffs, notice);
    const upgrade = deps.some((dep) => {
      const change = versionChange(input.diffs, dep.packageName);
      return change !== undefined && noticeInUpgrade(change, notice.version);
    });
    if (upgrade) out.push({ notice, reason: "upgrade", touched });
    else if (touched.length > 0) out.push({ notice, reason: "touched", touched });
  }
  return out;
}

/** The latest published notice per provider, MR and package. */
export function latestNotices<T extends Pick<ChangeNoticeRecord, "providerProjectId" | "mergeRequestIid" | "packageName" | "publishedAt" | "createdAt">>(notices: readonly T[]): T[] {
  const latest = new Map<string, T>();
  const keyOf = (notice: T) => `${notice.providerProjectId}\t${notice.mergeRequestIid}\t${notice.packageName}`;
  for (const notice of notices) {
    const seen = latest.get(keyOf(notice));
    if (!seen || (notice.publishedAt ?? notice.createdAt) > (seen.publishedAt ?? seen.createdAt)) latest.set(keyOf(notice), notice);
  }
  return notices.filter((notice) => latest.get(keyOf(notice)) === notice);
}
