import { describe, expect, it } from "vitest";
import { buildRebaseActorTemplate, buildReviewActorTemplate, matchesReviewActorTemplate } from "../apps/server/src/runtime/substrate/review-template.ts";
import { loadSubstrateControlServiceDefinition, type SubstrateActorTemplateSpec } from "../packages/runner/src/substrate/control.ts";

const pinned = (name: string, hash: string) => `ghcr.io/example/${name}@sha256:${hash.repeat(64)}`;
const input = {
  atespace: "ci-agent",
  workerSelector: { workload: "review", runtime: "gvisor" },
  resources: { cpuMillicores: 1000, memoryBytes: 1073741824 },
  reviewOrigin: "https://reviews.example.invalid",
  images: { codex: pinned("codex", "a"), checkout: pinned("checkout", "b"), manager: pinned("manager", "c") },
};

describe("Substrate review ActorTemplate", () => {
  it("round-trips the three pinned containers and separated volume contracts over the native wire projection", () => {
    const { template } = buildReviewActorTemplate(input);
    const create = loadSubstrateControlServiceDefinition().CreateActorTemplate!;
    const wire = create.requestDeserialize(create.requestSerialize({ actorTemplate: template })) as { actorTemplate: SubstrateActorTemplateSpec };
    expect(matchesReviewActorTemplate(wire.actorTemplate, template)).toBe(true);
    expect(wire.actorTemplate.snapshotConfig).toEqual({ preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } });
    expect(wire.actorTemplate.containers.map(container => [
      container.name, container.image, container.volumeMounts?.map(mount => mount.name),
    ])).toEqual([
      ["coding-agent", input.images.codex, ["workspace", "control", "output", "trust"]],
      ["gitlab-checkout", input.images.checkout, ["workspace", "checkout", "trust"]],
      ["management", input.images.manager, ["checkout", "control", "output", "trust", "manager-key"]],
    ]);
    expect(wire.actorTemplate.volumes?.find(volume => volume.name === "manager-key")?.durableDir).toEqual({});
    expect(wire.actorTemplate.containers[2]?.volumeMounts?.find(mount => mount.name === "manager-key")?.mountPath)
      .toEqual("/run/ci-agent-manager");
    expect(wire.actorTemplate.volumes?.find(volume => volume.name === "trust")?.systemInfo?.dataSources[0]?.trustBundle)
      .toEqual({ names: ["egress-mitm.ate.dev", "system-roots.ate.dev"], path: "roots.pem" });
  });

  it("distinguishes v1.1 process identity overrides from an image's default user", () => {
    const { template } = buildReviewActorTemplate(input);
    const rpc = loadSubstrateControlServiceDefinition().GetActorTemplate!;
    for (const override of [{ runAsUser: 0, runAsGroup: 0 }, { supplementalGroups: [1000] }]) {
      const actual = structuredClone(template);
      Object.assign(actual.containers[0]!.securityContext!, override);
      const wire = rpc.responseDeserialize(rpc.responseSerialize(actual)) as SubstrateActorTemplateSpec;
      expect(matchesReviewActorTemplate(wire, template)).toBe(false);
    }
  });

  it("limits the project skill mount to checkout and the coding agent", () => {
    const { template, templateVersion } = buildReviewActorTemplate({ ...input, skillStore: true });
    expect(templateVersion).not.toBe(buildReviewActorTemplate(input).templateVersion);
    expect(template.volumes).toContainEqual({ name: "skill-store", durableDir: {} });
    expect(template.containers.filter(container => container.volumeMounts?.some(mount =>
      mount.name === "skill-store" && mount.mountPath === "/run/ci-agent/skill-store")).map(container => container.name))
      .toEqual(["coding-agent", "gitlab-checkout"]);
  });

  it("keeps the profile reference, scratch space and management input on their intended containers", () => {
    const { template, templateVersion } = buildReviewActorTemplate({ ...input, projectReferenceOrigin: "https://git.example.test" });
    expect(templateVersion).not.toBe(buildReviewActorTemplate(input).templateVersion);
    expect(template.containers.map(container => [container.name, container.volumeMounts?.map(mount => mount.name)])).toEqual([
      ["coding-agent", ["workspace", "control", "output", "trust", "project-reference", "project-input"]],
      ["gitlab-checkout", ["project-reference", "checkout", "trust"]],
      ["management", ["checkout", "control", "output", "trust", "manager-key", "project-input"]],
    ]);
    expect(template.containers[0]?.env).toContainEqual({ name: "CI_AGENT_CODEX_PROJECT_REFERENCE", value: "1" });
    expect(template.containers[1]?.env).toContainEqual({ name: "CI_AGENT_PROJECT_REFERENCE_REPOSITORY_ORIGIN", value: "https://git.example.test" });
    expect(template.containers[1]?.securityContext?.capabilities?.add).toEqual([]);
  });

  it("changes the immutable template version for a changed image and tolerates selector key order", () => {
    const current = buildReviewActorTemplate(input);
    const reordered = buildReviewActorTemplate({ ...input, workerSelector: { runtime: "gvisor", workload: "review" } });
    const changed = buildReviewActorTemplate({ ...input, images: { ...input.images, codex: pinned("codex", "d") } });
    expect(reordered.templateVersion).toEqual(current.templateVersion);
    expect(changed.template.metadata.name).not.toEqual(current.template.metadata.name);
    const sameNameDifferentSpec = { ...changed.template, metadata: current.template.metadata };
    expect(matchesReviewActorTemplate(sameNameDifferentSpec, current.template)).toBe(false);
  });

  it("adds Playwright only for the selected template and isolates browser commands, artifacts and secrets", () => {
    const browser = { image: pinned("browser", "d"), previewOrigin: "http://127.0.0.1:8080" };
    const { template, templateVersion } = buildReviewActorTemplate({ ...input, playwright: browser });
    expect(templateVersion).not.toBe(buildReviewActorTemplate(input).templateVersion);
    expect(templateVersion).not.toBe(buildReviewActorTemplate({ ...input, playwright: { ...browser, image: pinned("browser", "e") } }).templateVersion);
    expect(templateVersion).not.toBe(buildReviewActorTemplate({ ...input, playwright: { ...browser, previewOrigin: "https://preview.example.invalid" } }).templateVersion);
    const create = loadSubstrateControlServiceDefinition().CreateActorTemplate!;
    const wire = create.requestDeserialize(create.requestSerialize({ actorTemplate: template })) as { actorTemplate: SubstrateActorTemplateSpec };
    expect(matchesReviewActorTemplate(wire.actorTemplate, template)).toBe(true);
    expect(template.containers.map(container => [container.name, container.volumeMounts?.map(mount => mount.name)])).toEqual([
      ["coding-agent", ["workspace", "control", "output", "trust", "browser-commands"]],
      ["gitlab-checkout", ["workspace", "checkout", "trust"]],
      ["management", ["checkout", "control", "output", "trust", "manager-key", "browser-artifacts", "browser-finalize"]],
      ["playwright", ["browser-commands", "browser-artifacts", "browser-finalize"]],
    ]);
    const oauth = buildReviewActorTemplate({ ...input, playwright: browser, modelGateway: { model: "fixture-model" } }).template;
    expect(oauth.containers[0]?.env).toEqual(expect.arrayContaining([
      { name: "CODEX_CA_CERTIFICATE", value: "/run/ci-agent-trust/roots.pem" },
      { name: "CI_AGENT_CODEX_MODEL", value: "fixture-model" },
      { name: "CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE", value: "/run/ci-agent-browser-command/ready.json" },
    ]));
    expect(template.containers[3]).toMatchObject({
      image: browser.image, env: [{ name: "CI_AGENT_PLAYWRIGHT_PREVIEW_ORIGIN", value: browser.previewOrigin }],
    });
  });

  it("rejects ambiguous pool selection, mutable images and non-origin bootstrap input", () => {
    expect(() => buildReviewActorTemplate({ ...input, workerSelector: {} })).toThrow("worker pool selector");
    expect(() => buildReviewActorTemplate({ ...input, reviewOrigin: "https://reviews.example.invalid/other" })).toThrow("HTTPS origin");
    expect(() => buildReviewActorTemplate({ ...input, images: { ...input.images, codex: "ghcr.io/example/codex:latest" } }))
      .toThrow("digest-pinned");
    expect(() => buildReviewActorTemplate({ ...input, playwright: { image: input.images.codex, previewOrigin: "http://127.0.0.1:8080" } }))
      .toThrow("distinct digest-pinned");
    expect(() => buildReviewActorTemplate({ ...input, playwright: { image: pinned("browser", "d"), previewOrigin: "http://preview.example.invalid" } }))
      .toThrow("exact HTTPS preview");
  });
});

it("isolates the trusted rebase producer from all coding and preview workloads", () => {
  const image = pinned("rebase", "e");
  const { template } = buildRebaseActorTemplate({ ...input, modelGateway: { model: "fixture" } }, image);
  const create = loadSubstrateControlServiceDefinition().CreateActorTemplate!;
  const wire = create.requestDeserialize(create.requestSerialize({ actorTemplate: template })) as { actorTemplate: SubstrateActorTemplateSpec };
  expect(matchesReviewActorTemplate(wire.actorTemplate, template)).toBe(true);
  expect(template.containers).toHaveLength(3);
  const manager = template.containers.find(c => c.name === "management")!;
  expect(manager.image).toBe(image);
  expect(manager.volumeMounts!.map(m => m.name)).not.toContain("workspace");
  for (const c of template.containers.filter(c => c.name !== "management")) {
    expect(c.volumeMounts!.map(m => m.name)).not.toContain("manager-key");
  }
  expect(() => buildRebaseActorTemplate(input, image)).toThrow("isolated Codex");
  expect(() => buildRebaseActorTemplate(input, input.images.manager)).toThrow("dedicated");
});
