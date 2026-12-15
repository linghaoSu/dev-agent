#!/usr/local/bin/node
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { CODEX_EVIDENCE_MODEL } from "./codex-evidence.mjs";
import { runControlledTurn } from "./controlled-turn.mjs";
import { runEvidenceCli, readBounded, answerText } from "./evidence-cli.mjs";

const prefix = "/internal/substrate/private-question";
const maxPrompt = 128 * 1024;
const maxWire = 1024 * 1024;
const timeout = 120_000;
const resultReserve = 5_000;
const digest = bytes => createHash("sha256").update(bytes).digest();

async function assertIsolation() {
  const status = await readFile("/proc/self/status", "utf8");
  const mountInfo = await readFile("/proc/self/mountinfo", "utf8");
  if (process.getuid() !== 65534 || process.getgid() !== 65534 ||
      !/^NoNewPrivs:\s+1$/m.test(status) || !/^CapEff:\s+0+$/m.test(status) ||
      !mountInfo.split("\n").some(row => {
        const [, , , , mount, flags] = row.split(" ");
        return mount === "/workspace" && flags.split(",").includes("ro");
      }) || (await readdir("/workspace")).length) throw new Error();
}

function inputBinding(value) {
  const { runId, actorUid, inputSha256, model, method, prompt, deadline } = value ?? {};
  const expires = Date.parse(deadline);
  if (typeof runId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId) ||
      typeof actorUid !== "string" || !/^[a-z0-9_-]{1,128}$/.test(actorUid) ||
      typeof model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(model) ||
      (method !== "apikey" && (method !== "oauth" || model !== CODEX_EVIDENCE_MODEL)) ||
      typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > maxPrompt ||
      digest(prompt).toString("hex") !== inputSha256 || !Number.isFinite(expires) || expires <= Date.now()) throw new Error();
  if (value.control !== undefined && (value.control !== "steer-v1" || method !== "oauth")) throw new Error();
  return { runId, actorUid, inputSha256, model, method, prompt, expires, control: value.control };
}

function post(origin, path, body, signal, method = "POST", signature) {
  return fetch(new URL(prefix + path, origin), {
    method, body, signal, redirect: "error",
    headers: { "Content-Type": "application/json", Authorization: "Bearer substrate-egress-placeholder",
      ...(path === "/input" && { "x-ci-agent-private-control": "steer-v1" }),
      ...(signature && { "x-ci-agent-signature": signature }) },
  });
}

async function acquire(origin, key, signal) {
  const payload = JSON.stringify({ publicKey: key.export({ format: "jwk" }).x });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const response = await post(origin, "/input", payload, signal);
    if (response.status === 200) return inputBinding(JSON.parse((await readBounded(response.body, maxWire)).toString("utf8")));
    await response.body?.cancel();
    if (response.status !== 404 || attempt === 19) break;
    await delay(500, undefined, { signal });
  }
  throw new Error();
}

function boundRequest(origin, binding, privateKey) {
  return async (kind, payload, signal) => {
    const raw = Buffer.from(JSON.stringify(payload));
    const domain = Buffer.from("ci-agent.substrate.private-question." + kind + ".v1\n" + binding.runId + "\n" + binding.actorUid + "\n");
    const signature = sign(null, Buffer.concat([domain, digest(raw)]), privateKey).toString("base64url");
    return post(origin, "/" + binding.runId + "/" + kind, raw, signal, kind === "result" ? "PUT" : "POST", signature);
  };
}

async function apiAnswer(response) {
  if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    throw new Error();
  }
  const result = JSON.parse((await readBounded(response.body, maxWire)).toString("utf8"));
  if (result?.status !== "completed" || !Array.isArray(result.output)) throw new Error();
  const text = result.output.flatMap(item => {
    if (item?.type === "reasoning") return [];
    if (item?.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) throw new Error();
    return item.content.map(part => {
      if (part?.type !== "output_text" || typeof part.text !== "string") throw new Error();
      return part.text;
    });
  }).join("\n");
  return answerText(text);
}

async function report(request, result, signal) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await request("result", result, signal).catch(() => undefined);
    await response?.body?.cancel();
    if (response?.status === 204) return;
    if (response && response.status < 500) break;
    signal.throwIfAborted();
  }
  throw new Error();
}

async function main() {
  await assertIsolation();
  const origin = new URL(process.env.CI_AGENT_REVIEW_ORIGIN);
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.href !== origin.origin + "/") throw new Error();
  const outerDeadline = performance.now() + timeout;
  const outer = AbortSignal.timeout(timeout);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const binding = await acquire(origin, publicKey, outer);
  // The initial binding also spends time from the launcher's deadline.
  const budget = Math.max(1, Math.min(Math.floor(outerDeadline - performance.now()), binding.expires - Date.now()));
  const receipt = AbortSignal.any([outer, AbortSignal.timeout(budget)]);
  const model = budget > resultReserve
    ? AbortSignal.any([receipt, AbortSignal.timeout(budget - resultReserve)]) : AbortSignal.abort();
  const request = boundRequest(origin, binding, privateKey);
  const oneResponse = () => request("responses", { model: binding.model, input: binding.prompt, store: false }, model);
  let result = { inputSha256: binding.inputSha256, status: "failed" };
  try {
    model.throwIfAborted();
    // Absence of a server capability preserves the original one-shot protocol.
    // Never replay a consumed grant when a negotiated turn becomes ambiguous.
    const output = binding.control === "steer-v1" ? await runControlledTurn(binding, request, model)
      : { answer: binding.method === "oauth" ? await runEvidenceCli(binding, oneResponse, model) : await apiAnswer(await oneResponse()) };
    result = { ...result, status: "completed", ...output };
  } catch {
    // No provider errors, transcript or input are written to container logs.
  }
  await report(request, result, receipt);
}

main().catch(() => { process.exitCode = 1; });
