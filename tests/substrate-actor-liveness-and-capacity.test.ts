import { describe, expect, it, vi } from "vitest";
import { SubstrateActorService } from "../apps/server/src/runtime/substrate/actor-service.ts";
import type { ActorRun } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import {
  buildActorResourceRequirements,
  buildReviewActorTemplate,
  DEFAULT_SUBSTRATE_ACTOR_RESOURCES,
  matchesReviewActorTemplate,
} from "../apps/server/src/runtime/substrate/review-template.ts";
import {
  parseSubstrateActorCapacityOverride,
  resolveSubstrateActorResources,
} from "../apps/server/src/runtime/substrate/actor-capacity.ts";

function makeRun(overrides?: Partial<ActorRun>): ActorRun {
  return {
    runId: "run-1",
    taskId: "task-1",
    actor: { atespace: "ci-agent", name: "ci-agent-actor-1" },
    actorTemplate: { atespace: "ci-agent", name: "ci-review-1" },
    templateVersion: "v1",
    targetSha: "a".repeat(40),
    planHash: "b".repeat(64),
    revision: 1,
    progress: { state: "running", actorUid: "11111111-1111-4111-8111-111111111111" },
    ...overrides,
  };
}

describe("SubstrateActorService.checkRunning", () => {
  it("reports alive when Actor is RUNNING or RESUMING with matching UID", async () => {
    const getActor = vi.fn().mockResolvedValueOnce({
      metadata: { atespace: "ci-agent", name: "ci-agent-actor-1", uid: "11111111-1111-4111-8111-111111111111", version: "1" },
      actorTemplate: { atespace: "ci-agent", name: "ci-review-1" },
      status: { state: 2, lastAssignedGeneration: "0" },
    }).mockResolvedValueOnce({
      metadata: { atespace: "ci-agent", name: "ci-agent-actor-1", uid: "11111111-1111-4111-8111-111111111111", version: "1" },
      actorTemplate: { atespace: "ci-agent", name: "ci-review-1" },
      status: { state: 1, lastAssignedGeneration: "0" },
    });
    const service = new SubstrateActorService({} as never, { getActor } as never);
    expect(await service.checkRunning(makeRun())).toEqual({ alive: true });
    expect(await service.checkRunning(makeRun())).toEqual({ alive: true });
  });

  it("reports not alive when Actor is missing, deleted, UID-changed, or suspended", async () => {
    const getActor = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        metadata: { atespace: "ci-agent", name: "ci-agent-actor-1", uid: "11111111-1111-4111-8111-111111111111", version: "1", deleteTime: "2026-12-23T00:00:00Z" },
        actorTemplate: { atespace: "ci-agent", name: "ci-review-1" },
        status: { state: 2, lastAssignedGeneration: "0" },
      })
      .mockResolvedValueOnce({
        metadata: { atespace: "ci-agent", name: "ci-agent-actor-1", uid: "22222222-2222-4222-8222-222222222222", version: "1" },
        actorTemplate: { atespace: "ci-agent", name: "ci-review-1" },
        status: { state: 2, lastAssignedGeneration: "0" },
      })
      .mockResolvedValueOnce({
        metadata: { atespace: "ci-agent", name: "ci-agent-actor-1", uid: "11111111-1111-4111-8111-111111111111", version: "1" },
        actorTemplate: { atespace: "ci-agent", name: "ci-review-1" },
        status: { state: 4, lastAssignedGeneration: "1" },
      });
    const service = new SubstrateActorService({} as never, { getActor } as never);
    expect((await service.checkRunning(makeRun())).alive).toBe(false);
    expect((await service.checkRunning(makeRun())).alive).toBe(false);
    expect((await service.checkRunning(makeRun())).alive).toBe(false);
    expect((await service.checkRunning(makeRun())).alive).toBe(false);
  });
});

describe("Substrate actor resource limits and online capacity overrides", () => {
  const digest = "a".repeat(64);
  const baseTemplateInput = {
    atespace: "ci-agent",
    workerSelector: { pool: "default" },
    reviewOrigin: "https://ci.example.test",
    images: {
      codex: `ghcr.io/example/codex@sha256:${digest}`,
      checkout: `ghcr.io/example/checkout@sha256:${"b".repeat(64)}`,
      manager: `ghcr.io/example/manager@sha256:${"c".repeat(64)}`,
    },
  };

  it("omits cpuMillicores when unlimited and omits resources when both limits are null", () => {
    expect(buildActorResourceRequirements({ cpuMillicores: null, memoryBytes: 8 * 1024 ** 3 })).toEqual({
      limits: { memoryBytes: String(8 * 1024 ** 3) },
    });
    expect(buildActorResourceRequirements({ cpuMillicores: null, memoryBytes: null })).toBeUndefined();

    const noCpu = buildReviewActorTemplate({
      ...baseTemplateInput,
      resources: { cpuMillicores: null, memoryBytes: 8 * 1024 ** 3 },
    });
    expect(noCpu.template.resources).toEqual({ limits: { memoryBytes: String(8 * 1024 ** 3) } });

    const unlimited = buildReviewActorTemplate({
      ...baseTemplateInput,
      resources: { cpuMillicores: null, memoryBytes: null },
    });
    expect(unlimited.template.resources).toBeUndefined();
    expect(noCpu.templateVersion).not.toBe(unlimited.templateVersion);

    // Protobuf decodes omitted int64 fields with defaults:true, longs:String as "0".
    const decodedFromWire = {
      ...noCpu.template,
      resources: { limits: { cpuMillicores: "0", memoryBytes: String(8 * 1024 ** 3) } },
    };
    expect(matchesReviewActorTemplate(decodedFromWire, noCpu.template)).toBe(true);
    const decodedUnlimited = {
      ...unlimited.template,
      resources: { limits: { cpuMillicores: "0", memoryBytes: "0" } },
    };
    expect(matchesReviewActorTemplate(decodedUnlimited, unlimited.template)).toBe(true);
  });

  it("resolves defaults to 4 cores / 8 GiB and applies online overrides cleanly", () => {
    expect(DEFAULT_SUBSTRATE_ACTOR_RESOURCES).toEqual({
      cpuMillicores: 4000,
      memoryBytes: 8 * 1024 ** 3,
    });
    expect(resolveSubstrateActorResources(undefined)).toEqual({
      cpuMillicores: 4000,
      memoryBytes: 8 * 1024 ** 3,
    });
    const parsed = parseSubstrateActorCapacityOverride({ cpuMillicores: null, memoryBytes: 12 * 1024 ** 3 });
    expect(parsed).toEqual({ cpuMillicores: null, memoryBytes: 12 * 1024 ** 3 });
    expect(resolveSubstrateActorResources({ cpuMillicores: 2000, memoryBytes: 4 * 1024 ** 3 }, parsed)).toEqual({
      cpuMillicores: null,
      memoryBytes: 12 * 1024 ** 3,
    });
    expect(parseSubstrateActorCapacityOverride({ cpuMillicores: 0 })).toBeUndefined();
    expect(parseSubstrateActorCapacityOverride({ memoryBytes: 1024 })).toBeUndefined();
  });
});
