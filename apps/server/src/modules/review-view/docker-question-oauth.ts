import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { NextQuestionPrompt } from "./question-reads.ts";
import { chmod } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import type { PrismaClient } from "@prisma/client";
import { CODEX_EVIDENCE_MODEL } from "@ci-agent/runner/src/agents/codex.ts";
import { startDockerCodexOAuthEgress } from "@ci-agent/runner/src/docker-codex-oauth-egress.ts";
import { runDockerPrivateEvidence, type DockerPrivateEvidenceIdentity } from "@ci-agent/runner/src/docker-private-evidence.ts";

import { credentialServerDir } from "../../credential-dirs.ts";
import type { DockerPrivateQuestionAdmission } from "../../ports/review-view-question.ts";
import { createDockerCredentialProbeOwner } from "../../runtime/docker/credential-reservation.ts";
import { captureDockerCodexAccess } from "../../runtime/docker/native-reply-auth.ts";
import { createPrivateQuestionApiKeyAccess, type PrivateQuestionApiKeyDeps } from "./question-api-key.ts";

type Runner = Parameters<typeof runDockerPrivateEvidence>;

export function createDockerPrivateQuestionOAuth(deps: PrivateQuestionApiKeyDeps & {
  db: PrismaClient;
  connect?: (origin: "chatgpt.com", signal: AbortSignal) => Promise<Socket>;
}) {
  const { ownerCredential } = createPrivateQuestionApiKeyAccess(deps);
  const reserve = createDockerCredentialProbeOwner(deps.db);
  return async (admission: DockerPrivateQuestionAdmission, engineId: string, signal: AbortSignal) => {
    if (admission.model !== CODEX_EVIDENCE_MODEL) return;
    const binding = { credentialId: admission.credentialId, projectId: admission.selection.projectId, gitlabUserId: admission.gitlabUserId };
    const resolveOwner = (bounded: AbortSignal) => ownerCredential(binding, bounded, "oauth");
    const credential = await resolveOwner(signal);
    if (!credential) return;
    // Capture only while the same durable key ordinary AX and Docker writers need is held.
    const reservation = await reserve({ credentialId: credential.id, taskId: admission.taskId, attemptId: randomUUID(), engineId }, 10_000)
      .catch(error => {
        if (error?.code === "credential_in_use") return;
        throw error;
      });
    if (!reservation) return;
    const storageDir = credential.storageDir ?? credential.id;
    let snapshot;
    try {
      snapshot = await captureDockerCodexAccess(credentialServerDir(deps.config, storageDir)).catch(() => undefined);
    } finally {
      if (!await reservation.releaseUnbound()) snapshot = undefined;
    }
    if (!snapshot || signal.aborted) return;
    const auth = snapshot;

    return async (root: string, image: string, input: Runner[1], hasClaim: (identity: DockerPrivateEvidenceIdentity) => Promise<boolean>,
      verifyEvidence: (identity: DockerPrivateEvidenceIdentity, signal: AbortSignal) => Promise<boolean>, reads: NextQuestionPrompt) => {
      let bound: Readonly<DockerPrivateEvidenceIdentity> | undefined;
      const authorized = async (bounded: AbortSignal) => {
        if (!bound || !await verifyEvidence(bound, bounded)) return false;
        const current = await resolveOwner(bounded);
        return !bounded.aborted && Boolean(current && (current.storageDir ?? current.id) === storageDir);
      };
      const relay = await startDockerCodexOAuthEgress({ root, signal,
        stillCurrent: async () => Boolean(bound && await hasClaim(bound)),
        async connect(origin, bounded) {
          if (origin !== "chatgpt.com" || !await authorized(bounded)) throw new Error("Private Docker question OAuth is unavailable");
          bounded.throwIfAborted();
          if (deps.connect) return deps.connect(origin, bounded);
          const socket = createConnection({ host: origin, port: 443 });
          try { await once(socket, "connect", { signal: bounded }); return socket; }
          catch (error) { socket.destroy(); throw error; }
        } });
      // The native CLI owns its TLS connection. Only this attempt can reach the read socket.
      const readSocketPath = root + "/r";
      const lifetime = new AbortController();
      const server = createServer(async (request, response) => {
        const bounded = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(30_000)]);
        try {
          if (request.method !== "POST" || request.url !== "/read") throw new Error();
          const parts: Buffer[] = [];
          let size = 0;
          for await (const chunk of request) {
            if ((size += chunk.length) > 16 * 1024) throw new Error();
            parts.push(chunk);
          }
          if (!await authorized(bounded)) throw new Error();
          const prompt = await reads(Buffer.concat(parts).toString("utf8"), bounded);
          if (!prompt || !await authorized(bounded)) throw new Error();
          response.writeHead(200, { "Cache-Control": "no-store", Connection: "close" }).end(prompt);
        } catch {
          response.writeHead(403, { Connection: "close" }).end();
        }
      });
      server.maxConnections = 1;
      try {
        await once(server.listen(readSocketPath), "listening");
        await chmod(readSocketPath, 0o666);
        await chmod(relay.socketPath, 0o666);
        const result = await runDockerPrivateEvidence({
          image, dockerHost: "unix:///var/run/docker.sock", nativeOAuth: { socketPath: relay.socketPath, readSocketPath,
            async authorize(identity, bounded) {
              if (identity !== bound || !await authorized(bounded)) return null;
              return { ...auth, revoke: relay.close };
            } },
        }, { ...input, async claimContainer(identity) {
          if (!await input.claimContainer(identity)) return false;
          bound = identity;
          return true;
        } });
        return await authorized(signal) ? result : undefined;
      } finally {
        lifetime.abort();
        server.close();
        server.closeAllConnections();
        await relay.close();
      }
    };
  };
}
