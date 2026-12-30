// One immutable guest image, one observed sandbox lifetime per Worker dispatch.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import { json } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateActorService, type ActorRunPlan } from "../../apps/server/src/runtime/substrate/actor-service.ts";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import type { GuestResult } from "./workload.ts";

export const limits = { cpuMillicores: "500", memoryBytes: "536870912" };
type Work = { taskId: string; rounds: number; output: GuestResult };
export type WorkKind = "ask" | "review" | "plan" | "implement" | "terminal";
type Endpoint = { port: number; target?: string; router?: https.Agent };

async function guest({ port, router, target }: Endpoint, taskId: string, kind: WorkKind) {
  const deadline = AbortSignal.timeout(45_000);
  async function call(path: string): Promise<Work> {
    const request = router ? https.request : http.request;
    const timeout = AbortSignal.timeout(8000);
    const signal = path === "/ready" ? AbortSignal.any([timeout, deadline]) : timeout;
    let sent = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return await new Promise<Work>((resolve, reject) => {
          const req = request({ host: "127.0.0.1", port, agent: router ?? false, path, method: "POST",
            headers: target ? { "ate-target-actor": target } : {}, signal }, response => {
            if (response.statusCode !== 200) {
              response.resume();
              reject(new Error("Guest " + path + " returned " + response.statusCode));
              return;
            }
            json(response).then(value => resolve(value as Work), reject);
          });
          req.on("error", error => { req.destroy(); reject(error); });
          // Never queue a POST on an unconnected tunnel. After end(), even a
          // reset with no response can mean that the guest started the work.
          const send = () => {
            if (req.destroyed || signal.aborted) return;
            sent = true;
            req.end();
          };
          if (!router) send();
          else req.once("socket", socket => {
            if (req.reusedSocket) send();
            else socket.once("secureConnect", send);
          });
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (sent || !router || signal.aborted || attempt >= 4 || (code !== "ECONNRESET" && code !== "ECONNREFUSED")) throw error;
        await sleep(250 * (attempt + 1), undefined, { signal });
      }
    }
  }
  // A new Docker port or native router assignment can precede the listener.
  // Only retry /ready. Each workload receives exactly one start.
  for (;;) {
    try { await call("/ready"); break; }
    catch (error) {
      if (deadline.aborted) throw error;
      await sleep(250);
    }
  }
  const first = await call("/start/" + taskId + "/" + kind);
  assert.equal(first.taskId, taskId);
  assert.equal("markdown" in first.output, kind !== "review");
  return async (cancel: boolean) => {
    const result = await call(cancel ? "/progress" : "/finish");
    assert.equal(result.taskId, taskId);
    assert(result.rounds >= first.rounds);
    if (cancel) assert(result.rounds > first.rounds, "expected a live workload at cancellation");
    return result;
  };
}

const exec = promisify(execFile);
const docker = async (...args: string[]) => (await exec("docker", args, { timeout: 45_000 })).stdout.trim();

export async function sandboxes(backend: "docker" | "substrate", db: PrismaClient, image: string) {
  if (image === "simulated@sha256:simulated") {
    console.log("SIMULATED ONLY", backend);
    const template = { name: "simulated", atespace: "fixture" };
    return { template, close: async () => {},
      async open(taskId: string, kind: WorkKind, targetSha: string, launch?: ActorRunPlan, checkOwner?: () => Promise<void>) {
        const uid = randomUUID();
        if (launch) {
          await checkOwner?.();
          const runs = new PrismaActorRunStore(db);
          await runs.reserve({ ...launch, actor: { name: "simulated-" + taskId, atespace: template.atespace }, planHash: "test" });
          await runs.compareAndSet(launch.runId, 0, { state: "running", actorUid: uid });
        }
        const output: GuestResult = kind === "review" ? { review: { changeSummary: "Synthetic", comments: [] } } :
          { markdown: (kind === "plan" ? "# Synthetic plan\n\nAdd numbers " : kind + " ") + taskId };
        return { uid, read: async () => ({ taskId, rounds: 1, output }), remove: async () => {} };
      } };
  }
  assert.match(image, /^localhost:5001\/fixture\/capacity@sha256:[a-f0-9]{64}$/);
  if (backend === "docker") return {
    async open(taskId: string, kind: WorkKind, _head: string) {
      const uid = await docker("run", "--detach", "--pull=never", "--label", "capacity-run=" + process.env.GITHUB_RUN_ID,
        "--cpus=0.5", "--memory=512m", "--memory-swap=512m", "-p", "127.0.0.1::80", image);
      const remove = async () => {
        await docker("rm", "-f", uid);
        assert.equal(await docker("ps", "-aq", "--filter", "id=" + uid), "");
      };
      try {
        const [container] = JSON.parse(await docker("inspect", uid));
        assert.equal(container.State.Running, true);
        assert.equal(container.HostConfig.NanoCpus, Number(limits.cpuMillicores) * 1e6);
        assert.equal(container.HostConfig.Memory, Number(limits.memoryBytes));
        const port = Number(container.NetworkSettings.Ports["80/tcp"][0].HostPort);
        return { uid, read: await guest({ port }, taskId, kind), remove };
      } catch (error) { await remove(); throw error; }
    },
    async close() {},
  };

  const dir = process.env.RUNNER_TEMP + "/tool-identity";
  const router = new https.Agent({ ca: await readFile(dir + "/ca.pem"), cert: await readFile(dir + "/client.pem"),
    key: await readFile(dir + "/client.key"), servername: "atenet-router.ate-system.svc", keepAlive: true });
  const control = new SubstrateControlClient({ address: "127.0.0.1:17443", authority: "api.ate-system.svc",
    tokenFile: dir + "/token", caFile: dir + "/ca.pem" });
  const actors = new SubstrateActorService(new PrismaActorRunStore(db), control);
  const template = { atespace: "ate-demo-counter", name: "capacity-" + randomUUID() };
  async function close() {
    const signal = AbortSignal.timeout(60_000);
    try {
      const current = await control.getActorTemplate(template, signal);
      if (current) await control.deleteActorTemplate(current.metadata, signal);
      while (await control.getActorTemplate(template, signal)) await sleep(250, undefined, { signal });
    } finally { router.destroy(); control.close(); }
  }
  try {
    await control.createActorTemplate({
      metadata: template, workerSelector: { matchLabels: { workload: "counter" } }, resources: { limits },
      snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
      containers: [{ name: "worker", image, command: ["/usr/local/bin/node"], args: ["/guest.mjs"],
        securityContext: { runAsUser: 0, runAsGroup: 0, capabilities: { add: ["NET_BIND_SERVICE"] } } }],
    });
    const live = await control.getActorTemplate(template);
    assert.equal(live?.resources?.limits.cpuMillicores, limits.cpuMillicores);
    assert.equal(live?.resources?.limits.memoryBytes, limits.memoryBytes);
    assert.equal(live?.containers[0]?.image, image);
  } catch (error) { await close(); throw error; }
  return {
    close, template,
    async open(taskId: string, kind: WorkKind, targetSha: string, launch?: ActorRunPlan, checkOwner?: () => Promise<void>) {
      const plan = launch ?? { taskId, runId: randomUUID(), targetSha, rules: [], atespace: template.atespace,
        actorTemplate: template, templateVersion: image.split("@sha256:")[1]! };
      const remove = async () => {
        const signal = AbortSignal.timeout(60_000);
        const run = await actors.cleanup(plan.runId, signal);
        if (!run) return;
        while (await control.getActor(run.actor, signal)) await sleep(250, undefined, { signal });
        assert.equal((await actors.cleanup(plan.runId, signal))?.progress.state, "released");
      };
      try {
        const signal = AbortSignal.timeout(90_000);
        let run = await actors.start(plan, signal, checkOwner);
        while (run.progress.state === "starting") {
          await sleep(250, undefined, { signal });
          run = await actors.start(plan, signal, checkOwner);
        }
        assert.equal(run.progress.state, "running");
        const actor = await control.getActor(run.actor, signal);
        assert(actor?.metadata.uid && actor.metadata.uid === run.progress.actorUid);
        assert.equal(actor.actorTemplate.name, template.name);
        assert.equal(actor.status.state, 2);
        assert(actor.status.workerAssignment?.workerPodUid);
        const target = run.actor.atespace + "/" + run.actor.name;
        return { uid: actor.metadata.uid, read: await guest({ port: 18443, router, target }, taskId, kind), remove };
      } catch (error) { await remove(); throw error; }
    },
  };
}
