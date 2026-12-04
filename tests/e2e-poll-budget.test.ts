// Unit coverage for the e2e suite's own polling machinery.
//
// WHY THIS LIVES IN `pnpm test`: tests/e2e/**.e2e.ts is excluded from the
// default vitest run by design, so tests/e2e/support/* was previously
// unverified by any gate. That is precisely how the vacuous negative
// assertion in negative.e2e.ts survived — assertEventually silently returns
// on its first observation for a condition true at t=0. These tests pin the
// semantics that a prior CI run's fix depends on.

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { assertAfterSettle, assertEventually } from "./e2e/support/retry.ts";
import { pollBudget, POLL_KINDS, WEBHOOK_SETTLE_MS } from "./e2e/support/budgets.ts";
import { taskTimeout, type E2eMode } from "./e2e/support/env.ts";
import { FUNNEL_PERSIST_TIMEOUT_MS, REPORT_WRITEBACK_TIMEOUT_MS } from "../apps/server/src/worker.ts";

// mock is the only mode since the real-agent mode was removed.
const MODES: E2eMode[] = ["mock"];
// tests/e2e/vitest.config.ts
const VITEST_TEST_TIMEOUT_MS: Record<E2eMode, number> = { mock: 180_000 };

/**
 * Attempt-billed budgets at call sites the reportWriteback guards reason about.
 * Parsed from the e2e sources rather than hand-copied: a ceiling guard that
 * restates a call site's number stays green while that site drifts, which is
 * how a composition silently becomes an opaque vitest kill.
 *
 * retry.ts sleeps only BETWEEN observations, so the wall clock an attempt
 * budget really buys is (attempts - 1) x delayMs — the arithmetic that made
 * mr-review's "20s" actually 18s.
 */
function attemptBudgetMs(file: string, label: string): number {
  const src = readFileSync(new URL(`./e2e/${file}`, import.meta.url), "utf8");
  const match = src.match(
    new RegExp(`attempts:\\s*(\\d+),\\s*delayMs:\\s*([0-9_]+),\\s*label:\\s*"${label}`),
  );
  if (!match) throw new Error(`no attempt budget labelled "${label}" in ${file}`);
  return (Number(match[1]) - 1) * Number(match[2].replace(/_/g, ""));
}

// mr-review.e2e.ts:141 — the poll preceding the one under repair, inside the
// same `it()`, so it is part of that case's composition.
const MR_REVIEW_DISCUSSION_POLL_MS = attemptBudgetMs("mr-review.e2e.ts", "MR review discussion present");
// regression.e2e.ts:221 — the poll FOLLOWING #31's reportStatus wait, which is
// what caps that case below this kind's floor.
const REGRESSION_CONCLUSION_POLL_MS = attemptBudgetMs("regression.e2e.ts", "#31 clean-pass conclusion note");
// The budget the two sibling reportStatus sites actually carry today.
const SIBLING_ATTEMPT_BUDGET_MS = attemptBudgetMs("regression.e2e.ts", "#31 reportStatus REPORTED");

describe("e2e assertEventually", () => {
  it("budgets wall clock, not attempts: slow checks cost observations, not the guarantee", async () => {
    // The regression from a prior CI run: with `attempts: 6` this condition,
    // which only becomes true on the 8th observation, could never be reached
    // no matter how much wall-clock budget nominally remained.
    let observations = 0;
    const started = Date.now();
    await assertEventually(
      async () => {
        observations += 1;
        // Each observation is itself a slow "round-trip".
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (observations < 8) throw new Error("not yet");
      },
      { timeoutMs: 2_000, intervalMs: 10, label: "slow-check" },
    );
    expect(observations).toBe(8);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("reports the label, the budget spent and the last error on timeout", async () => {
    await expect(
      assertEventually(async () => {
        throw new Error("still missing");
      }, { timeoutMs: 120, intervalMs: 20, label: "missing-plan rejection note" }),
    ).rejects.toThrow(/missing-plan rejection note: condition did not hold after \d+ observations \/ \d+ms of 120ms: still missing/);
  });

  it("never sleeps past the deadline", async () => {
    const started = Date.now();
    await expect(
      assertEventually(async () => {
        throw new Error("nope");
      }, { timeoutMs: 100, intervalMs: 500 }),
    ).rejects.toThrow();
    // A single observation, then a break — not a 500ms sleep.
    expect(Date.now() - started).toBeLessThan(400);
  });

  it("rejects passing both timeoutMs and attempts rather than silently dropping one", async () => {
    await expect(
      assertEventually(async () => undefined, { timeoutMs: 10, attempts: 3, label: "both" }),
    ).rejects.toThrow(/pass either timeoutMs or attempts, not both/);
  });

  it("keeps legacy attempt semantics for call sites that still use them", async () => {
    let observations = 0;
    await expect(
      assertEventually(async () => {
        observations += 1;
        throw new Error("nope");
      }, { attempts: 3, delayMs: 1 }),
    ).rejects.toThrow(/after 3 attempts/);
    expect(observations).toBe(3);
  });
});

describe("e2e assertAfterSettle", () => {
  it("dwells before checking, so a condition that only breaks later is caught", async () => {
    // This is the vacuous-negative bug: assertEventually resolves immediately
    // here, because "not yet broken" is true at t=0.
    let broken = false;
    setTimeout(() => { broken = true; }, 30);
    await expect(
      assertAfterSettle(60, "let the effect happen wrongly", async () => {
        expect(broken).toBe(false);
      }),
    ).rejects.toThrow();
  });

  it("requires a written justification for the dwell", async () => {
    await expect(assertAfterSettle(1, "  ", async () => undefined)).rejects.toThrow(/requires a `because`/);
  });
});

describe("e2e poll budgets", () => {
  it("stay strictly below vitest's testTimeout for their mode", () => {
    for (const mode of MODES) {
      // Derived from the budget table, not a literal: a kind added to
      // budgets.ts cannot silently skip this ceiling check.
      for (const kind of POLL_KINDS) {
        expect(pollBudget(mode, kind).timeoutMs).toBeLessThan(VITEST_TEST_TIMEOUT_MS[mode]);
      }
      // The closed-MR case is the worst composition in negative.e2e.ts:
      // enqueue wait + remoteState poll + settle dwell, all in one `it()`.
      // Read `enqueue` from env.ts rather than copying its value: a guard that
      // hardcodes the number it is checking against goes blind at exactly the
      // moment that number changes.
      const enqueue = taskTimeout(mode, "enqueue");
      const composed = enqueue + pollBudget(mode, "remoteState").timeoutMs + WEBHOOK_SETTLE_MS;
      expect(composed).toBeLessThan(VITEST_TEST_TIMEOUT_MS[mode]);
    }
  });

  it("keeps the /cancel idempotence case under its own testTimeout", () => {
    // slash-commands.e2e.ts's `/cancel` case spends an `enqueue` wait, then a
    // `completion` wait for the review task to settle, then the settle dwell
    // for the second /cancel. That is a STRICTLY LARGER sum than the
    // enqueue + remoteState + settle composition guarded above, so that guard
    // was blind to this site. Budgets are read from env.ts/budgets.ts rather
    // than restated, so a change to either cannot silently break the ceiling.
    for (const mode of MODES) {
      const composed =
        taskTimeout(mode, "enqueue") +
        taskTimeout(mode, "completion") +
        WEBHOOK_SETTLE_MS;
      expect(composed).toBeLessThan(VITEST_TEST_TIMEOUT_MS[mode]);
    }
  });
  it("keeps the negative dwell cheaper than the positive poll ceiling", () => {
    // A poll costs nothing on a green run; a dwell is spent every run.
    expect(WEBHOOK_SETTLE_MS).toBeLessThan(pollBudget("mock", "remoteNote").timeoutMs);
  });
});

describe("e2e reportWriteback budget", () => {
  // Import the server's own constants from worker.ts. A guard that restates
  // the number it checks against goes blind at exactly the moment that number
  // changes — so raising either constant in the server must turn this red
  // without anyone editing this file.

  // The serial chain preceding the REPORTED flip, in worker.ts source order:
  //   persistReviewDiagnosticsBeforeWriteback  (:1373) FUNNEL_PERSIST_TIMEOUT_MS
  //   withReportWritebackTimeout(reportSuccess)(:1374) REPORT_WRITEBACK_TIMEOUT_MS
  //   markReportReportedSafely                 (:1383) writes REPORTED
  // The funnel step is additive, not nested: worker.ts:1372's own comment says
  // "Outside the writeback window on purpose".
  const MECHANISM_FLOOR_MS = FUNNEL_PERSIST_TIMEOUT_MS + REPORT_WRITEBACK_TIMEOUT_MS;

  it("outlasts BOTH serial server budgets that precede the REPORTED flip", () => {
    // The original defect: 18s of sleeps against this chain. A poll that can
    // expire while the mechanism is still inside its declared budget reports a
    // timing failure for what may be a real hang.
    for (const mode of MODES) {
      expect(pollBudget(mode, "reportWriteback").timeoutMs).toBeGreaterThan(MECHANISM_FLOOR_MS);
    }
  });

  it("sums both constants, so covering only the writeback window is not enough", () => {
    // Anti-degeneracy: pins that the floor is genuinely the two-step sum. If
    // someone "simplifies" the floor to REPORT_WRITEBACK_TIMEOUT_MS alone,
    // this documents that 45s would have been 5s short of the real chain.
    expect(MECHANISM_FLOOR_MS).toBeGreaterThan(REPORT_WRITEBACK_TIMEOUT_MS);
    expect(FUNNEL_PERSIST_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("keeps the mr-review case strictly under its own testTimeout", () => {
    // Ceiling. The mr-review.e2e.ts:112 `it()` spends `completion` (:113)
    // plus the :141 discussion poll before reaching this budget. This is what
    // rules out simply copying the 58s the two sibling sites carry: that
    // composes to 186s and buys a bare vitest kill instead of a diagnosable
    // poll failure.
    for (const mode of MODES) {
      const composed =
        taskTimeout(mode, "completion") +
        MR_REVIEW_DISCUSSION_POLL_MS +
        pollBudget(mode, "reportWriteback").timeoutMs;
      expect(composed).toBeLessThan(VITEST_TEST_TIMEOUT_MS[mode]);
    }
  });

  it("leaves no e2e call site polling reportStatus on an attempt budget", () => {
    // Guard the CALL SITES, not just the table: the recurrence mode of this
    // defect is someone re-inlining `attempts x delayMs` at a site, or adding
    // a fourth site, neither of which touches budgets.ts. Globbed rather than
    // hardcoded so a poll added in a NEW e2e file cannot escape.
    const files = readdirSync(new URL("./e2e/", import.meta.url))
      .filter((name) => name.endsWith(".e2e.ts"))
      .map((name) => `tests/e2e/${name}`);
    expect(files.length).toBeGreaterThan(0);

    const offenders = new Set<string>();
    for (const file of files) {
      const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      const lines = src.split("\n");
      const strip = (l: string) => l.replace(/\/\/.*$/, "").replace(/^\s*\*.*$/, "");
      lines.forEach((line, index) => {
        // Strip comments so that *documenting* the old value — as budgets.ts
        // and the fixed call site both do — is not itself a violation. A
        // guard that cannot tell a citation from a regression punishes
        // explaining the fix.
        if (!/reportStatus/.test(strip(line))) return;
        // The budget sits a few lines below the assertion it bounds. Report
        // the offending BUDGET line, not the reportStatus line, so several
        // assertions inside one assertEventually collapse to one finding.
        const window = lines.slice(index, index + 12);
        const offset = window.findIndex((l) => /attempts:\s*\d+/.test(strip(l)));
        if (offset >= 0) {
          offenders.add(`${file}:${index + offset + 1}`);
        }
      });
    }
    // regression.e2e.ts:286 and slash-commands.e2e.ts:182 are knowingly still
    // attempt-billed: both already exceed the 50s floor, and neither can adopt
    // `reportWriteback` because regression's `it()` also spends a 10s
    // conclusion poll, capping it at B < 50s — below this kind's floor. They
    // are listed explicitly so a NEW under-budgeted site still fails here.
    expect([...offenders].sort()).toEqual([
      "tests/e2e/regression.e2e.ts:286",
      "tests/e2e/slash-commands.e2e.ts:182",
    ]);
  });

  it("pins why the two sibling sites cannot adopt this kind", () => {
    // The contradiction the brief asked about, made machine-checked: three
    // sites wait on the SAME condition, so a single budget would be the
    // obvious unification — but regression #31's composition forbids it.
    // Its ceiling is 50s and this kind's floor is 50s: a budget must be
    // strictly ABOVE the floor (or it can expire mid-mechanism) and strictly
    // BELOW the ceiling (or the `it()` becomes an opaque vitest kill), so
    // ceiling <= floor leaves no legal value at all. That is the evidence
    // that NOT converting those two sites is a derivation, not an omission.
    const regressionCeiling =
      VITEST_TEST_TIMEOUT_MS.mock -
      taskTimeout("mock", "completion") -
      REGRESSION_CONCLUSION_POLL_MS;
    expect(regressionCeiling).toBeLessThanOrEqual(MECHANISM_FLOOR_MS);
    // And the two sites, as they stand, do clear the mechanism floor — so
    // converting them could only ever LOWER an already-correct budget.
    expect(SIBLING_ATTEMPT_BUDGET_MS).toBeGreaterThan(MECHANISM_FLOOR_MS);
  });
});
