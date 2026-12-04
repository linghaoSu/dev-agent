import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runProcess } from "../apps/server/src/container-exec/child-process.ts";
import { installCommand, installFailureReason } from "../apps/server/src/modules/review-view/hover-cache.ts";

/**
 * Synthetic pnpm diagnostics for an incompatible Node engine.
 */
const PNPM_UNSUPPORTED_ENGINE = `Lockfile is up to date, resolution step is skipped
Progress: resolved 1, reused 0, downloaded 0, added 0
 ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment (bad pnpm and/or Node.js version)

Your Node version is incompatible with "@example/canvas@1.0.0".

Expected version: >=24.0.0
Got: v22.0.0

This is happening because the package's manifest has an engines.node field specified.
To fix this issue, install the required Node version.
`;

describe("hover dependency install command (§18.8.8)", () => {
  it("pnpm: scripts, pnpmfile and the engines / packageManager checks off, on both attempts", () => {
    const command = installCommand("pnpm", "/pnpm-store");
    const [frozen, retry] = command.split(" || ");
    for (const attempt of [frozen!, retry!]) {
      expect(attempt).toContain("--ignore-scripts");
      expect(attempt).toContain("--ignore-pnpmfile");
      expect(attempt).toContain("--config.engine-strict=false");
      expect(attempt).toContain("--config.package-manager-strict=false");
      expect(attempt).toContain("--config.package-manager-strict-version=false");
      expect(attempt).toContain("--store-dir '/pnpm-store'");
    }
    expect(frozen).toMatch(/--frozen-lockfile$/);
    expect(retry).toMatch(/--no-frozen-lockfile$/);
  });

  it("npm: engine-strict off on both attempts", () => {
    const [ci, install] = installCommand("npm").split(" || ");
    expect(ci).toMatch(/^npm ci .*--ignore-scripts.*--engine-strict=false/);
    expect(install).toMatch(/^npm install .*--ignore-scripts.*--engine-strict=false/);
  });

  describe("yarn, run through sh with a fake corepack", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), "hover-yarn-"));
      await writeFile(path.join(dir, "corepack"), "#!/bin/sh\necho \"$@\"\n");
      await chmod(path.join(dir, "corepack"), 0o755);
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });
    const run = async () => {
      const result = await runProcess("sh", ["-c", `PATH=${dir}:$PATH; ${installCommand("yarn")}`], 10_000, undefined, dir);
      expect(result.exitCode).toBe(0);
      return result.stdout.trim();
    };

    it("Yarn 1 ignores engines", async () => {
      await writeFile(path.join(dir, "yarn.lock"), "# yarn lockfile v1\n\n\"left-pad@^1.3.0\":\n  version \"1.3.0\"\n");
      expect(await run()).toBe("yarn install --frozen-lockfile --ignore-scripts --non-interactive --ignore-engines");
    });

    it("Yarn 2+ (no engines check) does not get the flag it rejects", async () => {
      await writeFile(path.join(dir, "yarn.lock"), "__metadata:\n  version: 8\n  cacheKey: 10c0\n");
      expect(await run()).toBe("yarn install --frozen-lockfile --ignore-scripts --non-interactive");
    });
  });
});

describe("installFailureReason", () => {
  it("names the pnpm error and the package, not the closing advice", () => {
    // `sh -c 'frozen || retry'`: both attempts' output, in order.
    const reason = installFailureReason({ stdout: PNPM_UNSUPPORTED_ENGINE + PNPM_UNSUPPORTED_ENGINE, stderr: "" });
    expect(reason).toBe(
      'ERR_PNPM_UNSUPPORTED_ENGINE Unsupported environment (bad pnpm and/or Node.js version)：Your Node version is incompatible with "@example/canvas@1.0.0".',
    );
  });

  it("skips the frozen-lockfile error the retry exists for, and reports the retry's", () => {
    const stdout = [
      " ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\" because pnpm-lock.yaml is not up to date with package.json",
      "Note that in CI environments this setting is true by default.",
      " ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/@acme%2Fkit: Not Found - 404",
      "This error happened while installing a direct dependency of /tmp/x",
    ].join("\n");
    expect(installFailureReason({ stdout, stderr: "" })).toBe("ERR_PNPM_FETCH_404 GET https://registry.npmjs.org/@acme%2Fkit: Not Found - 404");
  });

  it("falls back to the first attempt's lockfile error when that is all there is", () => {
    const stdout = " ERR_PNPM_LOCKFILE_CONFIG_MISMATCH  Cannot proceed with the frozen installation. The current \"overrides\" configuration doesn't match the value found in the lockfile\n";
    expect(installFailureReason({ stdout, stderr: "" })).toMatch(/^ERR_PNPM_LOCKFILE_CONFIG_MISMATCH /);
  });

  it("npm and yarn error lines, from stderr", () => {
    expect(installFailureReason({ stdout: "", stderr: "npm error code E404\nnpm error 404 Not Found - GET https://registry/x\n" })).toBe("npm error code E404");
    expect(installFailureReason({ stdout: "yarn install v1.22.22\n[1/4] Resolving packages...\n", stderr: "error Couldn't find package \"x@1\" on the \"npm\" registry.\ninfo Visit https://yarnpkg.com/en/docs/cli/install for documentation about this command.\n" })).toBe(
      'error Couldn\'t find package "x@1" on the "npm" registry.',
    );
  });

  it("without an error line, the last line as before", () => {
    expect(installFailureReason({ stdout: "", stderr: "sh: corepack: not found\n" })).toBe("sh: corepack: not found");
    expect(installFailureReason({ stdout: "", stderr: "" })).toBe("退出码非 0");
  });
});
