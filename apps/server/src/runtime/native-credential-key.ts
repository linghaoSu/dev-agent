import { createHash } from "node:crypto";
import type { AgentName } from "@ci-agent/shared";

/** Both backends reserve the same stored key. Legacy native auth is one
 * deployment-wide resource per agent, independent of its mount alias. */
export function nativeCredentialKey(agent: AgentName, credentialId?: string): string {
  return createHash("sha256").update(JSON.stringify([agent, credentialId ?? "legacy-native"])).digest("hex");
}

/** Controlled AX keeps an execution receipt for cleanup. Gateway executions
 * only own their own receipt, while the server owns OAuth refresh. */
export function controlledAxExecutionKey(taskId: string, credentialId?: string, gateway?: string): string {
  return gateway === "codex-native-oauth"
    ? createHash("sha256").update(JSON.stringify(["controlled-ax-codex", taskId])).digest("hex")
    : nativeCredentialKey("codex", credentialId);
}
