import { setTimeout as delay } from "node:timers/promises";
import type { NativeCodexModelAuthorization, OAuthDenial } from "../../agents/codex/native-oauth-gateway.ts";
import type { AgentCredentialRecord, AgentCredentialStore } from "../../store.ts";
import type { substrateActorVerifier } from "./review-intake.ts";
import type { ReviewModelUsage } from "./review-usage.ts";
import type { AdditionalReviewProject, CodexModelState, SubstrateReviewReceipts } from "./review-receipt.ts";

export type ReviewModelDenial = OAuthDenial | "actor_invalid" | "binding_unavailable" | "handoff_full"
  | "handoff_timeout" | "lease_changed" | "credential_unavailable" | "oauth_unavailable" | "cancelled";

function sameBinding(a: CodexModelState, b: CodexModelState) {
  return a.project?.id === b.project?.id && a.project?.pathWithNamespace === b.project?.pathWithNamespace
    && a.runId === b.runId && a.taskId === b.taskId && a.model === b.model && a.credentialId === b.credentialId
    && a.targetSha === b.targetSha && a.managerKey === b.managerKey && a.native === b.native;
}

export function authorizeSubstrateCodexModel(input: {
  project: { id: number; pathWithNamespace: string };
  additional?: readonly AdditionalReviewProject[];
  verify: ReturnType<typeof substrateActorVerifier>;
  receipts: Pick<SubstrateReviewReceipts, "codexModelState">;
  store: Pick<AgentCredentialStore, "getCredential">;
  recordUsage?(binding: Pick<CodexModelState, "taskId" | "runId" | "model" | "project" | "credentialId">, usage: ReviewModelUsage): Promise<void>;
  getAuthorization(credential: AgentCredentialRecord, denied?: (reason: OAuthDenial) => void): Promise<NativeCodexModelAuthorization | undefined>;
}) {
  let waiting = 0;
  return async (token: string, cancellation?: AbortSignal, denied?: (reason: ReviewModelDenial, taskId?: string) => void) => {
    const deny = (reason: ReviewModelDenial, taskId?: string) => {
      denied?.(cancellation?.aborted ? "cancelled" : reason, taskId);
      return undefined;
    };
    const actor = await input.verify(token);
    if (!actor || cancellation?.aborted) return deny("actor_invalid");
    const read = () => input.additional?.length
      ? input.receipts.codexModelState(actor, input.project, input.additional)
      : input.receipts.codexModelState(actor, input.project);
    const binding = await read();
    if (!binding) return deny("binding_unavailable");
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
      if (waiting >= 32) return deny("handoff_full", binding.taskId);
      const deadline = AbortSignal.timeout(15_000);
      const signal = cancellation ? AbortSignal.any([cancellation, deadline]) : deadline;
      waiting++;
      try {
        for (;;) {
          try { await delay(500, undefined, { signal }); }
          catch (error) { if (signal.aborted) return deny("handoff_timeout", binding.taskId); throw error; }
          if (!await validActor() || signal.aborted) return deny(signal.aborted ? "handoff_timeout" : "actor_invalid", binding.taskId);
          const next = await read();
          if (!next || signal.aborted || !sameBinding(binding, next)) return deny(signal.aborted ? "handoff_timeout" : "lease_changed", binding.taskId);
          if (!next.detached) break;
        }
      } finally { waiting--; }
    }
    const credential = await input.store.getCredential(binding.credentialId);
    if (cancellation?.aborted || !credential || credential.agent !== "codex" || credential.method !== "oauth" || credential.disabledReason !== undefined) {
      return deny("credential_unavailable", binding.taskId);
    }
    let refusal: OAuthDenial | undefined;
    const authorization = denied
      ? await input.getAuthorization(credential, reason => { refusal = reason; })
      : await input.getAuthorization(credential);
    if (!authorization) return deny(refusal ?? "oauth_unavailable", binding.taskId);
    if (binding.detached && !await validActor()) return deny("actor_invalid", binding.taskId);
    if (!await isActive() || cancellation?.aborted) return deny("lease_changed", binding.taskId);
    const { recordUsage } = input;
    return { authorization, taskId: binding.taskId, credentialId: binding.credentialId, model: binding.model, isActive,
      ...(recordUsage ? { recordUsage: (usage: ReviewModelUsage) => recordUsage({
        taskId: binding.taskId, runId: binding.runId, model: binding.model, credentialId: binding.credentialId,
        ...(binding.project && { project: binding.project }),
      }, usage) } : {}),
    };
  };
}
