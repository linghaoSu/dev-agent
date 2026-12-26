import { isCodingAgentAddon } from "@ci-agent/shared";
import { addonCredentialIssue, codingAgentAddon, substrateAddonGateway } from "../../coding-agent-addons.ts";
import type { AppConfig } from "../../config.ts";
import { credentialServerDir } from "../../credential-dirs.ts";
import { readAddonApiKey, readNativeClaudeApiKey } from "../../credential-storage.ts";
import type { AgentCredentialStore } from "../../store.ts";
import type { substrateActorVerifier } from "./review-intake.ts";
import type { AdditionalReviewProject, SubstrateReviewReceipts } from "./review-receipt.ts";

export type ReviewApiKeyGateway = "claude-apikey" | "gemini-apikey";

export function authorizeSubstrateClaudeReview(input: {
  project: { id: number; pathWithNamespace: string };
  verify: ReturnType<typeof substrateActorVerifier>;
  receipts: Pick<SubstrateReviewReceipts, "modelBinding">;
  store: Pick<AgentCredentialStore, "getCredential">;
  config: Pick<AppConfig, "credentialsRoot" | "codingAgentAddons">;
  additional?: readonly AdditionalReviewProject[];
}) {
  return async (token: string, gateway: ReviewApiKeyGateway = "claude-apikey") => {
    const actor = await input.verify(token);
    if (!actor) return;
    const bound = () => input.receipts.modelBinding(actor, input.project, gateway, input.additional);
    const binding = await bound();
    if (!binding) return;
    const credential = await input.store.getCredential(binding.credentialId);
    if (!credential || credential.disabledReason !== undefined) return;
    const dir = credentialServerDir(input.config, credential.storageDir ?? credential.id);
    let apiKey: string | undefined;
    if (isCodingAgentAddon(binding.agentAddon)) {
      const addon = codingAgentAddon(input.config, binding.agentAddon);
      if (credential.agent !== binding.agentAddon || addonCredentialIssue(input.config, credential) ||
          substrateAddonGateway(addon)?.gateway !== gateway ||
          (credential.method !== "apikey" && !(gateway === "claude-apikey" && credential.method === "oauth"))) return;
      apiKey = await readAddonApiKey(dir);
    } else if (gateway === "claude-apikey" && credential.agent === "claude" && credential.method === "apikey" && !binding.agentAddon) {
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
