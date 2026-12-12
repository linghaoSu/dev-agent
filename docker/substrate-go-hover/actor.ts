import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, posix } from "node:path";
import { actorOrigin, poll, request } from "../substrate-review/actor-io.mjs";
import { parseSubstrateViewHoverInput, supportsGoHover } from "../../apps/server/src/modules/review-view/hover-workload-contract.ts";
import { parseSubstrateViewPrewarmInput, VIEW_HOVER_INPUT_MAX_BYTES, VIEW_HOVER_RESULT_MAX_BYTES } from "../../apps/server/src/ports/review-view-hover.ts";
import { prewarmGoSnapshots } from "./prewarm.ts";
import { extractPreparedGoHover } from "./extract.ts";
import { runHoverPrewarm } from "../substrate-review/hover-prewarm.ts";
import { goDependencyDigest, type GoSnapshotModule } from "./dependency-digest.ts";
import { materializeHoverSnapshots } from "../substrate-review/hover-snapshots.ts";

const signal = AbortSignal.timeout(10 * 60_000);
const cacheVolume = process.env.CI_AGENT_GO_CACHE === "/run/ci-agent-go-cache" ? process.env.CI_AGENT_GO_CACHE : undefined;
const origin = actorOrigin(process.env.CI_AGENT_VIEW_HOVER_ORIGIN ?? "");
const repositoryOrigin = actorOrigin(process.env.CI_AGENT_VIEW_HOVER_REPOSITORY_ORIGIN ?? "");

async function goModuleAt(root: string, file: string) {
  let relative = posix.dirname(file);
  for (;;) {
    const manifest = await lstat(join(root, relative, "go.mod")).catch(() => undefined);
    if (manifest?.isFile()) return relative;
    if (relative === ".") return undefined;
    relative = dirname(relative);
  }
}

async function changedGoModules(workspace: string, changed: { head: string[]; base: string[] }) {
  const modules = new Map<string, GoSnapshotModule>();
  for (const side of ["head", "base"] as const) {
    for (const file of changed[side].filter(file => file.endsWith(".go"))) {
      const path = await goModuleAt(join(workspace, side), file);
      if (path !== undefined) modules.set(`${side}:${path}`, { side, path });
    }
  }
  return [...modules.values()];
}

try {
  const value = await poll(() => request(`${origin}/internal/substrate/view-hover/input`, {
    signal, pending: [404], maxJsonBytes: VIEW_HOVER_INPUT_MAX_BYTES,
  }), signal);
  const prewarm = parseSubstrateViewPrewarmInput(value, repositoryOrigin);
  if (prewarm) {
    if (prewarm.language !== "go") throw new Error("Wrong native prewarm workload");
    const ready = await runHoverPrewarm(prewarm, origin, repositoryOrigin, signal, async (workspace, changed, deadline) => {
      const modules = await changedGoModules(workspace, changed);
      if (!modules.length) return { status: "prewarmed", preparedRoots: 0 };
      const dependencyDigest = cacheVolume ? await goDependencyDigest(workspace, modules) : undefined;
      const prepared = await prewarmGoSnapshots({ ...prewarm, modules, timeoutMs: Math.floor(deadline - performance.now()) }, {
        snapshotRoot: workspace, cache: cacheVolume ?? join(workspace, "go-cache"), scratchRoot: workspace, tools: "/opt/ci-agent-goindex", proxy: process.env.CI_AGENT_GO_PROXY ?? "",
        sumDb: process.env.CI_AGENT_GO_SUMDB, caFile: process.env.SSL_CERT_FILE,
      });
      return { status: prepared.state === "ready" ? "prewarmed" : "partial",
        preparedRoots: prepared.modules.filter(module => module.state === "ready").length,
        ...(prepared.state === "ready" && dependencyDigest ? { dependencyDigest } : {}) };
    });
    // The control plane checkpoints this Actor only after its receipt is accepted.
    if (ready.dependencyDigest) await delay(10 * 60_000, undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
  } else {
    const input = parseSubstrateViewHoverInput(value, repositoryOrigin, supportsGoHover);
    if (!input) throw new Error("Invalid pinned native Go hover input");
    const workspace = await mkdtemp(join(tmpdir(), "go-actor-hover-"));
    const identity = { headSha: input.headSha, baseSha: input.baseSha };
    const start = performance.now();
    try {
      const work = async () => {
        const remaining = () => Math.floor(input.budgetMs - (performance.now() - start));
        const restored = input.preparedCache;
        if (restored && (restored.language !== "go" || !cacheVolume)) throw new Error("Missing restored Go dependency volume");
        const config = { snapshotRoot: workspace, cache: restored ? cacheVolume! : join(workspace, "go-cache"),
          scratchRoot: workspace, offline: Boolean(restored), tools: "/opt/ci-agent-goindex", proxy: process.env.CI_AGENT_GO_PROXY ?? "",
          sumDb: process.env.CI_AGENT_GO_SUMDB, caFile: process.env.SSL_CERT_FILE };
        const baseSha = restored || input.targets.some(target => target.oldPath) ? input.baseSha : undefined;
        const changed = await materializeHoverSnapshots({ headSha: input.headSha, baseSha, repositoryUrl: input.repositoryUrl,
          startSha: restored?.startSha }, repositoryOrigin, workspace, AbortSignal.any([signal, AbortSignal.timeout(input.budgetMs)]));
        if (restored && restored.dependencyDigest !== await goDependencyDigest(workspace, await changedGoModules(workspace, changed))) {
          throw new Error("Restored Go dependency digest differs from the pinned snapshot");
        }
        const modules = new Map<string, { side: "head" | "base"; path: string }>();
        for (const target of input.targets) {
          for (const [side, file] of [["head", target.path], ["base", target.oldPath]] as const) {
            if (!file) continue;
            const path = await goModuleAt(join(workspace, side), file);
            if (path !== undefined) modules.set(`${side}:${path}`, { side, path });
          }
        }
        if (modules.size === 0) return { status: "ready", result: {
          head: { files: {}, diagnostics: [], unindexed: input.targets.map(target => ({ path: target.path, reason: "没有 go.mod" })) },
        } };
        const prepared = await prewarmGoSnapshots({
          headSha: input.headSha, baseSha, modules: [...modules.values()], timeoutMs: remaining(),
        }, config);
        if (restored && prepared.state !== "ready") throw new Error("Restored Go dependency cache is incomplete");
        const result = await extractPreparedGoHover({ ...input, baseSha, timeoutMs: remaining(),
          targets: input.targets.map(target => ({ ...target, oldPath: target.oldPath ?? undefined })) }, prepared, config);
        return { status: "ready", result };
      };
      const failure = JSON.stringify({ ...identity, status: "failed" });
      const result = JSON.stringify({ ...identity, ...await work().catch(() => ({ status: "failed" })) });
      await poll(() => request(`${origin}/internal/substrate/view-hover/${input.runId}/result`, {
        method: "PUT", signal, codeOnly: true, body: Buffer.byteLength(result) <= VIEW_HOVER_RESULT_MAX_BYTES ? result : failure,
      }), signal);
    } finally { await rm(workspace, { recursive: true, force: true }); }
  }
} catch {
  process.stderr.write("Native Go hover did not return its result\n");
  process.exitCode = 1;
}
