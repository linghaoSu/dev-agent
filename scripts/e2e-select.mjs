#!/usr/bin/env node
// Given a base ref, maps `git diff --name-only <base>` output to the e2e
// scenario tags scripts/e2e-run.sh's --scenarios accepts (webhook, worker,
// reporter, plan, or "all"). Used by CI to skip e2e scenarios that can't be
// affected by a given change (e.g. docs-only diffs).
//
// Usage: node scripts/e2e-select.mjs <base-ref>
// Prints a comma-separated tag list (or "none") to stdout. Why a run was
// forced or skipped as a whole (the e2e/full label, the add-only rule) is
// explained on stderr, which lands in the job log.
//
// DESIGN — failure modes are asymmetric, so the rules are too.
//
//   unit test        -> "all"   : wastes ~766s. Recoverable.
//   e2e harness      -> "none"  : a broken scenario ships unrun. Silent.
//   scenario         -> wrong tags : the scenario that changed may not run.
//   unknown path     -> "none"  : unbounded silent coverage loss.
//
// Only the first is recoverable, so downgrades below "all" are an explicit,
// narrow allowlist and *everything else* falls through to `return ["all"]`.
// A file must actively match a justified rule to be skipped; merely failing
// to match anything runs the full suite. New files, new subdirectories and
// renamed harness files are therefore conservative by construction rather
// than by anyone having guessed the prefix list correctly.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Tags scripts/e2e-run.sh's resolve_files() accepts. An unknown tag makes it
// `exit 1`, so a typo'd "// @covers" header must never reach it: we degrade
// to "all" instead, turning a red pipeline into a merely slow one.
export const KNOWN_TAGS = ["webhook", "worker", "reporter", "plan"];

// Mirror of resolve_files()'s tag table (scripts/e2e-run.sh). Used only to
// verify that a changed scenario's own declared tags actually cause that
// scenario to run — see coversTagsForScenario(). tests/e2e-select.test.ts
// executes the real shell function and asserts this map matches it, so the
// two cannot drift silently.
export const TAG_FILES = {
  webhook: [
    "tests/e2e/mr-review.e2e.ts",
    "tests/e2e/issue-plan.e2e.ts",
    "tests/e2e/slash-commands.e2e.ts",
    "tests/e2e/negative.e2e.ts",
    "tests/e2e/regression.e2e.ts",
    "tests/e2e/review-view.e2e.ts",
  ],
  worker: [
    "tests/e2e/mr-review.e2e.ts",
    "tests/e2e/issue-plan.e2e.ts",
    "tests/e2e/slash-commands.e2e.ts",
    "tests/e2e/negative.e2e.ts",
    "tests/e2e/regression.e2e.ts",
    "tests/e2e/review-view.e2e.ts",
  ],
  reporter: [
    "tests/e2e/mr-review.e2e.ts",
    "tests/e2e/issue-plan.e2e.ts",
    "tests/e2e/slash-commands.e2e.ts",
    "tests/e2e/negative.e2e.ts",
    "tests/e2e/regression.e2e.ts",
    "tests/e2e/review-view.e2e.ts",
  ],
  plan: [
    "tests/e2e/issue-plan.e2e.ts",
    "tests/e2e/negative.e2e.ts",
    "tests/e2e/regression.e2e.ts",
  ],
};

export const SCENARIO_RE = /^tests\/e2e\/[^/]+\.e2e\.ts$/;

// --- prompt sources: a deliberate NON-downgrade ---------------------------
//
// apps/server/src/prompt*.ts deliberately match no rule in RULES, so they
// fall through to ["all"]. That is a measured conclusion, not an oversight —
// this block and the invariants in tests/e2e-select.test.ts are what stop it
// from quietly becoming one.
//
// WHY NO NARROWER RULE. The obvious change is "map these to the tags the
// prompt-coupled scenarios declare". It provably buys nothing, and not just
// because today's tag table is degenerate:
//
//   - A prompt change steers fake-codex in every scenario that drives the
//     agent: 5 of the 6 (mr-review, issue-plan, slash-commands, regression,
//     review-view).
//     Only negative.e2e.ts is immune — it asserts webhook-entry rejections
//     that all resolve before a prompt is ever built, and it imports nothing
//     from fixtures/fake-agent/.
//   - The union of those five scenarios' own "// @covers" headers is
//     webhook,worker,reporter,plan — i.e. ALL FOUR KNOWN_TAGS. mr-review,
//     regression and review-view contribute `reporter`, issue-plan
//     contributes `plan`, and
//     all five contribute `webhook` and `worker`.
//   - Selecting all four tags selects, under ANY tag table present or
//     future, every scenario those tags name. It can never be narrower than
//     "all". Splitting resolve_files() does not rescue it: `webhook` is
//     precisely the tag whose only not-otherwise-selected member is
//     negative.e2e.ts, so the union drags that file back in regardless.
//
// So ["all"] IS the correct answer, and a narrowing rule would be motion
// without saving that also trades the load-bearing fallback for a
// hand-maintained tag list. tests/e2e-select.test.ts pins this as an
// executable theorem: if the @covers headers ever change so that narrowing
// WOULD pay off, that test fails and points back here.
//
// What actually blocks a saving is upstream of the selector — the tags must
// mean something first. Today webhook|worker|reporter share one arm of
// resolve_files(), so they are indistinguishable.
//
// SPLITTING THOSE THREE ARMS WAS MEASURED AND DECLINED. See the "splitting
// webhook|worker|reporter is not worth it" block in tests/e2e-select.test.ts,
// which pins the arithmetic as an executable theorem. Summary: regression
// .e2e.ts asserts on all four tags and is ~46% of suite wall-clock, so it is
// in EVERY tag's expansion and no non-"all" selection can ever drop it.
// Replaying the last 200 commits through the selector, a fully split table
// saves 0.77% of cost-weighted e2e time (~6s of 766s). The `plan` widening
// below is kept because it is a COVERAGE fix, not a speed one.
export const PROMPT_SOURCES = [
  "apps/server/src/prompts.ts",
  "apps/server/src/prompt-contract.ts",
  "apps/server/src/prompt-language.ts",
  "apps/server/src/prompt-methodology.ts",
  // Segments prompts and builds the binding preview; it assembles no task
  // prompt itself, but it shares the block table every prompt is cut by, so
  // a change here is treated like any other prompt module.
  "apps/server/src/prompt-preview.ts",
];

// Reads a scenario's leading "// @covers webhook,worker" header and returns
// the tags it declares — or null on any doubt at all, which the caller turns
// into ["all"]. Null cases, each deliberate:
//   - file unreadable (the diff deleted or renamed it);
//   - no header, or the header is not on line 1;
//   - a tag outside KNOWN_TAGS (would make resolve_files() exit 1);
//   - the declared tags don't resolve back to this very file, which would
//     mean the changed scenario itself never runs (the `plan` trap).
export function readCoversTags(filePath, repoRoot = REPO_ROOT) {
  let firstLine;
  try {
    firstLine = readFileSync(path.join(repoRoot, filePath), "utf8").split("\n", 1)[0] ?? "";
  } catch {
    return null;
  }
  const match = /^\/\/\s*@covers\s+(.+)$/.exec(firstLine.trim());
  if (!match) return null;
  const tags = match[1]
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  if (tags.length === 0) return null;
  if (!tags.every((tag) => KNOWN_TAGS.includes(tag))) return null;
  // Self-coverage guard: a header naming tags that don't resolve back to
  // this very file would mean the changed scenario is the one file not run.
  // This fires for a brand-new scenario whose tags all expand to a set that
  // predates it (the table is a literal, so a new file is never in it).
  const resolved = new Set(tags.flatMap((tag) => TAG_FILES[tag] ?? []));
  if (!resolved.has(filePath)) return null;
  return tags;
}

function coversTagsForScenario(filePath) {
  return readCoversTags(filePath) ?? ["all"];
}

// Path -> tag mapping. Each rule matches in exactly one of three modes:
//   prefix  — legacy string prefix (NOT segment-aware; kept byte-identical
//             so existing behavior is untouched).
//   dir     — segment-aware directory match: "tests/helpers" matches
//             tests/helpers/x.ts but never tests/helpers-old/x.ts.
//   pattern — full-path regex, for shape-specific rules.
// `tags` gives a fixed answer; `tagsFor` computes one from the path.
//
// First matching rule wins. Keep this in sync with scripts/e2e-run.sh's
// resolve_files() tag table and each *.e2e.ts file's "// @covers" header —
// tests/e2e-select.test.ts enforces both.
export const RULES = [
  // GitLab webhook decision logic and the HTTP layer that dispatches it.
  { prefix: "packages/gitlab", tags: ["webhook"] },
  { prefix: "apps/server/src/app.ts", tags: ["webhook"] },
  { prefix: "apps/server/src/http", tags: ["webhook"] },

  // Task execution: the worker loop and the container runner it drives.
  //
  // `worker-support` must precede `worker`: these are first-match prefix rules,
  // so the shorter `apps/server/src/worker` otherwise swallows
  // `apps/server/src/worker-support/*` and hands it ["worker"] instead of the
  // ["reporter", "plan"] its own rule below declares. That is the dangerous
  // direction — selecting FEWER scenarios than a change warrants.
  //
  // It happens to be harmless today only because `webhook`, `worker` and
  // `reporter` all expand to the same six scenario files (see TAG_FILES), so
  // ["worker"] covers everything ["reporter"] would. That is a property of the
  // current tag table, not a guarantee: the moment those tags diverge, the
  // shadowing becomes a real coverage hole. Fixing the order now means the
  // divergence cannot silently reintroduce it.
  { prefix: "apps/server/src/worker-support", tags: ["reporter", "plan"] },
  { prefix: "apps/server/src/worker", tags: ["worker"] },
  { prefix: "packages/runner", tags: ["worker"] },

  // Reporting results back to GitLab, and the plan artifact / approval flow.
  { prefix: "apps/server/src/reporter", tags: ["reporter"] },
  { prefix: "apps/server/src/plan-artifacts.ts", tags: ["reporter", "plan"] },

  // NOTE: apps/server/src/prompt*.ts deliberately have NO rule here. They
  // fall through to ["all"], which is provably the correct answer — see the
  // PROMPT_SOURCES block above for the reasoning and the test that pins it.

  // Persistence/queue layers underpin every scenario end-to-end.
  { prefix: "apps/server/src/store", tags: ["all"] },
  { prefix: "apps/server/prisma", tags: ["all"] },
  { prefix: "apps/server/src/task-queue", tags: ["all"] },

  // UI-only and docs-only changes can't affect e2e API/webhook behavior.
  { prefix: "apps/web", tags: ["none"] },
  // The Go command-line client (cli/, `ci-agent`). e2e drives the server API
  // and GitLab only; no image, compose file or e2e harness builds or runs the
  // CLI (pinned by an invariant test in tests/e2e-select.test.ts). Mixed
  // changes still run whatever their server-side files select.
  { dir: "cli", tags: ["none"] },
  { prefix: "docs", tags: ["none"] },

  // Deploy/e2e-infra changes themselves must re-run the whole suite.
  { prefix: "deploy", tags: ["all"] },
  { prefix: "docker", tags: ["all"] },
  { prefix: "scripts/e2e", tags: ["all"] },

  // --- tests/ -------------------------------------------------------------
  // An allowlist of downgrades, not a blanket one. Anything under tests/ that
  // does not match one of these four rules falls through to ["all"].

  // A scenario declares its own coverage; read it rather than duplicating it.
  { pattern: SCENARIO_RE, tagsFor: coversTagsForScenario },

  // Shared e2e harness: support/, fixtures/fake-agent/, vitest.config.ts,
  // tsconfig.json. Any of these plausibly changes every scenario, and
  // narrowing would mean guessing at a dependency graph we can't verify.
  { dir: "tests/e2e", tags: ["all"] },

  // Ordinary unit/integration tests sitting directly in tests/. Provable,
  // not assumed: tests/e2e/vitest.config.ts has
  // include: ["tests/e2e/**/*.e2e.ts"], so the e2e run never loads these.
  { pattern: /^tests\/[^/]+\.test\.ts$/, tags: ["none"] },

  // Shared unit-test support. Safe only because nothing under tests/e2e/
  // imports them (it has its own ./support/ and ./fixtures/); an invariant
  // test in tests/e2e-select.test.ts fails if anyone wires them together.
  { dir: "tests/helpers", tags: ["none"] },
  { dir: "tests/fixtures", tags: ["none"] },
];

function matchesRule(filePath, rule) {
  if (rule.prefix !== undefined) return filePath.startsWith(rule.prefix);
  if (rule.dir !== undefined) return filePath === rule.dir || filePath.startsWith(`${rule.dir}/`);
  if (rule.pattern !== undefined) return rule.pattern.test(filePath);
  return false;
}

export function tagsForFile(filePath) {
  for (const rule of RULES) {
    if (matchesRule(filePath, rule)) {
      return rule.tagsFor ? rule.tagsFor(filePath) : rule.tags;
    }
  }
  // Fallback: anything unrecognized (new top-level dirs, config files at
  // the repo root, new shapes under tests/, etc.) is treated conservatively
  // as "run everything". This is load-bearing for the whole design.
  return ["all"];
}

export function selectTags(changedFiles) {
  if (changedFiles.length === 0) return "none";

  const tagSet = new Set();
  for (const filePath of changedFiles) {
    for (const tag of tagsForFile(filePath)) {
      tagSet.add(tag);
    }
  }

  if (tagSet.has("all")) return "all";
  if (tagSet.size === 0 || (tagSet.size === 1 && tagSet.has("none"))) return "none";
  tagSet.delete("none");
  return [...tagSet].join(",");
}

// --- add-only merge requests ------------------------------------------------
//
// A merge request that ONLY adds files, none of which anything existing
// imports yet, leaves every code path e2e exercises byte-identical: e2e would
// re-run the base commit's behaviour and cannot see the new files. The AX
// split lands many such slices, and e2e:mock holds a shared ~17 min lock.
//
// So for MR pipelines, when EVERY entry of `git diff --name-status` against
// the MR's diff base is an addition ("A") AND every added path is on the
// allowlist below, the whole run is skipped. Anything else — one modified,
// deleted, renamed, copied, type-changed file, a path off the allowlist, an
// empty diff, a git failure — keeps the normal selection. main pipelines do
// not run e2e:mock at all (see .gitlab-ci.yml), so this never applies there.
//
// The allowlist holds only paths nothing loads without an import, checked
// against the repo (2026-11-20):
//   - apps/server/src/**/*.ts, packages/{gitlab,runner,shared}/src/**/*.ts:
//     the server is started from apps/server/src/index.ts and reaches modules
//     only through static imports; no readdir / import.meta.glob / computed
//     import() over source directories exists (the readdir calls in
//     apps/server/src all scan runtime data directories: workspaces, browser
//     artifacts, credential and cache roots). Only .ts: a new non-.ts file
//     there could be a runtime asset read by path.
//   - apps/web/src/**: e2e drives the API and GitLab only, never the console
//     (RULES already maps apps/web to "none"). apps/web/public and the
//     rest of apps/web stay off the list.
//   - tests/*.test.ts, tests/helpers/**, tests/fixtures/**: unit-suite only;
//     the e2e vitest config includes tests/e2e/**/*.e2e.ts alone, and the
//     invariant tests forbid tests/e2e importing helpers/fixtures.
//   - docs/**: documentation.
// Deliberately NOT on it, so a new file there always runs e2e:
// apps/server/prisma/** (migrate deploy applies any new migration),
// tests/e2e/** and scripts/** (the harness itself), deploy/** and docker/**
// (compose files, Dockerfiles, files COPY'd into images and run there), any
// package.json / tsconfig / config file, any root-level file, any new
// top-level directory, and anything else not listed.
export const ADD_ONLY_SAFE = [
  { pattern: /^apps\/server\/src\/.+\.ts$/ },
  { pattern: /^packages\/(?:gitlab|runner|shared)\/src\/.+\.ts$/ },
  { dir: "apps/web/src" },
  { pattern: /^tests\/[^/]+\.test\.ts$/ },
  { dir: "tests/helpers" },
  { dir: "tests/fixtures" },
  { dir: "docs" },
];

// Label that forces the full suite, overriding the add-only skip and every
// narrowing rule. Read from CI_MERGE_REQUEST_LABELS (comma-separated).
export const FORCE_FULL_LABEL = "e2e/full";

export function hasForceFullLabel(labels) {
  return String(labels ?? "")
    .split(",")
    .map((label) => label.trim())
    .includes(FORCE_FULL_LABEL);
}

// Parses `git diff --name-status` output into { status, paths } entries.
// Status letters: A added, M modified, D deleted, R renamed, C copied,
// T type changed, U unmerged, X unknown; R/C carry a similarity score.
export function parseNameStatus(output) {
  return String(output)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [status, ...paths] = line.split("\t");
      return { status: status.trim(), paths };
    });
}

// Returns { skip: true, reason } only when every entry is an "A" of an
// allowlisted path; otherwise { skip: false, reason } naming the first entry
// that keeps e2e running.
export function addOnlyVerdict(entries) {
  if (entries.length === 0) {
    return { skip: false, reason: "empty diff" };
  }
  for (const entry of entries) {
    const filePath = entry.paths[entry.paths.length - 1] ?? "";
    if (entry.status !== "A" || entry.paths.length !== 1) {
      return { skip: false, reason: `${entry.status} ${entry.paths.join(" -> ")} is not a plain addition` };
    }
    if (!ADD_ONLY_SAFE.some((rule) => matchesRule(filePath, rule))) {
      return { skip: false, reason: `added ${filePath} is outside the add-only allowlist` };
    }
  }
  return {
    skip: true,
    reason: `all ${entries.length} changed file(s) are new files on the add-only allowlist (nothing existing imports them yet)`,
  };
}

function main() {
  const base = process.argv[2];
  if (!base) {
    console.error("Usage: node scripts/e2e-select.mjs <base-ref>");
    process.exit(1);
  }

  let diffOutput;
  try {
    diffOutput = execFileSync("git", ["diff", "--name-only", base], { encoding: "utf8" });
  } catch (error) {
    // Shallow CI clones may not resolve the base ref, and minimal runner
    // images may lack git entirely. Selection is an optimization only —
    // when it can't run, fall back to the full suite instead of failing.
    console.error(
      `git diff --name-only ${base} failed (${error instanceof Error ? error.message : error}); falling back to "all"`,
    );
    console.log("all");
    return;
  }

  if (hasForceFullLabel(process.env.CI_MERGE_REQUEST_LABELS)) {
    console.error(`e2e-select: label ${FORCE_FULL_LABEL} is set; running the full suite`);
    console.log("all");
    return;
  }

  // Add-only skip: merge request pipelines only.
  if (process.env.CI_PIPELINE_SOURCE === "merge_request_event") {
    let verdict;
    try {
      const nameStatus = execFileSync("git", ["diff", "--name-status", "-M", base], { encoding: "utf8" });
      verdict = addOnlyVerdict(parseNameStatus(nameStatus));
    } catch (error) {
      verdict = {
        skip: false,
        reason: `git diff --name-status failed (${error instanceof Error ? error.message : error})`,
      };
    }
    if (verdict.skip) {
      console.error(
        `e2e-select: skipping e2e (add-only rule): ${verdict.reason}. ` +
          `Add the ${FORCE_FULL_LABEL} label to run the full suite anyway.`,
      );
      console.log("none");
      return;
    }
    console.error(`e2e-select: add-only rule does not apply: ${verdict.reason}`);
  }

  const changedFiles = diffOutput.split("\n").map((line) => line.trim()).filter(Boolean);
  console.log(selectTags(changedFiles));
}

// Run only when invoked as a script, so tests can import the pure functions.
// realpath both sides: Node's ESM loader resolves symlinks in import.meta.url
// but process.argv[1] is whatever path the caller typed. Comparing them raw
// makes any symlinked checkout (GitLab /builds, container bind mounts,
// macOS /tmp) silently skip main(), print nothing, and — because the CI gate
// treats empty output as "none" — skip the entire e2e suite.
function isMainModule() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const resolve = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return resolve(argv1) === resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  main();
}
