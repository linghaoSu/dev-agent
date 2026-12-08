import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import type { DockerCodexAccessSnapshot } from "@ci-agent/runner/src/agent-runner.ts";

/** Called after the exact credential reservation binds, before its writable container starts. */
export async function captureDockerCodexAccess(serverDir: string): Promise<DockerCodexAccessSnapshot | undefined> {
  if (!path.isAbsolute(serverDir) || await realpath(serverDir) !== path.resolve(serverDir)) return;
  const file = await open(path.join(serverDir, "auth.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 64 * 1024) return;
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) return;
    const auth = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    if (auth?.auth_mode !== "chatgpt" || typeof auth.last_refresh !== "string" || !Number.isFinite(Date.parse(auth.last_refresh))) return;
    const { access_token: access, id_token: identity, account_id: account } = auth.tokens ?? {};
    if (![access, identity, account].every(value => typeof value === "string" && /^[!-~]{1,16384}$/.test(value))) return;
    const authJson = JSON.stringify({ auth_mode: "chatgpt", last_refresh: auth.last_refresh,
      tokens: { access_token: access, id_token: identity, account_id: account, refresh_token: "" } });
    return { authJson, secrets: [access, identity] };
  } finally {
    await file.close();
  }
}
