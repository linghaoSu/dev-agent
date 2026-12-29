// Hosted production Manager, Runner and Codex. Both network peers are synthetic.
import { createServer } from "node:https";
import { request as socketRequest } from "node:http";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const harvest = process.argv[2] === "harvest";
const profile = harvest || process.argv[2] === "notice";
const reference = "/run/ci-agent-project-reference";
const files = "/run/ci-agent-project-input";
const envelope = harvest ? { version: 1, project: { id: 7, path: "team/repo" }, window: { mergeRequests: [] } }
  : { mergeRequest: { iid: 42 }, changes: [] };
const draft = harvest ? { candidates: [] } : { items: [] };
if (profile) {
  mkdirSync(reference);
  mkdirSync(files);
  process.env.CI_AGENT_CODEX_PROJECT_REFERENCE = "1";
}
const shell = process.argv[2] === "shell";
const dir = shell ? process.cwd() : "/tmp";
if (shell) mkdirSync("answer");
const git = (...args) => execFileSync("git", args, { cwd: profile ? reference : shell ? dir : "/workspace", ...(!shell && !profile && { uid: 1000, gid: 1000 }), encoding: "utf8" }).trim();
git("init", "-q");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "base");
const targetSha = git("rev-parse", "HEAD");
if (profile) execFileSync("chmod", ["-R", "a-w", reference]);
const origin = "https://review.example.test";
process.env.CI_AGENT_REVIEW_ORIGIN = origin;
const runId = randomUUID(), actorUid = randomUUID();

const live = process.argv[2] === "ordinary";
const toolsMode = process.argv[2] === "project-tools";
let toolRequests = 0;
const toolNonces = new Set();
const toolTicket = "3c44ac3e-fc62-4879-b0c2-c02b3cd7cbef";
let blockedTools = 0;
let releaseModel;
const progressReceived = new Promise(resolve => { releaseModel = resolve; });
let attempts = 0;
const echo = process.argv[2] === "echo";
const revision = profile ? undefined : randomUUID();
const values = { QA_TOKEN: randomBytes(20).toString("hex"), custom_SECRET: randomUUID(), EmptyVar: "", APP_KEY: randomUUID() };
const input = {
  runId, actorUid, targetSha, baseSha: targetSha, targetBranch: "main",
  prompt: "Review fixture with literal $QA_TOKEN. Do not print environment values.",
  repositoryUrl: "https://git.example.test/team/repo.git",
  ...(toolsMode && { supportsProjectTools: true, glab: {
    host: "git.example.test", apiHost: "review.example.test", apiProtocol: "https", token: "ci-agent-glab-" + randomUUID(),
  } }),
  projectEnvironmentRevision: revision, supportsFailureStage: true, supportsReviewActivity: true, supportsLiveReviewActivity: live,
};
if (profile) {
  input.workspaceKind = "project-reference";
  const binding = { projectId: 7, projectPath: "team/repo", inputJson: JSON.stringify(envelope) };
  if (harvest) input.profileHarvest = binding;
  else input.changeNotice = { ...binding, mergeRequestIid: 42 };
  input.prompt = "Read " + files + (harvest ? "/harvest-input.json" : "/change-notice.json");
}
const digest = createHash("sha256").update(JSON.stringify(values)).digest("hex");
const script = 'const env=process.env;if(env.CODEX_API_KEY||env.CI_AGENT_CODEX_MODEL||' +
  'require("crypto").createHash("sha256").update(JSON.stringify({' +
  'QA_TOKEN:env.QA_TOKEN,custom_SECRET:env.custom_SECRET,EmptyVar:env.EmptyVar,APP_KEY:env.APP_KEY' +
  '})).digest("hex")!=="' + digest + '")process.exit(2);console.log("SHELL_CONFIRMED")';
const cert = dir + "/gateway.pem", ca = dir + "/ca.pem";
const openssl = args => execFileSync("openssl", args, { stdio: "ignore" });
openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", dir + "/ca.key", "-days", "1",
  "-out", ca, "-subj", "/CN=QA-CA", "-addext", "basicConstraints=critical,CA:true"]);
writeFileSync(dir + "/extensions", "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:false\nextendedKeyUsage=serverAuth\n");
openssl(["req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", dir + "/key.pem",
  "-out", dir + "/request", "-subj", "/CN=localhost"]);
openssl(["x509", "-req", "-in", dir + "/request", "-CA", ca, "-CAkey", dir + "/ca.key", "-CAcreateserial",
  "-extfile", dir + "/extensions", "-out", cert, "-days", "1"]);
function noValues(text) {
  assert(!Object.values(values).some(value => value && text.includes(value)));
}
async function expectBlockedTool(command, secrets) {
  const body = JSON.stringify(command);
  const response = await new Promise((resolve, reject) => {
    const req = socketRequest({
      socketPath: "/run/ci-agent-output/project-tools.sock", path: "/", method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, resolve);
    req.on("error", reject).end(body);
  });
  let raw = "";
  for await (const chunk of response) raw += chunk;
  assert(!secrets.some(value => raw.includes(value)));
  assert(response.statusCode === 200 && JSON.parse(raw).exitCode === 125);
  blockedTools++;
}
let calls = 0, loaded = 0, confirmed = false;
const model = createServer({ cert: readFileSync(cert), key: readFileSync(dir + "/key.pem") }, async (req, res) => {
  if (req.url !== "/internal/substrate/model/v1/responses") { res.writeHead(404).end(); return; }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  const raw = req.headers["content-encoding"] === "zstd" ? (await import("node:zlib")).zstdDecompressSync(bytes).toString() : bytes.toString();
  noValues(raw);
  const { tools, input } = JSON.parse(raw);
  if (profile) assert(raw.includes(process.argv[2] === "harvest" ? "/harvest-input.json" : "/change-notice.json"));
  assert(++calls <= 2);
  let item;
  if ((shell || live || toolsMode) && calls === 1) {
    assert(raw.includes("$QA_TOKEN"));
    const name = ["exec_command", "shell_command", "shell"].find(n => tools.some(t => t.name === n));
    assert(name, "Missing shell tool");
    const command = toolsMode ? "printf changed > main.go && project-run --env go make go-lint"
      : live ? "git status --short" : "node -e '" + script + "'";
    item = { type: "function_call", call_id: "call_check", id: "fc_check", name, status: "completed",
      arguments: JSON.stringify(name === "exec_command" ? { cmd: command } : { command: name === "shell" ? ["bash", "-c", command] : command }) };
  } else {
    if (live) await progressReceived;
    if (shell || toolsMode) {
      const reply = input.find(x => x.type === "function_call_output" && x.call_id === "call_check");
      assert(reply, "No shell response");
      const output = JSON.stringify(reply.output);
      confirmed = output.includes("SHELL_CONFIRMED");
      if (!confirmed) console.log("Shell diagnostic", { sandbox: /sandbox|bwrap|namespace/i.test(output), missing: /not found/i.test(output), mismatch: /code 2/i.test(output) });
    }
    item = { type: "message", id: "msg_done", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: JSON.stringify(profile ? draft : { changeSummary: echo ? values.QA_TOKEN : "完成验证", comments: [] }) }] };
  }
  const id = "resp_" + calls;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const event of [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, status: "completed", output: [item] } },
  ]) res.write("data: " + JSON.stringify(event) + "\n\n");
  res.end();
});
let tlsFailed = false;
model.on("tlsClientError", () => { tlsFailed = true; });
model.listen(0, "127.0.0.1");
await once(model, "listening");
const gateway = { CI_AGENT_CODEX_MODEL: "gpt-5.4", CODEX_API_KEY: "synthetic",
  CI_AGENT_CODEX_GATEWAY_ORIGIN: "https://127.0.0.1:" + model.address().port, CODEX_CA_CERTIFICATE: ca };
if (shell) {
  const proc = spawn("./policy", ["-test.run=^TestCodexShellPolicy$", "-test.timeout=60s"], {
    env: { ...gateway, PATH: process.env.PATH, HOME: dir, TEST_CODEX_EXECUTABLE: process.argv[3] },
    stdio: ["pipe", "inherit", "ignore"],
  });
  proc.stdin.end(JSON.stringify({ revision, values }));
  const [status] = await once(proc, "exit");
  model.close();
  console.log("Real Codex sandbox policy", { calls, confirmed, tlsFailed });
  assert.equal(status, 0);
  assert.equal(calls, 2);
  assert(confirmed);
} else {
  mkdirSync("/run/ci-agent-checkout", { recursive: true });
  mkdirSync("/run/ci-agent-manager", { recursive: true });
  writeFileSync("/run/ci-agent-checkout/checkout.json", JSON.stringify({ ...input, state: "ready" }));

  const network = globalThis.fetch;
  const runPath = `${origin}/internal/substrate/runs/${runId}`;
  let key, callback, discoveries = 0;
  globalThis.fetch = async (url, init) => {
    if (url.startsWith("http://127.0.0.1:8091/")) {
      if (init.method === "PUT") {
        const start = JSON.parse(init.body);
        if (profile) {
          assert.equal(start.prompt, input.prompt);
          assert.equal(start.taskEnvironment, undefined);
          const path = input.prompt.slice("Read ".length);
          const read = execFileSync("cat", [path], { uid: 1000, gid: 1000 });
          assert.deepEqual(JSON.parse(read), { ...envelope, projectReference: { path: reference, headSha: targetSha } });
          return network(url, init);
        }
        assert(start.prompt.includes("$QA_TOKEN"));
        noValues(start.prompt);
        assert(JSON.stringify(start.taskEnvironment) === JSON.stringify({ revision, values }));
        if (toolsMode && !blockedTools) {
          const control = init.headers.authorization.slice("Bearer ".length);
          const secrets = [values.QA_TOKEN, values.APP_KEY, input.glab.token, control];
          await expectBlockedTool({ op: "run", argv: ["check", "value=" + values.QA_TOKEN], files: [] }, secrets);
          const install = { op: "install", env: "go", tool: "lint", source: "fixture", version: "1", argv: ["install", "lint"] };
          await expectBlockedTool({ ...install, source: values.APP_KEY }, secrets);
          await expectBlockedTool({ ...install, argv: ["install", input.glab.token] }, secrets);
          await expectBlockedTool({ ...install, argv: ["install", control] }, secrets);
        }
      }
      return network(url, init);
    }
    if (url === origin + "/internal/substrate/run/input") {
      assert(!existsSync("/run/ci-agent-control/token"));
      assert(!existsSync("/run/ci-agent-manager/manager.pem"));
      if (++discoveries === 1) return new Response(null, { status: 404 });
      return Response.json(input);
    }
    if (url === runPath + "/manager-key") {
      assert.equal(JSON.parse(init.body).projectEnvironmentRevision, revision);
      key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: JSON.parse(init.body).publicKey }, format: "jwk" });
      return new Response(null, { status: 204 });
    }

    // Count attempted forwarding before assertions. The Manager handles a
    // rejected fetch as transient, which must never count as local refusal.
    if (url === runPath + "/project-tools") toolRequests++;
    noValues(init.body);
    assert.equal(callback, undefined);
    assert(url === runPath + "/result" || url === runPath + "/task-env" || (live && url === runPath + "/activity")
      || (toolsMode && url === runPath + "/project-tools"));
    const kind = url.slice(runPath.length + 1);
    const domain = Buffer.from(`ci-agent.substrate.review.${kind}.v1\n${runId}\n${actorUid}\n`);
    const signed = Buffer.concat([domain, createHash("sha256").update(init.body).digest()]);

    assert(verify(null, signed, key, Buffer.from(init.headers["x-dev-agent-manager-signature"], "base64url")));
    if (kind === "project-tools") {
      assert.equal(init.method, "POST");
      const envelope = JSON.parse(init.body);
      assert.equal(envelope.targetSha, targetSha);
      assert.match(envelope.nonce, /^[0-9a-f-]{36}$/);
      toolNonces.add(envelope.nonce);
      assert.equal(toolNonces.size, toolRequests);
      if (toolRequests <= 2) {
        assert.deepEqual(envelope.command, toolRequests === 1 ? { op: "prepare", env: "go", tool: "make" }
          : { op: "wait", ticket: toolTicket });
        return Response.json({ stdout: "", stderr: "", exitCode: 0, ticket: toolTicket, ready: toolRequests === 2 });
      }
      assert.deepEqual(envelope.command, { op: "run", ticket: toolTicket, env: "go", argv: ["make", "go-lint"],
        files: [{ path: "main.go", content: Buffer.from("changed").toString("base64"), executable: false }] });
      return Response.json({ stdout: "SHELL_CONFIRMED", stderr: "", exitCode: 0 });
    }
    if (kind === "activity") {
      assert.equal(init.method, "POST");
      const packet = JSON.parse(init.body);
      assert.equal(packet.targetSha, targetSha);
      const step = packet.activity.steps[0];
      assert(step.command.includes("git status --short"));
      if (++attempts === 1) return new Response(null, { status: 503 });
      if (step.status !== "running") releaseModel();
      return new Response(null, { status: 204 });
    }
    if (kind === "task-env") {
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(init.body), { targetSha, revision });
      loaded++;
      return Response.json({ revision, values });
    }
    assert.equal(init.method, "PUT");
    callback = JSON.parse(init.body);
    return new Response(null, { status: 204 });
  };

  const runner = spawn("/usr/local/bin/ci-agent-runner", [], {
    env: { ...process.env, ...gateway },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = once(runner, "exit");
  try {
    const diagnostic = setTimeout(() => {
      console.log("Incomplete synthetic environment", { loaded, calls, tlsFailed, bound: Boolean(key) });
      process.exit(1);
    }, 45000);
    await import("/opt/review/manager.mjs");
    clearTimeout(diagnostic);
    const receipt = readFileSync("/run/ci-agent-output/result.json", "utf8");
    noValues(receipt);
    console.log("Synthetic signed environment", { loaded, calls, confirmed, stage: callback?.stage });
    assert.equal(process.exitCode ?? 0, 0);
    assert.equal(JSON.parse(receipt).projectEnvironmentRevision, revision);
    assert.equal(discoveries, 2);
    assert.equal(loaded, profile ? 0 : 1);
    assert.equal(calls, live || toolsMode ? 2 : 1);
    if (toolsMode) {
      assert.equal(blockedTools, 4);
      assert.equal(toolRequests, 3);
      assert(confirmed);
      assert(!existsSync("/run/ci-agent-output/project-tools.sock"));
    }
    if (live) {
      assert(attempts >= 2);
      const commandSteps = callback.activity.steps.filter(s => s.tool !== "agent");
      assert.equal(commandSteps.length, 1);
      assert(commandSteps[0].command.includes("git status --short"));
    }
    if (profile) {
      assert.equal(callback.targetSha, targetSha);
      assert.equal(callback.status, harvest ? "profile-harvest" : "profile-draft");
      assert.deepEqual(JSON.parse(callback.draft), draft);
      assert.equal(JSON.parse(receipt).exitCode, 0);
    } else assert.equal(callback?.status, echo ? "failed" : "completed");
    if (echo) assert.equal(callback.stage, "review-schema");
  } finally {
    runner.kill("SIGTERM");
    model.close();
    await exited;
  }
}
