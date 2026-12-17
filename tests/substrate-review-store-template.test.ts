import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildReviewStoreTemplate } from "../apps/server/src/runtime/substrate/review-store-template.ts";
import { matchesReviewActorTemplate } from "../apps/server/src/runtime/substrate/review-template.ts";
import { loadSubstrateControlServiceDefinition, type SubstrateActorTemplateSpec } from "../packages/runner/src/substrate/control.ts";
// @ts-expect-error The three signed entrypoints use a plain ESM module.
import { activeEntry } from "../docker/substrate-review/review-cache-gate.mjs";

const pinned = (name: string, hash: string) => `ghcr.io/example/${name}@sha256:${hash.repeat(64)}`;
const resources = { cpuMillicores: 1000, memoryBytes: 1073741824 };
const workerSelector = { workload: "review" };
const input = {
  atespace: "ci-agent", workerSelector, resources, reviewOrigin: "https://reviews.example.invalid",
  modelGateway: { model: "fixture-model" },
  images: { codex: pinned("codex", "a"), checkout: pinned("checkout", "b"), manager: pinned("manager", "c") },
};
const project = { id: 1, pathWithNamespace: "test/project" };
const review = { project, model: { provider: "codex-native-oauth" as const } };
const hover = {
  project, workerSelector, resources, gitlabReadCredentialUri: "ate-secret://provider/example/credential",
  image: pinned("dev-agent-substrate-vue-hover-durable", "d"), language: "vue" as const,
  viewHoverOrigin: input.reviewOrigin, vueRegistry: "https://registry.example.invalid",
  durableVueCache: { preparerDigest: "e".repeat(64) },
};
const repository = "https://git.example.invalid";

describe("Review Vue package store", () => {
  it("separates the preparer from review data and keeps the owner outside agent mounts", () => {
    const { template, prewarmRules } = buildReviewStoreTemplate(input, review, hover, repository);
    const create = loadSubstrateControlServiceDefinition().CreateActorTemplate!;
    const wire = create.requestDeserialize(create.requestSerialize({ actorTemplate: template })) as { actorTemplate: SubstrateActorTemplateSpec };
    expect(matchesReviewActorTemplate(wire.actorTemplate, template)).toBe(true);
    expect(template.containers.map(c => [c.name, c.args, c.volumeMounts?.map(m => m.name)])).toEqual([
      ["coding-agent", undefined, ["workspace", "control", "output", "trust", "vue-cache"]],
      ["gitlab-checkout", ["checkout"], ["workspace", "checkout", "trust", "store-owner", "store-identity"]],
      ["management", ["manager"], ["checkout", "control", "output", "trust", "manager-key", "store-owner", "store-identity"]],
      ["review-store-preparer", ["preparer"], ["trust", "vue-cache", "store-owner", "store-identity"]],
    ]);
    expect(prewarmRules.map(rule => rule.https?.hostnames)).toEqual([
      ["reviews.example.invalid"], ["git.example.invalid"], ["registry.example.invalid"],
    ]);
  });

  it("allows the npm mirror and its tarball CDN on the preparer policy", () => {
    const { prewarmRules } = buildReviewStoreTemplate(input, review,
      { ...hover, vueRegistry: "https://registry.npmjs.org/" }, repository);
    expect(prewarmRules.at(-1)).toEqual({ https: {
      hostnames: ["registry.npmjs.org", "registry.npmmirror.com", "cdn.npmmirror.com"],
      ports: { numbers: [443] },
    } });
  });

  it("shares the exact template only between the loopback preparer and its own consumers", () => {
    const playwright = { image: pinned("playwright", "f"), previewOrigin: "http://127.0.0.1:4173" };
    const request = { ...input, playwright };
    const { template, templateVersion, prewarmRules } = buildReviewStoreTemplate(request, review, hover, repository);
    expect(buildReviewStoreTemplate(request, review, hover, repository).templateVersion).toBe(templateVersion);
    expect(buildReviewStoreTemplate(input, review, hover, repository).templateVersion).not.toBe(templateVersion);
    expect(buildReviewStoreTemplate(input, review, hover, repository).prewarmRules).toEqual(prewarmRules);
    const rpc = loadSubstrateControlServiceDefinition().CreateActorTemplate!;
    const wire = rpc.requestDeserialize(rpc.requestSerialize({ actorTemplate: template })) as { actorTemplate: SubstrateActorTemplateSpec };
    expect(matchesReviewActorTemplate(wire.actorTemplate, template)).toBe(true);
    const mounts = (name: string) => template.containers.find(c => c.name === name)!.volumeMounts!.map(m => m.name);
    expect(mounts("review-store-preparer")).toEqual(["trust", "vue-cache", "store-owner", "store-identity"]);
    expect(mounts("playwright")).toEqual(["browser-commands", "browser-artifacts", "browser-finalize", "store-owner", "store-identity"]);
    expect(mounts("coding-agent")).not.toContain("store-owner");
    expect(template.containers.find(c => c.name === "playwright")).toMatchObject({
      command: ["/bin/bash", "/opt/ci-agent/substrate-playwright-start.sh"], args: ["review-store"],
    });
    for (const invalid of [{ ...playwright, image: hover.image }, { ...playwright, previewOrigin: "https://external.invalid" }]) {
      expect(() => buildReviewStoreTemplate({ ...input, playwright: invalid }, review, hover, repository)).toThrow();
    }
  });

  it("refuses different projects, a non-durable cache and unrelated actor roles", () => {
    for (const other of [{ ...hover, project: { ...project, id: 2 } },
      { ...hover, project: { ...project, pathWithNamespace: "else/project" } }, { ...hover, durableVueCache: undefined }]) {
      expect(() => buildReviewStoreTemplate(input, review, other, repository)).toThrow();
    }
    expect(() => buildReviewStoreTemplate({ ...input, projectReferenceOrigin: repository }, review, hover, repository)).toThrow();
  });

  it("only starts the preparer on the producing Actor, and the review on a restored Actor", async () => {
    const directory = await mkdtemp(join(tmpdir(), "review-owner-"));
    const producer = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const consumer = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    try {
      const manager = activeEntry("manager", producer, directory);
      expect(await activeEntry("preparer", producer, directory)).toBe("./cache-entry.mjs");
      expect(await manager).toBeUndefined();
      expect(await activeEntry("checkout", producer, directory)).toBeUndefined();
      expect(await activeEntry("preparer", consumer, directory)).toBeUndefined();
      expect(await activeEntry("playwright", producer, directory)).toBeUndefined();
      expect(await activeEntry("playwright", consumer, directory)).toBe("browser-owner");
      expect(await activeEntry("manager", consumer, directory)).toBe("./manager.mjs");
      expect(await activeEntry("checkout", consumer, directory)).toBe("./checkout.mjs");
      await writeFile(join(directory, "producer"), "unknown");
      await expect(activeEntry("manager", consumer, directory)).rejects.toThrow("owner");
      await expect(activeEntry("preparer", "", directory)).rejects.toThrow("identity");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
