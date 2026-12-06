import { isDeepStrictEqual } from "node:util";
import { codexControlledTransportEnvironment, type ControlledEnvironmentScope } from "../../../../docker/codex-controlled-environment.mjs";

/** The private broker marker stays in the sealed capsule. The execution
 * request can carry only the capsule's transport settings and input hash. */
export function controlledRequestEnvironment(capsule: unknown, scope: ControlledEnvironmentScope): Record<string, string> | undefined {
  const transport = codexControlledTransportEnvironment(capsule, scope);
  if (!transport) return undefined;
  const entries = Object.entries(transport).filter(([key]) => key !== "CI_AGENT_AX_SOCKS_PROXY_FILE");
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function validateControlledRequestEnvironment(actual: unknown, capsule: unknown, scope: ControlledEnvironmentScope): void {
  const expected = controlledRequestEnvironment(capsule, scope);
  if (isDeepStrictEqual(actual, expected) || (expected === undefined && isDeepStrictEqual(actual, {}))) return;
  throw new Error("invalid_controlled_task_environment");
}
