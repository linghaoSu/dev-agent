import { createHash } from "node:crypto";
import type { SubstrateActorTemplateSpec, SubstrateEgressRule } from "@ci-agent/runner/src/substrate/control.ts";
import { actorTemplateComparisonKey } from "./review-template.ts";
import type { SubstrateReviewOptions } from "./review-config.ts";

export const PRIVATE_QUESTION_AUDIENCE = "dev-agent-substrate-private-question-v1";
const trustPath = "/run/ci-agent-trust";

export function buildPrivateQuestionActorPlan(atespace: string,
  review: Pick<SubstrateReviewOptions, "workerSelector" | "resources" | "reviewOrigin">,
  codexImage: string) {
  const relay = URL.parse(review.reviewOrigin);
  if (!relay || relay.protocol !== "https:" || relay.href !== relay.origin + "/" || !/^[a-z0-9.-]+$/.test(relay.hostname)) {
    throw new Error("Private questions require an exact HTTPS relay origin");
  }
  if (!/^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$/.test(codexImage) || !Object.keys(review.workerSelector).length) {
    throw new Error("Private questions require a pinned Codex image and worker pool");
  }
  const template: SubstrateActorTemplateSpec = {
    metadata: { atespace, name: "" },
    workerSelector: { matchLabels: review.workerSelector },
    resources: { limits: {
      cpuMillicores: String(review.resources.cpuMillicores), memoryBytes: String(review.resources.memoryBytes),
    } },
    snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
    volumes: [
      // v1.0.1 projects an empty read-only directory when no data sources are requested.
      { name: "workspace", systemInfo: { dataSources: [] } },
      { name: "trust", systemInfo: { dataSources: [{ trustBundle: { names: ["egress-mitm.ate.dev", "system-roots.ate.dev"], path: "roots.pem" } }] } },
    ],
    containers: [{
      name: "coding-agent", image: codexImage,
      command: ["/usr/bin/setpriv"],
      args: ["--reuid=65534", "--regid=65534", "--clear-groups", "--no-new-privs", "--", "/opt/ci-agent/private-question/entrypoint.mjs"],
      env: [{ name: "CI_AGENT_REVIEW_ORIGIN", value: relay.origin },
        { name: "NODE_EXTRA_CA_CERTS", value: `${trustPath}/roots.pem` }],
      volumeMounts: [{ name: "workspace", mountPath: "/workspace" }, { name: "trust", mountPath: trustPath }],
      securityContext: { capabilities: { drop: ["ALL"], add: ["SETGID", "SETUID"] } },
    }],
  };
  const templateVersion = createHash("sha256").update(actorTemplateComparisonKey(template)).digest("hex").slice(0, 40);
  const rules: SubstrateEgressRule[] = [{ https: {
    hostnames: [relay.hostname], ports: { numbers: [Number(relay.port || "443")] },
    effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ",
      actorJwt: { audiences: [PRIVATE_QUESTION_AUDIENCE], expirationSeconds: "300" } }] },
  } }];
  return { template: { ...template, metadata: { atespace, name: `ci-question-${templateVersion}` } }, templateVersion, rules };
}
