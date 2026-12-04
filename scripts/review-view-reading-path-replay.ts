/**
 * Offline replay of §18.15 (docs/design/review-view-design.md) over stored
 * review views: how their units and reading order look on the head's code
 * index before and after `withReadingPath` — units whose files fall apart
 * (V22), called units read before every caller, units and groups V23 moves,
 * entries per group.
 *
 * Usage:
 *
 *   npx tsx scripts/review-view-reading-path-replay.ts <dir> [--verbose]
 *
 * `<dir>` holds one `<viewId>.json` per view, `{ id, headSha, diff, view }`
 * (read-only `ReviewView.diffJson` / `viewJson`), and `idx/<headSha>.json.gz`,
 * the head's code index as the server stores it. Views whose head has no
 * index are listed but not judged. The export holds production code and must
 * not be committed; the report holds counts only (and, with `--verbose`, unit
 * ids and file names).
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { isTestPath, type DiffSnapshot, type NormalizedReviewView } from "../packages/shared/src/index.ts";
import { CodeIndex, type CodeIndexData } from "../apps/server/src/services/code-index/code-index.ts";
import { hunkLinks } from "../apps/server/src/modules/review-view/code-deps.ts";
import { unitIslands, withReadingPath } from "../apps/server/src/modules/review-view/reading-path.ts";

export interface ReplayRow {
  view: string;
  indexed: boolean;
  units: number;
  groups: number;
  /** Units something calls, and those read before every caller. */
  before: { islands: number; called: number; beforeCallers: number };
  after?: { islands: number; called: number; beforeCallers: number; reordered: number; groupsReordered: boolean; entries: number; groupsWithEntry: number };
}

/**
 * Units something in the view calls (tests left out), and how many of them
 * are read before every unit calling them — the outside-in rule broken. A
 * shared callee read after its first caller holds, however many callers
 * come later.
 */
export function orderAgainstLinks(content: NormalizedReviewView, diff: DiffSnapshot, index: CodeIndex): { called: number; beforeCallers: number } {
  const pathOf = new Map(diff.files.flatMap((file) => file.hunks.map((hunk) => [hunk.hunkId, file.newPath ?? file.oldPath ?? ""] as const)));
  const unitOf = new Map<string, string>();
  for (const unit of content.units) if (!unit.synthetic) for (const hunkId of unit.hunkIds) unitOf.set(hunkId, unit.unitId);
  const order = content.readingOrder ?? content.units.map((unit) => unit.unitId);
  const position = new Map(order.map((id, at) => [id, at]));
  const callers = new Map<string, Set<string>>();
  for (const link of hunkLinks(diff, index)) {
    if (isTestPath(pathOf.get(link.from) ?? "") || isTestPath(pathOf.get(link.to) ?? "")) continue;
    const caller = unitOf.get(link.from);
    const callee = unitOf.get(link.to);
    if (!caller || !callee || caller === callee) continue;
    callers.set(callee, (callers.get(callee) ?? new Set()).add(caller));
  }
  let beforeCallers = 0;
  for (const [callee, set] of callers) if ([...set].every((caller) => position.get(caller)! > position.get(callee)!)) beforeCallers += 1;
  return { called: callers.size, beforeCallers };
}

export function replayView(diff: DiffSnapshot, view: NormalizedReviewView, index: CodeIndex | undefined, id: string, verbose: string[] = []): ReplayRow {
  const real = view.units.filter((unit) => !unit.synthetic);
  const row: ReplayRow = {
    view: id,
    indexed: index !== undefined,
    units: real.length,
    groups: view.groups?.length ?? 1,
    before: { islands: 0, called: 0, beforeCallers: 0 },
  };
  if (!index) return row;
  const islands = unitIslands(real, diff, index);
  row.before = { islands: islands.size, ...orderAgainstLinks(view, diff, index) };
  for (const [unitId, parts] of islands) verbose.push(`  ${id} ${unitId}: ${parts.map((part) => part.map((file) => path.basename(file)).join("+")).join(" | ")}`);
  const result = withReadingPath({ status: "READY", content: view, validation: { fatal: [], repairs: [], warnings: [] } }, diff, index);
  const after = result.content!;
  const groupsWithUnits = new Set(after.units.filter((unit) => !unit.synthetic).map((unit) => unit.groupId));
  const entryGroups = new Set(after.readingPath!.entries.map((id) => after.units.find((unit) => unit.unitId === id)!.groupId));
  row.after = {
    islands: after.units.filter((unit) => unit.islands).length,
    ...orderAgainstLinks(after, diff, index),
    reordered: after.readingPath!.reordered,
    groupsReordered: after.readingPath!.groupsReordered === true,
    entries: after.readingPath!.entries.length,
    groupsWithEntry: [...groupsWithUnits].filter((groupId) => entryGroups.has(groupId)).length,
  };
  return row;
}

function main(argv: string[]): void {
  const dir = argv.find((arg) => !arg.startsWith("--"));
  if (!dir) throw new Error("usage: review-view-reading-path-replay.ts <dir> [--verbose]");
  const verbose: string[] = [];
  const rows: ReplayRow[] = [];
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json")).sort()) {
    const exported = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { id: string; headSha: string; diff: DiffSnapshot; view: NormalizedReviewView };
    const indexPath = path.join(dir, "idx", `${exported.headSha}.json.gz`);
    const index = existsSync(indexPath) ? new CodeIndex(JSON.parse(gunzipSync(readFileSync(indexPath)).toString()) as CodeIndexData, exported.headSha) : undefined;
    rows.push(replayView(exported.diff, exported.view, index, exported.id.slice(0, 8), verbose));
  }
  console.log("view      idx units groups | before: islands called beforeCallers | after: islands called beforeCallers moved groupsMoved entries groupsWithEntry");
  for (const row of rows) {
    const after = row.after;
    console.log(
      `${row.view}  ${row.indexed ? "Y" : "N"}  ${String(row.units).padStart(4)} ${String(row.groups).padStart(5)}  | ` +
        `${row.before.islands} ${row.before.called} ${row.before.beforeCallers} | ` +
        (after ? `${after.islands} ${after.called} ${after.beforeCallers} ${after.reordered} ${after.groupsReordered ? "Y" : "N"} ${after.entries} ${after.groupsWithEntry}` : "—"),
    );
  }
  const judged = rows.filter((row) => row.after);
  const sum = (pick: (row: ReplayRow) => number) => judged.reduce((total, row) => total + pick(row), 0);
  console.log(
    `\n${judged.length}/${rows.length} views judged; units ${sum((row) => row.units)}; ` +
      `islands ${sum((row) => row.before.islands)}; called units ${sum((row) => row.before.called)}, read before every caller ${sum((row) => row.before.beforeCallers)} → ${sum((row) => row.after!.beforeCallers)}; ` +
      `units moved ${sum((row) => row.after!.reordered)}; views with groups moved ${judged.filter((row) => row.after!.groupsReordered).length}; ` +
      `groups with an entry ${sum((row) => row.after!.groupsWithEntry)}/${sum((row) => row.groups)}`,
  );
  if (argv.includes("--verbose")) console.log(`\nislands:\n${verbose.join("\n")}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
