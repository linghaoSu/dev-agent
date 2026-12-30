import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { SUBSTRATE_REVIEW_AUDIENCE, substrateActorVerifier } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import type { SubstrateActorIdentity } from "../../apps/server/src/runtime/substrate/review-receipt.ts";
import { SubstrateControlClient, SubstrateControlError } from "../../packages/runner/src/substrate/control.ts";

const port = 8067;
const host = "usage.ate-project-tools.svc.cluster.local";
type Outcome = { closed?: true; retried?: true; usage?: { input_tokens: number; output_tokens: number } };

export async function meteringGuests(app: FastifyInstance, backend: "docker" | "substrate") {
  const { GITHUB_ACTIONS, RUNNER_TEMP, METER_GUEST_IMAGE: image, KUBECTL_CONTEXT, USAGE_HOST } = process.env;
  assert.equal(GITHUB_ACTIONS, "true");
  assert.equal(KUBECTL_CONTEXT, "kind-substrate-project-tools");
  assert(RUNNER_TEMP && USAGE_HOST && image && /^localhost:5001\/fixture\/metering@sha256:[a-f0-9]{64}$/.test(image));
  const dir = RUNNER_TEMP + "/tool-identity";
  const { createLocalJWKSet } = await import(createRequire(new URL("../../apps/server/package.json", import.meta.url)).resolve("jose"));
  const keys = async (name: string) => JSON.parse(await readFile(dir + "/" + name + ".json", "utf8"));
  const verify = substrateActorVerifier((await keys("openid-configuration")).issuer, createLocalJWKSet(await keys("jwks")));
  const client = await readFile(new URL("./client.mjs", import.meta.url), "utf8");
  const runs: Array<{ id: string; mode: string; workerAssigned?: boolean; released: boolean }> = [];
  const native = backend === "substrate";
  let active: { nonce: string; identity?: SubstrateActorIdentity; cancel(): Promise<void>; seen?: true; outcome?: Outcome };
  app.post<{ Params: { nonce: string; stage: string }; Body: Outcome }>("/fixture/:nonce/:stage", async (req, reply) => {
    if (req.params.nonce !== active.nonce) return reply.code(404).send();
    if (native) {
      const actor = await verify(req.headers.authorization?.slice(7) ?? "");
      assert(actor && actor.uid === active.identity?.uid);
    }
    if (req.params.stage === "seen") {
      assert(!active.seen);
      active.seen = true;
      await active.cancel();
    } else {
      assert.equal(req.params.stage, "done");
      active.outcome = req.body;
    }
    return { ok: true };
  });
  return {
    verify, listen: () => app.listen({ host: USAGE_HOST, port }),
    async run(path: string, model: string, token: string, mode: "cancel" | "unknown" | "retry",
      bind: (actor: SubstrateActorIdentity) => Promise<void>, cancel: () => Promise<void>) {
      active = { nonce: randomUUID(), cancel };
      const args = ["--input-type=module", "-e", client, `http://${native ? host : USAGE_HOST}:${port}${path}`,
        model, mode, active.nonce, backend];
      if (!native) {
        const cid = RUNNER_TEMP + "/meter-" + active.nonce;
        const child = spawn("docker", ["run", "--rm", "--pull=never", "--network", "kind", "--cidfile", cid,
          "--label", "meter-run=" + process.env.GITHUB_RUN_ID, "-i", "--entrypoint", "node", "ci-agent-plannotator:check", ...args],
        { stdio: ["pipe", "ignore", "inherit"], timeout: 60_000 });
        const exit = once(child, "close");
        child.stdin.end(token);
        assert.equal((await exit)[0], 0);
        const id = (await readFile(cid, "utf8")).trim();
        assert.match(id, /^[a-f0-9]{64}$/);
        runs.push({ id, mode, released: true });
      } else {
        const control = new SubstrateControlClient({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
          tokenFile: dir + "/token", caFile: dir + "/ca.pem" });
        const ref = { atespace: "ate-demo-counter", name: "meter-" + active.nonce };
        const template = { ...ref, name: ref.name + "-template" };
        try {
          await control.createActorTemplate({
            metadata: template, workerSelector: { matchLabels: { workload: "counter" } },
            resources: { limits: { cpuMillicores: "500", memoryBytes: "536870912" } },
            snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
            containers: [{ name: "usage", image, command: ["/usr/local/bin/node"], args }],
          });
          const { metadata } = await control.createActor({ metadata: ref, actorTemplate: template });
          active.identity = { ...ref, uid: metadata.uid };
          await bind(active.identity);
          await control.startActor(metadata, [{ http: { hostnames: [host], ports: { numbers: [port] },
            effects: { replaceHeaders: [{ header: "Authorization", prefix: "Bearer ",
              actorJwt: { audiences: [SUBSTRATE_REVIEW_AUDIENCE], expirationSeconds: "300" } }] } } }]);
          const live = await control.getActor(ref);
          assert(live && live.metadata.uid === metadata.uid && live.actorTemplate.name === template.name);
          assert(live.status.state === 2 && live.status.workerAssignment?.workerPodUid);
          const limit = AbortSignal.timeout(60_000);
          while (!active.outcome) await delay(250, undefined, { signal: limit });
        } finally {
          const limit = AbortSignal.timeout(45_000);
          try {
            for (;;) {
              const actor = await control.getActor(ref, limit);
              if (!actor) break;
              if (!actor.metadata.deleteTime) {
                try { await control.deleteActor(actor.metadata, limit); }
                catch (error) {
                  if (!(error instanceof SubstrateControlError) || ![5, 10].includes(error.code)) throw error;
                }
              }
              await delay(300, undefined, { signal: limit });
            }
            const current = await control.getActorTemplate(template, limit);
            if (current) await control.deleteActorTemplate(current.metadata, limit);
            while (await control.getActorTemplate(template, limit)) await delay(300, undefined, { signal: limit });
          } finally { control.close(); }
        }
        runs.push({ id: active.identity.uid, mode, workerAssigned: true, released: true });
      }
      assert(mode === "retry" ? active.outcome?.retried : active.seen && active.outcome?.closed);
      return active.outcome?.usage;
    },
    async save(summary: object) {
      const evidence = { sha: process.env.GITHUB_SHA, backend, image: image.split("@")[1], runs,
        client: "synthetic Responses client", model: "synthetic", worker: false, ...summary };
      console.log("Metering guest evidence", JSON.stringify(evidence));
      await writeFile(RUNNER_TEMP + "/meter-" + backend + ".json", JSON.stringify(evidence, null, 2) + "\n");
    },
  };
}
