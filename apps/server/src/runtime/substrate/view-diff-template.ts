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
// materializeHoverSnapshots constructs a clean Git environment from SSL_CERT_FILE.
const snapshotTrust = { name: "SSL_CERT_FILE", value: `${trust}/roots.pem` };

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

export interface GoHoverNetwork { goProxy: string; goSumDb: string; }

// Keep the reserved hosts in sync with the network the Go preparer actually uses.
export function goHoverServices(go: GoHoverNetwork) {
  const proxies = go.goProxy.split(",").map(value => value.trim());
  if (proxies.at(-1) === "direct") proxies.pop();
  const sumDb = go.goSumDb.trim();
  const configuredSumDb = sumDb.split(/\s+/);
  const checkOrigin = sumDb === "off" ? undefined
    : configuredSumDb[1] || `https://${configuredSumDb[0]?.split("+")[0] || "sum.golang.org"}`;
  return { proxies, sumDb, services: [...proxies, ...(checkOrigin ? [checkOrigin] : [])] };
}

export function buildViewHoverActorTemplate(options: Omit<ViewDiffTemplateOptions, "viewDiffOrigin"> & {
  viewHoverOrigin: string;
  goNetwork?: GoHoverNetwork;
  durableGoCache?: boolean;
  durableVueCache?: boolean;
  vueRegistry?: string;
}) {
  if (options.vueRegistry !== undefined) {
    const registry = URL.parse(options.vueRegistry);
    const serviceHosts = [origin(options.viewHoverOrigin).hostname, origin(options.repositoryOrigin).hostname];
    if (!registry || registry.protocol !== "https:" || !/^[a-z0-9.-]+$/.test(registry.hostname)
      || registry.username || registry.password || registry.search || registry.hash
        || serviceHosts.includes(registry.hostname)) {
      throw new Error("Native Vue dependencies require a separate HTTPS package registry");
    }
    const packageHosts = [registry.hostname];
    if (!registry.port && registry.hostname === "registry.npmjs.org") packageHosts.push("registry.npmmirror.com");
    if (!registry.port && packageHosts.includes("registry.npmmirror.com")) packageHosts.push("cdn.npmmirror.com");
    return buildViewToolTemplate({ ...options, viewDiffOrigin: options.viewHoverOrigin }, {
      name: "view-vue-hover", env: "CI_AGENT_VIEW_HOVER", audience: VIEW_HOVER_AUDIENCE,
      ...(options.durableVueCache && {
        capabilities: ["CHOWN", "SETGID", "SETUID"],
        cacheMount: { name: "vue-cache", mountPath: "/run/ci-agent-vue-cache" },
      }),
      extraEnv: [{ name: "CI_AGENT_VUE_REGISTRY", value: registry.href }, { ...snapshotTrust },
        ...(options.durableVueCache ? [{ name: "CI_AGENT_VUE_CACHE", value: "/run/ci-agent-vue-cache" }] : [])],
      networkRules: [{ https: { hostnames: packageHosts.filter(host => !serviceHosts.includes(host)),
        ports: { numbers: [Number(registry.port || 443)] } } }],
    });
  }
  const go = options.goNetwork;
  if (!go) return buildViewToolTemplate({ ...options, viewDiffOrigin: options.viewHoverOrigin },
    { name: "view-hover", env: "CI_AGENT_VIEW_HOVER", audience: VIEW_HOVER_AUDIENCE });
  const { proxies, sumDb, services } = goHoverServices(go);
  if (!proxies.length) throw new Error("Native Go hover requires an HTTPS module proxy");
  const hosts = services.map(value => {
    const url = URL.parse(value);
    if (!url || value.includes("|") || url.protocol !== "https:" || !/^[a-z0-9.-]+$/.test(url.hostname) || url.username || url.password || url.search || url.hash
      || [origin(options.viewHoverOrigin).hostname, origin(options.repositoryOrigin).hostname].includes(url.hostname)) {
      throw new Error("Native Go module traffic must use a separate HTTPS package service");
    }
    return url;
  });
  const networkRules: SubstrateEgressRule[] = [...new Map(hosts.map(url => [url.origin, url])).values()].map(url => ({
    https: { hostnames: [url.hostname], ports: { numbers: [Number(url.port || 443)] } },
  }));
  return buildViewToolTemplate({ ...options, viewDiffOrigin: options.viewHoverOrigin }, {
    name: "view-go-hover", env: "CI_AGENT_VIEW_HOVER", audience: VIEW_HOVER_AUDIENCE, networkRules,
    ...(options.durableGoCache && {
      capabilities: ["CHOWN", "SETGID", "SETUID"],
      cacheMount: { name: "go-cache", mountPath: "/run/ci-agent-go-cache" },
    }),
    extraEnv: [{ name: "CI_AGENT_GO_PROXY", value: proxies.join(",") }, { name: "CI_AGENT_GO_SUMDB", value: sumDb },
      { ...snapshotTrust },
      ...(options.durableGoCache ? [{ name: "CI_AGENT_GO_CACHE", value: "/run/ci-agent-go-cache" }] : [])],
  });
}

function buildViewToolTemplate(options: ViewDiffTemplateOptions, tool: {
  name: string;
  env: string;
  audience: string;
  extraEnv?: Array<{ name: string; value: string }>;
  networkRules?: SubstrateEgressRule[];
  capabilities?: string[];
  cacheMount?: { name: string; mountPath: string };
}) {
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
    }] } }, ...(tool.cacheMount ? [{ name: tool.cacheMount.name, durableDir: {} }] : [])],
    containers: [{
      name: tool.name, image, securityContext: { capabilities: { drop: ["ALL"], ...(tool.capabilities && { add: tool.capabilities }) } },
      env: [
        { name: "NODE_EXTRA_CA_CERTS", value: `${trust}/roots.pem` },
        { name: "GIT_SSL_CAINFO", value: `${trust}/roots.pem` },
        { name: tool.env + "_ORIGIN", value: viewDiff.origin },
        { name: tool.env + "_REPOSITORY_ORIGIN", value: repository.origin },
        ...(tool.extraEnv ?? []),
      ],
      volumeMounts: [{ name: "trust", mountPath: trust }, ...(tool.cacheMount ? [tool.cacheMount] : [])],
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
    ...(tool.networkRules ?? []),
  ];
  return { template: { ...template, metadata: { atespace, name: `ci-${tool.name}-${templateVersion}` } }, templateVersion, rules };
}
