import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Vitest's own default (`vitest/dist/config.js:129`). Pinned here, not raised.
 *
 * It is tempting to raise this alongside testTimeout. Do not. At 300ms the
 * per-test duration of anything slower is already printed by name on every
 * run, and that printout — not the timeout — is what catches accidental I/O.
 * The commit that stubbed out plan annotation (`test(worker): 计划标注用 stub`)
 * found a unit test spawning the real 117MB `plannotator` binary at
 * 2424ms; it passed the then-5000ms ceiling, so only the cost line exposed it.
 * With the floor now at 15s that signal matters more, not less: raising this
 * to e.g. 1000 would silence ~20 currently visible tests. Pinned explicitly so
 * it is not raised by accident.
 */
const SLOW_TEST_THRESHOLD_MS = 300;

export default defineConfig({
  /**
   * Vitest's 5s default is a local-laptop number. This suite drives real
   * `git`, Prisma and Docker-shaped fixtures, and the shared CI runner is
   * measured at 3-5x slower than a dev machine: cases that take 1-3s locally
   * have been observed at 5-11s there.
   *
   * Three pipelines failed in a row on three different files for exactly that
   * reason, each time on a case that passes locally. Raising the floor once is
   * the fix; bumping whichever file failed most recently just moves the
   * failure. Suites that need even longer (the git and migration ones) still
   * set their own budget explicitly.
   */
  test: {
    globalSetup: process.env.CONSOLE_VISUAL_ARTIFACTS ? ["./tests/helpers/console-visual-comparison.ts"] : [],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    slowTestThreshold: SLOW_TEST_THRESHOLD_MS,
  },
  resolve: {
    alias: {
      // The shadcn/AI Elements components are vendored with shadcn's default
      // `@/` alias. apps/web/vite.config.ts maps it for the app build; tests
      // that render those components need the same mapping.
      "@": fileURLToPath(new URL("./apps/web/src", import.meta.url)),
    },
  },
});
