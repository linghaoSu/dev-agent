import { createHash } from "node:crypto";
import { SubstrateControlError, type SubstrateControlClient, type SubstrateActorTemplateSpec } from "@ci-agent/runner/src/substrate/control.ts";
import { actorTemplateComparisonKey, buildActorResourceRequirements, type SubstrateActorResources } from "./review-template.ts";

interface SessionTemplateInput {
  atespace: string;
  workerSelector: Record<string, string>;
  resources: SubstrateActorResources;
  sessionOrigin: string;
  packProject?: { id: number; pathWithNamespace: string };
  images: { session: string; checkout: string };
}

const pinned = /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;
const trustRoot = "/run/ci-agent-trust";
const caFile = trustRoot + "/roots.pem";
const paths = {
  workspace: "/workspace", checkout: "/run/ci-agent-checkout",
  home: "/run/ci-agent-session-home", control: "/run/ci-agent-session-control", trust: trustRoot,
};
const mount = (name: keyof typeof paths) => ({ name, mountPath: paths[name] });
const capabilities = (...add: string[]) => ({ capabilities: { drop: ["ALL"], add } });

export function sessionActorTemplate(input: SessionTemplateInput): { template: SubstrateActorTemplateSpec; version: string } {
  const { atespace, workerSelector, sessionOrigin, images, resources } = input;
  const origin = URL.parse(sessionOrigin);
  if (!origin || origin.protocol !== "https:" || origin.origin !== sessionOrigin ||
    !pinned.test(images.session) || !pinned.test(images.checkout) ||
    images.session.split("@")[1] === images.checkout.split("@")[1] || Object.keys(workerSelector).length === 0) {
    throw new Error("Invalid Substrate Session template configuration");
  }
  const resourceRequirements = buildActorResourceRequirements(resources);
  const template: SubstrateActorTemplateSpec = {
    metadata: { atespace, name: "" }, workerSelector: { matchLabels: Object.fromEntries(Object.entries(workerSelector).sort()) },
    ...(resourceRequirements ? { resources: resourceRequirements } : {}),
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    volumes: [
      ...["workspace", "checkout", "home", "control"].map(name => ({ name, durableDir: {} })),
      { name: "trust", systemInfo: { dataSources: [
        { actorMetadata: { items: [{ field: 3, path: "actor-uid" }] } },
        { trustBundle: { names: ["egress-mitm.ate.dev", "system-roots.ate.dev"], path: "roots.pem" } },
      ] } },
    ],
    containers: [
      {
        name: "coding-agent", image: images.session,
        env: [{ name: "CI_AGENT_SESSION_ORIGIN", value: sessionOrigin }, { name: "NODE_EXTRA_CA_CERTS", value: caFile },
          { name: "SSL_CERT_FILE", value: caFile }],
        volumeMounts: [mount("workspace"), mount("checkout"), mount("home"), mount("control"), mount("trust")],
        securityContext: capabilities("CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID", "NET_BIND_SERVICE", "KILL"),
      },
      {
        name: "gitlab-checkout", image: images.checkout,
        ...(input.packProject && { command: ["node", "/opt/review/checkout.mjs"], args: ["--checkout-pack-v1"] }),
        env: [{ name: "CI_AGENT_SESSION_ORIGIN", value: sessionOrigin }, { name: "NODE_EXTRA_CA_CERTS", value: caFile },
          { name: "GIT_SSL_CAINFO", value: caFile }],
        volumeMounts: [mount("workspace"), mount("checkout"), mount("trust")],
        securityContext: capabilities("CHOWN"),
      },
    ],
  };
  const hash = createHash("sha256").update(actorTemplateComparisonKey(template));
  if (input.packProject) hash.update(JSON.stringify([input.packProject.id, input.packProject.pathWithNamespace]));
  const version = hash.digest("hex").slice(0, 40);
  return { version, template: { ...template, metadata: { atespace, name: `ci-session-${version}` } } };
}

export async function ensureSessionActorTemplate(control: Pick<SubstrateControlClient, "getActorTemplate" | "createActorTemplate">,
  input: SessionTemplateInput, signal: AbortSignal) {
  const { template, version } = sessionActorTemplate(input);
  let actual = await control.getActorTemplate(template.metadata, signal);
  if (!actual) {
    try { actual = await control.createActorTemplate(template, signal); }
    catch (error) {
      if (!(error instanceof SubstrateControlError) || error.code !== 6) throw error;
      actual = await control.getActorTemplate(template.metadata, signal);
    }
  }
  if (!actual || actual.metadata.atespace !== template.metadata.atespace || actual.metadata.name !== template.metadata.name ||
    actorTemplateComparisonKey(actual) !== actorTemplateComparisonKey(template)) throw new Error("Invalid native Session Actor template");
  return { actorTemplate: template.metadata, templateVersion: version };
}
