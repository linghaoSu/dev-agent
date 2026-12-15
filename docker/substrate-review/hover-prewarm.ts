import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { materializeHoverSnapshots } from "./hover-snapshots.ts";
import { poll, request } from "./actor-io.mjs";
import type { SubstrateViewPrewarmInput, SubstrateViewPrewarmResult } from "../../apps/server/src/ports/review-view-hover.ts";

export async function runHoverPrewarm(input: SubstrateViewPrewarmInput, origin: string, repositoryOrigin: string,
  signal: AbortSignal, prepare: (workspace: string, changed: { head: string[]; base: string[] }, deadline: number) => Promise<SubstrateViewPrewarmResult>,
  scope: "diff" | "review-root" = "diff") {
  const workspace = await mkdtemp(`${tmpdir()}/native-hover-prewarm-`);
  const deadline = performance.now() + input.budgetMs;
  try {
    let result: SubstrateViewPrewarmResult;
    try {
      // Keep receipt identity bound to all three refs. The browser opens the head checkout only.
      const snapshot = scope === "review-root" ? { repositoryUrl: input.repositoryUrl, headSha: input.headSha } : input;
      const changed = await materializeHoverSnapshots(snapshot, repositoryOrigin, workspace,
        AbortSignal.any([signal, AbortSignal.timeout(input.budgetMs)]));
      result = await prepare(workspace, changed, deadline);
    } catch {
      result = { status: "failed", preparedRoots: 0 };
    }
    const body = { headSha: input.headSha, baseSha: input.baseSha, startSha: input.startSha, ...result };
    await poll(() => request(`${origin}/internal/substrate/view-hover/${input.runId}/result`, {
      method: "PUT", signal, body, codeOnly: true,
    }), signal);
    return result;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
