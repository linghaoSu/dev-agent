import { createHash } from "node:crypto";
import type { SubstrateActorTemplateSpec, SubstrateEgressRule } from "@ci-agent/runner/src/substrate/control.ts";
import { VIEW_HOVER_AUDIENCE } from "../../ports/review-view-hover.ts";
import { VIEW_DIFF_AUDIENCE } from "./view-diff-contract.ts";

export interface ViewDiffTemplateOptions {
  atespace: string;
  workerSelector: Record<string, string>;
  resources: { cpuMillicores: number; memoryBytes: number };
  image: string;
  viewDiffOrigin: string;
  repositoryOrigin: string;
  /** Provider reference to a project-scoped GitLab read_repository Basic credential. */
  gitlabReadCredentialUri: string;
}

const trust = "/run/ci-agent-trust";

function origin(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value || !/^[a-z0-9.-]+$/.test(url.hostname)) {
    throw new Error("View diff requires an exact HTTPS origin");
  }
  return url;
}

export function buildViewDiffActorTemplate(options: ViewDiffTemplateOptions) {
  return buildViewToolTemplate(options, { name: "view-diff", env: "CI_AGENT_VIEW_DIFF", audience: VIEW_DIFF_AUDIENCE });
}

export function buildViewHoverActorTemplate(options: Omit<ViewDiffTemplateOptions, "viewDiffOrigin"> & { viewHoverOrigin: string }) {
  return buildViewToolTemplate({ ...options, viewDiffOrigin: options.viewHoverOrigin },
    { name: "view-hover", env: "CI_AGENT_VIEW_HOVER", audience: VIEW_HOVER_AUDIENCE });
}

function buildViewToolTemplate(options: ViewDiffTemplateOptions, tool: { name: string; env: string; audience: string }) {
  const { atespace, workerSelector, resources: { cpuMillicores, memoryBytes }, image, gitlabReadCredentialUri } = options;
  const viewDiff = origin(options.viewDiffOrigin);
  const repository = origin(options.repositoryOrigin);
  if (viewDiff.hostname === repository.hostname || !/^ate-secret:\/\/[a-z0-9.-]+(?:\/[A-Za-z0-9_.-]+){2,}$/.test(gitlabReadCredentialUri)
    || !/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(image) || Object.keys(workerSelector).length === 0
    || [cpuMillicores, memoryBytes].some(value => !Number.isSafeInteger(value) || value <= 0)) {
    throw new Error("View diff requires a pinned image, worker bounds and distinct HTTPS credentials");
  }
  const template: SubstrateActorTemplateSpec = {
    metadata: { atespace, name: "" },
    workerSelector: { matchLabels: Object.fromEntries(Object.entries(workerSelector).sort()) },
    resources: { limits: { cpuMillicores: String(cpuMillicores), memoryBytes: String(memoryBytes) } },
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    volumes: [{ name: "trust", systemInfo: { dataSources: [{
      trustBundle: { names: ["egress-mitm.ate.dev", "system-roots.ate.dev"], path: "roots.pem" },
    }] } }],
    containers: [{
      name: tool.name, image, securityContext: { capabilities: { drop: ["ALL"] } },
      env: [
        { name: "NODE_EXTRA_CA_CERTS", value: `${trust}/roots.pem` },
        { name: "GIT_SSL_CAINFO", value: `${trust}/roots.pem` },
        { name: tool.env + "_ORIGIN", value: viewDiff.origin },
        { name: tool.env + "_REPOSITORY_ORIGIN", value: repository.origin },
      ],
      volumeMounts: [{ name: "trust", mountPath: trust }],
    }],
  };
  const templateVersion = createHash("sha256").update(JSON.stringify(template)).digest("hex").slice(0, 40);
  const rules: SubstrateEgressRule[] = [
    { https: {
      hostnames: [viewDiff.hostname], ports: { numbers: [Number(viewDiff.port || 443)] },
      effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ",
        actorJwt: { audiences: [tool.audience], expirationSeconds: "300" } }] },
    } },
    { https: {
      hostnames: [repository.hostname], ports: { numbers: [Number(repository.port || 443)] },
      effects: { replaceHeaders: [{ header: "Authorization", prefix: "Basic ", credentialUri: gitlabReadCredentialUri }] },
    } },
  ];
  return { template: { ...template, metadata: { atespace, name: `ci-${tool.name}-${templateVersion}` } }, templateVersion, rules };
}
