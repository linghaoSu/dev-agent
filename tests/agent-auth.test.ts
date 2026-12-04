import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AgentAuthError,
  getAgentAuthStatuses,
  updateAgentAuth,
} from "../apps/server/src/agent-auth.ts";
import type { AppConfig } from "../apps/server/src/config.ts";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "agent-auth-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function dirs(): Pick<AppConfig, "codexHome" | "claudeConfigDir" | "opencodeConfigDir" | "cursorConfigDir"> {
  return {
    codexHome: path.join(workDir, "codex-home"),
    claudeConfigDir: path.join(workDir, "claude"),
    opencodeConfigDir: path.join(workDir, "opencode"),
    cursorConfigDir: path.join(workDir, "cursor"),
  };
}

describe("agent auth credential store", () => {
  it("reports every agent unconfigured when no credential files exist", async () => {
    await expect(getAgentAuthStatuses(dirs())).resolves.toEqual([
      { agent: "codex", configured: false },
      { agent: "claude", configured: false },
      { agent: "opencode", configured: false },
      { agent: "cursor", configured: false },
    ]);
  });

  it("writes a codex API key as auth.json with owner-only permissions", async () => {
    const config = dirs();
    const status = await updateAgentAuth(config, { agent: "codex", method: "apiKey", value: "sk-test-123" });
    expect(status).toMatchObject({ agent: "codex", configured: true, method: "apiKey" });

    const file = path.join(config.codexHome!, "auth.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ OPENAI_API_KEY: "sk-test-123" });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("accepts a pasted codex auth.json and classifies ChatGPT tokens as oauth", async () => {
    const config = dirs();
    const blob = JSON.stringify({ tokens: { id_token: "x", access_token: "y" }, last_refresh: "2026-01-01" });
    const status = await updateAgentAuth(config, { agent: "codex", method: "json", value: blob });
    expect(status).toMatchObject({ agent: "codex", configured: true, method: "oauth" });
  });

  it("merges a claude API key into an existing settings.json without dropping other keys", async () => {
    const config = dirs();
    const file = path.join(config.claudeConfigDir!, "settings.json");
    await updateAgentAuth(config, { agent: "claude", method: "json", value: "{\"claudeAiOauth\":{}}" });
    // Pre-existing deployment-authored settings must survive the key write.
    await writeFile(file, JSON.stringify({ model: "opus", env: { FOO: "bar" } }), "utf8");

    const status = await updateAgentAuth(config, { agent: "claude", method: "apiKey", value: "sk-ant-1" });
    expect(status).toMatchObject({ agent: "claude", configured: true });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      model: "opus",
      env: { FOO: "bar", ANTHROPIC_API_KEY: "sk-ant-1" },
    });
  });

  it("classifies a pasted .credentials.json as oauth and prefers it over settings.json", async () => {
    const config = dirs();
    await updateAgentAuth(config, { agent: "claude", method: "json", value: "{\"claudeAiOauth\":{\"accessToken\":\"t\"}}" });
    const [, claude] = await getAgentAuthStatuses(config);
    expect(claude).toMatchObject({ agent: "claude", configured: true, method: "oauth" });
    expect(claude!.updatedAt).toBeTruthy();
  });

  it("makes the two native methods mutually exclusive", async () => {
    const config = dirs();
    const settings = path.join(config.claudeConfigDir!, "settings.json");
    const credentials = path.join(config.claudeConfigDir!, ".credentials.json");

    // OAuth first, then an API key. `.credentials.json` is read FIRST by the
    // status reader, so leaving it behind pinned the reported method to
    // "oauth" forever and the console kept showing the source the operator
    // had just replaced.
    await updateAgentAuth(config, { agent: "claude", method: "json", value: "{\"claudeAiOauth\":{\"accessToken\":\"t\"}}" });
    await writeFile(settings, JSON.stringify({ model: "opus" }), "utf8");
    const afterKey = await updateAgentAuth(config, { agent: "claude", method: "apiKey", value: "sk-ant-1" });
    expect(afterKey).toMatchObject({ method: "apiKey" });
    await expect(readFile(credentials, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect((await getAgentAuthStatuses(config))[1]).toMatchObject({ method: "apiKey" });

    // ...and back again: the API key must not survive an OAuth write, while
    // deployment-authored settings do.
    const afterOauth = await updateAgentAuth(config, { agent: "claude", method: "json", value: "{\"claudeAiOauth\":{\"accessToken\":\"t2\"}}" });
    expect(afterOauth).toMatchObject({ method: "oauth" });
    const merged = JSON.parse(await readFile(settings, "utf8")) as Record<string, unknown>;
    expect(merged.model).toBe("opus");
    expect((merged.env as Record<string, unknown> | undefined)?.ANTHROPIC_API_KEY).toBeUndefined();
    expect((await getAgentAuthStatuses(config))[1]).toMatchObject({ method: "oauth" });
  });

  it("clears an apiKeyHelper when switching to OAuth", async () => {
    const config = dirs();
    const settings = path.join(config.claudeConfigDir!, "settings.json");
    // A helper is the other way settings.json can claim "apiKey"; it must not
    // outlive the switch either.
    await mkdir(config.claudeConfigDir!, { recursive: true });
    await writeFile(settings, JSON.stringify({ apiKeyHelper: "/bin/echo key" }), "utf8");
    expect((await getAgentAuthStatuses(config))[1]).toMatchObject({ method: "apiKey" });
    await updateAgentAuth(config, { agent: "claude", method: "json", value: "{\"claudeAiOauth\":{\"accessToken\":\"t\"}}" });
    expect((await getAgentAuthStatuses(config))[1]).toMatchObject({ method: "oauth" });
    expect(JSON.parse(await readFile(settings, "utf8")).apiKeyHelper).toBeUndefined();
  });

  it("refuses to switch to OAuth over a corrupt settings.json, leaving both files untouched", async () => {
    const config = dirs();
    const settings = path.join(config.claudeConfigDir!, "settings.json");
    const credentials = path.join(config.claudeConfigDir!, ".credentials.json");
    await mkdir(config.claudeConfigDir!, { recursive: true });
    await writeFile(settings, JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-old" } }).slice(0, 20), "utf8");
    const before = await readFile(settings, "utf8");

    // The strict read runs BEFORE the credentials write: on failure the old
    // API key hasn't been shadowed by a half-installed OAuth credential.
    await expect(updateAgentAuth(config, { agent: "claude", method: "json", value: "{\"claudeAiOauth\":{}}" }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(settings, "utf8")).toBe(before);
    await expect(readFile(credentials, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses to merge an API key onto a corrupt or unreadable settings.json", async () => {
    const config = dirs();
    const file = path.join(config.claudeConfigDir!, "settings.json");
    await mkdir(config.claudeConfigDir!, { recursive: true });
    // Corrupt JSON: the deployment-authored config must survive the attempt.
    await writeFile(file, "{model: opus,,,", "utf8");
    await expect(updateAgentAuth(config, { agent: "claude", method: "apiKey", value: "sk-ant-1" }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(file, "utf8")).toBe("{model: opus,,,");

    // A non-object file is equally not a merge base.
    await writeFile(file, "[1,2]", "utf8");
    await expect(updateAgentAuth(config, { agent: "claude", method: "apiKey", value: "sk-ant-1" }))
      .rejects.toMatchObject({ statusCode: 409 });

    // Absent file remains the genuine empty base.
    await rm(file);
    await expect(updateAgentAuth(config, { agent: "claude", method: "apiKey", value: "sk-ant-1" }))
      .resolves.toMatchObject({ configured: true });
  });

  it("rejects malformed input without touching disk", async () => {
    const config = dirs();
    await expect(updateAgentAuth(config, { agent: "codex", method: "apiKey", value: "  " }))
      .rejects.toThrow(AgentAuthError);
    await expect(updateAgentAuth(config, { agent: "codex", method: "apiKey", value: "has space" }))
      .rejects.toThrow(/single token/);
    await expect(updateAgentAuth(config, { agent: "codex", method: "json", value: "not json" }))
      .rejects.toThrow(/valid JSON/);
    await expect(updateAgentAuth(config, { agent: "codex", method: "json", value: "[1,2]" }))
      .rejects.toThrow(/JSON object/);
    await expect(getAgentAuthStatuses(config)).resolves.toEqual([
      { agent: "codex", configured: false },
      { agent: "claude", configured: false },
      { agent: "opencode", configured: false },
      { agent: "cursor", configured: false },
    ]);
  });

  it("reads opencode's per-provider auth.json from the linked data dir and summarises the method", async () => {
    const config = dirs();
    const file = path.join(config.opencodeConfigDir!, "data", "auth.json");

    await expect(updateAgentAuth(config, { agent: "opencode", method: "apiKey", value: "sk-x" }))
      .rejects.toThrow(/per provider/);
    await expect(getAgentAuthStatuses(config)).resolves.toContainEqual({ agent: "opencode", configured: false });

    const apiOnly = await updateAgentAuth(config, {
      agent: "opencode",
      method: "json",
      value: '{"anthropic":{"type":"api","key":"sk-ant"},"openai":{"type":"api","key":"sk-oa"}}',
    });
    expect(apiOnly).toMatchObject({ agent: "opencode", configured: true, method: "apiKey" });
    // Same path the runner entrypoint links to ~/.local/share/opencode.
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ anthropic: { type: "api" } });
    expect((await stat(file)).mode & 0o777).toBe(0o600);

    const mixed = await updateAgentAuth(config, {
      agent: "opencode",
      method: "json",
      value: '{"anthropic":{"type":"api","key":"k"},"openai":{"type":"oauth","access":"a","refresh":"r"}}',
    });
    expect(mixed).toMatchObject({ method: "oauth" });

    // An empty provider map is a file without any credential.
    await updateAgentAuth(config, { agent: "opencode", method: "json", value: "{}" });
    await expect(getAgentAuthStatuses(config)).resolves.toContainEqual({ agent: "opencode", configured: false });
  });

  it("stores and reports a Cursor API key", async () => {
    const config = dirs();
    await expect(updateAgentAuth(config, { agent: "cursor", method: "apiKey", value: "cursor-key" }))
      .resolves.toMatchObject({ agent: "cursor", configured: true, method: "apiKey" });
    expect(await readFile(path.join(config.cursorConfigDir!, "api-key"), "utf8")).toBe("cursor-key\n");
  });

  it("reports only usable Cursor browser credentials", async () => {
    const config = dirs();
    const file = path.join(config.cursorConfigDir!, "cursor", "auth.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "{}", "utf8");
    await expect(getAgentAuthStatuses(config)).resolves.toContainEqual({ agent: "cursor", configured: false });

    await writeFile(file, '{"accessToken":"cursor-token"}', "utf8");
    await expect(getAgentAuthStatuses(config)).resolves.toContainEqual(
      expect.objectContaining({ agent: "cursor", configured: true, method: "oauth" }),
    );
  });

  it("fails with 503 when the credential directory is not configured", async () => {
    await expect(updateAgentAuth({ codexHome: undefined, claudeConfigDir: undefined }, {
      agent: "codex",
      method: "apiKey",
      value: "sk-x",
    })).rejects.toMatchObject({ statusCode: 503 });
  });
});
