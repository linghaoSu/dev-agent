import { createHash } from "node:crypto";
import { installSkillPackages } from "./skill-store.mjs";
import { execFile } from "node:child_process";
import { mkdir, readdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { atomicReceipt, checkoutReceipt, readSmall } from "./actor-io.mjs";
import { discoverCheckout } from "./checkout-discovery.mjs";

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
  const skillsDigest = input.skillPackages === undefined ? undefined
    : createHash("sha256").update(JSON.stringify(input.skillPackages)).digest("hex");
  const bounded = process.argv[2] === "--checkout-pack-v1";
  const large = bounded && process.argv[3] === "--large-review";
  if (large && process.env.CI_AGENT_SESSION_ORIGIN !== undefined) throw new Error("Invalid Session budget");
  const identity = { runId, targetSha, baseSha, skillsDigest, ...(bounded && { checkoutPack: large ? 2 : 1 }) };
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
    const trustedGitRewrite = input.outputKind === "rebase" || input.outputKind === "commits";
    if (bounded) {
      const pack = await import("./checkout-pack.mjs");
      await (large ? pack.importLargeReviewPack : pack.importReviewPack)(input, workspace, signal);
      await git(["fsck", "--connectivity-only", "--no-dangling", targetSha]);
    } else {
      await git(["remote", "add", "origin", repositoryUrl]);
      await git(["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "http.followRedirects=false",
        "-c", "credential.helper=", "-c", "http.extraHeader=Authorization: Bearer substrate-egress-placeholder",
        "fetch", "--no-tags", "--", repositoryUrl, targetSha, ...(trustedGitRewrite ? [baseSha] : [])]);
    }
    if (trustedGitRewrite) await git(["merge-base", baseSha, targetSha]);
    else await git(["merge-base", "--is-ancestor", baseSha, targetSha]);
    await git(["checkout", "--quiet", "--detach", targetSha]);
    await git(["update-ref", targetRef, baseSha]);
    if ((await git(["rev-parse", "--verify", "HEAD"])).stdout.trim() !== targetSha) throw new Error("Checkout HEAD differs");
    await exec("chown", ["-hR", "1000:1000", workspace], { signal });
    await installSkillPackages(input.skillPackages);
    await atomicReceipt(checkoutReceipt, { ...identity, state: "ready" });
  } catch {
    await atomicReceipt(checkoutReceipt, { ...identity, state: "failed" });
    throw new Error("Read-only GitLab checkout failed");
  }
}

try { await checkout(await discoverCheckout(signal)); }
catch { console.error("Review checkout failed"); process.exitCode = 1; }
