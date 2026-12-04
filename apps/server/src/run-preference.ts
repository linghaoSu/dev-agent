import type { AgentName } from "@ci-agent/shared";

import { getModelSelection, type ModelSelection } from "./model-selection.ts";
import type {
  PreferenceSettingsStore,
  RunPreferencePatch,
  RunPreferencePerAgent,
} from "./store.ts";

/**
 * Confluence of the system-scoped `RunPreference` row and the legacy files it
 * was migrated from (`models.json`, `default-agent.json`).
 *
 * The row wins field by field and the file fills the gaps. The files are
 * still authoritative when there is no store or the row mirror has degraded
 * (a failed write in this process). Nothing here throws — an unreachable database
 * must degrade a preference lookup to today's behaviour, never fail a task
 * launch or startup.
 */

export interface SystemPreferenceSource {
  store?: Pick<PreferenceSettingsStore, "getRunPreference">;
  logger?: { warn(obj: object, msg: string): void };
}

let mirrorDegraded = false;
let legacyCompared = false;
const reportedMismatches = new Set<string>();

/**
 * Warnings must survive call sites that have no logger of their own (the
 * worker, the session manager, boot) — a silent catch there hides exactly the
 * degradation operators need to see. Exported for the same reason:
 * the launch-time preference resolution in `provider-config.ts` runs under
 * those very call sites, which pass no logger either.
 */
export const preferenceWarnLogger = {
  warn(obj: object, msg: string): void {
    console.warn(`${msg} ${JSON.stringify(obj)}`);
  },
};

/**
 * True once a dual write has failed in this process. The row may now hold a
 * value the operator has already replaced through the console, and preferring
 * it would inject the stale value while the console reports success — so the
 * process falls back to the files it did write, until a restart.
 */
export function isMirrorDegraded(): boolean {
  return mirrorDegraded;
}

/** Test-only: the flag is process-wide by design and never cleared in production. */
export function resetMirrorDegradedForTests(): void {
  mirrorDegraded = false;
  legacyCompared = false;
  reportedMismatches.clear();
}

/**
 * Whether the row wins over the legacy files for this source. Exported so a
 * console read can LABEL where a value came from without re-deriving the
 * precedence rule — the values themselves must still come from
 * `resolveModelSelection` / `resolveSystemDefaultAgent`.
 */
export function systemRowPreferred(source: SystemPreferenceSource): boolean {
  return preferRow(source);
}

function preferRow(source: SystemPreferenceSource): boolean {
  return Boolean(source.store) && !mirrorDegraded;
}

async function readSystemRow(
  source: SystemPreferenceSource,
): Promise<{ defaultAgent?: AgentName; perAgent?: RunPreferencePerAgent } | undefined> {
  if (!source.store) return undefined;
  try {
    return await source.store.getRunPreference({ scopeKind: "system" });
  } catch (error) {
    (source.logger ?? preferenceWarnLogger).warn(
      { err: errorInfo(error) },
      "读取 system 运行偏好行失败，本次按旧文件处理",
    );
    return undefined;
  }
}

/**
 * The per-agent model choice a launch should use. Merging is per FIELD, not
 * per agent: the migration writes the row once, so an agent added to
 * `models.json` afterwards must not be hidden by that older row.
 *
 * `models.json` is read exactly as before — a corrupt file still throws
 * `ProviderAuthError`, because a launch that silently falls back to the CLI's
 * own default model would bill a whole task against a choice nobody made.
 */
export async function resolveModelSelection(
  source: SystemPreferenceSource,
  input: { providerAuthDir?: string },
): Promise<ModelSelection> {
  const wantRow = preferRow(source) || !legacyCompared;
  const [file, row] = await Promise.all([
    getModelSelection(input),
    wantRow ? readSystemRow(source) : undefined,
  ]);
  const rowPerAgent = row?.perAgent;
  if (!preferRow(source)) {
    // Once per process: a legacy deployment gets no value from the row, so
    // every later launch skips the database round trip entirely.
    legacyCompared = true;
    if (rowPerAgent) reportMismatch(source, file, rowPerAgent);
    return file;
  }
  if (!rowPerAgent) return file;
  const merged: ModelSelection = { ...file };
  for (const [agent, choice] of Object.entries(rowPerAgent) as [AgentName, { model?: string; effort?: string }][]) {
    const next = { ...(merged[agent] ?? {}) };
    if (choice.model) next.model = choice.model;
    if (choice.effort) next.effort = choice.effort;
    if (Object.keys(next).length > 0) merged[agent] = next;
  }
  return merged;
}

function reportMismatch(
  source: SystemPreferenceSource,
  file: ModelSelection,
  rowPerAgent: RunPreferencePerAgent,
): void {
  const logger = source.logger ?? preferenceWarnLogger;
  for (const [agent, choice] of Object.entries(rowPerAgent) as [AgentName, { model?: string; effort?: string }][]) {
    for (const field of ["model", "effort"] as const) {
      const rowValue = choice[field];
      const fileValue = file[agent]?.[field];
      if (!rowValue || rowValue === fileValue) continue;
      const key = `${agent}:${field}`;
      // Once per (agent, field) per process: this runs on every task launch.
      if (reportedMismatches.has(key)) continue;
      reportedMismatches.add(key);
      logger.warn(
        { scopeKind: "system", agent, field, rowValue, fileValue: fileValue ?? null },
        "preference.rowShadowMismatch: system 偏好行与 models.json 不一致，legacy 模式下以文件为准",
      );
    }
  }
}

/**
 * The default agent the system row asks for, and whether the caller should
 * adopt it over what the files and environment already resolved to.
 *
 * `adopt` stays false when the row merely repeats `deploymentDefault`: the
 * migration always writes the effective default, which for a deployment that
 * never touched the console is exactly the `DEFAULT_AGENT` value. Adopting
 * that snapshot would pin the environment channel shut forever and report the
 * source as "console" for a choice nobody made.
 */
export async function resolveSystemDefaultAgent(
  source: SystemPreferenceSource,
  current: AgentName,
  deploymentDefault: AgentName,
): Promise<{ agent: AgentName; adopt: boolean }> {
  if (!preferRow(source)) return { agent: current, adopt: false };
  const row = await readSystemRow(source);
  const agent = row?.defaultAgent;
  if (!agent || agent === deploymentDefault) return { agent: current, adopt: false };
  return { agent, adopt: true };
}

/**
 * Writes the same change into the system row after the legacy file write has
 * already succeeded. Returns false (and degrades this process to file-first)
 * when the row write fails: the caller keeps its response and status code,
 * because the file — still the source of truth for a legacy deployment — was
 * written.
 */
export async function mirrorSystemPreference(
  source: SystemPreferenceSource & { store?: Pick<PreferenceSettingsStore, "upsertRunPreference"> },
  patch: RunPreferencePatch,
  updatedByUserId?: number | null,
): Promise<boolean> {
  if (!source.store) return false;
  try {
    await source.store.upsertRunPreference({ scopeKind: "system" }, patch, updatedByUserId ?? undefined);
    return true;
  } catch (error) {
    mirrorDegraded = true;
    (source.logger ?? preferenceWarnLogger).warn(
      { err: errorInfo(error) },
      "写入 system 运行偏好行失败，本进程改为以旧文件为准",
    );
    return false;
  }
}

function errorInfo(error: unknown): { message: string; name?: string } {
  if (error instanceof Error) return { message: error.message, name: error.name };
  return { message: String(error) };
}
