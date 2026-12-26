import { isCodingAgentAddon } from "@ci-agent/shared";
import { codingAgentAddon } from "../../coding-agent-addons.ts";
import type { AppConfig } from "../../config.ts";
import { credentialServerDir } from "../../credential-dirs.ts";
import { readAddonApiKey, readNativeClaudeApiKey } from "../../credential-storage.ts";
import type { AgentCredentialStore } from "../../store.ts";
import type { substrateActorVerifier } from "./review-intake.ts";
import type { AdditionalReviewProject, SubstrateReviewReceipts } from "./review-receipt.ts";

export function authorizeSubstrateClaudeReview(input: {
  project: { id: number; pathWithNamespace: string };
  verify: ReturnType<typeof substrateActorVerifier>;
  receipts: Pick<SubstrateReviewReceipts, "modelBinding">;
  store: Pick<AgentCredentialStore, "getCredential">;
  config: Pick<AppConfig, "credentialsRoot" | "codingAgentAddons">;
  additional?: readonly AdditionalReviewProject[];
}) {
  return async (token: string) => {
    const actor = await input.verify(token);
    if (!actor) return;
    const bound = () => input.receipts.modelBinding(actor, input.project, "claude-apikey", input.additional);
    const binding = await bound();
    if (!binding) return;
    const credential = await input.store.getCredential(binding.credentialId);
    if (!credential || credential.disabledReason !== undefined) return;
    const dir = credentialServerDir(input.config, credential.storageDir ?? credential.id);
    let apiKey: string | undefined;
    if (isCodingAgentAddon(binding.agentAddon)) {
      if (credential.agent !== binding.agentAddon || !codingAgentAddon(input.config, binding.agentAddon)?.substrateAnthropicImage ||
          (credential.method !== "apikey" && credential.method !== "oauth")) return;
      apiKey = await readAddonApiKey(dir);
    } else if (credential.agent === "claude" && credential.method === "apikey" && !binding.agentAddon) {
      apiKey = await readNativeClaudeApiKey(dir);
    }
    if (!apiKey) return;
    const isActive = async () => {
      const current = await bound();
      return current?.runId === binding.runId && current?.credentialId === binding.credentialId && current?.model === binding.model && current?.agentAddon === binding.agentAddon;
    };
    if (!await isActive()) return;
    return { apiKey, credentialId: binding.credentialId, model: binding.model, isActive };
  };
}
