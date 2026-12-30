import type { FastifyInstance } from "fastify";
import type { GlabClientConfig } from "../../glab-proxy-grant.ts";
import { substrateActorVerifier } from "./review-intake.ts";
import { deriveSessionIngressCapability, sealSessionIngressCapability, sessionBootRequest } from "./session-boot-proof.ts";
import type { BoundSessionBoot, SubstrateSessionBootStore } from "./session-boot-store.ts";

export const SUBSTRATE_SESSION_AUDIENCE = "dev-agent-substrate-session-v1";
export const SUBSTRATE_SESSION_BOOT_PATH = "/internal/substrate/session/bootstrap";

interface BootDependencies {
  issuer: string;
  capabilitySecret: Buffer;
  store: Pick<SubstrateSessionBootStore, "bind">;
  launch(binding: BoundSessionBoot): Promise<{
    agentAddon?: "addon-agy";
    agyOAuth?: true;
    origin: string;
    model: string;
    effort?: string;
    instructions?: string;
    resume?: string;
    inputRevision: number;
    turnSelectionVersion?: 1;
    glab?: GlabClientConfig;
  } | undefined>;
}

export function registerSubstrateSessionBoot(app: FastifyInstance, deps: BootDependencies): void {
  const verify = substrateActorVerifier(deps.issuer, undefined, SUBSTRATE_SESSION_AUDIENCE);
  void app.register(async route => {
    route.setErrorHandler((_error, _request, reply) => reply.code(503).send({ error: "Session bootstrap unavailable" }));
    route.post(SUBSTRATE_SESSION_BOOT_PATH, { bodyLimit: 4096 }, async (request, reply) => {
      const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
      const actor = token && await verify(token, reply.raw);
      if (!actor) return reply.code(401).send();
      const boot = sessionBootRequest.safeParse(request.body);
      if (!boot.success) return reply.code(400).send();
      const binding = await deps.store.bind(actor, boot.data);
      if (!binding) return reply.code(404).send();
      const launch = await deps.launch(binding);
      if (!launch) return reply.code(404).send();
      const capability = deriveSessionIngressCapability(deps.capabilitySecret, binding, binding.bootId);
      return reply.header("cache-control", "no-store").send({
        ...launch, actorUid: binding.actorUid, sessionId: binding.sessionId, generation: binding.bootId, headSha: binding.headSha,
        sealedCapability: sealSessionIngressCapability(boot.data.publicKey, capability),
      });
    });
  });
}
