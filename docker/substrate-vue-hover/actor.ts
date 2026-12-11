import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { actorOrigin, poll, request } from "../substrate-review/actor-io.mjs";
import { runHoverPrewarm } from "../substrate-review/hover-prewarm.ts";
import { materializeHoverSnapshots } from "../substrate-review/hover-snapshots.ts";
import { bundledHoverSnapshotRequest } from "../../apps/server/src/modules/review-view/hover-bundled.ts";
import { parseSubstrateViewHoverInput, supportsNativeVueWorkspace } from "../../apps/server/src/modules/review-view/hover-workload-contract.ts";
import { parseSubstrateViewPrewarmInput, VIEW_HOVER_INPUT_MAX_BYTES, VIEW_HOVER_RESULT_MAX_BYTES } from "../../apps/server/src/ports/review-view-hover.ts";
import { prepareVueWorkspace } from "./prepare.ts";

const signal = AbortSignal.timeout(10 * 60_000);
const exec = promisify(execFile);
const origin = actorOrigin(process.env.CI_AGENT_VIEW_HOVER_ORIGIN ?? "");
const repositoryOrigin = actorOrigin(process.env.CI_AGENT_VIEW_HOVER_REPOSITORY_ORIGIN ?? "");
const pending = [404];

try {
  const value = await poll(() => request(`${origin}/internal/substrate/view-hover/input`, {
    signal, pending, maxJsonBytes: VIEW_HOVER_INPUT_MAX_BYTES,
  }), signal);
  const prewarm = parseSubstrateViewPrewarmInput(value, repositoryOrigin);
  if (prewarm) {
    if (prewarm.language !== "vue") throw new Error("Wrong native prewarm workload");
    await runHoverPrewarm(prewarm, origin, repositoryOrigin, signal, async (workspace, changed, deadline) => {
      let preparedRoots = 0;
      for (const side of ["head", "base"] as const) {
        const files = changed[side].filter(file => /\.(?:vue|[cm]?tsx?)$/.test(file));
        if (files.length === 0) continue;
        try {
          const { roots } = await prepareVueWorkspace({ root: join(workspace, side), cache: join(workspace, "package-cache"),
            deadline, registry: process.env.CI_AGENT_VUE_REGISTRY ?? "", files, caFile: process.env.NODE_EXTRA_CA_CERTS });
          preparedRoots += roots.length;
        } catch {
          return { status: preparedRoots ? "partial" : "failed", preparedRoots };
        }
      }
      return { status: "prewarmed", preparedRoots };
    });
  } else {
    const input = parseSubstrateViewHoverInput(value, repositoryOrigin, supportsNativeVueWorkspace);
    if (!input) throw new Error("Invalid pinned native Vue hover input");
    const workspace = await mkdtemp(join(tmpdir(), "vue-actor-hover-"));
    const identity = { headSha: input.headSha, baseSha: input.baseSha };
    const deadline = performance.now() + input.budgetMs;
    try {
      const work = async () => {
        const snapshots = bundledHoverSnapshotRequest(input);
        await materializeHoverSnapshots({ headSha: input.headSha, baseSha: snapshots.base?.sha, repositoryUrl: input.repositoryUrl },
          repositoryOrigin, workspace, AbortSignal.any([signal, AbortSignal.timeout(input.budgetMs)]));
        const head = { dir: join(workspace, "head"), files: snapshots.head.files };
        const base = snapshots.base && { dir: join(workspace, "base"), files: snapshots.base.files };
        for (const side of [head, ...(base ? [base] : [])]) {
          try {
            await prepareVueWorkspace({ root: side.dir, cache: join(workspace, "package-cache"), deadline,
              registry: process.env.CI_AGENT_VUE_REGISTRY ?? "", files: side.files.map(file => file.path),
              caFile: process.env.NODE_EXTRA_CA_CERTS });
          } catch { return { status: "workspace-dependencies-required" }; }
        }
        const budget = Math.floor(deadline - performance.now());
        if (budget < 1000) throw new Error("Native Vue extraction exceeded its time budget");
        const file = join(workspace, "extract.json");
        await writeFile(file, JSON.stringify({ head, ...(base ? { base } : {}), nativeVueWorkspace: true,
          fallbackTypescript: "/opt/ci-agent-hover", budgetMs: budget, maxTokensPerFile: input.maxTokensPerFile,
          fullMaxLines: input.fullFileMaxLines }), { flag: "wx", mode: 0o600 });
        const { stdout } = await exec("timeout", ["--kill-after=2s", `${budget / 1000}s`, "node", "--max-old-space-size=3072",
          "/usr/local/lib/ci-agent/ci-agent-hover-ts.mjs", file], { cwd: workspace,
          env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: workspace }, maxBuffer: VIEW_HOVER_RESULT_MAX_BYTES, encoding: "utf8" });
        return { status: "ready", result: JSON.parse(stdout) as unknown };
      };
      const failure = JSON.stringify({ ...identity, status: "failed" });
      const result = JSON.stringify({ ...identity, ...await work().catch(() => ({ status: "failed" })) });
      await poll(() => request(`${origin}/internal/substrate/view-hover/${input.runId}/result`, {
        method: "PUT", signal, codeOnly: true, body: Buffer.byteLength(result) <= VIEW_HOVER_RESULT_MAX_BYTES ? result : failure,
      }), signal);
    } finally { await rm(workspace, { recursive: true, force: true }); }
  }
} catch {
  process.stderr.write("Native Vue hover did not return its result\n");
  process.exitCode = 1;
}
