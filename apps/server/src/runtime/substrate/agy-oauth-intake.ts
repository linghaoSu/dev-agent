import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance } from "fastify";
import { addonCredentialIssue, agyPatchRole } from "../../coding-agent-addons.ts";
import { credentialServerDir } from "../../credential-dirs.ts";
import { readAddonAuth } from "../../credential-storage.ts";
import type { authorizeSubstrateClaudeReview } from "./review-claude-binding.ts";
import type { authorizeSubstrateAgySession } from "./session-model-gateway.ts";

type AgyOAuthOptions = Omit<Parameters<typeof authorizeSubstrateClaudeReview>[0], "agySession"> & {
  session?: Pick<Parameters<typeof authorizeSubstrateAgySession>[0], "verify" | "active" | "authorizeOwner">;
};

// The Actor JWT selects the lease. The client never chooses a task or credential ID.
export function registerSubstrateAgyOAuth(app: FastifyInstance, deps: AgyOAuthOptions) {
  const { config, store, project, receipts, session } = deps;
  app.get("/internal/substrate/claude/agy/auth", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const token = /^Bearer ([A-Za-z0-9_.-]{1,8192})$/.exec(request.headers.authorization ?? "")?.[1];
    if (!token) return reply.code(401).send();
    try {
      const review = await deps.verify(token, reply.raw);
      const terminal = review ? undefined : await session?.verify(token, reply.raw);
      if (!review && !terminal) return reply.code(401).send();
      const read = async () => {
        if (review) return receipts.modelBinding(review, project, "agy-native-oauth", deps.additional,
          agyPatchRole(config, "addon-agy", "MR_FIX_PLAN", project) === "plan");
        if (!session || !terminal) return;
        const binding = await session.active(terminal);
        if (binding?.agentAddon === "addon-agy" && await session.authorizeOwner(binding)) return binding;
      };
      const lease = await read();
      if (lease?.agentAddon !== "addon-agy") return reply.code(403).send();
      const credential = await store.getCredential(lease.credentialId);
      if (credential?.agent !== "addon-agy" || credential.method !== "oauth" || credential.addonLoginMethod !== "interactive" ||
          credential.disabledReason !== undefined || addonCredentialIssue(config, credential)) return reply.code(403).send();
      const auth = await readAddonAuth(credentialServerDir(config, credential.storageDir ?? credential.id));
      if (!auth?.agyOAuth || !isDeepStrictEqual(lease, await read())) return reply.code(403).send();
      return reply.send({ agyOAuth: auth.agyOAuth });
    } catch {
      return reply.code(503).send();
    }
  });
}
