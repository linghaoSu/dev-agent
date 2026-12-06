import { describe, expect, it } from "vitest";
import type { AppConfig } from "../apps/server/src/config.ts";
import { assertAxSessionSandbox, type AxSessionCheckpoint } from "../apps/server/src/runtime/ax/session/runtime.ts";
import { axSessionSandboxImages } from "../apps/server/src/runtime/ax/session/oauth.ts";
import type { AxTask } from "../packages/runner/src/ax/client.ts";

// The saved-image check reads `legacyImage`, while AppConfig names the field
// `sessionLegacyImage` (!355 review). Every sandbox check in AxOAuthSessions —
// recovery, terminal resize and both reconcile resize checks — goes through
// this mapping; passing config.ax itself drops the legacy image silently.
// A database case cannot reach the reconcile branch with a legacy checkpoint:
// terminal state (and so a pending resize) is only created for a checkpoint
// that saved an immutable sandboxImage, so this pins the mapping directly.
const current = `fixture/runner@sha256:${"c".repeat(64)}`;
const legacy = `fixture/runner@sha256:${"a".repeat(64)}`;
const ref = { name: "ci-agent-session-fixture", atespace: "ci-agent" };
const checkpoint = { backend: "ax", revision: 1, phase: "running", processId: "process-1", offsets: { stdout: 0, stderr: 0 },
  execution: { task: ref, executionId: "agent-1", requestHash: "0".repeat(64), requestPath: "/workspace/input/request.json",
    directory: "/workspace/.ci-agent/executions/agent-1" } } as AxSessionCheckpoint;
const native = (image: string) => ({ apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: ref,
  spec: { image, command: ["sleep", "infinity"], debug: true } }) as unknown as AxTask;

describe("AX Session sandbox image mapping", () => {
  it("maps the configured Session legacy image onto the field the sandbox check reads", () => {
    expect(axSessionSandboxImages({ ax: { image: current, sessionLegacyImage: legacy } } as AppConfig))
      .toEqual({ image: current, legacyImage: legacy });
    expect(axSessionSandboxImages({ ax: { image: current } } as AppConfig)).toEqual({ image: current, legacyImage: undefined });
  });

  it("accepts a pre-upgrade sandbox on its legacy image only through the mapping", () => {
    const config = { ax: { image: current, sessionLegacyImage: legacy } } as AppConfig;
    expect(() => assertAxSessionSandbox(native(legacy), checkpoint, axSessionSandboxImages(config))).not.toThrow();
    expect(() => assertAxSessionSandbox(native(legacy), checkpoint, config.ax! as unknown as { image: string; legacyImage?: string }))
      .toThrow("AX Session sandbox is missing or its configuration changed");
  });
});
