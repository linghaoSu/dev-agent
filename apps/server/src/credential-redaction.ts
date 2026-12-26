import { isAgentName } from "./default-agent.ts";
import {
  readCredentialTokenFields,
  type AuthConfigurableAgent,
} from "./credential-storage.ts";
import type { AppConfig } from "./config.ts";
import type { CredentialInjection } from "./credential-injection.ts";
import type { AgentName } from "@ci-agent/shared";

/** One server-side credential directory to read token values out of. */
export interface CredentialRedactionSource {
  dir: string;
  agent: AuthConfigurableAgent;
}

/**
 * The single place `secretPatternRedactionEnabled === undefined` is given a
 * meaning. Absent = on: a deployment that has never heard of the switch should
 * still get the fallback.
 */
export function patternRedactionEnabled(
  config: Pick<AppConfig, "secretPatternRedactionEnabled">,
): boolean {
  return config.secretPatternRedactionEnabled !== false;
}

/**
 * Which credential directories this run should harvest token values from.
 *
 * Keyed on WHICH DIRECTORY THE CONTAINER ACTUALLY GOT, which is always the
 * resolved injection's: a failed injection lookup no longer degrades the
 * launch to the global credentials (it is retried, then fails as a credential
 * gate / injection lookup error), so there is no global directory to harvest.
 */
export function credentialTokenSourceDirs(
  agent: AgentName,
  injection: Pick<CredentialInjection, "serverDir">,
): CredentialRedactionSource[] {
  return injection.serverDir && isAgentName(agent) ? [{ dir: injection.serverDir, agent }] : [];
}

/**
 * Reads token values from every source, tolerating failure per source.
 *
 * Failures are aggregated and reported through `onWarn` AT MOST ONCE, so the
 * caller gets a single log line without having to deduplicate. The message
 * carries counts and directory names only — never a value, which is the whole
 * point of the exercise.
 *
 * Today `readCredentialTokenFields` swallows its own IO and parse errors, so
 * the warning path is a guard rather than a common case. It stays because that
 * reader is explicitly best-effort and has changed shape before; a future
 * version that throws must not take a task's post-run redaction down with it.
 */
export async function readCredentialSecrets(
  sources: readonly CredentialRedactionSource[],
  onWarn: (message: string) => void,
): Promise<string[]> {
  if (sources.length === 0) {
    return [];
  }
  const found = new Set<string>();
  const failed: string[] = [];
  for (const source of sources) {
    try {
      for (const value of await readCredentialTokenFields(source.dir, source.agent)) {
        found.add(value);
      }
    } catch {
      failed.push(source.dir);
    }
  }
  if (failed.length > 0) {
    onWarn(`凭证 token 读取失败（${failed.length}/${sources.length} 个来源）：${failed.join(", ")}`);
  }
  return [...found];
}

/** Values present at the end of the run but not at the start. Deduplicated, order preserved. */
export function newSecretsSince(before: readonly string[], after: readonly string[]): string[] {
  const known = new Set(before);
  const fresh: string[] = [];
  for (const value of after) {
    if (!known.has(value)) {
      known.add(value);
      fresh.push(value);
    }
  }
  return fresh;
}
