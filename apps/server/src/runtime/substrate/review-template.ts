import { isIPv4 } from "node:net";
import { createHash } from "node:crypto";
import { SubstrateControlError, type SubstrateActorTemplateSpec, type SubstrateControlClient } from "@ci-agent/runner/src/substrate/control.ts";

export interface SubstrateActorResources {
  cpuMillicores?: number | null;
  memoryBytes?: number | null;
}

export const DEFAULT_SUBSTRATE_ACTOR_RESOURCES = {
  cpuMillicores: 4000,
  memoryBytes: 8 * 1024 * 1024 * 1024,
} as const;

export function buildActorResourceRequirements(
  resources: SubstrateActorResources | undefined,
): { limits: { cpuMillicores?: string; memoryBytes?: string } } | undefined {
  const limits: { cpuMillicores?: string; memoryBytes?: string } = {};
  if (resources?.cpuMillicores !== undefined && resources.cpuMillicores !== null) {
    limits.cpuMillicores = limit(resources.cpuMillicores);
  }
  if (resources?.memoryBytes !== undefined && resources.memoryBytes !== null) {
    limits.memoryBytes = limit(resources.memoryBytes);
  }
  return Object.keys(limits).length > 0 ? { limits } : undefined;
}

export interface ReviewActorTemplateInput {
  atespace: string;
  workerSelector: Record<string, string>;
  resources: SubstrateActorResources;
  reviewOrigin: string;
  images: { codex: string; checkout: string; manager: string };
  playwright?: { image: string; previewOrigin: string };
  /** Claude and addons share the supervisor's CI_AGENT_CLAUDE_* transport. */
  modelGateway?: { model: string; effort?: string; claudeImage?: string; agyOAuth?: boolean; agyIssuePlan?: boolean };
  testOrigins?: string[];
  projectReferenceOrigin?: string;
  skillStore?: boolean;
  checkoutSource?: "review-pack-v1";
  largeReviewScratch?: string;
}

const imagePattern = /^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$/;
const caFile = "/run/ci-agent-trust/roots.pem";

const mounts = {
  workspace: { name: "workspace", mountPath: "/workspace" },
  checkout: { name: "checkout", mountPath: "/run/ci-agent-checkout" },
  control: { name: "control", mountPath: "/run/ci-agent-control" },
  output: { name: "output", mountPath: "/run/ci-agent-output" },
  manager: { name: "manager-key", mountPath: "/run/ci-agent-manager" },
  trust: { name: "trust", mountPath: "/run/ci-agent-trust" },
  browserCommands: { name: "browser-commands", mountPath: "/run/ci-agent-browser-command" },
  browserArtifacts: { name: "browser-artifacts", mountPath: "/run/ci-agent-browser-artifacts" },
  browserFinalize: { name: "browser-finalize", mountPath: "/run/ci-agent-browser-finalize" },
};

function capabilities(...add: string[]) {
  return { capabilities: { drop: ["ALL"], add } };
}

function httpsOrigin(input: string): string {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Substrate review intake must use a plain HTTPS origin");
  }
  return url.origin;
}

function limit(value: number): string {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid Substrate review resource limit");
  return String(value);
}

export function validCredentialUri(uri: string): boolean {
  return uri.length <= 1024 && /^ate-secret:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9_.-]+){2,}$/.test(uri)
    && !uri.split("/").some(segment => segment === "." || segment === "..");
}

export function playwrightPreviewOrigin(value: string): URL {
  const url = URL.parse(value);
  if (!url || (url.protocol !== "https:" && (url.protocol !== "http:" || url.hostname !== "127.0.0.1"))
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Playwright requires an exact HTTPS preview origin or an Actor loopback HTTP origin");
  }
  return url;
}

export function buildReviewActorTemplate(input: ReviewActorTemplateInput): {
  template: SubstrateActorTemplateSpec; templateVersion: string;
} {
  const { atespace, images, workerSelector, resources } = input;
  const referenceOrigin = input.projectReferenceOrigin && httpsOrigin(input.projectReferenceOrigin);
  const projectReference = { name: "project-reference", mountPath: "/run/ci-agent-project-reference" };
  const projectInput = { name: "project-input", mountPath: "/run/ci-agent-project-input" };
  const { codex, checkout, manager } = images;
  const relay = input.testOrigins?.some(origin => !origin.endsWith(":*") && isIPv4(new URL(origin).hostname));
  const codingImage = input.modelGateway?.claudeImage ?? codex;
  const references = [codingImage, checkout, manager, ...(input.playwright ? [input.playwright.image] : [])];
  if (references.some(ref => !imagePattern.test(ref)) || new Set(references.map(ref => ref.split("@")[1])).size !== references.length) {
    throw new Error("Substrate review requires distinct digest-pinned images");
  }
  if (Object.keys(workerSelector).length === 0) throw new Error("Substrate review requires a worker pool selector");
  if (input.modelGateway && (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(input.modelGateway.model) ||
    (input.modelGateway.effort && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(input.modelGateway.effort)))) {
    throw new Error("Substrate review requires a supported model and reasoning effort");
  }
  const env = [
    { name: "NODE_EXTRA_CA_CERTS", value: caFile },
    { name: "SSL_CERT_FILE", value: caFile },
    { name: "GIT_SSL_CAINFO", value: caFile },
  ];
  const origin = httpsOrigin(input.reviewOrigin);
  const intakeEnv = [...env, { name: "CI_AGENT_REVIEW_ORIGIN", value: origin }];
  const preview = input.playwright && playwrightPreviewOrigin(input.playwright.previewOrigin);
  if (preview?.origin === origin) throw new Error("The Playwright preview origin must be separate from review intake");
  const modelEnv = input.modelGateway?.claudeImage ? [
    { name: "CI_AGENT_CLAUDE_GATEWAY_ORIGIN", value: origin },
    { name: "CI_AGENT_CLAUDE_MODEL", value: input.modelGateway.model },
    { name: "CI_AGENT_CLAUDE_EFFORT", value: input.modelGateway.effort ?? "" },
    ...(input.modelGateway.agyOAuth ? [{ name: "CI_AGENT_AGY_OAUTH", value: "1" }] : []),
    ...(input.modelGateway.agyIssuePlan ? [{ name: "DEV_AGENT_AGY_ISSUE_PLAN", value: "1" }] : []),
  ] : input.modelGateway ? [
    { name: "CI_AGENT_CODEX_GATEWAY_ORIGIN", value: origin },
    { name: "CI_AGENT_CODEX_MODEL", value: input.modelGateway.model },
    { name: "CI_AGENT_CODEX_EFFORT", value: input.modelGateway.effort ?? "" },
    { name: "CODEX_API_KEY", value: "substrate-egress-placeholder" },
  ] : [{ name: "OPENAI_API_KEY", value: "substrate-egress-placeholder" }];
  const skillMounts = input.skillStore ? [{ name: "skill-store", mountPath: "/run/ci-agent/skill-store" }] : [];
  const template: SubstrateActorTemplateSpec = {
    metadata: { atespace, name: "" },
    workerSelector: { matchLabels: workerSelector },
    ...(buildActorResourceRequirements(resources) ? { resources: buildActorResourceRequirements(resources) } : {}),
    // Volumes-only snapshots, automatic golden snapshots disabled.
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    volumes: [
      ...skillMounts.map(({ name }) => ({ name, durableDir: {} })),
      ...(referenceOrigin ? [{ name: projectReference.name, durableDir: {} }, { name: projectInput.name, durableDir: {} }] : []),
      ...["workspace", "checkout", "control", "output", mounts.manager.name,
        ...(preview ? [mounts.browserCommands.name, mounts.browserArtifacts.name, mounts.browserFinalize.name] : [])].map(name => ({ name, durableDir: {} })),
      { name: "trust", systemInfo: { dataSources: [{ trustBundle: { names: ["egress-mitm.ate.dev", "system-roots.ate.dev"], path: "roots.pem" } }] } },
    ],
    containers: [
      {
        name: "coding-agent", image: codingImage,
        env: [...env, ...(input.modelGateway?.claudeImage ? [] : [{ name: "CODEX_CA_CERTIFICATE", value: caFile }]), ...modelEnv,
          ...(referenceOrigin ? [{ name: "CI_AGENT_CODEX_PROJECT_REFERENCE", value: "1" }] : []), ...(preview ? [{ name: "CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE", value: `${mounts.browserCommands.mountPath}/ready.json` }] : [])],
        volumeMounts: [mounts.workspace, mounts.control, mounts.output, mounts.trust, ...skillMounts,
          ...(referenceOrigin ? [projectReference, projectInput] : []), ...(preview ? [mounts.browserCommands] : [])],
        securityContext: capabilities("CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID"),
      },
      {
        name: "gitlab-checkout", image: checkout,
        ...(input.checkoutSource && { command: ["node", "/opt/review/checkout.mjs"], args: input.largeReviewScratch ? ["--checkout-pack-v1", "--large-review"] : ["--checkout-pack-v1"] }),
        env: [...intakeEnv, ...(referenceOrigin ? [{ name: "CI_AGENT_PROJECT_REFERENCE_REPOSITORY_ORIGIN", value: referenceOrigin }] : [])],
        volumeMounts: [referenceOrigin ? projectReference : mounts.workspace, mounts.checkout, mounts.trust, ...skillMounts],
        securityContext: capabilities(...(referenceOrigin ? [] : ["CHOWN"])),
      },
      {
        name: "management", image: manager, env: intakeEnv,
        ...(relay ? { command: ["node", "/opt/review/manager.mjs"], args: ["--review-test-apis", JSON.stringify(input.testOrigins)] } : {}),
        volumeMounts: [mounts.checkout, mounts.control, mounts.output, mounts.trust, mounts.manager, ...(referenceOrigin ? [projectInput] : []),
          ...(preview ? [mounts.browserArtifacts, mounts.browserFinalize] : [])],
        securityContext: capabilities(),
      },
      ...(input.playwright && preview ? [{
        name: "playwright", image: input.playwright.image,
        ...(input.testOrigins?.length ? { command: ["/bin/bash", "/opt/ci-agent/substrate-playwright-start.sh"], args: input.testOrigins } : {}),
        env: [{ name: "CI_AGENT_PLAYWRIGHT_PREVIEW_ORIGIN", value: preview.origin }],
        volumeMounts: [mounts.browserCommands, mounts.browserArtifacts, mounts.browserFinalize],
        securityContext: capabilities("CHOWN", "SETGID", "SETUID"),
      }] : []),
    ],
  };
  const version = reviewActorTemplateVersion(template);
  return { template: { ...template, metadata: { atespace, name: `ci-review-${version}` } }, templateVersion: version };
}

export function reviewActorTemplateVersion(template: SubstrateActorTemplateSpec) {
  return createHash("sha256").update(actorTemplateComparisonKey(template)).digest("hex").slice(0, 40);
}

/** Only the signed Git producer can see its private worktree and receipt key. */
export function buildRebaseActorTemplate(input: ReviewActorTemplateInput, image: string) {
  if (!imagePattern.test(image) || Object.values(input.images).some(ref => ref.split("@")[1] === image.split("@")[1])) {
    throw new Error("Trusted rebase requires a dedicated digest-pinned image");
  }
  if (!input.modelGateway || input.modelGateway.claudeImage || input.playwright || input.projectReferenceOrigin) {
    throw new Error("Native rebase requires an isolated Codex workspace");
  }
  const { template, templateVersion } = buildReviewActorTemplate({
    ...input, images: { ...input.images, manager: image },
  });
  return { template: { ...template, metadata: { atespace: input.atespace, name: `ci-rebase-${templateVersion}` } }, templateVersion };
}

/** Compare known immutable fields after native response defaults are populated. */
export function matchesReviewActorTemplate(actual: SubstrateActorTemplateSpec, expected: SubstrateActorTemplateSpec): boolean {
  return actual.metadata.atespace === expected.metadata.atespace && actual.metadata.name === expected.metadata.name
    && actorTemplateComparisonKey(actual) === actorTemplateComparisonKey(expected);
}

export type ActorTemplateControl = Pick<SubstrateControlClient, "getActorTemplate" | "createActorTemplate">;

export async function ensureActorTemplate(control: ActorTemplateControl, template: SubstrateActorTemplateSpec, signal: AbortSignal) {
  let actual = await control.getActorTemplate(template.metadata, signal);
  if (!actual) {
    try { actual = await control.createActorTemplate(template, signal); }
    catch (error) {
      if (!(error instanceof SubstrateControlError) || error.code !== 6) throw error;
      actual = await control.getActorTemplate(template.metadata, signal);
    }
  }
  if (!actual || !matchesReviewActorTemplate(actual, template)) {
    throw new Error("Substrate Actor template does not match its pinned configuration");
  }
  return actual;
}

export function actorTemplateComparisonKey(spec: SubstrateActorTemplateSpec): string {
  const containers = spec.containers.map(container => [
    container.name, container.image, container.command ?? [], container.args ?? [],
    container.env?.map(item => [item.name, item.value]) ?? [],
    container.volumeMounts?.map(mount => [mount.name, mount.mountPath]) ?? [],
    [...(container.securityContext?.capabilities?.add ?? [])].sort(),
    [...(container.securityContext?.capabilities?.drop ?? [])].sort(),
    // Preserve existing template names when v1.1 process identity overrides are absent.
    ...(container.securityContext?.runAsUser != null || container.securityContext?.runAsGroup != null
      ? [container.securityContext.runAsUser, container.securityContext.runAsGroup] : []),
    ...(container.securityContext?.supplementalGroups?.length ? [[...container.securityContext.supplementalGroups].sort()] : []),
  ]);
  const volumes = spec.volumes?.map(volume => [
    volume.name, Boolean(volume.durableDir),
    volume.systemInfo?.dataSources.map(source => source.trustBundle
      ? [[...source.trustBundle.names].sort(), source.trustBundle.path]
      : source.actorMetadata?.items.map(item => [item.field, item.path]) ?? null) ?? [],
    ...(volume.image ? [volume.image.reference] : []),
  ]) ?? [];
  const resources = spec.resources?.limits;
  // Protobuf decodes omitted int64 fields with defaults:true, longs:String as "0".
  const normalizeLimit = (value: string | undefined) => (value && value !== "0" ? value : null);
  const snapshot = spec.snapshotConfig;
  return JSON.stringify([
    spec.metadata.atespace, Object.entries(spec.workerSelector?.matchLabels ?? {}).sort(),
    normalizeLimit(resources?.cpuMillicores), normalizeLimit(resources?.memoryBytes),
    snapshot?.preferredFidelity, snapshot?.goldenSnapshotConfig?.mode,
    volumes, containers,
  ]);
}
