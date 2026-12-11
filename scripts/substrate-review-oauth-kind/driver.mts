import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import { buildReviewActorTemplate } from "../../apps/server/src/runtime/substrate/review-template.ts";

const host = "receipt.sub-smoke.svc";
const origin = "https://" + host;
const atespace = "ci-agent-smoke";
const name = "oauth-model-proof";
const runId = name;
const seed = `
set -eu
path=$1
git init -q --object-format=sha1 --initial-branch=main "$path"
printf '%s\\n' 'Isolated stock Codex review fixture' > "$path/README.md"
git -C "$path" add README.md
export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid GIT_AUTHOR_DATE=2001-09-09T01:46:40Z
export GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=fixture@example.invalid GIT_COMMITTER_DATE=2001-09-09T01:46:40Z
git -C "$path" commit -q --no-gpg-sign -m 'Seed workspace'
git -C "$path" rev-parse HEAD
`;
const scratch = mkdtempSync(join(tmpdir(), "substrate-oauth-git-"));
let targetSha: string;
try { targetSha = execFileSync("/bin/sh", ["-c", seed, "seed", scratch], { encoding: "utf8" }).trim(); }
finally { rmSync(scratch, { force: true, recursive: true }); }
assert.match(targetSha, /^[a-f0-9]{40}$/);
const baseSha = targetSha;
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
  atespace, workerSelector: { "proof.ci-agent.dev/role": "review-manager" },
  resources: { cpuMillicores: 1000, memoryBytes: 1073741824 }, reviewOrigin: origin,
  images: { codex: process.env.SMOKE_RUNNER!, checkout: process.env.SMOKE_CHECKOUT!, manager: process.env.SMOKE_MANAGER! },
  modelGateway: { model: "gpt-5.4", effort: "medium" },
});
const checkoutReceipt = JSON.stringify({ runId, targetSha, baseSha, state: "ready" });
const checkout = `import { writeFileSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const sha = execFileSync('/bin/sh', ['-c', ${JSON.stringify(seed)}, 'seed', '/workspace'], { encoding: 'utf8' }).trim();
if (sha !== ${JSON.stringify(targetSha)}) throw new Error('Synthetic Git head differed');
execFileSync('chown', ['-R', '1000:1000', '/workspace']);
const file = '/run/ci-agent-checkout/checkout.json';
writeFileSync(file + '.tmp', ${JSON.stringify(checkoutReceipt)}, { mode: 0o444 });
renameSync(file + '.tmp', file);
setInterval(() => {}, 30_000);`;
template.containers = template.containers.map(container => container.name === "gitlab-checkout" ? {
  ...container, command: ["/usr/local/bin/node", "--input-type=module", "-e"], args: [checkout],
} : container);
const ref = { atespace, name };
let uid: string | undefined;
try {
  await api.createActorTemplate(template);
  const actor = await api.createActor({ metadata: ref, actorTemplate: template.metadata });
  uid = actor.metadata.uid;
  assert.ok(uid);
  const bind = await fixture("PUT", {
    actorName: name, actorUid: uid, atespace, runId, targetSha, baseSha, targetBranch: "main",
    repositoryUrl: `${origin}/synthetic.git`, prompt: "Synthetic OAuth review round",
  });
  assert.equal(bind.status, 204);
  const started = await api.startActor(actor.metadata, [{
    https: { hostnames: [host, host + ".cluster.local"], ports: { numbers: [443] }, effects: { replaceHeaders: [{
      header: "Authorization", prefix: "Bearer ", actorJwt: { audiences: ["dev-agent-substrate-run-v1"], expirationSeconds: "300" },
    }] } },
  }]);
  assert.equal(started.actor.metadata.uid, uid);
  assert.equal(started.actor.status.state, 2);
  let evidence: { accepted?: unknown } | undefined;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !evidence?.accepted) {
    const response = await fixture("GET");
    assert.equal(response.status, 200);
    evidence = response.evidence as typeof evidence;
    if (!evidence?.accepted) await delay(1000);
  }
  assert.deepEqual(evidence, {
    actorUid: uid, keyBound: true, modelCalls: 1, accepted: {
      targetSha, status: "completed", review: {
        changeSummary: "Stock Codex completed via the Actor OAuth gateway", comments: [],
      },
    },
  });
  console.log(JSON.stringify({ event: "gvisor-stock-codex-oauth-review", runnerImage: process.env.SMOKE_RUNNER, managerImage: process.env.SMOKE_MANAGER, ...evidence }));
} catch (error) {
  if (uid && process.env.SMOKE_ATE) {
    for (const container of ["management", "gitlab-checkout", "coding-agent"]) {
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
