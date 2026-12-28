import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { SubstrateControlClient, SubstrateControlError } from "@ci-agent/runner/src/substrate/control.ts";
import { parseSubstrateConnection } from "./actor-reaper.ts";
import { checkReviewEgress } from "./check-egress.ts";
import { readSubstrateDeploymentConfig } from "./review-config.ts";

async function discoverAtespace(file: string) {
  const connection = parseSubstrateConnection(JSON.parse(await readFile(file, "utf8")));
  const control = new SubstrateControlClient({ ...connection, rpcTimeoutMs: 5_000 });
  try {
    const name = await control.singleAtespace();
    if (name) console.log(name);
  } catch (error) {
    // Restricted identities can have GetActor without permission to list Atespaces.
    if (!(error instanceof SubstrateControlError && [7, 12].includes(error.code))) throw error;
  } finally {
    control.close();
  }
}

async function checkControl(file: string) {
  const { cleanup: { atespace, ...connection }, review } = await readSubstrateDeploymentConfig(file);
  const control = new SubstrateControlClient({ ...connection, rpcTimeoutMs: 5_000 });
  try {
    // A missing random Actor is an expected GetActor response. Never start the reaper.
    await control.getActor({ atespace, name: "dev-agent-check-" + randomUUID() });
    console.log("Substrate Control GetActor completed. Server reached Control over verified TLS gRPC.");
  } finally {
    control.close();
  }
  if (review && process.argv.includes("--with-egress")) {
    try {
      console.log(await checkReviewEgress(process.env, "issuer"));
    } catch (error) {
      console.error((error as Error).message);
      process.exitCode = 1;
    }
  }
}

try {
  const file = process.env.SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE?.trim();
  if (!file) throw new Error();
  if (process.argv.includes("--discover-atespace")) await discoverAtespace(file);
  else await checkControl(file);
} catch (error) {
  if (error instanceof SubstrateControlError) {
    const hints: Record<number, string> = {
      7: "Check the selected Atespace and grant scoped GetActor permission to this identity.",
      12: "Check the Control gRPC route and API compatibility with Substrate v1.1.0.",
      16: "Check the mounted bearer token or client certificate and its expiry.",
    };
    console.error(error.message + ". " + (hints[error.code] ?? "Check DNS, the gateway port, TLS name, CA and HTTP/2 forwarding."));
  } else {
    console.error("Check the Substrate configuration and credential files.");
  }
  process.exitCode = 1;
}
