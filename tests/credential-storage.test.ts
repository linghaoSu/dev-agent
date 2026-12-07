import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { InvalidCredentialStorageDirError } from "../apps/server/src/credential-dirs.ts";
import {
  AgentAuthError,
  credentialFilesFor,
  credentialFingerprintForDir,
  credentialFingerprintForFiles,
  readCredentialTokenFields,
  removeCredentialDir,
  writeCredentialMaterial,
} from "../apps/server/src/credential-storage.ts";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "credential-storage-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function dir(name = "cred"): string {
  return path.join(workDir, name);
}

async function mode(file: string): Promise<number> {
  return (await stat(file)).mode & 0o777;
}

describe("writeCredentialMaterial", () => {
  it("writes each agent's material to its own layout with owner-only files", async () => {
    const codex = dir("codex");
    await writeCredentialMaterial(codex, "codex", "apiKey", "sk-test-123");
    expect(JSON.parse(await readFile(path.join(codex, "auth.json"), "utf8"))).toEqual({ OPENAI_API_KEY: "sk-test-123" });
    expect(await mode(path.join(codex, "auth.json"))).toBe(0o600);

    const codexJson = dir("codex-json");
    await writeCredentialMaterial(codexJson, "codex", "json", '{"tokens":{"access_token":"fake-a"}}');
    expect(JSON.parse(await readFile(path.join(codexJson, "auth.json"), "utf8"))).toEqual({ tokens: { access_token: "fake-a" } });

    const opencode = dir("opencode");
    await writeCredentialMaterial(opencode, "opencode", "json", '{"anthropic":{"type":"api","key":"fake-k"}}');
    const opencodeFile = path.join(opencode, "data", "auth.json");
    expect(JSON.parse(await readFile(opencodeFile, "utf8"))).toEqual({ anthropic: { type: "api", key: "fake-k" } });
    expect(await mode(opencodeFile)).toBe(0o600);
    expect(await mode(path.dirname(opencodeFile))).toBe(0o700);

    const claude = dir("claude");
    await writeCredentialMaterial(claude, "claude", "json", '{"claudeAiOauth":{"accessToken":"fake-access-token-000000000000000"}}');
    expect(await mode(path.join(claude, ".credentials.json"))).toBe(0o600);

    const cursor = dir("cursor");
    await writeCredentialMaterial(cursor, "cursor", "apiKey", "cursor-key");
    expect(await readFile(path.join(cursor, "api-key"), "utf8")).toBe("cursor-key\n");
    expect(await mode(path.join(cursor, "api-key"))).toBe(0o600);
  });

  it("creates a missing credential directory with 0700 and leaves an existing mode alone", async () => {
    const nested = path.join(workDir, "a", "b");
    await writeCredentialMaterial(nested, "codex", "apiKey", "sk-1");
    expect(await mode(nested)).toBe(0o700);

    const loose = dir("loose");
    await mkdir(loose, { recursive: true, mode: 0o755 });
    await writeCredentialMaterial(loose, "codex", "apiKey", "sk-2");
    expect(await mode(loose)).toBe(0o755);
  });

  it("does not take the caller's write lock, so concurrent writes settle", async () => {
    const target = dir("concurrent");
    await Promise.all([
      writeCredentialMaterial(target, "codex", "apiKey", "sk-a"),
      writeCredentialMaterial(target, "codex", "apiKey", "sk-b"),
    ]);
    const written = JSON.parse(await readFile(path.join(target, "auth.json"), "utf8")) as { OPENAI_API_KEY: string };
    expect(["sk-a", "sk-b"]).toContain(written.OPENAI_API_KEY);
  });

  it("keeps the two claude methods mutually exclusive", async () => {
    const target = dir("claude-switch");
    await writeCredentialMaterial(target, "claude", "json", '{"claudeAiOauth":{"accessToken":"fake-access-token-000000000000000"}}');
    await writeFile(path.join(target, "settings.json"), JSON.stringify({ model: "opus", env: { FOO: "bar" } }));
    await writeCredentialMaterial(target, "claude", "apiKey", "sk-ant-1");
    await expect(stat(path.join(target, ".credentials.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(path.join(target, "settings.json"), "utf8")))
      .toEqual({ model: "opus", env: { FOO: "bar", ANTHROPIC_API_KEY: "sk-ant-1" } });
  });

  it("replaces Cursor browser login state with an API key", async () => {
    const target = dir("cursor-switch");
    await mkdir(path.join(target, "cursor"), { recursive: true });
    await writeFile(path.join(target, "cursor", "auth.json"), JSON.stringify({ accessToken: "old-token" }));
    await writeCredentialMaterial(target, "cursor", "apiKey", "new-key");
    await expect(stat(path.join(target, "cursor", "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(target, "api-key"), "utf8")).toBe("new-key\n");
  });

  it("strips only the API key when switching back to oauth", async () => {
    const target = dir("claude-back");
    await mkdir(target, { recursive: true });
    await writeFile(
      path.join(target, "settings.json"),
      JSON.stringify({ permissions: { allow: ["Bash"] }, apiKeyHelper: "echo x", env: { ANTHROPIC_API_KEY: "sk-old", HTTPS_PROXY: "http://p" } }),
    );
    await writeCredentialMaterial(target, "claude", "json", '{"claudeAiOauth":{"accessToken":"fake-access-token-000000000000000"}}');
    expect(JSON.parse(await readFile(path.join(target, "settings.json"), "utf8"))).toEqual({
      permissions: { allow: ["Bash"] },
      env: { HTTPS_PROXY: "http://p" },
    });
    await expect(stat(path.join(target, ".credentials.json"))).resolves.toBeTruthy();
  });

  it("rejects malformed input and never overwrites a corrupt settings.json", async () => {
    await expect(writeCredentialMaterial(dir("o"), "opencode", "apiKey", "sk-1"))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(writeCredentialMaterial(dir("c1"), "codex", "json", "not json"))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(writeCredentialMaterial(dir("c2"), "codex", "json", "[]"))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(writeCredentialMaterial(dir("c3"), "codex", "apiKey", "sk with space"))
      .rejects.toBeInstanceOf(AgentAuthError);

    const corrupt = dir("corrupt");
    await mkdir(corrupt, { recursive: true });
    await writeFile(path.join(corrupt, "settings.json"), "{ broken");
    await expect(writeCredentialMaterial(corrupt, "claude", "apiKey", "sk-ant-2"))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(writeCredentialMaterial(corrupt, "claude", "json", '{"claudeAiOauth":{"accessToken":"fake-access-token-000000000000000"}}'))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(stat(path.join(corrupt, ".credentials.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(corrupt, "settings.json"), "utf8")).toBe("{ broken");
  });
});

describe("credentialFingerprintForDir", () => {
  // Fingerprints are persisted (verification results, migrations) and compared
  // later, so splitting out credentialFingerprintForFiles must not change a
  // single byte. Expected values were computed once with the pre-split
  // algorithm: per file `name \0 content \0`, or `name \0 name \0absent \0`
  // when the file cannot be read.
  it("keeps the pre-split fingerprint byte for byte, including missing files", async () => {
    const codex = dir("fp-pinned-codex");
    await mkdir(codex, { recursive: true });
    await writeFile(path.join(codex, "auth.json"), '{"OPENAI_API_KEY":"sk-pinned"}');
    const pinnedCodex = "cd6f8545a5cace03ca16ea35e360e5cb208b09d8a7ff0d9f71e4f9c4cf629ac9";
    expect(await credentialFingerprintForDir(codex, "codex")).toBe(pinnedCodex);
    expect(credentialFingerprintForFiles("codex", new Map([["auth.json", Buffer.from('{"OPENAI_API_KEY":"sk-pinned"}')]]))).toBe(pinnedCodex);

    const partial = dir("fp-pinned-claude");
    await mkdir(partial, { recursive: true });
    await writeFile(path.join(partial, ".credentials.json"), '{"a":1}');
    const pinnedPartial = "d9b083e3d82d2e47c412f4fdcee16aa707aecd30d03883563fa0092049b948c5";
    expect(await credentialFingerprintForDir(partial, "claude")).toBe(pinnedPartial);
    expect(credentialFingerprintForFiles("claude", new Map([[".credentials.json", Buffer.from('{"a":1}')]]))).toBe(pinnedPartial);

    const pinnedNone = "a5cb3ccdfc4ff126df23c8f13b0e656982c1b595981fadc544107d5baa5444e9";
    expect(await credentialFingerprintForDir(dir("fp-pinned-missing"), "claude")).toBe(pinnedNone);
    expect(credentialFingerprintForFiles("claude", new Map())).toBe(pinnedNone);
  });

  it("gives the same fingerprint from files on disk and from the same files in memory", async () => {
    for (const agent of ["codex", "claude", "opencode", "cursor"] as const) {
      const names = credentialFilesFor(agent);
      // Every subset of the agent's files present: all, none, and each one missing.
      const subsets = [names, [], ...names.map((missing) => names.filter((name) => name !== missing))];
      for (const [index, present] of subsets.entries()) {
        const target = dir(`fp-files-${agent}-${index}`);
        await mkdir(target, { recursive: true });
        const files = new Map<string, Buffer>();
        for (const name of present) {
          const content = Buffer.from(`${agent}:${name}:content`);
          // opencode and cursor keep files in subdirectories (data/, cursor/).
          await mkdir(path.dirname(path.join(target, name)), { recursive: true });
          await writeFile(path.join(target, name), content);
          files.set(name, content);
        }
        expect(credentialFingerprintForFiles(agent, files)).toBe(await credentialFingerprintForDir(target, agent));
      }
    }
  });

  it("depends on content only, not on where the directory sits", async () => {
    const a = dir("fp-a");
    const b = dir("fp-b");
    await writeCredentialMaterial(a, "codex", "apiKey", "sk-same");
    await writeCredentialMaterial(b, "codex", "apiKey", "sk-same");
    expect(await credentialFingerprintForDir(a, "codex")).toBe(await credentialFingerprintForDir(b, "codex"));
  });

  it("changes when a file changes, disappears, or swaps content with its sibling", async () => {
    const target = dir("fp-sense");
    await writeCredentialMaterial(target, "claude", "apiKey", "sk-ant-1");
    await writeFile(path.join(target, ".credentials.json"), '{"a":1}');
    const base = await credentialFingerprintForDir(target, "claude");

    await writeFile(path.join(target, ".credentials.json"), '{"a":2}');
    const changed = await credentialFingerprintForDir(target, "claude");
    expect(changed).not.toBe(base);

    const credentials = await readFile(path.join(target, ".credentials.json"), "utf8");
    const settings = await readFile(path.join(target, "settings.json"), "utf8");
    await writeFile(path.join(target, ".credentials.json"), settings);
    await writeFile(path.join(target, "settings.json"), credentials);
    expect(await credentialFingerprintForDir(target, "claude")).not.toBe(changed);

    await rm(path.join(target, ".credentials.json"));
    expect(await credentialFingerprintForDir(target, "claude")).not.toBe(changed);
  });

  it("hashes an empty directory as all-absent without throwing", async () => {
    const empty = dir("fp-empty");
    await mkdir(empty, { recursive: true });
    await expect(credentialFingerprintForDir(empty, "codex"))
      .resolves.toBe(await credentialFingerprintForDir(dir("never-created"), "codex"));
  });
});

describe("readCredentialTokenFields", () => {
  it("reads every codex token shape", async () => {
    const apiKey = dir("tok-codex-api");
    await writeCredentialMaterial(apiKey, "codex", "apiKey", "fake-openai-key");
    await expect(readCredentialTokenFields(apiKey, "codex")).resolves.toEqual(["fake-openai-key"]);

    const oauth = dir("tok-codex-oauth");
    await writeCredentialMaterial(oauth, "codex", "json", JSON.stringify({
      tokens: { access_token: "fake-a", refresh_token: "fake-r", id_token: "fake-i" },
      last_refresh: "2026-01-01",
    }));
    expect(new Set(await readCredentialTokenFields(oauth, "codex"))).toEqual(new Set(["fake-a", "fake-r", "fake-i"]));
  });

  it("reads every opencode provider entry and drops duplicates and empty values", async () => {
    const target = dir("tok-opencode");
    await writeCredentialMaterial(target, "opencode", "json", JSON.stringify({
      anthropic: { type: "api", key: "fake-shared" },
      zhipu: { type: "api", key: "fake-shared" },
      openai: { type: "oauth", access: "fake-access", refresh: "" },
    }));
    expect(new Set(await readCredentialTokenFields(target, "opencode"))).toEqual(new Set(["fake-shared", "fake-access"]));
  });

  it("reads Cursor API-key and browser-login secrets", async () => {
    const target = dir("tok-cursor");
    await writeCredentialMaterial(target, "cursor", "apiKey", "cursor-key");
    await mkdir(path.join(target, "cursor"), { recursive: true });
    await writeFile(path.join(target, "cursor", "auth.json"), JSON.stringify({
      accessToken: "cursor-access",
      refreshToken: "cursor-refresh",
    }));
    expect(new Set(await readCredentialTokenFields(target, "cursor")))
      .toEqual(new Set(["cursor-key", "cursor-access", "cursor-refresh"]));
  });

  it("reads claude tokens from both files without collecting non-secret fields", async () => {
    const target = dir("tok-claude");
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, ".credentials.json"), JSON.stringify({
      claudeAiOauth: {
        accessToken: "fake-access-token-0000000000000000",
        refreshToken: "fake-refresh-token-000000000000000",
        expiresAt: "2026-01-01T00:00:00.000Z",
        subscriptionType: "max",
        scopes: ["user:inference", "user:profile"],
      },
    }));
    await writeFile(path.join(target, "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "fake-ant-key" } }));
    const tokens = await readCredentialTokenFields(target, "claude");
    expect(new Set(tokens)).toEqual(new Set([
      "fake-access-token-0000000000000000",
      "fake-refresh-token-000000000000000",
      "fake-ant-key",
    ]));
    expect(tokens).not.toContain("2026-01-01T00:00:00.000Z");
    expect(tokens).not.toContain("max");
    expect(tokens).not.toContain("user:inference");
  });

  it("returns what it can without throwing on missing, empty or corrupt files", async () => {
    await expect(readCredentialTokenFields(dir("absent"), "claude")).resolves.toEqual([]);

    const broken = dir("tok-broken");
    await mkdir(broken, { recursive: true });
    await writeFile(path.join(broken, ".credentials.json"), "{ not json");
    await writeFile(path.join(broken, "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "fake-ant" } }));
    await expect(readCredentialTokenFields(broken, "claude")).resolves.toEqual(["fake-ant"]);

    const arrayFile = dir("tok-array");
    await mkdir(path.join(arrayFile, "data"), { recursive: true });
    await writeFile(path.join(arrayFile, "data", "auth.json"), "[]");
    await expect(readCredentialTokenFields(arrayFile, "opencode")).resolves.toEqual([]);

    const wrongType = dir("tok-type");
    await mkdir(wrongType, { recursive: true });
    await writeFile(path.join(wrongType, "auth.json"), JSON.stringify({ OPENAI_API_KEY: 42, tokens: "nope" }));
    await expect(readCredentialTokenFields(wrongType, "codex")).resolves.toEqual([]);
  });
});

describe("removeCredentialDir", () => {
  it("deletes the credential directory and is idempotent", async () => {
    const config = { credentialsRoot: workDir };
    const target = dir("victim");
    await writeCredentialMaterial(target, "codex", "apiKey", "sk-1");
    await removeCredentialDir(config, "victim");
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(removeCredentialDir(config, "victim")).resolves.toBeUndefined();
  });

  it("refuses names that could escape the credentials root", async () => {
    const config = { credentialsRoot: path.join(workDir, "root") };
    const sibling = path.join(workDir, "sibling");
    await mkdir(sibling, { recursive: true });
    for (const name of ["..", "a/b", "", "../../etc", "."]) {
      await expect(removeCredentialDir(config, name)).rejects.toBeInstanceOf(InvalidCredentialStorageDirError);
    }
    await expect(stat(sibling)).resolves.toBeTruthy();
  });

  it("refuses to delete a legacy global credential dir named through the server namespace", async () => {
    // 部署常态：server 侧与 host 侧不同名。断言必须打在 server 侧，否则 rm 真正
    // 作用到的路径根本没被比较。
    const config = {
      credentialsRoot: workDir,
      codexHome: dir("codex-home"),
      codexHomeHost: "/opt/fe-agent/secrets/codex-home",
      claudeConfigDir: dir("claude"),
      claudeConfigHost: "/opt/fe-agent/secrets/claude",
      opencodeConfigDir: dir("opencode"),
      opencodeConfigHost: "/opt/fe-agent/secrets/opencode",
      cursorConfigDir: dir("cursor"),
      cursorConfigHost: "/opt/fe-agent/secrets/cursor",
    };
    for (const name of ["codex-home", "claude", "opencode", "cursor"]) {
      const target = dir(name);
      await writeCredentialMaterial(target, "codex", "apiKey", "sk-1");
      await expect(removeCredentialDir(config, name)).rejects.toBeInstanceOf(AgentAuthError);
      await expect(stat(target)).resolves.toBeTruthy();
    }
  });

  it("refuses when a legacy global dir lives inside the target directory", async () => {
    const config = {
      credentialsRoot: workDir,
      codexHome: path.join(dir("victim"), "nested", "codex-home"),
    };
    const target = dir("victim");
    await writeCredentialMaterial(target, "codex", "apiKey", "sk-1");
    await expect(removeCredentialDir(config, "victim")).rejects.toBeInstanceOf(AgentAuthError);
    await expect(stat(target)).resolves.toBeTruthy();
  });

  it("still deletes an ordinary credential dir when legacy dirs are configured", async () => {
    const config = {
      credentialsRoot: workDir,
      codexHome: "/run/secrets/codex-home",
      claudeConfigDir: "/run/secrets/claude",
      credentialsRootHost: "/opt/fe-agent/secrets/credentials",
    };
    const target = dir("cred-1");
    await writeCredentialMaterial(target, "codex", "apiKey", "sk-1");
    await removeCredentialDir(config, "cred-1");
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
