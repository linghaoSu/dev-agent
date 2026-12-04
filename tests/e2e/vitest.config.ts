// Standalone vitest config for the e2e suite (issue #65).
//
// Deliberately NOT merged into the root vitest config: the root `pnpm test`
// (bare `vitest run`) must keep excluding these long-running, environment-
// dependent scenarios by default. Vitest's default `include` is
// `**/*.{test,spec}.?(c|m)[jt]s?(x)` — files here are named `*.e2e.ts`, which
// does not match that pattern, so the root suite already skips them even
// without this file. This config exists so the e2e suite can be invoked
// explicitly via `pnpm exec vitest run --config tests/e2e/vitest.config.ts`
// (see scripts/e2e-run.sh) with its own timeouts and single-worker pool.
//
// Single worker is required because e2e scenarios drive a shared GitLab
// sandbox project and a shared e2e server stack;
// running scenario files concurrently would race on the same MRs/issues/
// webhook state.
import { defineConfig } from "vitest/config";

// The suite only runs in mock mode, against a local fake-codex executable
// (seconds per task); the real-agent mode was removed.
// 180s (not 120s) so that per-case waitForTask budgets can stay
// strictly *below* the vitest timeout: the slowest mock case
// (ISSUE_PLAN_APPROVED_IMPLEMENTATION -> git push -> Draft MR) needs its own
// 150s wait plus a trailing assertEventually window, and a wait budget equal
// to the test timeout gets killed by vitest with a bare "120s timeout" and no
// useful diagnostic instead of waitForTask's own error + recent logs.
const testTimeoutMs = 180_000;

export default defineConfig({
  test: {
    include: ["tests/e2e/**/*.e2e.ts"],
    testTimeout: testTimeoutMs,
    hookTimeout: testTimeoutMs,
    teardownTimeout: testTimeoutMs,
    fileParallelism: false,
    poolOptions: {
      threads: {
        singleThread: true,
      },
      forks: {
        singleFork: true,
      },
    },
  },
});
