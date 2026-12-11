import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { actorOrigin, atomicReceipt, checkoutReceipt, discoverReview, readSmall } from "./actor-io.mjs";

const exec = promisify(execFile);
const reference = "/run/ci-agent-project-reference";
const signal = AbortSignal.timeout(120_000);

async function makeReadOnly(path) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await makeReadOnly(join(path, name));
  }
  await chmod(path, info.isDirectory() || (info.mode & 0o111) ? 0o555 : 0o444);
}

async function checkout(input) {
  const { runId, actorUid, targetSha, baseSha, targetBranch, repositoryUrl, workspaceKind } = input;
  if (workspaceKind !== "project-reference" || baseSha !== targetSha) throw new Error("Project reference must pin one commit");
  const gitlab = URL.parse(process.env.CI_AGENT_PROJECT_REFERENCE_REPOSITORY_ORIGIN ?? "");
  if (!gitlab || gitlab.protocol !== "https:" || gitlab.href !== gitlab.origin + "/"
    || new URL(repositoryUrl).origin !== gitlab.origin) throw new Error("Project reference repository origin differs");
  const identity = { runId, actorUid, targetSha, baseSha, targetBranch, repositoryUrl };
  await mkdir(reference, { recursive: true, mode: 0o755 });
  await mkdir(dirname(checkoutReceipt), { recursive: true, mode: 0o700 });
  const saved = await readSmall(checkoutReceipt, 8192).then(JSON.parse).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (saved?.state === "ready" && Object.entries(identity).every(([key, value]) => saved[key] === value)) return;
  const dir = await lstat(reference);
  if (!dir.isDirectory() || dir.uid !== 0 || (await readdir(reference)).length !== 0) throw new Error("Project reference is not empty");
  const git = args => exec("git", args, {
    cwd: reference, signal, maxBuffer: 256 * 1024,
    env: { PATH: process.env.PATH, HOME: "/root", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false",
      ...(process.env.GIT_SSL_CAINFO ? { GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO } : {}) },
  });
  try {
    const branchRef = `refs/heads/${targetBranch}`;
    await git(["check-ref-format", branchRef]);
    await git(["init", "--quiet"]);
    await git(["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false",
      "-c", "credential.helper=", "-c", "http.extraHeader=Authorization: Bearer substrate-egress-placeholder",
      "fetch", "--no-tags", "--", repositoryUrl, branchRef]);
    await git(["merge-base", "--is-ancestor", targetSha, "FETCH_HEAD"]);
    await git(["checkout", "--quiet", "--detach", targetSha]);
    if ((await git(["rev-parse", "--verify", "HEAD"])).stdout.trim() !== targetSha) throw new Error("Project reference head differs");
    await makeReadOnly(reference);
    await atomicReceipt(checkoutReceipt, { ...identity, state: "ready" });
  } catch {
    await atomicReceipt(checkoutReceipt, { ...identity, state: "failed" });
    throw new Error("Project reference checkout failed");
  }
}

try { await checkout(await discoverReview(actorOrigin(), signal)); }
catch { console.error("Could not verify the project reference"); process.exitCode = 1; }
