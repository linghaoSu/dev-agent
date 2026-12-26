import { createHash } from "node:crypto";
import type { SubstrateActorTemplateSpec, SubstrateEgressRule } from "@ci-agent/runner/src/substrate/control.ts";
import { DEPENDENCY_SCAN_AUDIENCE, type IndexScanAnalysis } from "@ci-agent/shared";
import { buildActorResourceRequirements, validCredentialUri, type SubstrateActorResources } from "./review-template.ts";

export interface DependencyScanActorTemplateInput {
  atespace: string;
  workerSelector: Record<string, string>;
  resources: SubstrateActorResources;
  image: string;
  analysis?: IndexScanAnalysis;
  scanOrigin: string;
  repositoryOrigin: string;
  /** Base64(username:token) for a project read_repository credential from Substrate's credential provider. */
  gitlabReadCredentialUri: string;
}

const trustPath = "/run/ci-agent-trust";
function httpsOrigin(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Dependency scan requires a plain HTTPS origin");
  }
  return url;
}

const goSymbols = { name: "go-symbols", originKey: "CI_AGENT_SCAN", audience: DEPENDENCY_SCAN_AUDIENCE };
type SingleReadOnlyWorkload = {
  name: string;
  originKey: string;
  audience: string;
  templateName?: string;
  environment?: Array<{ name: string; value: string }>;
};

export function buildDependencyScanActorTemplate(input: DependencyScanActorTemplateInput) {
  if (!input.analysis) return buildReadOnlyActorTemplate(input, goSymbols);
  return buildReadOnlyActorTemplate(input, {
    ...goSymbols,
    name: "index-symbols",
    templateName: `${input.analysis}-symbols`,
    environment: [{ name: "CI_AGENT_SCAN_ANALYSIS", value: input.analysis }],
  });
}

export function buildReadOnlyActorTemplate(input: DependencyScanActorTemplateInput, workload: SingleReadOnlyWorkload): {
  template: SubstrateActorTemplateSpec; rules: SubstrateEgressRule[]; templateVersion: string;
} {
  const { atespace, workerSelector, resources, image, gitlabReadCredentialUri } = input;
  const scan = httpsOrigin(input.scanOrigin);
  const repository = httpsOrigin(input.repositoryOrigin);
  if (scan.hostname === repository.hostname || !validCredentialUri(gitlabReadCredentialUri)) {
    throw new Error("Dependency scan requires distinct service hosts and a read-only repository credential");
  }
  if (!/^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/.test(image) || Object.keys(workerSelector).length === 0) {
    throw new Error("Dependency scan requires a pinned image, worker selector and positive resource limits");
  }
  const resourceRequirements = buildActorResourceRequirements(resources);
  const template: SubstrateActorTemplateSpec = {
    metadata: { atespace, name: "" },
    workerSelector: { matchLabels: Object.fromEntries(Object.entries(workerSelector).sort()) },
    ...(resourceRequirements ? { resources: resourceRequirements } : {}),
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    volumes: [{ name: "trust", systemInfo: { dataSources: [{
      trustBundle: { names: ["egress-mitm.ate.dev", "system-roots.ate.dev"], path: "roots.pem" },
    }] } }],
    containers: [{
      name: workload.name, image, securityContext: { capabilities: { drop: ["ALL"] } },
      env: [
        { name: "NODE_EXTRA_CA_CERTS", value: `${trustPath}/roots.pem` },
        { name: "GIT_SSL_CAINFO", value: `${trustPath}/roots.pem` },
        { name: workload.originKey + "_ORIGIN", value: scan.origin },
        { name: workload.originKey + "_REPOSITORY_ORIGIN", value: repository.origin },
        ...(workload.environment ?? []),
      ],
      volumeMounts: [{ name: "trust", mountPath: trustPath }],
    }],
  };
  const templateVersion = createHash("sha256").update(JSON.stringify(template)).digest("hex").slice(0, 40);
  const rules: SubstrateEgressRule[] = [
    { https: {
      hostnames: [scan.hostname], ports: { numbers: [Number(scan.port || 443)] },
      effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ",
        actorJwt: { audiences: [workload.audience], expirationSeconds: "300" } }] },
    } },
    { https: {
      hostnames: [repository.hostname], ports: { numbers: [Number(repository.port || 443)] },
      effects: { replaceHeaders: [{ header: "Authorization", prefix: "Basic ", credentialUri: gitlabReadCredentialUri }] },
    } },
  ];
  return { template: { ...template, metadata: { atespace, name: `ci-${workload.templateName ?? workload.name}-${templateVersion}` } }, rules, templateVersion };
}
