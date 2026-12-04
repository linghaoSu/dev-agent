// The Session attach command the server hands out (console, MR note, iTerm
// link) carries the one-time token as CI_AGENT_SESSION_TOKEN instead of a
// `--token` argument, and the legacy Node client reads it. `--token` keeps
// working, so a command copied before the change still connects.
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error the ws dependency ships no type declarations in this repo.
import { WebSocketServer } from "ws";

import { buildItermCommandUrl, sessionCliCommand } from "../apps/server/src/session.ts";

const script = path.join(process.cwd(), "scripts/ci-agent.mjs");

/** Runs the Node client against a local Session WebSocket and reports the token it presented. */
async function attach(args: string[], env: Record<string, string | undefined>) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const presented = new Promise<string | null>((resolve) => {
    server.once("connection", (socket: { close: (code: number, reason: string) => void }, request: { url?: string; headers: Record<string, string | undefined> }) => {
      // The token must arrive in the header only, never in the URL.
      const inUrl = new URL(request.url ?? "", "http://local").searchParams.has("token");
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? null;
      resolve(inUrl ? "token-in-url" : bearer);
      socket.close(1000, "done");
    });
  });
  const childEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
  const child = spawn(process.execPath, [script, "attach", "task-1", "--url", `ws://127.0.0.1:${port}/api/tasks/task-1/session`, ...args], {
    env: childEnv, stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const [code] = await once(child, "close") as [number | null];
  server.close();
  const token = await Promise.race([presented, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 10))]);
  return { code, stderr, token };
}

describe("Session attach command", () => {
  it("passes the token through the environment, not as an argument", () => {
    const command = sessionCliCommand("task-1", "tok'en", "wss://ci-agent.example/api/tasks/task-1/session");
    expect(command).toBe("CI_AGENT_SESSION_TOKEN='tok'\\''en' ci-agent attach 'task-1' --url 'wss://ci-agent.example/api/tasks/task-1/session'");
    expect(command).not.toContain("--token");
  });

  it("starts the iTerm command with env, so it works with or without a shell", () => {
    const command = sessionCliCommand("task-1", "token", "wss://ci-agent.example/api/tasks/task-1/session");
    const url = buildItermCommandUrl(command);
    expect(url.startsWith("iterm2:/command?c=")).toBe(true);
    expect(decodeURIComponent(url.slice("iterm2:/command?c=".length))).toBe(`env ${command}`);
  });

  it("legacy Node client reads CI_AGENT_SESSION_TOKEN", async () => {
    const result = await attach([], { CI_AGENT_SESSION_TOKEN: "env-session-token" });
    expect(result).toMatchObject({ code: 0, token: "env-session-token" });
  });

  it("legacy Node client still accepts --token, which wins over the environment", async () => {
    expect(await attach(["--token", "argv-session-token"], { CI_AGENT_SESSION_TOKEN: undefined }))
      .toMatchObject({ code: 0, token: "argv-session-token" });
    expect(await attach(["--token", "argv-session-token"], { CI_AGENT_SESSION_TOKEN: "env-session-token" }))
      .toMatchObject({ code: 0, token: "argv-session-token" });
  });

  it("legacy Node client refuses to connect without any token", async () => {
    const result = await attach([], { CI_AGENT_SESSION_TOKEN: undefined });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("CI_AGENT_SESSION_TOKEN");
    expect(result.token).toBeUndefined();
  });
});
