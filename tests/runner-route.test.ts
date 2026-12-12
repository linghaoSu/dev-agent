import { describe, expect, it } from "vitest";

import type { Task } from "../packages/shared/src/index.ts";
import { payloadWithoutProviderPreResolved } from "../apps/server/src/provider-config.ts";
import { payloadWithRunnerRoute, savedRunnerRoute } from "../apps/server/src/runner-route.ts";
const axExecution = { backend: "ax", revision: 1, phase: "running", offsets: { stdout: 0, stderr: 0 } } as unknown as Task["runnerExecution"];
describe("saved runner routes", () => {
  it("writes and reads runnerRoute, treats AX records as AX, and a rerun drops it", () => {
    const payload = payloadWithRunnerRoute({ providerRequest: { agent: "codex" } }, "docker");
    expect(payload).toEqual({ providerRequest: { agent: "codex" }, runnerRoute: "docker" });
    expect(savedRunnerRoute({ payload })).toBe("docker");
    expect(payloadWithRunnerRoute(undefined, "ax")).toEqual({ runnerRoute: "ax" });
    expect(savedRunnerRoute({ payload: {}, runnerExecution: axExecution })).toBe("ax");
    expect(savedRunnerRoute({ payload: [] })).toBeUndefined();
    expect(payloadWithoutProviderPreResolved(payload)).toEqual({ providerRequest: { agent: "codex" } });
  });
});
