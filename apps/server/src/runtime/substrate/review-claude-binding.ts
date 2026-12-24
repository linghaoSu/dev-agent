import type { AppConfig } from "../../config.ts";
import { credentialServerDir } from "../../credential-dirs.ts";
import { readNativeClaudeApiKey } from "../../credential-storage.ts";
import type { AgentCredentialStore } from "../../store.ts";
import type { substrateActorVerifier } from "./review-intake.ts";
import type { SubstrateReviewReceipts } from "./review-receipt.ts";

export function authorizeSubstrateClaudeReview(input: {
  project: { id: number; pathWithNamespace: string };
  verify: ReturnType<typeof substrateActorVerifier>;
  receipts: Pick<SubstrateReviewReceipts, "modelBinding">;
  store: Pick<AgentCredentialStore, "getCredential">;
  config: Pick<AppConfig, "credentialsRoot">;
}) {
  return async (token: string) => {
    const actor = await input.verify(token);
    if (!actor) return;
    const bound = () => input.receipts.modelBinding(actor, input.project, "claude-apikey");
    const binding = await bound();
    if (!binding) return;
    const credential = await input.store.getCredential(binding.credentialId);
    if (!credential || credential.agent !== "claude" || credential.method !== "apikey" || credential.disabledReason !== undefined) return;
    const apiKey = await readNativeClaudeApiKey(credentialServerDir(input.config, credential.storageDir ?? credential.id));
    if (!apiKey) return;
    const isActive = async () => {
      const current = await bound();
      return current?.runId === binding.runId && current?.credentialId === binding.credentialId && current?.model === binding.model;
    };
    if (!await isActive()) return;
    return { apiKey, credentialId: binding.credentialId, model: binding.model, isActive };
  };
}
