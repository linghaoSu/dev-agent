import type { FastifyInstance } from "fastify";
import type { NativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
import { addonCredentialIssue } from "../../coding-agent-addons.ts";
import type { AppConfig } from "../../config.ts";
import { credentialServerDir } from "../../credential-dirs.ts";
import { readAddonApiKey } from "../../credential-storage.ts";
import { registerSubstrateCodexGateway } from "../../http/gateway-proxy.ts";
import type { AgentCredentialRecord, AgentCredentialStore } from "../../store.ts";
import { substrateActorVerifier } from "./review-intake.ts";
import { SUBSTRATE_SESSION_AUDIENCE } from "./session-boot-intake.ts";
import type { SubstrateSessionModelStore } from "./session-model-store.ts";

interface SessionModelGatewayOptions {
  issuer: string;
  credentials: Pick<AgentCredentialStore, "getCredential">;
  sessions: Pick<SubstrateSessionModelStore, "active">;
  authorizeOwner(scope: { taskId: string; sessionId: string; gitlabUserId: number }): Promise<boolean>;
  getAuthorization(credential: AgentCredentialRecord): Promise<NativeCodexModelAuthorization | undefined>;
  modelUpstream: Parameters<typeof registerSubstrateCodexGateway>[1]["modelUpstream"];
  observeQuota?: Parameters<typeof registerSubstrateCodexGateway>[1]["observeQuota"];
  recordModelRequest?: Parameters<typeof registerSubstrateCodexGateway>[1]["recordModelRequest"];
}

/** The Gemini endpoint is shared. A Session JWT can only spend this Actor's live, project-bound terminal lease. */
export function authorizeSubstrateAgySession(options: Pick<SessionModelGatewayOptions, "authorizeOwner" | "credentials"> & {
  config: Pick<AppConfig, "credentialsRoot" | "codingAgentAddons">;
  verify: ReturnType<typeof substrateActorVerifier>;
  active: SubstrateSessionModelStore["active"];
}) {
  return async (token: string) => {
    const actor = await options.verify(token);
    const binding = actor && await options.active(actor);
    if (!actor || binding?.agentAddon !== "addon-agy" || !await options.authorizeOwner(binding)) return;
    const credential = await options.credentials.getCredential(binding.credentialId);
    if (credential?.agent !== "addon-agy" || credential.method !== "apikey" ||
        credential.disabledReason !== undefined || addonCredentialIssue(options.config, credential)) return;
    const apiKey = await readAddonApiKey(credentialServerDir(options.config, credential.storageDir ?? credential.id));
    if (!apiKey) return;
    const isActive = async () => {
      const [current, live] = await Promise.all([options.active(actor), options.credentials.getCredential(binding.credentialId)]);
      return current?.agentAddon === "addon-agy" && current.sessionId === binding.sessionId && current.bootId === binding.bootId &&
        current.credentialId === binding.credentialId && current.model === binding.model && current.taskId === binding.taskId &&
        current.gitlabUserId === binding.gitlabUserId && current.targetSha === binding.targetSha &&
        !!live && live.agent === "addon-agy" && live.method === "apikey" && live.disabledReason === undefined &&
        live.storageDir === credential.storageDir && live.fingerprint === credential.fingerprint &&
        !addonCredentialIssue(options.config, live) && await options.authorizeOwner(current);
    };
    return { apiKey, model: binding.model, credentialId: binding.credentialId, isActive };
  };
}

export async function registerSubstrateSessionModelGateway(app: FastifyInstance, options: SessionModelGatewayOptions) {
  const { issuer, credentials, sessions, getAuthorization, modelUpstream, authorizeOwner, observeQuota } = options;
  const verify = substrateActorVerifier(issuer, undefined, SUBSTRATE_SESSION_AUDIENCE);
  await registerSubstrateCodexGateway(app, {
    lane: "session", modelUpstream, ...(observeQuota ? { observeQuota } : {}), recordModelRequest: options.recordModelRequest,
    async authorize(token) {
      const actor = await verify(token);
      const binding = actor && await sessions.active(actor);
      if (!actor || !binding || binding.agentAddon || !await authorizeOwner(binding)) return;
      const credential = await credentials.getCredential(binding.credentialId);
      if (!credential || credential.agent !== "codex" || credential.method !== "oauth" || credential.disabledReason !== undefined) return;
      const authorization = await getAuthorization(credential);
      if (!authorization) return;
      const isActive = async () => {
        const current = await sessions.active(actor);
        return current?.sessionId === binding.sessionId && current?.bootId === binding.bootId &&
          current.credentialId === binding.credentialId && current.model === binding.model && await authorizeOwner(binding);
      };
      if (await isActive()) return { authorization, taskId: binding.taskId, credentialId: binding.credentialId, model: binding.model, isActive };
    },
  });
}
