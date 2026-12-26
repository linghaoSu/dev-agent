import { randomUUID } from "node:crypto";
import { SubstrateControlClient, SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import { readSubstrateDeploymentConfig } from "./review-config.ts";

try {
  const file = process.env.SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE?.trim();
  if (!file) throw new Error();
  const { cleanup: { atespace, ...connection } } = await readSubstrateDeploymentConfig(file);
  const control = new SubstrateControlClient({ ...connection, rpcTimeoutMs: 5_000 });
  try {
    // A missing random Actor is an expected GetActor response. Never start the reaper.
    await control.getActor({ atespace, name: "dev-agent-check-" + randomUUID() });
    console.log("Substrate Control GetActor completed.");
  } finally {
    control.close();
  }
} catch (error) {
  console.error(error instanceof SubstrateControlError ? error.message : "Check the Substrate configuration and credential files.");
  process.exitCode = 1;
}
