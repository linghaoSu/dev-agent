import { createHash } from "node:crypto";
import { actorTemplateComparisonKey, buildReviewActorTemplate, playwrightPreviewOrigin, type ReviewActorTemplateInput } from "./review-template.ts";
import { buildViewHoverActorTemplate } from "./view-diff-template.ts";
import type { SubstrateReviewOptions, SubstrateViewHoverOptions } from "./review-config.ts";

// Cache Tags bind to an exact ActorTemplate UID. Prepare only inside a clean,
// separate instance of this template with the existing Vue prewarm policy.
// A restored consumer always keeps the ordinary review policy.
export function buildReviewStoreTemplate(input: ReviewActorTemplateInput,
  review: Pick<SubstrateReviewOptions, "project" | "model">,
  hover: SubstrateViewHoverOptions, repositoryOrigin: string) {
  const vue = hover.mixed ?? hover;
  const image = hover.mixed?.vueImage ?? hover.image;
  const browser = input.playwright;
  if (browser && (playwrightPreviewOrigin(browser.previewOrigin).hostname !== "127.0.0.1"
      || browser.image.split("@")[1] === image.split("@")[1])) {
    throw new Error("Prepared browser reviews require a distinct loopback Playwright owner");
  }
  if (!input.modelGateway || input.modelGateway.claudeImage || input.projectReferenceOrigin
      || review.model.provider !== "codex-native-oauth" || (!hover.mixed && hover.language !== "vue")
      || review.project.id !== hover.project.id || review.project.pathWithNamespace !== hover.project.pathWithNamespace
      || !vue.durableVueCache || !vue.vueRegistry || !/\/dev-agent-substrate-vue-hover-durable@sha256:/.test(image)
      || Object.values(input.images).some(value => value.split("@")[1] === image.split("@")[1])) {
    throw new Error("Prepared review store requires the same native Codex and durable Vue project");
  }
  const { template } = buildReviewActorTemplate(input);
  const producer = buildViewHoverActorTemplate({
    atespace: input.atespace, workerSelector: input.workerSelector, resources: input.resources,
    image, repositoryOrigin, viewHoverOrigin: hover.viewHoverOrigin, gitlabReadCredentialUri: hover.gitlabReadCredentialUri,
    durableVueCache: true, vueRegistry: vue.vueRegistry,
  });
  const preparer = producer.template.containers[0]!;
  const store = preparer.volumeMounts!.find(mount => mount.name === "vue-cache")!;
  const coding = template.containers.find(container => container.name === "coding-agent")!;
  // The preparer never mounts workspace, output, control, skills or Manager keys.
  template.volumes!.push({ name: store.name, durableDir: {} });
  coding.volumeMounts!.push({ ...store });
  template.containers.push({ ...preparer, name: "review-store-preparer" });
  template.volumes!.push(
    { name: "store-owner", durableDir: {} },
    { name: "store-identity", systemInfo: { dataSources: [
      { actorMetadata: { items: [{ field: 3, path: "actor-uid" }] } },
    ] } },
  );
  for (const [name, role] of [["gitlab-checkout", "checkout"], ["management", "manager"],
    ["review-store-preparer", "preparer"]] as const) {
    const container = template.containers.find(entry => entry.name === name)!;
    container.volumeMounts!.push({ name: "store-owner", mountPath: "/run/ci-agent-store-owner" },
      { name: "store-identity", mountPath: "/run/ci-agent-store-identity" });
    const directory = role === "preparer" ? "vue-hover" : "review";
    container.command = ["node", `/opt/${directory}/review-cache-gate.mjs`];
    container.args = [role, ...(role === "manager" ? container.args ?? [] : [])];
  }
  if (browser) {
    // A missing entrypoint on an older browser image must fail closed rather
    // than creating a live ready.json or browser profile on the producer.
    const owner = template.containers.find(entry => entry.name === "playwright")!;
    owner.command = ["/bin/bash", "/opt/ci-agent/substrate-playwright-start.sh"];
    owner.args = ["review-store", ...(input.testOrigins ?? [])];
    owner.volumeMounts!.push({ name: "store-owner", mountPath: "/run/ci-agent-store-owner" },
      { name: "store-identity", mountPath: "/run/ci-agent-store-identity" });
  }
  const templateVersion = createHash("sha256").update(actorTemplateComparisonKey(template)).digest("hex").slice(0, 40);
  template.metadata.name = `ci-review-${templateVersion}`;
  return { template, templateVersion, prewarmRules: producer.rules };
}
