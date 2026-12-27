import { isCodingAgentAddon } from "@ci-agent/shared";
import { addonCredentialIssue, agyPatchRole, codingAgentAddon, substrateAddonGateway } from "../../coding-agent-addons.ts";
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
  agySession?: ReturnType<typeof import("./session-model-gateway.ts").authorizeSubstrateAgySession>;
  receipts: Pick<SubstrateReviewReceipts, "modelBinding">;
  store: Pick<AgentCredentialStore, "getCredential">;
  config: Pick<AppConfig, "credentialsRoot" | "codingAgentAddons">;
  additional?: readonly AdditionalReviewProject[];
}) {
  return async (token: string, gateway: ReviewApiKeyGateway = "claude-apikey") => {
    const actor = await input.verify(token);
    if (!actor) return gateway === "gemini-apikey" ? input.agySession?.(token) : undefined;
    const bound = () => input.receipts.modelBinding(actor, input.project, gateway, input.additional,
      gateway === "gemini-apikey" && agyPatchRole(input.config, "addon-agy", "MR_FIX_PLAN", input.project) === "plan");
    const binding = await bound();
    if (!binding) return;
    const credential = await input.store.getCredential(binding.credentialId);
    if (!credential || credential.disabledReason !== undefined) return;
    const dir = credentialServerDir(input.config, credential.storageDir ?? credential.id);
    const addonStillAuthorized = () => !addonCredentialIssue(input.config, credential)
      && isCodingAgentAddon(binding.agentAddon)
      && substrateAddonGateway(codingAgentAddon(input.config, binding.agentAddon))?.gateway === gateway;
    let apiKey: string | undefined;
    if (isCodingAgentAddon(binding.agentAddon)) {
      if (credential.agent !== binding.agentAddon || !addonStillAuthorized() ||
          (credential.method !== "apikey" && !(gateway === "claude-apikey" && credential.method === "oauth"))) return;
      apiKey = await readAddonApiKey(dir);
    } else if (gateway === "claude-apikey" && credential.agent === "claude" && credential.method === "apikey" && !binding.agentAddon) {
      apiKey = await readNativeClaudeApiKey(dir);
    }
    if (!apiKey) return;
    const isActive = async () => {
      const current = await bound();
      return current?.runId === binding.runId && current.taskId === binding.taskId && current.credentialId === binding.credentialId && current.model === binding.model
        && current?.agentAddon === binding.agentAddon && (!binding.agentAddon || addonStillAuthorized());
    };
    if (!await isActive()) return;
    return { apiKey, credentialId: binding.credentialId, model: binding.model, isActive };
  };
}
