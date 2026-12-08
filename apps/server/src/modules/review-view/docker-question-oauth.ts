import { randomUUID } from "node:crypto";
import { once } from "node:events";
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
      verifyEvidence: (identity: DockerPrivateEvidenceIdentity, signal: AbortSignal) => Promise<boolean>) => {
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
      try {
        await chmod(relay.socketPath, 0o666);
        const result = await runDockerPrivateEvidence({
          image, dockerHost: "unix:///var/run/docker.sock", nativeOAuth: { socketPath: relay.socketPath,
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
        await relay.close();
      }
    };
  };
}
