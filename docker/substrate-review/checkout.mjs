import { execFile } from "node:child_process";
import { mkdir, readdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { actorOrigin, atomicReceipt, checkoutReceipt, discoverReview, readSmall } from "./actor-io.mjs";

const exec = promisify(execFile);
const workspace = "/workspace";
const signal = AbortSignal.timeout(10 * 60_000);
const git = args => exec("git", args, {
  cwd: workspace, signal, maxBuffer: 256 * 1024,
  env: { PATH: process.env.PATH, HOME: "/root", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false",
    ...(process.env.GIT_SSL_CAINFO ? { GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO } : {}) },
});

async function checkout(input) {
  const { runId, targetSha, baseSha, targetBranch, repositoryUrl } = input;
  const rebase = input.outputKind === "rebase";
  const approvedImplementation = input.outputKind === "approved-mr-implementation";
  const identity = { runId, targetSha, baseSha, ...(rebase || approvedImplementation ? { sourceBranch: input.sourceBranch } : {}) };
  await mkdir(workspace, { recursive: true });
  await mkdir(dirname(checkoutReceipt), { recursive: true, mode: 0o700 });
  const saved = await readSmall(checkoutReceipt, 8192).then(JSON.parse).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (saved?.state === "ready" && Object.entries(identity).every(([key, value]) => saved[key] === value)) return;
  try {
    if ((await readdir(workspace)).length !== 0) throw new Error("Checkout workspace is not empty");
    const targetRef = `refs/remotes/origin/${targetBranch}`;
    await git(["check-ref-format", targetRef]);
    await git(["init", "--quiet"]);
    await git(["remote", "add", "origin", repositoryUrl]);
    const fetchRef = ref => git(["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false",
      "-c", "credential.helper=", "-c", "http.extraHeader=Authorization: Bearer substrate-egress-placeholder",
      "fetch", "--no-tags", "--recurse-submodules=no", "--", repositoryUrl, ref]);
    if (rebase) {
      for (const [name, sha] of [[input.sourceBranch, targetSha], [targetBranch, baseSha]]) {
        const ref = `refs/heads/${name}`;
        await git(["check-ref-format", ref]);
        await fetchRef(ref);
        const { stdout } = await git(["rev-parse", "--verify", "FETCH_HEAD"]);
        if (stdout.trim() !== sha) throw new Error("Rebase branch changed before checkout");
      }
      await git(["config", "user.name", input.gitIdentity.name]);
      await git(["config", "user.email", input.gitIdentity.email]);
    } else if (approvedImplementation) {
      const sourceRef = `refs/heads/${input.sourceBranch}`;
      await git(["check-ref-format", sourceRef]);
      await fetchRef(sourceRef);
      if ((await git(["rev-parse", "--verify", "FETCH_HEAD"])).stdout.trim() !== targetSha) {
        throw new Error("Approved implementation branch changed before checkout");
      }
    } else {
      await fetchRef(targetSha);
      await git(["merge-base", "--is-ancestor", baseSha, targetSha]);
    }
    await git(["checkout", "--quiet", "--detach", targetSha]);
    await git(["update-ref", targetRef, baseSha]);
    if (rebase) {
      const sourceRef = `refs/heads/${input.sourceBranch}`;
      await git(["update-ref", sourceRef, targetSha]);
      await git(["symbolic-ref", "HEAD", sourceRef]);
    }
    if ((await git(["rev-parse", "--verify", "HEAD"])).stdout.trim() !== targetSha) throw new Error("Checkout HEAD differs");
    await exec("chown", ["-hR", "1000:1000", workspace], { signal });
    await atomicReceipt(checkoutReceipt, { ...identity, state: "ready" });
  } catch {
    await atomicReceipt(checkoutReceipt, { ...identity, state: "failed" });
    throw new Error("Read-only GitLab checkout failed");
  }
}

try { await checkout(await discoverReview(actorOrigin(), signal)); }
catch { console.error("Review checkout failed"); process.exitCode = 1; }
