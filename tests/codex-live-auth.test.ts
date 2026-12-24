import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { credentialFingerprintForDir } from "../apps/server/src/credential-storage.ts";
import { liveAuthProbeResult } from "../apps/server/src/credential-verify.ts";
import {
  buildLiveAuthCheckCommand,
  CODEX_LIVE_AUTH_REFRESHED_MARKER,
  CODEX_LIVE_AUTH_REJECTED_EXIT,
  CODEX_LIVE_AUTH_UNCONFIRMED_EXIT,
} from "../packages/runner/src/auth.ts";

/**
 * Stand-in for `codex app-server --stdio`: answers the two account requests
 * the way Codex 0.166 did against chatgpt.com for each case (the error texts
 * are copied from real responses to a fabricated login), and writes a token
 * to stderr that the check must never pass on.
 */
const FAKE_APP_SERVER = `#!${process.execPath}
const fs = require("node:fs");
const mode = process.env.FAKE_MODE;
process.stderr.write("codex log: refresh_token=rt-must-not-leak\\n");
if (process.argv[2] !== "app-server" || process.argv[3] !== "--stdio") process.exit(9);
if (mode === "crash") process.exit(1);
let accountReads = 0;
const reply = (id, body) => process.stdout.write(JSON.stringify({ id, ...body }) + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
    const message = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1);
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({ method: "remoteControl/status/changed", params: {} }) + "\\n");
      reply(message.id, { result: { userAgent: "fake" } });
    } else if (message.method === "account/read") {
      if (mode === "refresh") fs.writeFileSync(process.env.CODEX_HOME + "/auth.json", '{"tokens":{"refresh_token":"rt-rotated"}}');
      accountReads++;
      if (mode === "routing-timeout" || (mode === "routing-recovers" && accountReads === 1))
        reply(message.id, { error: { code: -32603, message: "workspace routing discovery timed out" } });
      else if (mode === "refresh-refused") reply(message.id, { error: { code: -32603, message: "Your access token could not be refreshed. Please log out and sign in again." } });
      else if (mode === "offline") reply(message.id, { error: { code: -32603, message: "workspace routing discovery failed" } });
      else if (mode === "logged-out") reply(message.id, { result: { account: null, requiresOpenaiAuth: true } });
      else if (mode === "apikey") reply(message.id, { result: { account: { type: "apiKey" }, requiresOpenaiAuth: true } });
      else reply(message.id, { result: { account: { type: "chatgpt", email: "a@example.invalid", planType: "plus" }, requiresOpenaiAuth: true } });
    } else if (message.method === "account/rateLimits/read") {
      if (mode === "unauthorized") reply(message.id, { error: { code: -32603, message: "failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: 401 Unauthorized; content-type=text/plain; body={\\n  \\"error\\": {\\n    \\"code\\": \\"unauthorized_unknown\\"\\n  }\\n}" } });
      else if (mode === "outage") reply(message.id, { error: { code: -32603, message: "failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: 503 Service Unavailable" } });
      else if (mode === "quota") reply(message.id, { result: { rateLimits: { primary: {
        usedPercent: 35, windowDurationMins: 300, resetsAt: 1999999999, sensitive: "do-not-print" } } } });
      else reply(message.id, { result: { rateLimits: {} } });
    }
  }
});
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(mode: string, options: { auth?: string; executable?: string } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-live-auth-"));
  dirs.push(dir);
  const executable = path.join(dir, "codex");
  writeFileSync(executable, FAKE_APP_SERVER);
  chmodSync(executable, 0o755);
  const home = path.join(dir, "home");
  mkdirSync(home);
  if (options.auth !== undefined) writeFileSync(path.join(home, "auth.json"), options.auth);
  const [command, ...args] = buildLiveAuthCheckCommand("codex", options.executable ?? executable)!;
  const result = spawnSync(command === "node" ? process.execPath : command!, args, {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: process.env.PATH, CODEX_HOME: home, FAKE_MODE: mode },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, home };
}

/** The server's fingerprint of a credential directory holding `content` as auth.json (or none). */
const fingerprintOf = async (content?: string): Promise<string> => {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-live-auth-fp-"));
  dirs.push(dir);
  if (content !== undefined) writeFileSync(path.join(dir, "auth.json"), content);
  return credentialFingerprintForDir(dir, "codex");
};

describe("Codex live auth check", () => {
  it("emits only numeric usage windows from the existing live probe", () => {
    const result = run("quota", { auth: "{}" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('CODEX_QUOTA {"windows":[[35,300,1999999999]],"planType":"plus"}');
    expect(result.stdout).not.toContain("do-not-print");
  });

  it("is only offered for codex, and keeps the executable as the script's argument", () => {
    expect(buildLiveAuthCheckCommand("claude")).toBeUndefined();
    expect(buildLiveAuthCheckCommand("opencode", "/opt/bin/opencode")).toBeUndefined();
    const [node, flag, , executable] = buildLiveAuthCheckCommand("codex", "/opt/bin/codex")!;
    expect([node, flag, executable]).toEqual(["node", "-e", "/opt/bin/codex"]);
    expect(buildLiveAuthCheckCommand("codex")![3]).toBe("codex");
  });

  it("passes when the provider answers the authenticated usage request", () => {
    const result = run("ok", { auth: '{"tokens":{}}' });
    expect(result).toMatchObject({ status: 0, stdout: "codex: ChatGPT 登录已被上游接受\n" });
  });

  it.each([
    ["unauthorized", "401 Unauthorized"],
    ["refresh-refused", "could not be refreshed"],
    ["logged-out", "未返回账号"],
  ])("reports %s as a provider refusal", (mode, text) => {
    const result = run(mode, { auth: '{"tokens":{}}' });
    expect(result.status).toBe(CODEX_LIVE_AUTH_REJECTED_EXIT);
    expect(result.stdout).toContain(text);
  });

  it.each(["offline", "outage", "crash"])("reports %s as unconfirmed, not as a refusal", (mode) => {
    const result = run(mode, { auth: '{"tokens":{}}' });
    expect(result.status).toBe(CODEX_LIVE_AUTH_UNCONFIRMED_EXIT);
    expect(result.stdout).toMatch(/^codex: (未能确认|app-server 意外退出)/);
  });

  it("retries transient account routing timeouts without treating an outage as a refusal", () => {
    expect(run("routing-recovers").status).toBe(0);
    const failure = run("routing-timeout");
    expect(failure.status).toBe(CODEX_LIVE_AUTH_UNCONFIRMED_EXIT);
    expect(failure.stdout).toContain("工作区路由查询超时");
  });

  it("reports a missing executable as unconfirmed", () => {
    const result = run("ok", { auth: "{}", executable: "/nonexistent/codex" });
    expect(result.status).toBe(CODEX_LIVE_AUTH_UNCONFIRMED_EXIT);
    expect(result.stdout).toContain("无法启动 app-server");
  });

  it("does not check an API key login against the ChatGPT usage endpoint", () => {
    expect(run("apikey", { auth: '{"OPENAI_API_KEY":"x"}' })).toMatchObject({ status: 0 });
  });

  it("never passes Codex's own stderr on", () => {
    for (const mode of ["ok", "unauthorized", "crash"]) {
      const result = run(mode, { auth: "{}" });
      expect(result.stdout + result.stderr).not.toContain("rt-must-not-leak");
    }
  });

  it("reports Codex's own refresh with the server's fingerprints, and leaves the refreshed file in place", async () => {
    const before = '{"tokens":{"refresh_token":"rt-old"}}';
    const result = run("refresh", { auth: before });
    const after = readFileSync(path.join(result.home, "auth.json"), "utf8");
    expect(after).toContain("rt-rotated");
    expect(result.status).toBe(0);
    const from = await fingerprintOf(before);
    const to = await fingerprintOf(after);
    expect(result.stdout).toBe(
      `${CODEX_LIVE_AUTH_REFRESHED_MARKER} ${from} ${to}\ncodex: ChatGPT 登录已被上游接受\n`,
    );
    expect(liveAuthProbeResult(result.status!, result.stdout)).toEqual({
      ok: true, code: "ok", refreshed: { from, to },
    });
  });

  it("fingerprints a missing auth.json the way the server does", async () => {
    const result = run("refresh");
    expect(result.stdout.split(" ")[1]).toBe(await fingerprintOf(undefined));
  });
});

describe("liveAuthProbeResult", () => {
  it.each([
    [0, { ok: true, code: "ok" }],
    [CODEX_LIVE_AUTH_REJECTED_EXIT, { ok: false, code: "exit_nonzero" }],
    [CODEX_LIVE_AUTH_UNCONFIRMED_EXIT, { ok: false, code: "upstream_unconfirmed" }],
    // Not the script's verdict: node missing, a shell or sandbox failing first.
    [1, { ok: false, code: "upstream_unconfirmed" }],
    [127, { ok: false, code: "upstream_unconfirmed" }],
  ])("maps exit %s", (exitCode, expected) => {
    expect(liveAuthProbeResult(exitCode, "")).toEqual(expected);
  });

  it("ignores a malformed marker", () => {
    expect(liveAuthProbeResult(0, `${CODEX_LIVE_AUTH_REFRESHED_MARKER} abc def\n`)).toEqual({ ok: true, code: "ok" });
  });
});
