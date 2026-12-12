import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Fastify from "fastify";
import { expect } from "vitest";
import { registerSubstrateReviewIntake } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import type { SubstrateReviewReceipts } from "../../apps/server/src/runtime/substrate/review-receipt.ts";

const exec = promisify(execFile);

// Exercise the production Manager image and intake over TLS. Only the Actor identity,
// checkout and the coding agent are fixtures. Neither signing key nor signature is injected.
export async function runProfileManager(
  receipts: SubstrateReviewReceipts,
  actor: { name: string; uid: string; atespace: string },
  evidence: { file: string; contents: object; draft: string },
) {
  const input = await receipts.input(actor);
  if (!input) throw new Error("Missing staged profile input");
  const { runId, targetSha, baseSha, repositoryUrl, targetBranch, actorUid, prompt } = input;
  const directory = await mkdtemp(join(tmpdir(), "profile-manager-"));
  const container = "profile-manager-" + randomUUID();
  const intake = Fastify();
  const runner = Fastify();
  const cert = join(directory, "cert.pem");
  const key = join(directory, "key.pem");
  const checkout = join(directory, "checkout");
  const output = join(directory, "output");
  let readEvidence = false;
  let tls: ReturnType<typeof createServer> | undefined;
  try {
    await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert]);
    await mkdir(checkout);
    await mkdir(join(output, "answer"), { recursive: true });
    await writeFile(join(checkout, "checkout.json"), JSON.stringify({
      runId, targetSha, baseSha, repositoryUrl, targetBranch, actorUid, state: "ready",
    }));
    registerSubstrateReviewIntake(intake, receipts, async token =>
      token === "substrate-egress-placeholder" ? actor : undefined);
    await intake.ready();
    tls = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => intake.routing(request, response));
    tls.listen(0, "127.0.0.1");
    await once(tls, "listening");
    const address = tls.address();
    if (!address || typeof address === "string") throw new Error("Missing TLS listener");
    const receipt = { runId, targetSha, state: "exited", exitCode: 0,
      promptDigest: createHash("sha256").update(prompt).digest("hex") };
    runner.get("/healthz", async () => ({ ok: true }));
    runner.put("/runs/" + runId, async (request, reply) => {
      expect(request.body).toEqual({ targetSha, prompt });
      const { stdout } = await exec("docker", ["exec", container, "cat", "/run/ci-agent-project-input/" + evidence.file]);
      expect(JSON.parse(stdout)).toEqual({ ...evidence.contents,
        projectReference: { path: "/run/ci-agent-project-reference", headSha: targetSha } });
      readEvidence = true;
      await writeFile(join(output, "answer", "final.txt"), evidence.draft);
      await writeFile(join(output, "result.json"), JSON.stringify(receipt));
      return reply.code(204).send();
    });
    runner.get("/runs/" + runId, async () => receipt);
    await runner.listen({ host: "127.0.0.1", port: 8091 });
    await exec("docker", ["run", "--rm", "--name", container, "--network", "host",
      "--tmpfs", "/run/ci-agent-manager", "--tmpfs", "/run/ci-agent-project-input",
      "-v", checkout + ":/run/ci-agent-checkout:ro", "-v", output + ":/run/ci-agent-output:ro",
      "-v", cert + ":/fixture.pem:ro", "-e", "NODE_EXTRA_CA_CERTS=/fixture.pem",
      "-e", "CI_AGENT_REVIEW_ORIGIN=https://127.0.0.1:" + address.port, "dev-agent-profile-manager:test"],
    { timeout: 30_000 });
    expect(readEvidence).toBe(true);
  } finally {
    await exec("docker", ["rm", "-f", container]).catch(() => undefined);
    tls?.close();
    tls?.closeAllConnections();
    await runner.close();
    await intake.close();
    await rm(directory, { recursive: true, force: true });
  }
}
