// Inventory of env-keyed skip gates in the e2e suite, plus the runtime
// announcement that makes an inactive regression guard LOUD.
//
// WHY THIS FILE EXISTS
// --------------------
// `it.skipIf(!env.someKey)(...)` reports as a green "skipped" in vitest. A
// regression guard that never runs therefore reads as coverage while being
// none. Regression #9's commit-identity guard sat in that state from the day
// it was written: nothing in .gitlab-ci.yml, scripts/ or deploy/*.env*
// supplied CI_AGENT_GIT_USER_NAME to the vitest process, so it skipped on
// every CI run and nobody looked.
//
// The root cause is worth stating precisely, because it is easy to repeat:
// deploy/docker-compose.e2e.yml sets `CI_AGENT_GIT_USER_NAME:
// ${CI_AGENT_GIT_USER_NAME:-demo-e2e-bot}`, which supplies the SERVER
// CONTAINER. The host-side vitest process that runs these scenarios is a
// different process tree entirely and never sees it. "The compose file
// defaults it" is NOT provisioning for a test-side gate.
//
// Two mechanisms consume this table:
//   1. tests/e2e-select.test.ts (the FAST unit suite) statically reconciles
//      this table against the actual gates in the scenario sources and the
//      actual keys in the files scripts/e2e-run.sh sources. That suite runs
//      on every pipeline; the e2e suite frequently does not.
//   2. announceInactiveGates() below runs inside the e2e process and reports
//      what is inactive in THAT run, which is the only way to catch a key
//      that silently stops being supplied.

export type GateStatus = "provisioned" | "unprovisionable";

export interface EnvGate {
  /** Field on E2eEnv the gate reads, e.g. "guestToken". */
  readonly field: string;
  /** Environment variable support/env.ts reads that field from. */
  readonly envVar: string;
  /** Scenario file the gate lives in, relative to tests/e2e/. */
  readonly file: string;
  /** Human label for the guard, used in the runtime banner. */
  readonly guard: string;
  readonly status: GateStatus;
  /**
   * Why the gate has the status it does. For "unprovisionable" this is the
   * load-bearing justification and must explain what would be required to
   * make the case runnable; the static guard enforces a minimum length so an
   * entry cannot be rubber-stamped.
   */
  readonly why: string;
}

export const ENV_GATES: readonly EnvGate[] = [
  {
    field: "webhookSecret",
    envVar: "GITLAB_WEBHOOK_SECRET",
    file: "negative.e2e.ts",
    guard: "invalid webhook secret is rejected with 401",
    status: "provisioned",
    why:
      "Supplied by deploy/e2e.env.example and both .e2e-ci.env heredocs in .gitlab-ci.yml, " +
      "so the case runs in both the mock and real jobs.",
  },
  {
    field: "agentGitUserName",
    envVar: "CI_AGENT_GIT_USER_NAME",
    file: "regression.e2e.ts",
    guard: "(#9) agent commit attribution",
    status: "provisioned",
    why:
      "Not a secret (a public commit-trailer identity), so it is pinned literally in " +
      "deploy/e2e.env.example and in every .gitlab-ci.yml heredoc, matching the " +
      "docker-compose.e2e.yml defaults byte for byte.",
  },
  {
    field: "agentGitUserEmail",
    envVar: "CI_AGENT_GIT_USER_EMAIL",
    file: "regression.e2e.ts",
    guard: "(#9) agent commit attribution",
    status: "provisioned",
    why:
      "Not a secret (a public commit-trailer identity), so it is pinned literally in " +
      "deploy/e2e.env.example and in every .gitlab-ci.yml heredoc, matching the " +
      "docker-compose.e2e.yml defaults byte for byte.",
  },
  {
    field: "guestToken",
    envVar: "E2E_GUEST_TOKEN",
    file: "negative.e2e.ts",
    guard: "non-Developer /fix is rejected",
    status: "unprovisionable",
    why:
      "Needs a THIRD real GitLab account holding access_level < 30 on the configured sandbox project. " +
      "No placeholder works: the case asserts projectAccessLevel(token) < 30 before using it, " +
      "and authorizeWriteSlashCommand only emits the rejection note below Developer. The driver " +
      "cannot stand in — it issues every /fix and /plan approve in this suite and is by " +
      "construction >= Developer (this is how real job 2683711 failed in ~12s). Creating that " +
      "account is a GitLab admin action, not a repo change. The rejection note comes from the " +
      "server's own authorization, not the agent, so the case runs in mock once the token exists.",
  },
] as const;

/**
 * The `env.mode` field. Gates keyed on it would be topology decisions rather
 * than coverage gaps and are not announced; since the real-agent mode was
 * removed there are none, and tests/e2e-select.test.ts asserts it stays so.
 */
export const MODE_GATED_FIELD = "mode";

let announced = false;

/** Test seam: lets a unit test drive announceInactiveGates() more than once. */
export function resetInactiveGateAnnouncement(): void {
  announced = false;
}

export interface InactiveGateReport {
  guard: string;
  file: string;
  envVar: string;
  why: string;
}

/**
 * Print a loud, named banner for every env-keyed guard that cannot run in THIS
 * process, and return what was reported.
 *
 * Truth comes from the live environment rather than from ENV_GATES.status, so
 * a key recorded as "provisioned" that stops being supplied is announced too —
 * the decay case a purely static check cannot see.
 */
export function announceInactiveGates(
  values: Readonly<Record<string, unknown>>,
  log: (message: string) => void = (message) => {
    // eslint-disable-next-line no-console
    console.warn(message);
  },
): InactiveGateReport[] {
  if (announced) return [];
  announced = true;

  const reports: InactiveGateReport[] = [];
  const seen = new Set<string>();
  for (const gate of ENV_GATES) {
    if (values[gate.field]) continue;
    // One banner per guard, not per key (#9 is keyed on two vars).
    if (seen.has(gate.guard)) continue;
    seen.add(gate.guard);
    reports.push({ guard: gate.guard, file: gate.file, envVar: gate.envVar, why: gate.why });
  }

  for (const report of reports) {
    log(
      `\n[e2e] INACTIVE REGRESSION GUARD: ${report.guard}\n` +
        `      file: tests/e2e/${report.file}\n` +
        `      needs: ${report.envVar} (not supplied to this process)\n` +
        `      why: ${report.why}\n` +
        "      This is a coverage GAP for this run, not a pass.\n",
    );
  }
  return reports;
}
