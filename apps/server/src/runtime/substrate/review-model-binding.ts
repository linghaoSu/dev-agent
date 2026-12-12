import { setTimeout as delay } from "node:timers/promises";
import type { NativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
import type { AgentCredentialRecord, AgentCredentialStore } from "../../store.ts";
import type { substrateActorVerifier } from "./review-intake.ts";
import type { ReviewModelUsage } from "./review-usage.ts";
import type { CodexModelState, SubstrateReviewReceipts } from "./review-receipt.ts";

function sameBinding(a: CodexModelState, b: CodexModelState) {
  return a.runId === b.runId && a.taskId === b.taskId && a.model === b.model && a.credentialId === b.credentialId
    && a.targetSha === b.targetSha && a.managerKey === b.managerKey && a.native === b.native;
}

export function authorizeSubstrateCodexModel(input: {
  project: { id: number; pathWithNamespace: string };
  verify: ReturnType<typeof substrateActorVerifier>;
  receipts: Pick<SubstrateReviewReceipts, "codexModelState">;
  store: Pick<AgentCredentialStore, "getCredential">;
  recordUsage?(binding: { taskId: string; model: string }, usage: ReviewModelUsage): Promise<void>;
  getAuthorization(credential: AgentCredentialRecord): Promise<NativeCodexModelAuthorization | undefined>;
}) {
  let waiting = 0;
  return async (token: string, cancellation?: AbortSignal) => {
    const actor = await input.verify(token);
    if (!actor || cancellation?.aborted) return;
    const read = () => input.receipts.codexModelState(actor, input.project);
    const binding = await read();
    if (!binding) return;
    const validActor = async () => {
      const current = await input.verify(token);
      return current?.uid === actor.uid && current.name === actor.name && current.atespace === actor.atespace
        && current.epoch === actor.epoch;
    };
    const isActive = async () => {
      const current = await read();
      return !!current && !current.detached && sameBinding(binding, current);
    };
    // Startup requeues before listening, but a paused deployment queue can only resume
    // after health checks. Hold new requests here, never replay a model invocation.
    if (binding.detached) {
      if (waiting >= 32) return;
      const deadline = AbortSignal.timeout(15_000);
      const signal = cancellation ? AbortSignal.any([cancellation, deadline]) : deadline;
      waiting++;
      try {
        for (;;) {
          try { await delay(500, undefined, { signal }); }
          catch (error) { if (signal.aborted) return; throw error; }
          if (!await validActor() || signal.aborted) return;
          const next = await read();
          if (!next || signal.aborted || !sameBinding(binding, next)) return;
          if (!next.detached) break;
        }
      } finally { waiting--; }
    }
    const credential = await input.store.getCredential(binding.credentialId);
    if (cancellation?.aborted || !credential || credential.agent !== "codex" || credential.method !== "oauth" || credential.disabledReason !== undefined) return;
    const authorization = await input.getAuthorization(credential);
    if (!authorization || (binding.detached && !await validActor()) || !await isActive() || cancellation?.aborted) return;
    const { recordUsage } = input;
    return { authorization, model: binding.model, isActive,
      ...(recordUsage ? { recordUsage: (usage: ReviewModelUsage) => recordUsage({
        taskId: binding.taskId, model: binding.model,
      }, usage) } : {}),
    };
  };
}
