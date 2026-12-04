// Per-poll budgets for assertEventually / assertAfterSettle, by what is waited on.
//
// WHY THIS EXISTS (do not re-inline `{ attempts: 6, delayMs: 2_000 }`):
// a prior CI run failed one case — "rejects /plan approve on an issue with no
// plan artifact yet" — on `condition did not hold after 6 attempts`. The note
// it waits for *is* emitted (handleIssuePlanCommand in
// apps/server/src/http/issue-plan.ts has the only
// reachable branch for `/plan approve` with no artifact, and it contains both
// asserted substrings); the assertion simply gave up too early on a shared
// runner with eight concurrent pipelines.
//
// The deeper problem was the shape, not the number: `attempts x delayMs`
// budgets only the *sleeps*, while every attempt also pays for a live GitLab
// round-trip. Under load the round-trips get slower, so the real window
// silently varies while the observation count stays pinned at 6. retry.ts now
// takes a wall-clock `timeoutMs`; this module supplies it, tiered by *what is
// being waited on* rather than by a per-call-site guess — the same vocabulary
// as env.ts's TaskWaitKind/taskTimeout, which exists for the same reason.
//
// Same invariant as env.ts: a poll budget plus the task waits in the same
// `it()` must stay strictly below vitest's testTimeout for the mode
// (tests/e2e/vitest.config.ts: 180s). Widening past that
// trades a diagnosable poll failure (label + elapsed + last error) for a bare
// vitest kill with no diagnostics at all.

import type { E2eMode } from "./env.ts";

export type PollKind =
  /**
   * A note written by the webhook handler becoming visible via the GitLab
   * notes API. Chain: GitLab enqueues the hook (Sidekiq) -> our handler makes
   * two blocking GitLab round-trips before writing (getProjectMemberAccessLevel
   * in apps/server/src/http/gitlab-webhook.ts's authorizeWriteSlashCommand, then
   * resolveGitLabActor in issue-plan.ts) -> createIssueNote -> read visibility.
   *
   * Observed p100 for comparable note assertions in this suite is 15-27s.
   * 45s is ~2x that, matching env.ts's "budget above measured p100" house
   * style. It is deliberately NOT 90s (the pathological bound of two serial
   * round-trips each at the gitlab client's own 45s requestTimeoutMs, see
   * packages/gitlab/src/client.ts): the cases using this kind carry no task
   * wait, but a budget must still leave room under the 180s mock ceiling.
   */
  | "remoteNote"
  /**
   * GitLab converging on an object state the test itself just wrote via the
   * API (e.g. MR state=closed). No agent and no webhook round-trip involved,
   * only GitLab's own read-after-write visibility, so this is the cheapest
   * remote wait in the suite.
   */
  | "remoteState"
  /**
   * `task.reportStatus` flipping to REPORTED after the task reaches COMPLETED.
   *
   * THE DEFECT THIS REPLACES: the "review task reportStatus REPORTED"
   * poll (mr-review.e2e.ts:159 today) carried
   * `{ attempts: 10, delayMs: 2_000 }`. retry.ts sleeps only *between*
   * observations, so that is (10-1) x 2s = 18s of sleeps — against a server
   * chain the worker itself allows 50s for. A poll that can expire while the
   * mechanism is still inside its own declared budget cannot distinguish
   * "slow" from "hung", and it reports a *timing* failure for what may be a
   * real product hang. That is misreporting by construction, not flakiness.
   *
   * FLOOR = 50s, and it is the sum of TWO serial server budgets, not one.
   * `markReportReportedSafely` (worker.ts:1383) — the only writer of REPORTED
   * on this path — runs strictly after, in order:
   *   persistReviewDiagnosticsBeforeWriteback   FUNNEL_PERSIST_TIMEOUT_MS  5s
   *     (worker.ts:1373, and the source comment there says "Outside the
   *      writeback window on purpose", so it is additive, NOT nested)
   *   withReportWritebackTimeout(reportSuccess) REPORT_WRITEBACK_TIMEOUT_MS 45s
   *     (worker.ts:1374)
   * Omitting the funnel step — treating the floor as 45s — leaves the budget
   * short of the real chain by exactly the 5s that step is allowed. The guard
   * in tests/e2e-poll-budget.test.ts sums BOTH constants, imported from
   * worker.ts rather than restated here, so raising either one
   * server-side turns the guard red without anyone editing this file.
   *
   * CEILING = 52s, from the composition of the one call site that uses this.
   * The `it()` at mr-review.e2e.ts:112 spends `completion` (mock 120s, wait
   * at :113-124) plus the 8s "MR review discussion present" poll at :141
   * before reaching this one, so 120 + 8 + B < 180s
   * (the mock testTimeout) requires B < 52s. Widening past that would trade a
   * diagnosable poll failure for a bare vitest kill — the same trap 3f2e60f
   * documents for reviewConvergence.
   *
   * 51s is therefore the ONLY value satisfying both bounds, and both bounds
   * are guards. Note this is why the two 58s sibling sites are deliberately
   * NOT converted to this kind: regression.e2e.ts:209 ("#31 reportStatus
   * REPORTED") spends
   * `completion` + B + its own 10s conclusion poll, so its ceiling is B < 50s
   * — below this floor. That case cannot be expressed by any correct value of
   * this kind, and forcing it would have to *lower* an above-floor budget.
   *
   * NOT scaled by mode: both constants are mode-independent server-side
   * values, the same reasoning remoteNote already uses.
   *
   * NOT sized to cover a retry. If the writeback throws,
   * REPORT_RETRY_CLAIM_TIMEOUT_MS/backoff puts the next attempt 60s out, past
   * this ceiling. A retry is meant to surface as this poll's diagnosable
   * failure (or as FAILED_FINAL, which the call site now asserts against),
   * not to be waited out.
   */
  | "reportWriteback";

interface PollBudget {
  timeoutMs: number;
  intervalMs: number;
}

const POLL_BUDGETS: Record<E2eMode, Record<PollKind, PollBudget>> = {
  // Ceiling 180s (vitest testTimeout for mock).
  mock: {
    remoteNote: { timeoutMs: 45_000, intervalMs: 2_000 },
    remoteState: { timeoutMs: 30_000, intervalMs: 2_000 },
    reportWriteback: { timeoutMs: 51_000, intervalMs: 2_000 },
  },
};

/**
 * Every PollKind, derived from the budget table itself rather than restated as
 * a literal. The ceiling guard in tests/e2e-poll-budget.test.ts iterates this,
 * so a kind added to the table cannot silently skip that check — which a
 * hardcoded list would have allowed.
 */
export const POLL_KINDS = Object.keys(POLL_BUDGETS.mock) as PollKind[];

/**
 * The poll budget for `kind` under the current mode. Use this instead of a
 * literal `{ timeoutMs, intervalMs }` at the call site.
 */
export function pollBudget(mode: E2eMode, kind: PollKind): PollBudget {
  return POLL_BUDGETS[mode][kind];
}

/**
 * Dwell for negative assertions (assertAfterSettle): how long to give an
 * unwanted effect a chance to happen wrongly before declaring it absent.
 *
 * Deliberately NOT `remoteNote`'s budget, even though it covers the same
 * Sidekiq delivery hop. A poll costs nothing on a green run (it returns on
 * the first passing observation); a dwell is spent in full on *every* run.
 * So a dwell is sized to typical delivery plus margin, not to a p100 ceiling.
 *
 * 15s is also strictly stronger than what it replaces: the closed-MR "no new
 * task" assertion previously used assertEventually on a condition that is
 * true at t=0, so it returned on observation 1 and its nominal 12s window was
 * really 0s — it asserted nothing at all.
 */
export const WEBHOOK_SETTLE_MS = 15_000;
