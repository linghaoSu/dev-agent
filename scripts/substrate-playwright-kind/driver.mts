import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import { buildReviewActorTemplate } from "../../apps/server/src/runtime/substrate/review-template.ts";

const host = "receipt.sub-smoke.svc";
const origin = "https://" + host;
const atespace = "ci-agent-smoke";
const name = "browser-proof";
const caFile = process.env.SMOKE_CA!;
const path = "/fixture/" + process.env.SMOKE_NONCE;
const api = new SubstrateControlClient({
  address: "127.0.0.1:18443", authority: "api.ate-system.svc", caFile,
  tokenFile: process.env.SMOKE_TOKEN, rpcTimeoutMs: 180_000,
});

async function fixture(method: string, body?: object): Promise<{ status?: number; evidence?: unknown }> {
  return new Promise((resolve, reject) => {
    const requestBody = body ? JSON.stringify(body) : undefined;
    const req = request({
      hostname: "127.0.0.1", servername: host, port: 17070, ca: readFileSync(caFile), path, method,
      timeout: 5000, headers: requestBody ? { "content-type": "application/json" } : undefined,
    }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, evidence: raw ? JSON.parse(raw) : undefined });
        } catch (error) { reject(error); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("Fixture request timed out")));
    req.on("error", reject);
    req.end(requestBody);
  });
}

const { template } = buildReviewActorTemplate({
  atespace,
  workerSelector: { "proof.ci-agent.dev/role": "review-manager" },
  resources: { cpuMillicores: 2000, memoryBytes: 2147483648 },
  reviewOrigin: origin,
  images: { codex: process.env.SMOKE_RUNNER!, checkout: process.env.SMOKE_CHECKOUT!, manager: process.env.SMOKE_MANAGER! },
  playwright: { image: process.env.SMOKE_PLAYWRIGHT!, previewOrigin: "http://127.0.0.1:8080" },
});
template.containers = template.containers.map(container => {
  if (container.name === "playwright") return container;
  const script = container.name === "coding-agent" ? "coding-probe.mjs" : container.name === "management" ? "artifact-probe.mjs" : undefined;
  return { ...container, command: ["/usr/local/bin/node", "--input-type=module", "-e"],
    args: script ? [readFileSync(new URL(script, import.meta.url), "utf8"), origin] : ["setInterval(() => {}, 30000)"] };
});

const ref = { atespace, name };
let uid: string | undefined;
try {
  await api.createActorTemplate(template);
  const actor = await api.createActor({ metadata: ref, actorTemplate: template.metadata });
  uid = actor.metadata.uid;
  assert.ok(uid);
  assert.equal((await fixture("PUT", { atespace, name, uid })).status, 204);
  const started = await api.startActor(actor.metadata, [{
    https: { hostnames: [host, `${host}.cluster.local`], ports: { numbers: [443] }, effects: { replaceHeaders: [{
      header: "Authorization", prefix: "Bearer ", actorJwt: { audiences: ["dev-agent-substrate-run-v1"], expirationSeconds: "300" },
    }] } },
  }]);
  assert.equal(started.actor.metadata.uid, uid);

  let evidence: { commands?: { title: string; outsideOriginDenied: boolean }; artifact?: { sha256: string; png: string } } = {};
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && (!evidence.commands || !evidence.artifact)) {
    const response = await fixture("GET");
    assert.equal(response.status, 200);
    evidence = response.evidence as typeof evidence;
    if (!evidence.commands || !evidence.artifact) await delay(1000);
  }
  assert.deepEqual(evidence.commands, { title: "Substrate Playwright fixture", outsideOriginDenied: true });
  assert.match(evidence.artifact?.sha256 ?? "", /^[a-f0-9]{64}$/);
  writeFileSync(process.env.RUNNER_TEMP + "/substrate-browser-proof.png", Buffer.from(evidence.artifact!.png, "base64"));
  console.log(JSON.stringify({ event: "gvisor-playwright-artifact", actorUid: uid, browserImage: process.env.SMOKE_PLAYWRIGHT,
    title: evidence.commands.title, sha256: evidence.artifact!.sha256 }));
} catch (error) {
  if (uid && process.env.SMOKE_ATE) {
    for (const container of ["playwright", "management", "coding-agent"]) {
      try {
        execFileSync(process.env.SMOKE_ATE, [
          "--token-file", process.env.SMOKE_TOKEN!, "logs", "actor", name, "--atespace", atespace, "--container", container,
        ], { timeout: 10_000, stdio: "inherit" });
      } catch { console.error("Synthetic Actor logs unavailable", container); }
    }
  }
  throw error;
} finally {
  try {
    const current = uid && await api.getActor(ref);
    if (current) {
      assert.equal(current.metadata.uid, uid);
      await api.deleteActor(current.metadata);
      for (let attempt = 0; attempt < 30; attempt++) {
        const remaining = await api.getActor(ref);
        if (!remaining) break;
        assert.equal(remaining.metadata.uid, uid);
        await delay(1000);
      }
      assert.equal(await api.getActor(ref), undefined);
    }
  } finally {
    api.close();
  }
}
