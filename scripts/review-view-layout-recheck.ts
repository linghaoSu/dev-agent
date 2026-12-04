/**
 * Offline re-check of the §15.1.1 layout for §18.2 (docs/design/review-view-design.md
 * §18.2.6): recomputes each MR's DiffSnapshot from git with the current code
 * (so trivia marks come from today's §13.3 / §13.9 rules, not from whatever
 * the stored snapshot was built with) and prints, per MR, the layout counted
 * on all changed lines (before §18.2) and on real changed lines (after).
 *
 * Usage:
 *
 *   npx tsx scripts/review-view-layout-recheck.ts <refs.json> <repos-dir>
 *
 * `refs.json` is an array of `{ key, repo, baseSha, startSha, headSha }`;
 * `<repos-dir>/<repo>` must be a clone (partial clones work: blobs are fetched
 * on demand) that has both commits. The 26 MRs of the §15.1.1 table were
 * exported read-only from production (latest view per MR created before
 * 2026-11-09 04:00, without 1001 !168 which only touches generated files).
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_REVIEW_VIEW_CONFIG } from "../apps/server/src/config.ts";
import { computeDiffSnapshot } from "../apps/server/src/modules/review-view/diff.ts";
import { reviewViewCodeSize, reviewViewLayout } from "../apps/server/src/modules/review-view/readability.ts";
import { needsBatching } from "../apps/server/src/modules/review-view/batch.ts";

interface MrRef {
  key: string;
  repo: string;
  baseSha: string;
  startSha: string;
  headSha: string;
}

async function main(): Promise<void> {
  const [refsPath, reposDir] = process.argv.slice(2);
  if (!refsPath || !reposDir) {
    throw new Error("usage: review-view-layout-recheck.ts <refs.json> <repos-dir>");
  }
  const refs = JSON.parse(readFileSync(refsPath, "utf8")) as MrRef[];
  const config = DEFAULT_REVIEW_VIEW_CONFIG;
  const limits = { smallMaxChangedLines: config.smallMaxChangedLines, smallMaxHunks: config.smallMaxHunks };
  const rows: string[] = [];
  for (const ref of refs) {
    const diff = await computeDiffSnapshot({
      cwd: path.join(reposDir, ref.repo),
      baseSha: ref.baseSha,
      startSha: ref.startSha,
      headSha: ref.headSha,
      maxFileLines: config.maxFileLines,
      generatedGlobs: config.generatedGlobs,
      triviaExtensions: config.triviaExtensions,
      triviaMaxFileBytes: config.triviaMaxFileBytes,
      timeoutMs: 600_000,
    });
    const batched = needsBatching(diff, { maxChangedLines: config.batchMaxChangedLines, maxFiles: config.batchMaxFiles });
    const size = reviewViewCodeSize(diff);
    const before = reviewViewLayout(diff, { ...limits, countTrivia: true }, batched);
    const after = reviewViewLayout(diff, limits, batched);
    rows.push(JSON.stringify({
      key: ref.key,
      changedLines: size.changedLines + size.triviaLines,
      realLines: size.changedLines,
      triviaLines: size.triviaLines,
      hunks: size.hunks,
      // Hunks with at least one changed line no mark explains (not a layout input; reported for §18.2.10).
      realHunks: diff.files.filter((file) => !file.generated).flatMap((file) => file.hunks)
        .filter((hunk) => !["whitespace", "format", "moved"].includes(hunk.trivia ?? "")).length,
      batched,
      before,
      after,
    }));
    process.stdout.write(`${rows.at(-1)}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
