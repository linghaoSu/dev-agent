import type { Task } from "../../apps/web/src/api.ts";

/**
 * Minimal operator-API task fixture for web unit tests.
 *
 * `apps/web/src/api.ts` derives its `Task` from `@ci-agent/shared`, so a newly
 * required server-side field breaks every web test fixture at once. Keeping the
 * base here means that fix is a single edit instead of one per test file.
 */
export function makeWebTask(patch: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    trigger: "MR_ASSIGNED_REVIEW",
    status: "PENDING",
    project: { id: 1, pathWithNamespace: "group/project" },
    agent: "codex",
    dedupeKey: "group/project:1",
    payload: {},
    createdAt: "2026-05-26T10:00:00.000Z",
    ...patch,
  };
}
