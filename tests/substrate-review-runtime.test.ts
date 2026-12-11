import { describe, expect, it, vi } from "vitest";
import { parseSubstrateDeploymentConfig, reviewEgressSettings } from "../apps/server/src/runtime/substrate/review-config.ts";
import { reviewActorPlan } from "../apps/server/src/runtime/substrate/review-runtime.ts";
import { SubstrateControlError, type SubstrateActorTemplateSpec } from "../packages/runner/src/substrate/control.ts";

const cleanup = { address: "control.example.invalid:443", atespace: "trial", tokenFile: "/run/secrets/substrate-token" };
const pin = (name: string, hex: string) => `ghcr.io/example/${name}@sha256:${hex.repeat(64)}`;
const review = {
  project: { id: 17, pathWithNamespace: "example/trial" },
  reviewOrigin: "https://review.example.invalid:8443",
  workerSelector: { runtime: "gvisor" },
  resources: { cpuMillicores: 1000, memoryBytes: 1073741824 },
  images: { codex: pin("codex", "a"), checkout: pin("checkout", "b"), manager: pin("manager", "c") },
  gitlabCredentialUri: "ate-secret://k8s.io/fixtures/gitlab/read",
  model: { provider: "openai-api-key-fixture" as const, credentialUri: "ate-secret://k8s.io/fixtures/model/key" },
};

describe("Substrate review runtime composition", () => {
  it("keeps existing cleanup-only configuration and rejects mixed connection fields", () => {
    expect(parseSubstrateDeploymentConfig(cleanup)).toEqual({ cleanup });
    expect(parseSubstrateDeploymentConfig({ ...cleanup, review })).toEqual({ cleanup, review });
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, insecure: true, review })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...review, wildcardHost: "*" } })).toThrow();
    expect(() => parseSubstrateDeploymentConfig({ ...cleanup, review: { ...review, model: { ...review.model, provider: "codex-native-oauth" } } })).toThrow();
  });

  it("builds only the three exact TLS rules and uses secret references", () => {
    const gitlab = "https://gitlab.example.invalid";
    const { rules } = reviewEgressSettings(review, gitlab);
    expect(rules.map(rule => [rule.https?.hostnames, rule.https?.ports?.numbers])).toEqual([
      [["review.example.invalid"], [8443]], [["gitlab.example.invalid"], [443]], [["api.openai.com"], [443]],
    ]);
    expect(rules[0]?.https?.effects?.replaceHeaders).toEqual([{
      header: "Authorization", prefix: "Bearer ", actorJwt: { audiences: ["dev-agent-substrate-run-v1"], expirationSeconds: "300" },
    }]);
    expect(rules[1]?.https?.effects?.replaceHeaders).toEqual([{
      header: "Authorization", prefix: "Basic ", credentialUri: review.gitlabCredentialUri,
    }]);
    expect(rules[2]?.https?.effects?.replaceHeaders[0]?.credentialUri).toBe(review.model.credentialUri);
    expect(() => reviewEgressSettings(review, review.reviewOrigin)).toThrow("distinct");
    expect(() => reviewEgressSettings({ ...review, gitlabCredentialUri: "synthetic-raw-value" }, gitlab)).toThrow("secret reference");
  });

  it("reads back a concurrently created matching template and refuses changed versions on restart", async () => {
    let posted: SubstrateActorTemplateSpec | undefined;
    const createActorTemplate = vi.fn(async (template: SubstrateActorTemplateSpec) => {
      posted = template;
      throw new SubstrateControlError("CreateActorTemplate", 6);
    });
    const getActorTemplate = vi.fn(async () => posted && ({
      ...posted, metadata: { ...posted.metadata, uid: "85f6e8ef-c2a2-4cd2-b64b-460e809c5eaf", version: "1" },
    }));
    const runtime = reviewActorPlan({ getActorTemplate, createActorTemplate }, cleanup.atespace, review, "https://gitlab.example.invalid");
    const signal = new AbortController().signal;
    const plan = await runtime.plan(undefined, undefined, signal);
    expect(plan.actorTemplate).toEqual(posted?.metadata);
    expect(createActorTemplate).toHaveBeenCalledTimes(1);
    expect(getActorTemplate).toHaveBeenCalledTimes(2);
    await expect(runtime.plan(undefined, { templateVersion: "old" }, signal)).rejects.toThrow("different template version");
  });
});
