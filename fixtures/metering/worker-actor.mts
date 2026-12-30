// Only the disposable template and its network policy are fixture-specific.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { SUBSTRATE_REVIEW_AUDIENCE, substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import { SubstrateActorService } from "../../apps/server/src/runtime/substrate/actor-service.ts";
import type { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";

export async function actorVerifier() {
  const { createLocalJWKSet } = await import(createRequire(new URL("../../apps/server/package.json", import.meta.url)).resolve("jose"));
  const keys = async (name: string) => JSON.parse(await readFile(process.env.RUNNER_TEMP + "/tool-identity/" + name + ".json", "utf8"));
  return substrateActorVerifier((await keys("openid-configuration")).issuer, createLocalJWKSet(await keys("jwks")));
}

export async function createUsageTemplate(host: string, port: number, requestPath: string, model: string,
  runs: PrismaActorRunStore, taskId: string) {
  const { GITHUB_ACTIONS, RUNNER_TEMP, KUBECTL_CONTEXT, KUBECONFIG, METER_GUEST_IMAGE } = process.env;
  assert.equal(GITHUB_ACTIONS, "true");
  assert.equal(KUBECTL_CONTEXT, "kind-substrate-project-tools");
  assert.ok(RUNNER_TEMP && KUBECONFIG === RUNNER_TEMP + "/project-tools.kubeconfig");
  assert.ok(METER_GUEST_IMAGE && /^localhost:5001\/fixture\/worker-client@sha256:[a-f0-9]{64}$/.test(METER_GUEST_IMAGE));
  const dir = RUNNER_TEMP + "/tool-identity";
  const control = new SubstrateControlClient({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
    tokenFile: dir + "/token", caFile: dir + "/ca.pem" });
  const actors = new SubstrateActorService(runs, control);
  const template = { atespace: "ate-demo-counter", name: "usage-" + randomUUID() };
  const plan = {
    atespace: template.atespace, actorTemplate: template, templateVersion: METER_GUEST_IMAGE.split("@sha256:")[1]!,
    rules: [{ http: {
      hostnames: [host], ports: { numbers: [port] },
      effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ",
        actorJwt: { audiences: [SUBSTRATE_REVIEW_AUDIENCE], expirationSeconds: "300" } }] },
    } }],
  };

  async function close() {
    const limit = AbortSignal.timeout(60_000);
    try {
      const run = await actors.cleanup(taskId, limit);
      if (run) {
        while (await control.getActor(run.actor, limit)) await delay(300, undefined, { signal: limit });
        assert.equal((await actors.cleanup(taskId, limit))?.progress.state, "released");
      }
      const current = await control.getActorTemplate(template, limit);
      if (current) await control.deleteActorTemplate(current.metadata, limit);
      while (await control.getActorTemplate(template, limit)) await delay(300, undefined, { signal: limit });
    } finally { control.close(); }
  }

  try {
    await control.createActorTemplate({
      metadata: template, workerSelector: { matchLabels: { workload: "counter" } },
      resources: { limits: { cpuMillicores: "500", memoryBytes: "536870912" } },
      snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
      containers: [{ name: "usage", image: METER_GUEST_IMAGE, command: ["/usr/local/bin/node"],
        args: ["/fixture/worker-client.mjs", "http://" + host + ":" + port + requestPath, model, "substrate"] }],
    });
    return { actors, control, plan, close,
      async runningActor() {
        const run = await runs.get(taskId);
        assert.ok(run && run.progress.state === "running" && run.progress.actorUid);
        const active = await control.getActor(run.actor);
        assert.ok(active && active.metadata.uid === run.progress.actorUid && active.actorTemplate.name === template.name);
        assert.equal(active.status.state, 2);
        const uid = active.status.workerAssignment?.workerPodUid;
        assert.ok(uid);
        const kube = (...args: string[]) => execFileSync("kubectl", ["--context", KUBECTL_CONTEXT, "get", ...args], { encoding: "utf8" });
        const pod = kube("pods", "-A", "-o", "custom-columns=UID:.metadata.uid,NS:.metadata.namespace,POOL:.metadata.labels.ate\\.dev/worker-pool")
          .split("\n").find(line => line.startsWith(uid));
        assert.ok(pod, "The assigned Worker Pod must exist");
        const [, namespace, pool] = pod.split(/\s+/);
        const sandbox = kube("workerpools.ate.dev/" + pool, "-n", namespace, "-o", "jsonpath={.spec.sandboxClass}");
        assert.equal(sandbox || "gvisor", "gvisor");
        return run;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
