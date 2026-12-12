import { randomUUID } from "node:crypto";
import { createDockerCredentialProbeOwner } from "../../apps/server/src/runtime/docker/credential-reservation.ts";

// Simulate the other console request through the same reservation path as a live Codex probe.
// No container is launched here, so the owner must release its exact unbound attempt.
export function competingProbe(db: Parameters<typeof createDockerCredentialProbeOwner>[0], credentialId: string) {
  return createDockerCredentialProbeOwner(db)({
    taskId: "fixture-" + randomUUID(), credentialId, attemptId: randomUUID(), engineId: "fixture-engine",
  }, 60_000);
}
