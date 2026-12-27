import type { FastifyInstance } from "fastify";
import type { NativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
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

export async function registerSubstrateSessionModelGateway(app: FastifyInstance, options: SessionModelGatewayOptions) {
  const { issuer, credentials, sessions, getAuthorization, modelUpstream, authorizeOwner, observeQuota } = options;
  const verify = substrateActorVerifier(issuer, undefined, SUBSTRATE_SESSION_AUDIENCE);
  await registerSubstrateCodexGateway(app, {
    lane: "session", modelUpstream, ...(observeQuota ? { observeQuota } : {}), recordModelRequest: options.recordModelRequest,
    async authorize(token) {
      const actor = await verify(token);
      const binding = actor && await sessions.active(actor);
      if (!actor || !binding || !await authorizeOwner(binding)) return;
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
