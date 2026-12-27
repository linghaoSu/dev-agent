import { describe, expect, it } from "vitest";

import { formatTaskDiagnostics } from "../apps/web/src/task-diagnostics.ts";
import type { AgentLog } from "../packages/shared/src/index.ts";

describe("shareable task diagnostics", () => {
  it("shows the observed backend, normalized stage and safe category without a run identifier", () => {
    const text = formatTaskDiagnostics({
      agent: "codex", status: "FAILED", trigger: "SLASH_REVIEW",
      execution: { backend: "docker", runId: "private-run-reference",
        failure: { stage: "runner-start", category: "EACCES", exitCode: 126 } },
    }, []);
    expect(text).toContain("Runtime: docker\nFailure stage: runner-start\nFailure category: EACCES\nExit code: 126");
    expect(text).toContain("No recognized diagnostic events");
    expect(text).not.toContain("private-run-reference");
  });

  it("keeps recognized diagnostic events and omits private details even on matching lines", () => {
    const logs: AgentLog[] = [
      {
        id: "internal-log-id",
        taskId: "internal-task-id",
        stream: "system",
        timestamp: "2026-01-01T10:00:00.000Z",
        message: "Preparing merge request workspace https://git.example.internal/team/repository",
      },
      {
        id: "private-output",
        taskId: "internal-task-id",
        stream: "stdout",
        timestamp: "2026-01-01T10:00:00.040Z",
        message: "private source code and prompt",
      },
      {
        id: "internal-error",
        taskId: "internal-task-id",
        stream: "stderr",
        timestamp: "2026-01-01T10:00:00.100Z",
        message: "no model endpoints available given user constraints; Authorization: Bearer secret",
      },
      {
        id: "unknown-error",
        taskId: "internal-task-id",
        stream: "stderr",
        timestamp: "2026-01-01T10:00:00.120Z",
        message: "raw upstream response containing a credential",
      },
    ];

    expect(formatTaskDiagnostics({ agent: "claude", status: "FAILED", trigger: "SLASH_REVIEW" }, logs)).toBe(
      "Dev Agent diagnostics\nAgent: claude\nTrigger: SLASH_REVIEW\nStatus: FAILED\nRuntime: unknown\n\n" +
      "+0 ms [system] Preparing workspace\n+100 ms [stderr] No compatible provider model endpoint\n",
    );
  });
});
