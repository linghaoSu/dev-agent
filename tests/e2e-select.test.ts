// Unit tests for scripts/e2e-select.mjs — the diff -> e2e scenario tag
// selector CI uses to skip scenarios a change cannot affect.
//
// The dangerous direction is under-selection: an e2e-affecting change that
// selects nothing ships a broken scenario silently. Most of what is below
// guards that direction, not the cost saving.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// @ts-expect-error -- plain .mjs script, intentionally dependency-free and
// outside the TS program; CI invokes it directly with node.
import { addOnlyVerdict, FORCE_FULL_LABEL, hasForceFullLabel, KNOWN_TAGS, parseNameStatus, PROMPT_SOURCES, RULES, SCENARIO_RE, readCoversTags, selectTags, TAG_FILES, tagsForFile } from "../scripts/e2e-select.mjs";

import { buildPrompt } from "../apps/server/src/prompts.ts";
import { withReviewViewRound, type ReviewViewRoundMarker } from "../apps/server/src/modules/review-view/task.ts";
// Typed via its sibling scenarios.d.mts; shared with the bare-node fake-codex.
import { PROMPT_MARKERS, REVIEW_NO_ISSUES_MARKER } from "./e2e/fixtures/fake-agent/scenarios.mjs";
import { MODULE_PROMPT_OPTIONS } from "./helpers/module-prompts.ts";
import type { Task, TriggerType } from "../packages/shared/src/index.ts";
// Unit-suite -> e2e-support import. The !95 invariant polices the REVERSE
// direction (tests/e2e/ importing tests/helpers|fixtures), so this is allowed;
// it is safe only while support/gates.ts stays free of import-time side
// effects, which it is.
import {
  announceInactiveGates,
  ENV_GATES,
  MODE_GATED_FIELD,
  resetInactiveGateAnnouncement,
} from "./e2e/support/gates.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELECT_SCRIPT = path.join(REPO_ROOT, "scripts", "e2e-select.mjs");
const E2E_DIR = path.join(REPO_ROOT, "tests", "e2e");

const tags = (p: string): string[] => tagsForFile(p);
const select = (files: string[]): string => selectTags(files);

describe("e2e-select: required cases", () => {
  it("MR !93 — a pure unit-test diff selects NO e2e", () => {
    expect(
      select([
        "tests/artifacts.test.ts",
        "tests/prisma-migration.test.ts",
        "tests/workspace-policy.test.ts",
      ]),
    ).toBe("none");
  });

  it("a changed e2e scenario still runs e2e, with the tags it declares", () => {
    expect(tags("tests/e2e/mr-review.e2e.ts")).toEqual(["webhook", "worker", "reporter"]);
    expect(select(["tests/e2e/mr-review.e2e.ts"])).toBe("webhook,worker,reporter");
    expect(select(["tests/e2e/negative.e2e.ts"])).toBe("webhook,plan");
    expect(select(["tests/e2e/issue-plan.e2e.ts"])).toBe("webhook,worker,plan");
  });

  it("an e2e harness change runs everything", () => {
    for (const p of [
      "tests/e2e/support/server.ts",
      "tests/e2e/support/gitlab.ts",
      "tests/e2e/vitest.config.ts",
      "tests/e2e/tsconfig.json",
      "tests/e2e/fixtures/fake-agent/scenarios.mjs",
    ]) {
      expect(tags(p), p).toEqual(["all"]);
    }
  });

  it("a unit test does not mask a production file in a mixed diff", () => {
    expect(select(["tests/workspace-policy.test.ts", "apps/server/src/reporter/index.ts"])).toBe(
      "reporter",
    );
    expect(select(["tests/artifacts.test.ts", "packages/gitlab/src/webhook.ts"])).toBe("webhook");
    expect(select(["tests/helpers/x.ts", "apps/server/prisma/schema.prisma"])).toBe("all");
  });

  it("an unknown top-level path still falls back to running everything", () => {
    expect(tags("brand-new-top-level/thing.ts")).toEqual(["all"]);
    expect(select(["brand-new-top-level/thing.ts"])).toBe("all");
  });
});

describe("e2e-select: downgrades are a narrow allowlist", () => {
  it("only the exact tests/<name>.test.ts shape and helpers/fixtures downgrade", () => {
    expect(tags("tests/store-parity.integration.test.ts")).toEqual(["none"]);
    expect(tags("tests/helpers/env.ts")).toEqual(["none"]);
    expect(tags("tests/fixtures/anything.txt")).toEqual(["none"]);
  });

  it("unrecognized shapes under tests/ run everything, not nothing", () => {
    for (const p of [
      "tests/vitest.setup.ts",
      "tests/setup.ts",
      "tests/README.md",
      "tests/support/shared.ts",
      "tests/newkind/thing.ts",
      "tests/e2e-something.ts",
      "tests/helpers-old/x.ts",
      "tests/fixtures-old/x.ts",
    ]) {
      expect(tags(p), p).toEqual(["all"]);
    }
  });

  it("segment-aware matching: tests/e2e-select.test.ts is a unit test, not e2e", () => {
    // A plain "tests/e2e" string prefix would swallow this file.
    expect(tags("tests/e2e-select.test.ts")).toEqual(["none"]);
    // ...and a plain "tests/e2e/<name>.e2e.ts" string prefix would give a
    // sidecar file that scenario's narrow tags.
    expect(tags("tests/e2e/negative.e2e.ts.snap")).toEqual(["all"]);
    expect(tags("tests/e2e/mr-review.e2e.ts.orig")).toEqual(["all"]);
  });

  it("legacy prefix rules are unchanged", () => {
    expect(tags("packages/gitlab/src/index.ts")).toEqual(["webhook"]);
    expect(tags("apps/server/src/worker/loop.ts")).toEqual(["worker"]);
    expect(tags("apps/web/src/App.tsx")).toEqual(["none"]);
    expect(tags("docs/anything.md")).toEqual(["none"]);
    // openwiki/ was retired into docs/: a path there is no longer documentation.
    expect(tags("openwiki/quickstart.md")).toEqual(["all"]);
    expect(tags("scripts/e2e-run.sh")).toEqual(["all"]);
    expect(select([])).toBe("none");
  });
});

describe("e2e-select: the Go CLI (cli/) selects no e2e", () => {
  it("maps cli/ changes to none, segment-aware", () => {
    expect(tags("cli/main.go")).toEqual(["none"]);
    expect(tags("cli/go.sum")).toEqual(["none"]);
    expect(tags("cli/cmd/package-release/main.go")).toEqual(["none"]);
    expect(select(["cli/control.go", "cli/control_test.go"])).toBe("none");
    // Not a prefix match: a sibling directory named cli-something is unknown.
    expect(tags("cli-tools/x.go")).toEqual(["all"]);
  });

  it("does not narrow a mixed change", () => {
    expect(select(["cli/main.go", "apps/server/src/app.ts"])).toBe("webhook");
    expect(select(["cli/main.go", "apps/server/src/new-module.ts"])).toBe("all");
    expect(select(["cli/main.go", ".gitlab-ci.yml"])).toBe("all");
  });

  it("is not part of the add-only allowlist", () => {
    expect(addOnlyVerdict(parseNameStatus("A\tcli/new.go")).skip).toBe(false);
  });

  it("holds only while nothing e2e runs builds or reads cli/", () => {
    const dockerDir = path.join(REPO_ROOT, "docker");
    // web.Dockerfile copies cli/ only to publish the built downloads under
    // /cli/ (static files no e2e scenario fetches); the images e2e runs
    // through (server, runner) must not contain it.
    for (const file of readdirSync(dockerDir).filter((name) => name.endsWith(".Dockerfile") && name !== "web.Dockerfile")) {
      for (const line of readFileSync(path.join(dockerDir, file), "utf8").split("\n")) {
        const words = line.trim().split(/\s+/);
        if (!/^(COPY|ADD)$/i.test(words[0] ?? "") || words.some((word) => word.startsWith("--from="))) continue;
        // Sources are every argument but the destination; the build context
        // root (".") would include cli/ as well.
        const sources = words.slice(1, -1).filter((word) => !word.startsWith("--"));
        for (const source of sources) {
          expect([".", "./"].includes(source) || source === "cli" || source.startsWith("cli/"), `${file}: ${line}`).toBe(false);
        }
      }
    }
    const scan = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? scan(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
    for (const file of [...scan(E2E_DIR), ...scan(path.join(REPO_ROOT, "deploy"))]) {
      expect(/(\.\.\/)+cli\/|\.\/cli\//.test(readFileSync(file, "utf8")), path.relative(REPO_ROOT, file)).toBe(false);
    }
  });
});

describe("e2e-select: @covers derivation fails safe", () => {
  const scenarios: string[] = readdirSync(E2E_DIR).filter((f) => f.endsWith(".e2e.ts"));

  it("every scenario file has a parseable, self-covering header", () => {
    expect(scenarios.length).toBeGreaterThan(0);
    for (const name of scenarios) {
      const p = `tests/e2e/${name}`;
      expect(SCENARIO_RE.test(p), p).toBe(true);
      // Never silently degraded to ["all"]: a real header was read.
      expect(tags(p), `${p} header did not parse`).not.toEqual(["all"]);
      const header = readFileSync(path.join(E2E_DIR, name), "utf8").split("\n", 1)[0].trim();
      const declared = /^\/\/\s*@covers\s+(.+)$/.exec(header)?.[1].split(",").map((t) => t.trim());
      expect(declared, p).toEqual(tags(p));
    }
  });

  it("a scenario always runs itself under the tags it selects", () => {
    for (const name of scenarios) {
      const p = `tests/e2e/${name}`;
      const selected = tags(p);
      const files = new Set(
        selected.flatMap((t: string) =>
          t === "all" ? scenarios.map((s) => `tests/e2e/${s}`) : (TAG_FILES[t] as string[]),
        ),
      );
      expect(files.has(p), `${p} would not run under tags ${selected.join(",")}`).toBe(true);
    }
  });

  it("a new, malformed, or non-self-covering header degrades to all", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "e2e-select-"));
    try {
      const scratch = path.join(dir, "tests", "e2e");
      execFileSync("mkdir", ["-p", scratch]);
      const cases = {
        "no-header.e2e.ts": "import { it } from 'vitest';\n",
        "block.e2e.ts": "/* @covers webhook */\n",
        "line2.e2e.ts": "\n// @covers webhook\n",
        "typo.e2e.ts": "// @covers webook\n",
        "empty.e2e.ts": "// @covers\n",
        // Declares only `plan`, which resolve_files() expands to
        // issue-plan.e2e.ts alone — this very file would never run.
        "planonly.e2e.ts": "// @covers plan\n",
      };
      for (const [name, body] of Object.entries(cases)) {
        writeFileSync(path.join(scratch, name), body);
      }
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { readCoversTags } from ${JSON.stringify(SELECT_SCRIPT)};
           const names = ${JSON.stringify(Object.keys(cases))};
           console.log(JSON.stringify(names.map((n) =>
             readCoversTags("tests/e2e/" + n, ${JSON.stringify(dir)}))));`,
        ],
        { encoding: "utf8" },
      );
      expect(JSON.parse(out)).toEqual(Object.keys(cases).map(() => null));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a deleted/renamed scenario path degrades to all", () => {
    expect(tags("tests/e2e/does-not-exist.e2e.ts")).toEqual(["all"]);
  });
});

describe("e2e-select: contract with scripts/e2e-run.sh", () => {
  // Non-vacuous by construction: we execute resolve_files() and compare its
  // real output, so a change to the shell table fails here instead of
  // failing the e2e job at runtime.
  function resolveFiles(tagList: string): string[] {
    const out = execFileSync(
      "sh",
      [
        "-c",
        `set -e
         eval "$(sed -n '/^ALL_FILES=/,/^}/p' "$1")"
         resolve_files "$2"`,
        "sh",
        path.join(REPO_ROOT, "scripts", "e2e-run.sh"),
        tagList,
      ],
      { encoding: "utf8" },
    );
    return out.trim().split(/\s+/).filter(Boolean);
  }

  it("every KNOWN_TAG is accepted by resolve_files and expands as TAG_FILES says", () => {
    for (const tag of KNOWN_TAGS as string[]) {
      expect([...resolveFiles(tag)].sort(), tag).toEqual([...(TAG_FILES[tag] as string[])].sort());
    }
  });

  it("resolve_files rejects a tag the selector would never emit", () => {
    expect(() => resolveFiles("definitely-not-a-tag")).toThrow();
  });

  it("resolve_files('all') covers every scenario file on disk", () => {
    const onDisk = readdirSync(E2E_DIR)
      .filter((f) => f.endsWith(".e2e.ts"))
      .map((f) => `tests/e2e/${f}`);
    expect([...resolveFiles("all")].sort()).toEqual([...onDisk].sort());
  });
});

describe("e2e-select: prefix rules are not shadowed", () => {
  // RULES is first-match, so a rule whose prefix is a prefix OF ANOTHER rule's
  // prefix must come first, or the shorter one silently swallows the longer
  // one's paths and hands back the wrong tags. That is the dangerous direction:
  // selecting FEWER scenarios than a change warrants.
  //
  // This is a general invariant, not a guard for the one pair that was broken
  // (`apps/server/src/worker` shadowing `apps/server/src/worker-support`), so a
  // future rule added in the wrong place fails here rather than in production.
  it("no rule is shadowed by an earlier, shorter prefix", () => {
    const offenders: string[] = [];
    for (let i = 0; i < RULES.length; i += 1) {
      for (let j = i + 1; j < RULES.length; j += 1) {
        const earlier = RULES[i].prefix;
        const later = RULES[j].prefix;
        if (typeof earlier !== "string" || typeof later !== "string") continue;
        if (later.startsWith(earlier) && later !== earlier) {
          offenders.push(`"${later}" (#${j}) is unreachable behind "${earlier}" (#${i})`);
        }
      }
    }
    expect(offenders, offenders.join("; ")).toEqual([]);
  });

  it("worker-support keeps its own reporter/plan tags", () => {
    // The concrete case that was broken. Kept alongside the general invariant
    // so a regression names the actual path rather than only the rule indices.
    expect(tags("apps/server/src/worker-support/misc.ts")).toEqual(["reporter", "plan"]);
    expect(tags("apps/server/src/worker-support/issue-plan.ts")).toEqual(["reporter", "plan"]);
    // ...without breaking the worker rule it now precedes.
    expect(tags("apps/server/src/worker.ts")).toEqual(["worker"]);
    expect(tags("apps/server/src/worker-preparation.ts")).toEqual(["worker"]);
  });
});

describe("e2e-select: invariants the downgrades rely on", () => {
  it("nothing under tests/e2e/ imports tests/helpers or tests/fixtures", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
    for (const file of walk(E2E_DIR)) {
      if (!/\.(ts|mts|mjs|js)$/.test(file) && !file.endsWith("fake-codex")) continue;
      const src = readFileSync(file, "utf8");
      const specs = [...src.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);
      for (const spec of specs) {
        if (!spec.startsWith(".")) continue;
        const target = path.relative(REPO_ROOT, path.resolve(path.dirname(file), spec));
        expect(
          target.startsWith("tests/helpers") || target.startsWith("tests/fixtures"),
          `${path.relative(REPO_ROOT, file)} imports ${target}; the tests/helpers|fixtures -> none downgrade is no longer safe`,
        ).toBe(false);
      }
    }
  });

  it("the e2e vitest config only ever loads tests/e2e/**/*.e2e.ts", () => {
    const cfg = readFileSync(path.join(E2E_DIR, "vitest.config.ts"), "utf8");
    expect(cfg).toContain("tests/e2e/**/*.e2e.ts");
  });
});

describe("e2e-select: the shipped CLI entry point", () => {
  it("prints a non-empty selection when invoked as a script", () => {
    const out = execFileSync(process.execPath, [SELECT_SCRIPT, "HEAD"], {
      encoding: "utf8",
      cwd: REPO_ROOT,
    });
    expect(out.trim()).not.toBe("");
  });

  it("still prints when invoked through a symlinked path", () => {
    // A raw `process.argv[1] === fileURLToPath(import.meta.url)` guard is
    // false under any symlinked checkout, so main() never runs, stdout is
    // empty — and .gitlab-ci.yml treats empty exactly like "none", silently
    // skipping the entire e2e suite.
    const dir = mkdtempSync(path.join(tmpdir(), "e2e-select-link-"));
    try {
      const link = path.join(dir, "repo");
      execFileSync("ln", ["-s", REPO_ROOT, link]);
      const out = execFileSync(process.execPath, [path.join(link, "scripts", "e2e-select.mjs"), "HEAD"], {
        encoding: "utf8",
        cwd: REPO_ROOT,
      });
      expect(out.trim()).not.toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("e2e-select: add-only merge requests skip e2e, conservatively", () => {
  const verdict = (nameStatus: string) => addOnlyVerdict(parseNameStatus(nameStatus));

  it("skips when every change is a new file on the allowlist", () => {
    const v = verdict(
      [
        "A\tapps/server/src/ax/runtime.ts",
        "A\tpackages/shared/src/ax-types.ts",
        "A\tpackages/runner/src/ax/socks.ts",
        "A\tapps/web/src/ax/Panel.vue",
        "A\ttests/ax-runtime.test.ts",
        "A\ttests/helpers/ax.ts",
        "A\tdocs/design/ax.md",
      ].join("\n"),
    );
    expect(v.skip).toBe(true);
  });

  it("does not treat the retired openwiki/ tree as documentation", () => {
    expect(verdict("A\topenwiki/ax.md").skip).toBe(false);
  });

  it("runs when a single existing file is modified", () => {
    for (const changed of [
      "apps/server/src/index.ts",
      "packages/shared/src/index.ts",
      "package.json",
      "pnpm-lock.yaml",
      "docker/server.Dockerfile",
      ".gitlab-ci.yml",
    ]) {
      expect(verdict(`A\tapps/server/src/ax/runtime.ts\nM\t${changed}`).skip).toBe(false);
    }
  });

  it("runs on deletions, renames, copies and type changes", () => {
    expect(verdict("A\tapps/server/src/new.ts\nD\tapps/server/src/old.ts").skip).toBe(false);
    expect(verdict("R100\tapps/server/src/a.ts\tapps/server/src/b.ts").skip).toBe(false);
    expect(verdict("R087\tapps/server/src/a.ts\tapps/server/src/b.ts").skip).toBe(false);
    expect(verdict("C100\tapps/server/src/a.ts\tapps/server/src/b.ts").skip).toBe(false);
    expect(verdict("T\tapps/server/src/a.ts").skip).toBe(false);
  });

  it("runs when an added file lands where something loads it without an import", () => {
    for (const added of [
      "apps/server/prisma/migrations/20261120000000_ax/migration.sql",
      "apps/server/prisma/schema.prisma",
      "tests/e2e/ax.e2e.ts",
      "tests/e2e/support/ax.ts",
      "tests/e2e/fixtures/fake-agent/ax.mjs",
      "scripts/e2e-ax.sh",
      "scripts/ax-tool.mjs",
      "deploy/docker-compose.ax.yml",
      "docker/ax.Dockerfile",
      "docker/ci-agent-ax.mjs",
      "apps/web/public/ax.svg",
      "apps/web/vite.config.ax.ts",
      "apps/server/src/ax/schema.json",
      "apps/server/src/ax/prompt.md",
      "packages/ax/src/index.ts",
      "packages/ax/package.json",
      "apps/server/package.json",
      "tsconfig.ax.json",
      ".npmrc",
      "new-top-level/thing.ts",
      "tests/ax/nested.test.ts",
    ]) {
      const v = verdict(`A\tapps/server/src/ax/runtime.ts\nA\t${added}`);
      expect(v.skip, added).toBe(false);
      expect(v.reason).toContain(added);
    }
  });

  it("runs on an empty diff", () => {
    expect(verdict("").skip).toBe(false);
  });

  it("reads the force-full label from the comma-separated label list", () => {
    expect(FORCE_FULL_LABEL).toBe("e2e/full");
    expect(hasForceFullLabel("ax, e2e/full")).toBe(true);
    expect(hasForceFullLabel("e2e/full")).toBe(true);
    expect(hasForceFullLabel("e2e/real,no-e2e")).toBe(false);
    expect(hasForceFullLabel(undefined)).toBe(false);
  });

  describe("through the CLI, in a scratch repository", () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
      });
    const run = (cwd: string, base: string, env: Record<string, string>) =>
      execFileSync(process.execPath, [SELECT_SCRIPT, base], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, CI_MERGE_REQUEST_LABELS: "", ...env },
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();

    const withRepo = (fn: (dir: string, base: string) => void) => {
      const dir = mkdtempSync(path.join(tmpdir(), "e2e-select-addonly-"));
      try {
        git(dir, "init", "-q");
        execFileSync("mkdir", ["-p", path.join(dir, "apps/server/src")]);
        writeFileSync(path.join(dir, "apps/server/src/index.ts"), "export {};\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-q", "-m", "base");
        const base = git(dir, "rev-parse", "HEAD").trim();
        writeFileSync(path.join(dir, "apps/server/src/ax-new.ts"), "export const x = 1;\n");
        git(dir, "add", "-A");
        git(dir, "commit", "-q", "-m", "add");
        fn(dir, base);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("prints none for an add-only MR pipeline", () => {
      withRepo((dir, base) => {
        expect(run(dir, base, { CI_PIPELINE_SOURCE: "merge_request_event" })).toBe("none");
      });
    });

    it("keeps the normal selection outside merge request pipelines", () => {
      withRepo((dir, base) => {
        expect(run(dir, base, { CI_PIPELINE_SOURCE: "push" })).toBe("all");
      });
    });

    it("runs everything with the force-full label", () => {
      withRepo((dir, base) => {
        expect(run(dir, base, { CI_PIPELINE_SOURCE: "merge_request_event", CI_MERGE_REQUEST_LABELS: "x,e2e/full" })).toBe("all");
      });
    });

    it("runs everything when the diff base cannot be resolved", () => {
      withRepo((dir) => {
        expect(run(dir, "0000000000000000000000000000000000000000", { CI_PIPELINE_SOURCE: "merge_request_event" })).toBe("all");
      });
    });
  });
});

// --- prompt sources -------------------------------------------------------
//
// apps/server/src/prompt*.ts intentionally fall through to ["all"]. These
// tests pin WHY, so the decision survives contact with a future editor, and
// machine-check the prompt->fake-codex steering contract that makes any
// future narrowing judgeable at all.
describe("e2e-select: prompt sources stay at all, provably", () => {
  const SCENARIOS = readdirSync(E2E_DIR).filter((f) => f.endsWith(".e2e.ts")).map((f) => `tests/e2e/${f}`);
  // The one scenario a prompt change cannot reach: it asserts webhook-entry
  // rejections that all resolve before a prompt is built. Verified below by
  // its lack of any fixtures/fake-agent import, not by assertion.
  const PROMPT_IMMUNE = "tests/e2e/negative.e2e.ts";
  const coupled = SCENARIOS.filter((f) => f !== PROMPT_IMMUNE);

  it("declares exactly the prompt modules that exist on disk", () => {
    const onDisk = readdirSync(path.join(REPO_ROOT, "apps", "server", "src"))
      .filter((f) => /^prompt.*\.ts$/.test(f) && !f.endsWith(".test.ts"))
      .map((f) => `apps/server/src/${f}`)
      .sort();
    // If this fails, a new prompt module appeared. It is SAFE (it falls to
    // ["all"] like everything unrecognized) but it must be a deliberate
    // decision: add it here and re-check the routing invariant below.
    expect([...PROMPT_SOURCES].sort()).toEqual(onDisk);
  });

  it("a prompt-only diff selects all, and every prompt-coupled scenario runs", () => {
    for (const f of PROMPT_SOURCES) expect(tags(f)).toEqual(["all"]);
    const sel = select([...PROMPT_SOURCES, "tests/prompts.test.ts"]);
    expect(sel).toBe("all");
    // The trap: the layout-dependent scenario must actually be selected.
    // Resolved through the real tag table rather than by comparing strings,
    // so this keeps meaning something after resolve_files() is split.
    const files = sel === "all" ? SCENARIOS : [...new Set(sel.split(",").flatMap((t) => TAG_FILES[t] ?? []))];
    for (const c of coupled) expect(files, `${c} must run for a prompt-only diff`).toContain(c);
  });

  it("a mixed prompt + production diff unions to all rather than narrowing", () => {
    expect(select(["apps/server/src/prompts.ts", "apps/server/src/reporter.ts"])).toBe("all");
    expect(select(["apps/server/src/prompts.ts", "apps/web/x.vue"])).toBe("all");
    expect(select(["apps/server/src/prompts.ts", "apps/server/prisma/schema.prisma"])).toBe("all");
    // A prompt file can never be masked down to "none" by a quiet neighbour.
    expect(select(["apps/server/src/prompt-methodology.ts", "docs/x.md"])).toBe("all");
  });

  // THE THEOREM. This is the executable form of the rationale in
  // scripts/e2e-select.mjs's PROMPT_SOURCES block. If it ever fails, a
  // narrowing rule may finally be worth adding — go read that block.
  it("no narrowing is possible: the coupled scenarios' own @covers union is every tag", () => {
    const union = [...new Set(coupled.flatMap((f) => readCoversTags(f) ?? ["all"]))].sort();
    expect(union).toEqual([...KNOWN_TAGS].sort());
    // Therefore, under ANY tag table, selecting that union selects every
    // file those tags name — never fewer than "all" does today.
    const viaUnion = new Set(union.flatMap((t) => TAG_FILES[t] ?? []));
    expect([...viaUnion].sort()).toEqual([...SCENARIOS].sort());
  });

  it("negative.e2e.ts is prompt-immune because it never reaches the fake agent", () => {
    const src = readFileSync(path.join(REPO_ROOT, PROMPT_IMMUNE), "utf8");
    expect(src, `${PROMPT_IMMUNE} now imports the fake agent; it is no longer prompt-immune`)
      .not.toMatch(/fixtures\/fake-agent/);
  });
});

// The durability invariant, and the reason this MR exists. fake-codex picks
// its scenario branch by substring-matching text the REAL prompt modules
// render. Nothing else in the repo asserts that coupling: prompt-golden
// hashes prompts (it detects change, and tells you to regenerate — so it
// cannot distinguish an intended edit from a broken one), and
// tests/fake-agent.test.ts feeds fake-codex hand-written strings rather than
// buildPrompt() output.
//
// So rather than grepping for marker literals — which only ever checks one
// syntactic shape and is vacuous for a marker as common as "approved" — this
// builds REAL prompts and runs them through fake-codex's ACTUAL branch
// order, asserting each trigger still routes where the scenarios need it.
describe("e2e-select: the prompt -> fake-codex steering contract", () => {
  const mergeRequest = { iid: 12, title: "T", sourceBranch: "f", targetBranch: "main", webUrl: "u" };
  const issue = { iid: 34, title: "I", description: "d" };

  // Byte-for-byte fake-codex's branch order (tests/e2e/fixtures/fake-agent/
  // fake-codex). Kept in one place so a drift here is a visible edit.
  const routeOf = (prompt: string): string => {
    const lc = prompt.toLowerCase();
    const m = (marker: string) => lc.includes(marker.toLowerCase());
    if (m(PROMPT_MARKERS.reviewViewPlan)) return "review-view-plan";
    if (m(PROMPT_MARKERS.reviewView)) return "review-view";
    if (m(REVIEW_NO_ISSUES_MARKER)) return "review-no-issues";
    if (m(PROMPT_MARKERS.review)) return "review";
    if (m(PROMPT_MARKERS.implementation)) return "implementation";
    if (m(PROMPT_MARKERS.plan)) return "plan";
    return "generic";
  };

  const promptFor = (trigger: string, withMr: boolean): string =>
    buildPrompt(
      {
        id: "t1", trigger, status: "PENDING",
        project: { id: 7, pathWithNamespace: "g/p" },
        agent: "claude", dedupeKey: "d", createdAt: "2024-01-01T00:00:00.000Z",
        ...(withMr ? { mergeRequest } : { issue }),
      } as unknown as Task,
      [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS,
    );

  // Each row: a trigger an e2e scenario exercises, and the fake-codex branch
  // that scenario's assertions require. Break any of these and the scenario
  // silently degrades to GENERIC_DONE_MESSAGE instead of failing loudly.
  const ROUTING: Array<[TriggerType, string]> = [
    ["MR_ASSIGNED_REVIEW", "review"],
    ["MR_UPDATED_REVIEW", "review"],
    ["SLASH_REVIEW", "review"],
    ["ISSUE_ASSIGNED_PLAN", "plan"],
    ["ISSUE_PLAN_REVISED", "plan"],
    ["ISSUE_PLAN_APPROVED_IMPLEMENTATION", "implementation"],
    ["MR_FIX_PLAN_APPROVED_IMPLEMENTATION", "implementation"],
    ["MR_REVIEW_VIEW", "review-view"],
  ];

  it("every scenario-driving trigger still routes to the branch its scenario needs", () => {
    for (const [trigger, expected] of ROUTING) {
      for (const withMr of [true, false]) {
        expect(
          routeOf(promptFor(trigger, withMr)),
          `${trigger} (${withMr ? "MR" : "issue"}) must steer fake-codex to "${expected}". `
            + "A prompt edit changed which branch it hits; the e2e scenarios that "
            + "depend on it would pass while exercising the wrong path.",
        ).toBe(expected);
      }
    }
  });

  it("review prompts do not fall through to the implementation branch", () => {
    // Ordering guard: `implementation` is the bare word "approved", which
    // appears in prompt-contract.ts's result-contract text too. If the review
    // marker is ever dropped, review prompts land here instead of failing.
    for (const trigger of ["MR_ASSIGNED_REVIEW", "SLASH_REVIEW"] as TriggerType[]) {
      expect(routeOf(promptFor(trigger, true))).not.toBe("implementation");
    }
  });

  // The next four read production source on purpose: what they constrain is the
  // text itself, a marker string in or out of production code (docs/development/testing.md "只能读文本的守护", group 2).
  it("the review marker has exactly one renderer, and it is a declared prompt source", () => {
    const renderers = PROMPT_SOURCES.filter((f: string) =>
      readFileSync(path.join(REPO_ROOT, f), "utf8").includes(PROMPT_MARKERS.review));
    expect(renderers.length, `no declared prompt source renders "${PROMPT_MARKERS.review}"`).toBe(1);
  });

  it("only the review view prompt reaches the review-view branch", () => {
    // The contract the marker is copied from must have exactly one renderer,
    // and no other scenario-driving trigger may pick it up: a review prompt
    // that started carrying it would silently stop posting review comments.
    const renderers = PROMPT_SOURCES.filter((f: string) =>
      readFileSync(path.join(REPO_ROOT, f), "utf8").includes(PROMPT_MARKERS.reviewView));
    expect(renderers).toEqual(["apps/server/src/prompt-contract.ts"]);
    for (const [trigger] of ROUTING.filter(([t]) => t !== "MR_REVIEW_VIEW")) {
      expect(routeOf(promptFor(trigger, true)), trigger).not.toBe("review-view");
    }
  });

  it("a batched review view routes its planning round and its group rounds apart (§13.2)", () => {
    const viewTask = (round: ReviewViewRoundMarker) => withReviewViewRound({
      id: "t1", trigger: "MR_REVIEW_VIEW", status: "PENDING",
      project: { id: 7, pathWithNamespace: "g/p" },
      agent: "codex", dedupeKey: "d", createdAt: "2024-01-01T00:00:00.000Z", mergeRequest, payload: {},
    } as unknown as Task, round);
    expect(routeOf(buildPrompt(viewTask({ kind: "plan" }), [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS))).toBe("review-view-plan");
    expect(routeOf(buildPrompt(viewTask({ kind: "group", index: 2, total: 3 }), [], undefined, undefined, undefined, [], MODULE_PROMPT_OPTIONS))).toBe("review-view");
    const renderers = PROMPT_SOURCES.filter((f: string) =>
      readFileSync(path.join(REPO_ROOT, f), "utf8").includes(PROMPT_MARKERS.reviewViewPlan));
    expect(renderers).toEqual(["apps/server/src/prompt-contract.ts"]);
    for (const [trigger] of ROUTING) {
      expect(routeOf(promptFor(trigger, true)), trigger).not.toBe("review-view-plan");
    }
  });

  it("the e2e-only marker is genuinely e2e-only", () => {
    // REVIEW_NO_ISSUES_MARKER is injected by the test via note text, never
    // rendered by the server. If a prompt module starts emitting it, every
    // review scenario silently takes the no-issues branch.
    for (const f of PROMPT_SOURCES) {
      expect(readFileSync(path.join(REPO_ROOT, f), "utf8")).not.toContain(REVIEW_NO_ISSUES_MARKER);
    }
  });
});

// The actual blocker on ever banking e2e time: the tags must mean something
// before any path->tag rule can save anything. A scenario that asserts on a
// subsystem's output but does not declare it would, the moment resolve_files()
// stops treating webhook/worker/reporter as one bucket, stop being selected
// for changes to that subsystem.
describe("e2e-select: @covers headers match what each scenario asserts", () => {
  it("a scenario asserting on reporter output declares the reporter tag", () => {
    for (const file of readdirSync(E2E_DIR).filter((f) => f.endsWith(".e2e.ts"))) {
      const rel = `tests/e2e/${file}`;
      const src = readFileSync(path.join(E2E_DIR, file), "utf8");
      // Reporter-owned output: the status-note HTML marker reporter.ts emits,
      // and the structured review comment it turns into a discussion.
      if (!/ci-agent:comment-kind=|REVIEW_COMMENT/.test(src)) continue;
      expect(
        readCoversTags(rel) ?? [],
        `${rel} asserts on reporter output but does not declare the reporter tag`,
      ).toContain("reporter");
    }
  });

  // Companion to the reporter invariant above, for the plan tag. This is the
  // rule that caught negative.e2e.ts and regression.e2e.ts under-declaring
  // `plan` — both asserted on approval-flow state while naming no plan tag.
  //
  // Anchored to ASSERTION lines (expect(...) / await server.waitFor...), not
  // to raw file text: negative.e2e.ts:179 mentions "/plan approve" in a prose
  // comment, and a grep over the whole file would force a `plan` declaration
  // onto a scenario that merely talks about it.
  it("a scenario asserting on plan approval state declares the plan tag", () => {
    // Plan-owned observable state: the approval-ready poll, the artifact's
    // approval fields, and the /plan approve command's accept OR reject path.
    const PLAN_ASSERTION =
      /waitForApprovalReady|approvalStatus|plannotatorUrl|已接手|可审批的 issue plan 制品/;
    let checked = 0;
    for (const file of readdirSync(E2E_DIR).filter((f) => f.endsWith(".e2e.ts"))) {
      const rel = `tests/e2e/${file}`;
      const src = readFileSync(path.join(E2E_DIR, file), "utf8");
      const assertionLines = src
        .split("\n")
        .filter((line) => /expect\(|await server\.waitFor/.test(line))
        .join("\n");
      if (!PLAN_ASSERTION.test(assertionLines)) continue;
      checked += 1;
      expect(
        readCoversTags(rel) ?? [],
        `${rel} asserts on plan approval state but does not declare the plan tag`,
      ).toContain("plan");
    }
    // Guard the guard: if a refactor renames every marker above, this test
    // would silently check nothing and pass.
    expect(checked, "plan-assertion invariant matched no scenario at all").toBeGreaterThan(0);
  });

  // The strict direction. Without this, "fix the header" decays into
  // "declare everything", which is how the webhook|worker|reporter arm
  // became degenerate in the first place.
  it("a scenario does not declare reporter unless it asserts reporter output", () => {
    for (const file of readdirSync(E2E_DIR).filter((f) => f.endsWith(".e2e.ts"))) {
      const rel = `tests/e2e/${file}`;
      const src = readFileSync(path.join(E2E_DIR, file), "utf8");
      if (!(readCoversTags(rel) ?? []).includes("reporter")) continue;
      expect(
        /ci-agent:comment-kind=|REVIEW_COMMENT/.test(src),
        `${rel} declares the reporter tag but asserts no reporter-owned output`,
      ).toBe(true);
    }
  });

  // Why issue-plan.e2e.ts and negative.e2e.ts assert GitLab note write-backs
  // yet do NOT declare `reporter`: the notes they assert on ("已接手 issue",
  // the plan-approval rejection, the Developer-access refusal) are rendered
  // and posted by the webhook layer itself, synchronously in the request —
  // reporter.ts never runs. That makes them webhook coverage, not reporter
  // coverage.
  //
  // That reasoning is invisible to every other test here: it depends on WHERE
  // a string is emitted. If those helpers were ever moved into reporter.ts —
  // a plausible tidy-up — those scenarios would become genuine reporter
  // coverage while declaring none, and nothing would fire. So pin the
  // property directly.
  // Text guard: an import scan over production source (docs/development/testing.md "只能读文本的守护", group 6).
  it("the webhook layer renders its own refusal/handoff notes, not via reporter.ts", () => {
    const webhookOwned = [
      // "仅 Developer 及以上项目成员可执行该命令" — the access gate.
      "apps/server/src/http/gitlab-webhook.ts",
      // "还没有可审批的 issue plan 制品" + "### CI Agent 已接手 issue".
      "apps/server/src/http/issue-plan.ts",
    ];
    for (const rel of webhookOwned) {
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const imports = src.split("\n").filter((line) => /^\s*import\b/.test(line)).join("\n");
      // A type-only StatusReporter import is fine — it is a structural
      // Pick<> passed in by the caller. A value import of reporter.ts would
      // mean the webhook layer itself constructs reporter output.
      const valueImportsReporter = imports
        .split("\n")
        .some((line) => /reporter\.ts/.test(line) && !/^\s*import\s+type\b/.test(line));
      expect(
        valueImportsReporter,
        `${rel} now value-imports reporter.ts; re-check whether issue-plan/negative need the reporter tag`,
      ).toBe(false);
    }
  });
});

describe("e2e-select: splitting webhook|worker|reporter is not worth it", () => {
  // scripts/e2e-run.sh deliberately keeps webhook|worker|reporter on ONE arm,
  // so those three tags select all six scenarios. That looks like an obvious
  // bug — every path-to-tag refinement above it is worth zero seconds — and it
  // has been proposed as the fix for e2e:mock's 766s runtime more than once.
  //
  // It was measured and declined. These tests pin the arithmetic so the
  // decision is re-derivable, and so that it AUTOMATICALLY REOPENS if the
  // scenarios' cost profile or @covers headers ever change enough to pay off.

  // Cost proxy: agent-driving waits per scenario. tests/e2e/vitest.config.ts
  // sets fileParallelism:false, so per-file cost is additive wall-clock, and
  // nearly all of it is spent waiting on the agent rather than on HTTP.
  function agentWaits(file: string): number {
    const src = readFileSync(path.join(E2E_DIR, file), "utf8");
    return (src.match(/waitForNewTask|waitForApprovalReady|waitForTask/g) ?? []).length;
  }

  it("the most expensive scenario asserts on every tag, so no split can drop it", () => {
    const scenarios = readdirSync(E2E_DIR).filter((f) => f.endsWith(".e2e.ts"));
    const costliest = scenarios.reduce((a, b) => (agentWaits(a) >= agentWaits(b) ? a : b));
    // Whatever the costliest scenario is, the split only pays off if some tag
    // excludes it. It declares all four, so every tag expansion contains it.
    expect(readCoversTags(`tests/e2e/${costliest}`) ?? [], costliest).toEqual(
      expect.arrayContaining([...(KNOWN_TAGS as string[])]),
    );

    const total = scenarios.reduce((sum, f) => sum + agentWaits(f), 0);
    const floor = agentWaits(costliest);
    // The best case for ANY split: a single-tag change selects only the
    // costliest scenario. Even that leaves `floor` of `total` on the table.
    expect(
      floor / total,
      `${costliest} is ${(floor / total) * 100}% of suite cost and is in every tag`,
    ).toBeGreaterThan(0.35);
  });

  it("every scenario is still reachable, and no tag is empty", () => {
    const onDisk = readdirSync(E2E_DIR)
      .filter((f) => f.endsWith(".e2e.ts"))
      .map((f) => `tests/e2e/${f}`);
    const covered = new Set((KNOWN_TAGS as string[]).flatMap((t) => TAG_FILES[t] as string[]));
    for (const file of onDisk) {
      expect([...covered], `${file} is selected by no tag at all`).toContain(file);
    }
    for (const tag of KNOWN_TAGS as string[]) {
      expect((TAG_FILES[tag] as string[]).length, `tag ${tag} expands to nothing`).toBeGreaterThan(0);
    }
  });

  it("plan is the one tag that narrows, and it names exactly the plan-asserting scenarios", () => {
    const onDisk = readdirSync(E2E_DIR).filter((f) => f.endsWith(".e2e.ts")).length;
    // The three non-plan tags share an arm: all six. Pinned, not assumed —
    // if someone splits them, this fails and sends them to the cost analysis
    // in the sibling test above rather than letting it land unexamined.
    for (const tag of ["webhook", "worker", "reporter"]) {
      expect((TAG_FILES[tag] as string[]).length, `${tag} no longer expands to every scenario`).toBe(
        onDisk,
      );
    }
    expect([...(TAG_FILES.plan as string[])].sort()).toEqual([
      "tests/e2e/issue-plan.e2e.ts",
      "tests/e2e/negative.e2e.ts",
      "tests/e2e/regression.e2e.ts",
    ]);
    expect((TAG_FILES.plan as string[]).length).toBeLessThan(onDisk);
  });

  it("a plan-only production change runs every scenario that asserts plan behaviour", () => {
    // The coverage hole this change actually closes: before the header fix,
    // `plan` expanded to issue-plan.e2e.ts alone, so a plan-artifacts.ts
    // change skipped negative.e2e.ts's approve-rejection assertion and
    // regression.e2e.ts's approve -> Draft-MR flow.
    expect(tags("apps/server/src/plan-artifacts.ts")).toContain("plan");
    const selected = new Set(
      tags("apps/server/src/plan-artifacts.ts").flatMap((t: string) => (TAG_FILES[t] as string[]) ?? []),
    );
    for (const file of ["tests/e2e/negative.e2e.ts", "tests/e2e/regression.e2e.ts"]) {
      expect([...selected], `${file} asserts plan behaviour but a plan change would skip it`).toContain(
        file,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Env-keyed skip gates: a regression guard that cannot run must not be silent.
//
// tests/e2e/regression.e2e.ts's #9 case was gated on CI_AGENT_GIT_USER_NAME,
// which nothing supplied to the vitest process, so it skipped on every CI run
// and reported green. This block is the durable fix: it lives in the FAST unit
// suite (which always runs) rather than in the e2e suite (which often does
// not), and it fails when a gate is keyed on a variable nothing provides.
//
// Design note — the guard is FAIL-CLOSED. Earlier attempts at this scanned for
// `it.skipIf(...)` with a single-line regex, which meant a gate could leave the
// guard's jurisdiction by being reformatted onto two lines, hoisted into a
// `const`, written as `describe.skipIf`, or wrapped in `Boolean(...)`. A guard
// that a formatter can silently disable has the exact disease it exists to
// cure. So instead: every `skipIf`/`runIf` occurrence is found textually, its
// condition is extracted with a paren-balancing scan (newline tolerant), and
// any condition that is not a direct `env.<field>` expression is REJECTED
// rather than ignored.
// ---------------------------------------------------------------------------
describe("e2e-select: env-keyed skip gates cannot go silently dead", () => {
  const ENV_SUPPORT = path.join(E2E_DIR, "support", "env.ts");
  const GATES_MODULE = path.join(E2E_DIR, "support", "gates.ts");

  /** Scenario files that may contain gates. */
  const scenarioFiles = (): string[] =>
    readdirSync(E2E_DIR).filter((f) => f.endsWith(".e2e.ts"));

  /**
   * Strip comments so prose ABOUT a gate is never mistaken for a gate. Only
   * whole-line `//` comments and `/* *\/` blocks are removed, which cannot
   * disturb a regex literal or string containing "//" in this codebase.
   */
  function stripComments(src: string): string {
    return src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
  }

  /**
   * Extract the condition text of every `it/describe/test.skipIf|runIf(...)`
   * occurrence, tolerating newlines and nested parens by balancing.
   * Returns one entry per occurrence so callers can reconcile counts.
   */
  function gateConditions(source: string): string[] {
    const src = stripComments(source);
    const out: string[] = [];
    const re = /\b(?:it|test|describe)\s*\.\s*(?:skipIf|runIf)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      let depth = 1;
      let i = m.index + m[0].length;
      const start = i;
      while (i < src.length && depth > 0) {
        const ch = src[i];
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
        i += 1;
      }
      out.push(src.slice(start, i - 1));
    }
    return out;
  }

  /** Raw textual count of gate markers, used to prove the scanner saw them all. */
  const rawGateCount = (src: string): number =>
    (stripComments(src).match(/\b(?:it|test|describe)\s*\.\s*(?:skipIf|runIf)\s*\(/g) ?? []).length;

  /**
   * Fields of E2eEnv, derived by parsing support/env.ts's returned object
   * literal, mapped to the env var each is read from. Deriving rather than
   * hardcoding means a newly added optional field cannot escape by being
   * forgotten here.
   */
  function fieldToEnvVar(): Map<string, string> {
    const src = readFileSync(ENV_SUPPORT, "utf8");
    const map = new Map<string, string>();
    for (const m of src.matchAll(/(\w+):\s*(?:firstDefined\([^)]*\)|source\[\s*"([A-Z0-9_]+)"\s*\])/g)) {
      if (m[2]) map.set(m[1]!, m[2]!);
    }
    return map;
  }

  /**
   * Env vars actually supplied to the VITEST PROCESS.
   *
   * Deliberately scoped to deploy/e2e.env.example (the template
   * scripts/e2e-run.sh sources via `set -a`) and the `.e2e-ci.env` heredocs in
   * .gitlab-ci.yml (written then passed as --env-file). Deliberately NOT
   * deploy/docker-compose.e2e.yml, and NOT .gitlab-ci.yml's `gen_e2e_env`
   * block: both of those provision the SERVER CONTAINER, which this process
   * never sees. Conflating the two is the precise mistake that hid the bug.
   */
  function suppliedToVitest(): Set<string> {
    const keys = new Set<string>();
    for (const m of readFileSync(path.join(REPO_ROOT, "deploy", "e2e.env.example"), "utf8")
      .matchAll(/^\s*([A-Z][A-Z0-9_]*)=/gm)) keys.add(m[1]!);

    return keys;
  }

  it("every env-keyed gate is declared in gates.ts and keyed on a supplied variable", () => {
    const declared = new Map(ENV_GATES.map((g) => [g.field, g]));
    const map = fieldToEnvVar();
    const supplied = suppliedToVitest();
    let checked = 0;

    for (const file of scenarioFiles()) {
      const src = readFileSync(path.join(E2E_DIR, file), "utf8");
      const conditions = gateConditions(src);
      expect(
        conditions.length,
        `${file}: the gate scanner found ${conditions.length} gates but the file textually contains ` +
          `${rawGateCount(src)} — the scanner has gone partially blind`,
      ).toBe(rawGateCount(src));

      for (const condition of conditions) {
        // FAIL CLOSED: a condition must be built only from `env.<field>` reads
        // and plain boolean punctuation. Anything else (a hoisted const, a
        // destructured binding, a helper call) is unanalysable, so it is
        // rejected rather than waved through.
        const fields = [...condition.matchAll(/\benv\s*\.\s*(\w+)/g)].map((m) => m[1]!);
        const residue = condition
          .replace(/\benv\s*\.\s*\w+/g, "")
          .replace(/"[^"]*"|'[^']*'/g, "")
          .replace(/[!&|()\s?:=<>]/g, "");
        expect(
          residue,
          `${file}: gate condition \`${condition.trim()}\` is not a plain env.<field> expression. ` +
            "Gates must be statically analysable or this guard cannot tell whether their key is supplied. " +
            "Inline the condition instead of hoisting it into a variable or helper.",
        ).toBe("");
        expect(
          fields.length,
          `${file}: gate condition \`${condition.trim()}\` reads no env field; it cannot be verified`,
        ).toBeGreaterThan(0);

        for (const field of fields) {
          // Deliberate mode gates are topology decisions, not coverage gaps.
          if (field === MODE_GATED_FIELD) continue;
          checked += 1;
          const gate = declared.get(field);
          expect(
            gate,
            `${file}: gates on env.${field}, which tests/e2e/support/gates.ts does not declare. ` +
              "Add an ENV_GATES entry recording whether its variable is provisioned and why.",
          ).toBeTruthy();
          const envVar = map.get(field);
          expect(
            envVar,
            `support/env.ts never reads a variable into env.${field}; the gate can never be satisfied`,
          ).toBeTruthy();
          expect(gate!.envVar).toBe(envVar);

          if (gate!.status === "provisioned") {
            expect(
              supplied.has(envVar!),
              `${file}: gates on env.${field} (${envVar}), recorded "provisioned", but nothing supplies it to the ` +
                "vitest process. Add it to deploy/e2e.env.example and the .e2e-ci.env heredocs in .gitlab-ci.yml. " +
                "NOTE: a docker-compose default does NOT count — it reaches the server container, not this process.",
            ).toBe(true);
          }
        }
      }
    }
    // Anti-vacuity: a scanner that matched nothing must not pass.
    expect(checked, "the gate scanner checked no gates at all").toBeGreaterThan(0);
    expect(suppliedToVitest().has("E2E_DRIVER_TOKEN")).toBe(true);
  });

  it("regression #9's agent identity keys stay supplied to the vitest process", () => {
    const supplied = suppliedToVitest();
    for (const key of ["CI_AGENT_GIT_USER_NAME", "CI_AGENT_GIT_USER_EMAIL"]) {
      expect(
        supplied.has(key),
        `${key} is no longer supplied to the e2e vitest process; regression #9's attribution ` +
          "assertions would go dead. deploy/e2e.env.example and both .e2e-ci.env heredocs must set it.",
      ).toBe(true);
    }
    // And #9 must not be re-gated behind them.
    const src = readFileSync(path.join(E2E_DIR, "regression.e2e.ts"), "utf8");
    for (const condition of gateConditions(src)) {
      expect(
        /agentGitUser/.test(condition),
        "regression #9 has been re-gated on the agent identity keys. Those keys are now provisioned; " +
          "read the HISTORY comment above the case before restoring the gate.",
      ).toBe(false);
    }
  });

  it("no scenario is gated on env.mode any more", () => {
    // The real-agent mode was removed, so env.mode is always "mock" and a gate
    // on it would silently never (or always) skip. The two former mock-only
    // gates (mr-review, slash-commands) now run unconditionally, and the
    // guest-token case is gated on its token alone.
    const modeGated: string[] = [];
    for (const file of scenarioFiles()) {
      for (const condition of gateConditions(readFileSync(path.join(E2E_DIR, file), "utf8"))) {
        const fields = [...condition.matchAll(/\benv\s*\.\s*(\w+)/g)].map((m) => m[1]!);
        if (fields.includes(MODE_GATED_FIELD)) modeGated.push(`${file}: ${condition}`);
      }
    }
    expect(modeGated).toEqual([]);
  });

  it("an unprovisionable gate carries a real reason and is announced at runtime", () => {
    const supplied = suppliedToVitest();
    const gatesSrc = readFileSync(GATES_MODULE, "utf8");
    const allConditions = scenarioFiles().flatMap((f) =>
      gateConditions(readFileSync(path.join(E2E_DIR, f), "utf8")));
    let unprovisionable = 0;

    for (const gate of ENV_GATES) {
      if (gate.status !== "unprovisionable") continue;
      unprovisionable += 1;
      // A rubber-stamped one-liner is not a justification.
      expect(gate.why.length, `ENV_GATES[${gate.field}].why must explain what would be required`)
        .toBeGreaterThan(40);
      // Stale in one direction: the key became provisionable after all.
      expect(
        supplied.has(gate.envVar),
        `${gate.envVar} is now supplied, so ENV_GATES[${gate.field}] is stale: flip it to "provisioned".`,
      ).toBe(false);
      // Stale in the other direction: the gate it excuses no longer exists.
      expect(
        allConditions.some((c) => new RegExp(`\\benv\\s*\\.\\s*${gate.field}\\b`).test(c)),
        `ENV_GATES[${gate.field}] is exempted but no scenario gates on it any more; remove the entry.`,
      ).toBe(true);
    }
    expect(unprovisionable, "expected at least one acknowledged-unrunnable gate").toBeGreaterThan(0);
    // Exemption must be coupled to a runtime obligation, or it just relocates
    // the silence from vitest's skip line into a table nobody reads.
    expect(gatesSrc).toContain("INACTIVE REGRESSION GUARD");
    expect(readFileSync(ENV_SUPPORT, "utf8")).toContain("announceInactiveGates(");
  });

  it("announceInactiveGates reports a guard whose key is missing at runtime", () => {
    resetInactiveGateAnnouncement();
    const lines: string[] = [];
    const reports = announceInactiveGates(
      { webhookSecret: "s", agentGitUserName: "n", agentGitUserEmail: "e" },
      (m) => lines.push(m),
    );
    expect(reports.map((r) => r.envVar)).toContain("E2E_GUEST_TOKEN");
    expect(lines.join("\n")).toContain("INACTIVE REGRESSION GUARD");
    expect(lines.join("\n")).toContain("coverage GAP");

    // Decay case a static check cannot see: a "provisioned" key that stops
    // being exported at runtime must still be announced.
    resetInactiveGateAnnouncement();
    const decayed = announceInactiveGates({ webhookSecret: "s" }, () => {});
    expect(decayed.map((r) => r.envVar)).toContain("CI_AGENT_GIT_USER_NAME");
  });
});
