import { describe, expect, it } from "vitest";
import { actorTemplateComparisonKey } from "../apps/server/src/runtime/substrate/review-template.ts";
import { sessionActorTemplate } from "../apps/server/src/runtime/substrate/session-template.ts";
import { loadSubstrateControlServiceDefinition, type SubstrateActorTemplateSpec } from "../packages/runner/src/substrate/control.ts";

describe("native Codex Session Actor template", () => {
  it("binds the isolated pack invocation to one exact project and separate template", () => {
    const input = { atespace: "trial", sessionOrigin: "https://sessions.example.invalid", workerSelector: { sandbox: "gvisor" },
      resources: { cpuMillicores: 1000, memoryBytes: 1024 ** 3 },
      images: { session: "registry/session@sha256:" + "a".repeat(64), checkout: "registry/checkout@sha256:" + "b".repeat(64) } };
    const packProject = { id: 18, pathWithNamespace: "example/two" };
    const pack = sessionActorTemplate({ ...input, packProject });
    expect(pack.version).not.toBe(sessionActorTemplate(input).version);
    expect(pack.version).not.toBe(sessionActorTemplate({ ...input, packProject: { ...packProject, id: 19 } }).version);
    expect(pack.version).not.toBe(sessionActorTemplate({ ...input, packProject: { ...packProject, pathWithNamespace: "example/renamed" } }).version);
    expect(pack.template.containers[1]).toMatchObject({ args: ["--checkout-pack-v1"], image: input.images.checkout });
    expect(sessionActorTemplate(input).template.containers[1]).not.toHaveProperty("args");
  });

  it("projects the Actor's UID and reserves secret control, Codex home and checkout as distinct volumes", () => {
    const { template } = sessionActorTemplate({
      atespace: "trial", sessionOrigin: "https://sessions.example.invalid", workerSelector: { sandbox: "gvisor" },
      resources: { cpuMillicores: 1000, memoryBytes: 1024 ** 3 },
      images: { session: "ghcr.io/example/session@sha256:" + "a".repeat(64), checkout: "ghcr.io/example/checkout@sha256:" + "b".repeat(64) },
    });
    const create = loadSubstrateControlServiceDefinition().CreateActorTemplate!;
    const wire = create.requestDeserialize(create.requestSerialize({ actorTemplate: template })) as { actorTemplate: SubstrateActorTemplateSpec };
    expect(actorTemplateComparisonKey(wire.actorTemplate)).toBe(actorTemplateComparisonKey(template));
    expect(template.containers.map(container => [container.name, container.volumeMounts?.map(mount => mount.name)])).toEqual([
      ["coding-agent", ["workspace", "checkout", "home", "control", "trust"]],
      ["gitlab-checkout", ["workspace", "checkout", "trust"]],
    ]);
    expect(template.volumes?.at(-1)?.systemInfo?.dataSources[0]).toEqual({
      actorMetadata: { items: [{ field: 3, path: "actor-uid" }] },
    });
    wire.actorTemplate.volumes!.at(-1)!.systemInfo!.dataSources[0]!.actorMetadata!.items[0]!.path = "actor-name";
    expect(actorTemplateComparisonKey(wire.actorTemplate)).not.toBe(actorTemplateComparisonKey(template));
  });
});
