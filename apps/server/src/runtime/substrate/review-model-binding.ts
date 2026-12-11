import type { NativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
import type { AgentCredentialRecord, AgentCredentialStore } from "../../store.ts";
import type { substrateActorVerifier } from "./review-intake.ts";
import type { SubstrateReviewReceipts } from "./review-receipt.ts";

export function authorizeSubstrateCodexModel(input: {
  project: { id: number; pathWithNamespace: string };
  verify: ReturnType<typeof substrateActorVerifier>;
  receipts: Pick<SubstrateReviewReceipts, "modelBinding">;
  store: Pick<AgentCredentialStore, "getCredential">;
  getAuthorization(credential: AgentCredentialRecord): Promise<NativeCodexModelAuthorization | undefined>;
}) {
  return async (token: string) => {
    const actor = await input.verify(token);
    const binding = actor && await input.receipts.modelBinding(actor, input.project);
    if (!actor || !binding) return;
    const credential = await input.store.getCredential(binding.credentialId);
    if (!credential || credential.agent !== "codex" || credential.method !== "oauth" || credential.disabledReason !== undefined) return;
    const authorization = await input.getAuthorization(credential);
    if (!authorization) return;
    const isActive = async () => {
      const current = await input.receipts.modelBinding(actor, input.project);
      return current?.runId === binding.runId && current?.credentialId === binding.credentialId && current?.model === binding.model;
    };
    if (!await isActive()) return;
    return { authorization, model: binding.model, isActive };
  };
}
