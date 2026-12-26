import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { AgentName } from "../packages/shared/src/index.ts";
import * as credentialStorage from "../apps/server/src/credential-storage.ts";
import {
  credentialTokenSourceDirs,
  newSecretsSince,
  patternRedactionEnabled,
  readCredentialSecrets,
} from "../apps/server/src/credential-redaction.ts";

describe("credentialTokenSourceDirs", () => {
  it("feeds opaque addon values into the task log redactor", async ({ onTestFinished }) => {
    const dir = await mkdtemp(path.join(tmpdir(), "ink-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, "auth.json"), '{"ticket":"synthetic-vendor-value"}');
    const sources = credentialTokenSourceDirs("addon-ink", { serverDir: dir });
    expect(await readCredentialSecrets(sources, vi.fn())).toEqual(["synthetic-vendor-value"]);
  });

  it("uses the task's own injected directory under enforce", () => {
    expect(
      credentialTokenSourceDirs("claude", {
        serverDir: "/srv/credentials/cred-1",
      }),
    ).toEqual([{ dir: "/srv/credentials/cred-1", agent: "claude" }]);
  });

  /**
   * A resolved injection is the authority on which directory the container
   * got, including when the answer is "none". Copilot is the live case: it is
   * a credential METHOD, not an agent, so the run still arrives here as
   * codex/claude/opencode, and `resolveCredentialInjection` returns an
   * injection with no serverDir because the token reaches the container as
   * provider-proxy env with no directory mounted. Falling back to the global
   * directory would harvest credentials this run never touched AND make every
   * copilot run pay for a full post-run log rewrite.
   */
  it("reads nothing when a resolved injection mounts no credential directory", () => {
    expect(
      credentialTokenSourceDirs("codex", { serverDir: undefined }),
    ).toEqual([]);
  });

  /**
   * `AgentName` and `AuthConfigurableAgent` happen to coincide today, so this
   * guard is unreachable through the type. Cast rather than widen the
   * signature: the day the two unions diverge, this case is already written.
   */
  it("returns nothing for an agent with no credential directory", () => {
    expect(
      credentialTokenSourceDirs(
        "copilot" as AgentName,
        { serverDir: "/srv/x" },
      ),
    ).toEqual([]);
  });
});

describe("readCredentialSecrets", () => {
  it("collects token values across sources", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "cred-redaction-"));
    const codexDir = path.join(root, "codex");
    await mkdir(codexDir, { recursive: true });
    await writeFile(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-live-key-value-000000", tokens: { access_token: "access-token-value-1" } }),
    );

    const warnings: string[] = [];
    const secrets = await readCredentialSecrets([{ dir: codexDir, agent: "codex" }], (message) =>
      warnings.push(message));

    expect(secrets.sort()).toEqual(["access-token-value-1", "sk-live-key-value-000000"]);
    expect(warnings).toEqual([]);
  });

  it("treats an unreadable or malformed credential file as no tokens", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "cred-redaction-"));
    const broken = path.join(root, "broken");
    await mkdir(broken, { recursive: true });
    await writeFile(path.join(broken, "auth.json"), "{ not json");

    const warnings: string[] = [];
    const secrets = await readCredentialSecrets(
      [{ dir: broken, agent: "codex" }, { dir: path.join(root, "absent"), agent: "codex" }],
      (message) => warnings.push(message),
    );

    // readCredentialTokenFields absorbs its own IO and parse errors, so these
    // are simply empty rather than failures — no warning to report.
    expect(secrets).toEqual([]);
    expect(warnings).toEqual([]);
  });

  /**
   * One warning for the whole call, however many sources threw. The caller
   * writes it straight into the task log, and a per-source line would bury the
   * run's real output on a deployment where the directory is not mounted.
   *
   * Reaching the warning path needs a stub because today's reader never throws
   * — see the note on `readCredentialSecrets` for why the path exists anyway.
   */
  it("aggregates every thrown failure into a single warning", async () => {
    const failing = vi
      .spyOn(credentialStorage, "readCredentialTokenFields")
      .mockRejectedValue(new Error("EACCES"));
    const sources = ["a", "b", "c"].map((name) => ({ dir: `/srv/${name}`, agent: "codex" as const }));

    const warnings: string[] = [];
    const secrets = await readCredentialSecrets(sources, (message) => warnings.push(message));

    expect(secrets).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("3/3");
    // The message names directories, never a value.
    expect(warnings[0]).toContain("/srv/a");
    failing.mockRestore();
  });

  it("does nothing and never warns without sources", async () => {
    const warnings: string[] = [];
    expect(await readCredentialSecrets([], (message) => warnings.push(message))).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("newSecretsSince", () => {
  it("returns only values that appeared after the run started", () => {
    expect(newSecretsSince(["a", "b"], ["a", "c"])).toEqual(["c"]);
  });

  it("deduplicates while preserving order", () => {
    expect(newSecretsSince([], ["x", "y", "x"])).toEqual(["x", "y"]);
  });

  it("is empty when nothing was refreshed", () => {
    expect(newSecretsSince(["a"], ["a"])).toEqual([]);
    expect(newSecretsSince([], [])).toEqual([]);
  });
});

describe("switch defaults", () => {
  it("defaults the pattern fallback on", () => {
    expect(patternRedactionEnabled({})).toBe(true);
  });

  it("honours an explicit value either way", () => {
    expect(patternRedactionEnabled({ secretPatternRedactionEnabled: false })).toBe(false);
    expect(patternRedactionEnabled({ secretPatternRedactionEnabled: true })).toBe(true);
  });
});
