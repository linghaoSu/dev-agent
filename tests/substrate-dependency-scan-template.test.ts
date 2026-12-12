import { describe, expect, it } from "vitest";
import { buildDependencyScanActorTemplate } from "../apps/server/src/runtime/substrate/dependency-scan-template.ts";
import {
  parseGoDependencyScanInput, parseGoDependencyScanResult, parseIndexDependencyScanInput, parseIndexDependencyScanResult,
} from "../packages/shared/src/dependency-go-refs.ts";
import { loadSubstrateControlServiceDefinition, type SubstrateActorTemplateSpec } from "../packages/runner/src/substrate/control.ts";

const input = {
  atespace: "ci-agent",
  workerSelector: { workload: "scan", runtime: "gvisor" },
  resources: { cpuMillicores: 500, memoryBytes: 268435456 },
  image: `ghcr.io/example/go-symbols@sha256:${"a".repeat(64)}`,
  scanOrigin: "https://scans.example.invalid",
  repositoryOrigin: "https://gitlab.example.invalid:8443",
  gitlabReadCredentialUri: "ate-secret://k8s.io/default/project/gitlab/authorization",
};
const targetSha = "a".repeat(40);
const scanRequest = {
  runId: "go-scan-1", targetSha,
  repositoryUrl: `${input.repositoryOrigin}/group/project.git`,
  modules: ["internal.example.invalid/api"],
};

describe("Substrate Go symbol scan", () => {
  it("projects a single pinned Actor without a model or browser and scopes the two authentication rules", () => {
    const { template, rules, templateVersion } = buildDependencyScanActorTemplate(input);
    const create = loadSubstrateControlServiceDefinition().CreateActorTemplate!;
    const wire = create.requestDeserialize(create.requestSerialize({ actorTemplate: template })) as { actorTemplate: SubstrateActorTemplateSpec };
    expect(wire.actorTemplate.containers).toHaveLength(1);
    expect(wire.actorTemplate.containers[0]).toMatchObject({ name: "go-symbols", image: input.image });
    expect(wire.actorTemplate.volumes?.map(volume => volume.name)).toEqual(["trust"]);
    expect(rules).toEqual([
      { https: { hostnames: ["scans.example.invalid"], ports: { numbers: [443] }, effects: { replaceHeaders: [{
        header: "Authorization", prefix: "Bearer ", actorJwt: { audiences: ["dev-agent-substrate-scan-v1"], expirationSeconds: "300" },
      }] } } },
      { https: { hostnames: ["gitlab.example.invalid"], ports: { numbers: [8443] }, effects: { replaceHeaders: [{
        header: "Authorization", prefix: "Basic ", credentialUri: input.gitlabReadCredentialUri,
      }] } } },
    ]);
    expect(JSON.stringify(wire.actorTemplate)).not.toContain(input.gitlabReadCredentialUri);
    expect(buildDependencyScanActorTemplate({ ...input, workerSelector: { runtime: "gvisor", workload: "scan" } }).templateVersion)
      .toEqual(templateVersion);
    expect(() => buildDependencyScanActorTemplate({ ...input, repositoryOrigin: input.scanOrigin })).toThrow("distinct service hosts");
  });

  it("uses distinct index templates and a typed partial mixed result", () => {
    const go = buildDependencyScanActorTemplate(input);
    const typescript = buildDependencyScanActorTemplate({ ...input, analysis: "typescript" });
    const mixed = buildDependencyScanActorTemplate({ ...input, analysis: "mixed" });
    expect(new Set([go.templateVersion, typescript.templateVersion, mixed.templateVersion]).size).toBe(3);
    expect(mixed.template.containers[0]?.env).toContainEqual({ name: "CI_AGENT_SCAN_ANALYSIS", value: "mixed" });
    expect(parseIndexDependencyScanInput({ ...scanRequest, analysis: "typescript", modules: [] }, input.repositoryOrigin, "typescript"))
      .toEqual({ ...scanRequest, analysis: "typescript", modules: [] });
    expect(parseIndexDependencyScanInput({ ...scanRequest, analysis: "typescript" }, input.repositoryOrigin, "mixed")).toBeUndefined();
    expect(parseIndexDependencyScanResult({ targetSha, status: "completed", index: "failed", analysis: "mixed", files: {} }, "mixed"))
      .toEqual({ targetSha, status: "completed", index: "failed", analysis: "mixed", files: {} });
    expect(parseIndexDependencyScanResult({ targetSha, status: "completed", index: "failed", analysis: "mixed" }, "mixed")).toBeUndefined();
  });

  it("binds scan input to one read-only repository origin and returns the existing GoRefs shape", () => {
    expect(parseGoDependencyScanInput(scanRequest, input.repositoryOrigin)).toEqual(scanRequest);
    expect(parseGoDependencyScanInput({ ...scanRequest, targetSha: "main" }, input.repositoryOrigin)).toBeUndefined();
    expect(parseGoDependencyScanInput({ ...scanRequest, repositoryUrl: "https://other.example.invalid/project.git" }, input.repositoryOrigin))
      .toBeUndefined();
    const files = { "client.go": [{ spec: "internal.example.invalid/api/v1", name: "List", line: 7 }] };
    expect(parseGoDependencyScanResult({ targetSha, status: "completed", files })).toEqual({ targetSha, status: "completed", files });
    expect(parseGoDependencyScanResult({ targetSha, status: "completed", files: { "../client.go": files["client.go"] } })).toBeUndefined();
    expect(parseGoDependencyScanResult({ targetSha, status: "completed", files: { "empty.go": [{}] } })).toBeUndefined();
    expect(parseGoDependencyScanResult({ targetSha, status: "failed" })).toEqual({ targetSha, status: "failed" });
  });
});
