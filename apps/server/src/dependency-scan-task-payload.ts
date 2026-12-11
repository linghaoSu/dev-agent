export const PROFILE_DEPENDENCY_SCAN_PAYLOAD_KEY = "profileDependencyScan";

export type DependencyScanKind = "manifest-sweep" | "manifest" | "symbols";

export interface DependencyScanTaskPayload {
  kind: DependencyScanKind;
  /** `manifest`: rescan even when the default branch did not move. */
  force?: boolean;
  /**
   * `symbols`: the sweep or manual scan that queued it (§2.7.7). The console
   * groups a batch under `scan:<batchTaskId>` (`taskGroupKey`).
   */
  batchTaskId?: string;
}

export function dependencyScanTaskPayload(payload: unknown): DependencyScanTaskPayload | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const value = (payload as Record<string, unknown>)[PROFILE_DEPENDENCY_SCAN_PAYLOAD_KEY];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { kind, force, batchTaskId } = value as { kind?: unknown; force?: unknown; batchTaskId?: unknown };
  if (kind !== "manifest-sweep" && kind !== "manifest" && kind !== "symbols") return undefined;
  return { kind, ...(force === true ? { force: true } : {}), ...(typeof batchTaskId === "string" && batchTaskId ? { batchTaskId } : {}) };
}
