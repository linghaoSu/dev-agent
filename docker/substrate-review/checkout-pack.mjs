import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { actorOrigin } from "./actor-io.mjs";

const limit = 64 * 1024 * 1024;

// Wait for the Manager to bind its key. Never switch to a repository URL.
export async function importReviewPack(input, cwd, signal) {
  const { baseSha, targetSha, runId } = input;
  if (input.outputKind || input.workspaceKind || (input.reviewMode !== undefined && input.reviewMode !== "updated")
    || !/^[a-f0-9]{40}$/.test(baseSha)
    || !/^[a-f0-9]{40}$/.test(targetSha) || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) {
    throw new Error("Invalid checkout binding");
  }
  const url = actorOrigin() + "/internal/substrate/runs/" + runId + "/checkout.pack";
  let response;
  for (let attempt = 0; attempt < 30; attempt++) {
    response = await fetch(url, { signal, redirect: "error",
      headers: { authorization: "Bearer substrate-egress-placeholder" } });
    if (response.status === 200) break;
    await response.body?.cancel();
    if (response.status !== 404) throw new Error("Checkout pack unavailable");
    await delay(500, undefined, { signal });
  }
  const size = Number(response.headers.get("content-length"));
  if (response.status !== 200 || !response.body || !Number.isSafeInteger(size) || size < 32 || size > limit
    || response.headers.get("content-type") !== "application/octet-stream") {
    await response.body?.cancel();
    throw new Error("Invalid checkout pack");
  }
  await writeFile(join(cwd, ".git/shallow"), baseSha + "\n", { flag: "wx", mode: 0o600 });
  const env = { PATH: process.env.PATH, HOME: "/root", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const child = execFile("git", ["-c", "protocol.allow=never", "-c", "core.hooksPath=/dev/null",
    "index-pack", "--stdin"], { cwd, env, signal, maxBuffer: 65536 });
  const complete = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error("Invalid Git pack")));
  });
  const chunks = async function* () {
    let count = 0;
    for await (const chunk of response.body) {
      count += chunk.length;
      if (count > size) throw new Error("Checkout pack too large");
      yield chunk;
    }
    if (count !== size) throw new Error("Incomplete checkout pack");
  };
  await Promise.all([complete, pipeline(chunks(), child.stdin, { signal })]);
}
