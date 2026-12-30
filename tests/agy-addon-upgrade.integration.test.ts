import { execFile, spawnSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Fastify from "fastify";
import { expect, it, onTestFinished, vi } from "vitest";

import { parseAgyPatch } from "../apps/server/src/agy-mr-patch.ts";
import { addonForRun, addonVersionForClaim, taskAddonVersion } from "../apps/server/src/addon-pilot.ts";
import { ADDON_OPERATIONS } from "../packages/shared/src/types.ts";
import { addonCapabilities, addonOperationRefusal, parseCodingAgentAddons, substrateAddonGateway } from "../apps/server/src/coding-agent-addons.ts";
import { resolveCredentialInjection } from "../apps/server/src/credential-injection.ts";
import { registerDockerGeminiReviewGateway, registerSubstrateClaudeGateway } from "../apps/server/src/http/gateway-proxy.ts";
import { PrismaTaskStore } from "../apps/server/src/prisma-store.ts";
import { createProxyTaskTokenService } from "../apps/server/src/proxy-task-token.ts";
import { runnerImageForAgent } from "../apps/server/src/runner-options.ts";
import { PrismaActorRunStore } from "../apps/server/src/runtime/substrate/actor-run-store.ts";
import { authorizeSubstrateClaudeReview } from "../apps/server/src/runtime/substrate/review-claude-binding.ts";
import { SubstrateReviewReceipts } from "../apps/server/src/runtime/substrate/review-receipt.ts";
import { releaseProcessClaimPatch } from "../apps/server/src/worker-support/misc.ts";
import { credentialsApp } from "./helpers/credentials-api.ts";
import { enforceLaunchGate } from "./helpers/enforce-fixture.ts";

const headSha = process.env.AGY_REVISION!;
const agent = "addon-agy";
const model = "gemini-3.8-flash";
const key = "synthetic-agy";
const resource = "/v1beta/models/" + model + ":streamGenerateContent?alt=sse";
const event = (part: object) => "data: " + JSON.stringify({
  candidates: [{ content: { parts: [part], role: "model" }, finishReason: "STOP", index: 0 }],
  usageMetadata: { promptTokenCount: 64, candidatesTokenCount: 14, totalTokenCount: 78 },
  modelVersion: model,
}) + "\n\n";
const review = event({ text: JSON.stringify({ comments: [{ path: "sum.js", line: 1, title: "Sum subtracts" }] }) });

async function run(target: "auth" | "docker" | "docker-gateway" | "substrate" | "edit" | "docker-proposal" | "substrate-proposal" | "docker-issue-plan",
  image: string, socket?: string, credentials?: string, reviewToken?: string) {
  const tls = join(process.env.RUNNER_TEMP!, "agy-tls");
  const workspace = join(process.env.RUNNER_TEMP!, "agy-workspace");
  const { stdout } = await promisify(execFile)("docker", [
    "run", "--rm", "--pull", "never", "--network", "none", "--entrypoint", "sh", "--workdir", "/workspace",
    "--add-host", "gateway.example.test:127.0.0.1", "--add-host", "generativelanguage.googleapis.com:127.0.0.1",
    "-v", process.cwd() + "/fixtures:/fixtures:ro", "-v", tls + ":/fixture-tls:ro",
    "-v", tls + "/roots.pem:/run/ci-agent-trust/roots.pem:ro", "-v", tls + "/roots.pem:/etc/ssl/certs/ca-certificates.crt:ro",
    "-e", "NODE_EXTRA_CA_CERTS=/run/ci-agent-trust/roots.pem",
    ...(credentials ? ["-v", credentials + ":/run/credentials:ro"] : []),
    ...(reviewToken ? ["-e", "DEV_AGENT_AGY_REVIEW_TOKEN", "-e", "DEV_AGENT_AGY_REVIEW_GATEWAY=http://gateway.example.test/proxy/gemini"] : []),
    ...(socket ? ["-v", socket + ":/run/model.sock:ro", "-v", workspace + ":/fixture:ro"] : []),
    ...(target === "docker-issue-plan" ? ["-v", workspace + ":/workspace:ro", "-e", "GIT_OPTIONAL_LOCKS=0"] : []),
    image, "-ec", [
      'if [ "$2" = docker-issue-plan ]; then',
      '  test "$(git -c safe.directory=/workspace rev-parse HEAD)" = "$1"',
      'elif [ "$2" != auth ]; then',
      '  cp -a /fixture/. /workspace',
      '  test "$(git -c safe.directory=/workspace rev-parse HEAD)" = "$1"',
      '  chown -R node:node /workspace',
      'fi',
      'exec node /fixtures/agy-addon/verify.mjs "$1" "$2"',
    ].join("\n"), "sh", headSha, target,
  ], { timeout: 60_000, env: { ...process.env, DEV_AGENT_AGY_REVIEW_TOKEN: reviewToken } });
  console.log(stdout.trim(), image);
  if (target.endsWith("-proposal")) {
    const candidate = stdout.split("\n").find(line => line.startsWith("AGY proposal "));
    return parseAgyPatch(candidate?.slice("AGY proposal ".length) ?? "");
  }
}

it.runIf(headSha)("edits with AGY and preserves the binding across upgrades until service change or owner deletion", async () => {
  expect(new URL(process.env.DATABASE_URL!).host).toMatch(/^127\.0\.0\.1:\d+$/);
  expect(new URL(process.env.DATABASE_URL!).pathname).toBe("/agy_fixture");
  const prismaModule = "../apps/server/node_modules/@prisma/client/index.js";
  const { PrismaClient } = await import(prismaModule);
  const root = await mkdtemp(join(tmpdir(), "agy-credentials-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const owner = { id: 7, username: "alice" };
  const other = { id: 8, username: "bob" };
  const managers = [owner.username, other.username];
  const baseline = { image: process.env.AGY_DOCKER_BASELINE, substrateGeminiImage: process.env.AGY_SUBSTRATE_BASELINE };
  const candidate = { image: process.env.AGY_DOCKER_CANDIDATE, substrateGeminiImage: process.env.AGY_SUBSTRATE_CANDIDATE };
  const incomplete = "registry.example.invalid/agy-interrupted@sha256:" + "0".repeat(64);
  expect(candidate.image).not.toBe(baseline.image);
  expect(candidate.substrateGeminiImage).not.toBe(baseline.substrateGeminiImage);
  let pilotBlock: string | undefined;
  let credentialId = "", bindingId = "";
  const report = [
    "### Synthetic AGY adapter verification",
    "",
    "Isolated Docker and native supervisor with simulated identity and model responses. Live upstream and cluster checks remain separate.",
    "",
    "| Phase | Backend | Enabled | Unsupported | Review |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const [phase, images] of [["baseline", baseline], ["upgrade", candidate], ["rollback", baseline]] as const) {
    const db = new PrismaClient();
    const store = new PrismaTaskStore(db);
    const gateway = Fastify();
    const harness = await credentialsApp({ store, user: owner, managers, runner: {
      async checkAuth({ runnerImage, volumeMounts }) {
        expect(volumeMounts).toHaveLength(1);
        if (runnerImage === incomplete) {
          // The local daemon has no completed image after an interrupted pull.
          // Exercise Docker's actual startup refusal without contacting a registry.
          await expect(run("auth", incomplete, undefined, volumeMounts![0].source)).rejects.toMatchObject({ code: 125 });
          return 125;
        }
        if (phase === "upgrade") {
          // Make the last readiness probe fail like a replica missing its adapter executable.
          expect(runnerImage).toBe(candidate.image);
          return 127;
        }
        await run("auth", runnerImage, undefined, volumeMounts![0].source);
        return 0;
      },
    } });
    try {
      const { app, config, headers } = harness;
      config.credentialsRoot = config.credentialsRootHost = root;
      const operations = phase === "upgrade" ? ["review", "implementation"] : ["review"];
      const install = (serviceId: string) => parseCodingAgentAddons(JSON.stringify([{
        id: agent, displayName: "AGY", login: ["apikey"], operations, serviceId, ...images,
      }]));
      config.codingAgentAddons = install("gemini");
      const capabilities = addonCapabilities(config.codingAgentAddons[0]!, true);
      expect(capabilities).toEqual({ docker: operations, substrate: ["review"] });
      const triggers = { review: "SLASH_REVIEW", implementation: "ISSUE_ASSIGNED_PLAN", session: "SESSION_OPEN" } as const;
      for (const backend of ["docker", "substrate"] as const) {
        const unsupported = ADDON_OPERATIONS.filter(op => !capabilities[backend].includes(op));
        for (const op of ADDON_OPERATIONS) {
          const refusal = addonOperationRefusal(config, agent, triggers[op], backend);
          expect(Boolean(refusal)).toBe(unsupported.includes(op));
        }
        report.push(`| ${phase} | ${backend} | ${capabilities[backend].join(", ")} | ${unsupported.join(", ")} | Passed |`);
      }
      const verify = () => app.inject({ method: "POST", url: "/api/credentials/" + credentialId + "/verify", headers });
      const bind = (cookie = headers.cookie) => app.inject({ method: "POST", url: "/api/system/credential-bindings",
        headers: { ...headers, cookie }, payload: { runnerAgent: agent, credentialId } });
      if (phase === "baseline") {
        const created = await app.inject({ method: "POST", url: "/api/credentials", headers,
          payload: { agent, method: "apikey", label: "AGY", value: key } });
        expect(created.statusCode).toBe(201);
        credentialId = created.json().id;
        expect((await verify()).json().verified.ok).toBe(true);
        const bound = await bind();
        expect(bound.statusCode).toBe(201);
        bindingId = bound.json().id;
        const previous = config.codingAgentAddons;
        const account = await store.getCredential(credentialId);
        const binding = await store.getCredentialBinding(bindingId);
        config.codingAgentAddons = parseCodingAgentAddons(JSON.stringify([{ ...previous[0], image: incomplete }]));
        const interrupted = await verify();
        expect(interrupted.statusCode).toBe(503);
        expect(interrupted.json().code).toBe("addon_unavailable");
        expect(await store.getCredential(credentialId)).toEqual(account);
        expect(await store.getCredentialBinding(bindingId)).toEqual(binding);
        // Both real fixture reviews below must still run on the original binding.
        config.codingAgentAddons = previous;
      }
      expect(await store.getCredential(credentialId)).toMatchObject({ agent, ownerGitlabUserId: owner.id,
        ownerUsername: owner.username, addonServiceId: "gemini", verifiedOk: true });
      expect(await store.getCredentialBinding(bindingId)).toMatchObject({ credentialId, runnerAgent: agent,
        boundByUserId: owner.id, targetKind: "system" });
      if (phase === "rollback") expect((await verify()).json().verified.ok).toBe(true);
      const denied = await bind(await harness.signInAs(other));
      expect(denied.statusCode).toBe(403);
      expect(denied.json().code).toBe("not_credential_owner");
      const resolve = () => enforceLaunchGate(store, config).resolveSystemCredential!(agent);
      config.agentAuthManagerUsers = [other.username];
      expect(await resolve()).toMatchObject({ ok: false, reason: "owner_not_manager" });
      config.agentAuthManagerUsers = managers;
      const selected = await resolve();
      expect(selected).toMatchObject({ ok: true, credentialId, bindingId, ownerGitlabUserId: owner.id, source: "system" });
      if (!selected.ok) throw new Error("No AGY binding");
      const inject = () => resolveCredentialInjection({ config, agent, credentialId: selected.credentialId,
        getCredential: id => store.getCredential(id) });
      const injection = await inject();
      expect(injection?.hostDir).toBe(join(root, credentialId));

      const project = { id: 17, pathWithNamespace: "fixture/agy" };
      const task = await store.createTask({ trigger: "SLASH_REVIEW", project, headSha, agent,
        mergeRequest: { iid: 1, sourceBranch: "topic", targetBranch: "main" },
        payload: { runnerSubstrateReview: true, providerResolved: { actual: "custom", gateway: "gemini-apikey",
          model, credentialId: selected.credentialId, addonBindingId: selected.bindingId } } });
      const dockerTask = await store.createTask({
        project, agent, trigger: "SLASH_REVIEW", headSha, mergeRequest: { iid: 3, sourceBranch: "topic", targetBranch: "main" },
        payload: {}, dedupeSuffix: "docker-" + phase,
      });
      const control = await store.createTask({
        project: { id: 18, pathWithNamespace: "fixture/other" }, agent, trigger: "SLASH_REVIEW", payload: {}, dedupeSuffix: phase,
      });
      // Keep the existing global upgrade checks separate. These reviews use
      // the stable registry and change only one project's approved images.
      const stable = { id: agent, displayName: "AGY", serviceId: "gemini", operations: ["review"], login: ["apikey"], ...baseline };
      const check = (...args: string[]) => spawnSync(process.execPath, [
        "--import", "tsx", "apps/server/src/check-coding-agent-addons.ts", "--pilot-stdin", ...args,
      ], { encoding: "utf8", input: process.env.AGY_ADAPTER_RECEIPT, env: {
        DATABASE_URL: process.env.DATABASE_URL, CODING_AGENT_ADDONS: JSON.stringify([stable]), ADDON_ID: agent,
        ADDON_PROJECT_ID: String(project.id), ADDON_PROJECT_PATH: project.pathWithNamespace,
        ADDON_COMMIT: process.env.GITHUB_SHA, ADDON_DOCKER_IMAGE: candidate.image, ADDON_SUBSTRATE_IMAGE: candidate.substrateGeminiImage,
      } });
      const claim = async (pending: typeof task, backend: "docker" | "substrate", entry = config.codingAgentAddons![0]) =>
        (await store.claimProcessTask({
          taskId: pending.id, runOwner: "fixture", claimUntil: "2100-01-01T00:00:00.000Z", now: new Date().toISOString(),
          workerPhase: "PREPARING", substrateReview: backend === "substrate", addonVersion: addonVersionForClaim(entry, pending, backend),
        }))!;
      const deferred: { pending: typeof task; backend: "docker" | "substrate" }[] = [];
      if (!pilotBlock) {
        // A worker returned these reviews to the queue before the pilot was configured.
        for (const backend of ["docker", "substrate"] as const) {
          const legacy = await store.createTask({
            project, agent, trigger: "SLASH_REVIEW", payload: {}, dedupeSuffix: "legacy-" + backend,
          });
          await claim(legacy, backend);
          const pending = await store.updateTaskIfStatusAndRunOwner(legacy.id, "RUNNING", "fixture", {
            status: "PENDING", ...releaseProcessClaimPatch(),
          });
          deferred.push({ pending: pending!, backend });
        }
        const preview = check();
        expect(preview.status, preview.stderr).toBe(0);
        expect(preview.stdout).toContain("Waiting for first claim: 2 | Already claimed or pinned: 2");
        const approved = check("--confirm", preview.stdout.match(/--confirm ([a-f0-9]{64})/)![1]!);
        expect(approved.status, approved.stderr).toBe(0);
        pilotBlock = approved.stdout;
      }
      const registry = (enabled: boolean) => parseCodingAgentAddons(JSON.stringify([{
        ...stable, pilot: { ...JSON.parse(pilotBlock!), enabled },
      }]));
      const globalRegistry = config.codingAgentAddons;
      config.codingAgentAddons = registry(phase === "upgrade");
      const entry = config.codingAgentAddons[0]!;
      const nativeClaim = await claim(task, "substrate");
      const dockerClaim = await claim(dockerTask, "docker");
      if (phase === "baseline") {
        const exported = check("--preview-json");
        expect(exported.status, exported.stderr).toBe(0);
        // The system binding and the other project's pending task are outside this scope.
        expect(JSON.parse(exported.stdout).pilot.impact).toEqual({
          waiting: 0, protected: 4, projectBindings: 0, pins: [
            { backend: "docker", digest: baseline.image!.split("@")[1], count: 1 },
            { backend: "substrate", digest: baseline.substrateGeminiImage!.split("@")[1], count: 1 },
          ],
        });
        const enabled = registry(true)[0]!;
        for (const { pending, backend } of deferred) {
          const resumed = await claim(pending, backend, enabled);
          expect(taskAddonVersion(resumed)).toBeUndefined();
          await store.updateTask(resumed.id, { status: "CANCELLED", ...releaseProcessClaimPatch() });
        }
      }
      for (const backend of ["docker", "substrate"] as const) {
        expect(addonVersionForClaim(entry, control, backend)).toBeUndefined();
      }
      expect(runnerImageForAgent(config, agent, control)).toBe(baseline.image);
      expect(substrateAddonGateway(addonForRun(entry, control, "substrate"))?.image).toBe(baseline.substrateGeminiImage);
      await store.updateTask(control.id, { status: "CANCELLED" });
      const receipts = new SubstrateReviewReceipts(db);
      expect(await receipts.stageInput(task.id, "fixture", task.id, { targetSha: headSha, baseSha: "a".repeat(40),
        targetBranch: "main", prompt: "Review sum.js", repositoryUrl: "https://git.example.test/fixture/agy.git" })).toBe(true);
      const actor = { atespace: "ci", name: "agy-" + phase, uid: randomUUID() };
      const runs = new PrismaActorRunStore(db);
      await runs.reserve({ actor, runId: task.id, taskId: task.id, targetSha: headSha, planHash: "fixture",
        templateVersion: "fixture", actorTemplate: { atespace: "ci", name: "review-template" } });
      await runs.compareAndSet(task.id, 0, { state: "running", actorUid: actor.uid });
      const { publicKey } = generateKeyPairSync("ed25519");
      expect(await receipts.bindManagerKey(task.id, actor, publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
      let activeActor = actor;
      const authorize = authorizeSubstrateClaudeReview({ config, store, project, receipts,
        verify: async token => token === "synthetic-actor" ? activeActor : undefined });
      const nativeReplies = [review];
      const upstream = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(nativeReplies.shift() ?? review, { headers: { "content-type": "text/event-stream" } }));
      const dockerReplies = phase === "upgrade" ? [] : [review];
      const dockerUpstream = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(review, { headers: { "content-type": "text/event-stream" } }));
      const tokens = createProxyTaskTokenService(store);
      await registerDockerGeminiReviewGateway(gateway, { config, store, taskTokens: tokens, modelUpstream: { fetch: dockerUpstream } });
      gateway.post("/v1beta/models/*", async (req, reply) => {
        expect(req.url).toBe(resource);
        expect(req.headers["x-goog-api-key"]).toBe(key);
        return reply.type("text/event-stream").send(dockerReplies.shift());
      });
      await registerSubstrateClaudeGateway(gateway, { authorize, modelUpstream: { fetch: upstream } });
      const socket = join(harness.workDir, "gateway.sock");
      await gateway.listen({ path: socket });
      // Flip while both tasks hold claims. Their original images must still run.
      config.codingAgentAddons = registry(phase !== "upgrade");
      const docker = runnerImageForAgent(config, agent, dockerClaim);
      const native = substrateAddonGateway(addonForRun(config.codingAgentAddons[0], nativeClaim, "substrate"))!.image;
      expect(docker).toBe(images.image);
      expect(native).toBe(images.substrateGeminiImage);
      if (phase === "upgrade") {
        expect((await promisify(execFile)("docker", ["image", "inspect", "--format",
          '{{index .Config.Labels "io.dev-agent.agy-review-gateway"}}', docker])).stdout.trim()).toBe("1");
        config.codingAgentAddons[0]!.dockerGeminiReview = true;
        await store.updateTask(dockerTask.id, { payload: { ...(dockerClaim.payload as object),
          providerResolved: { actual: "custom", gateway: "gemini-apikey", model, credentialId, addonBindingId: bindingId } } });
        const issued = await tokens.issue({ taskId: dockerTask.id, credentialId });
        try {
          await run("docker-gateway", docker, socket, undefined, issued.token);
          expect(dockerUpstream).toHaveBeenCalledOnce();
          expect(dockerUpstream.mock.calls[0]).toMatchObject(["https://generativelanguage.googleapis.com" + resource,
            { headers: { "x-goog-api-key": key } }]);
        } finally { await tokens.revoke({ taskId: dockerTask.id }); }
      } else {
        await run("docker", docker, socket, injection!.hostDir);
        expect(dockerUpstream).not.toHaveBeenCalled();
      }
      await run("substrate", native, socket);
      await store.updateTask(dockerTask.id, { status: "COMPLETED" });
      config.codingAgentAddons = globalRegistry;
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(upstream.mock.calls[0][0]).toBe("https://generativelanguage.googleapis.com" + resource);
      expect(upstream.mock.calls[0][1]?.headers).toMatchObject({ "x-goog-api-key": key });
      console.log(phase, { owner: owner.id, credentialId, bindingId, taskId: task.id, headSha, otherOwner: 403 });

      if (phase === "upgrade") {
        const file = "/workspace/sum.js";
        dockerReplies.push(
          event({ functionCall: { name: "read_file", args: { Path: file } } }),
          event({ functionCall: { name: "edit_file", args: { Path: file, Target: "a - b", Replacement: "a + b" } } }),
          event({ text: "Fixed sum.js" }),
        );
        await run("edit", docker, socket, injection!.hostDir);

        dockerReplies.push(
          event({ functionCall: { name: "read_file", args: { Path: file } } }),
          event({ text: "# Sum plan\n\nInspect sum.js, add the two arguments and run the arithmetic tests." }),
        );
        await run("docker-issue-plan", docker, socket, injection!.hostDir);
        expect(dockerReplies).toHaveLength(0);

        const candidate = parseAgyPatch(await readFile("fixtures/agy-addon/proposal.json", "utf8"));
        const proposal = await store.createTask({ trigger: "MR_FIX_PLAN", project, headSha, agent, generation: 1,
          command: { kind: "fix", agent, instruction: "Fix sum.js to add the two arguments." },
          mergeRequest: { iid: 2, sourceBranch: "proposal", targetBranch: "main" },
          payload: { runnerSubstrateReview: true, agyMrPatch: "plan", providerResolved: {
            actual: "custom", gateway: "gemini-apikey", model, credentialId: selected.credentialId, addonBindingId: selected.bindingId } } });
        await store.updateTask(proposal.id, { status: "RUNNING", runOwner: "fixture", runClaimUntil: "2100-01-01T00:00:00.000Z" });
        expect(await receipts.stageInput(proposal.id, "fixture", proposal.id, { targetSha: headSha, baseSha: "a".repeat(40),
          outputKind: "mr-fix-plan", targetBranch: "main", prompt: "Fix sum.js to add the two arguments.",
          repositoryUrl: "https://git.example.test/fixture/agy.git" })).toBe(true);
        activeActor = { atespace: "ci", name: "agy-proposal", uid: randomUUID() };
        await runs.reserve({ actor: activeActor, runId: proposal.id, taskId: proposal.id, targetSha: headSha, planHash: "fixture",
          templateVersion: "fixture", actorTemplate: { atespace: "ci", name: "review-template" } });
        await runs.compareAndSet(proposal.id, 0, { state: "running", actorUid: activeActor.uid });
        expect(await receipts.bindManagerKey(proposal.id, activeActor, publicKey.export({ format: "jwk" }).x!)).toBe("accepted");
        expect(await authorize("synthetic-actor", "gemini-apikey")).toBeUndefined();
        const installProposals = (projectId: number) => parseCodingAgentAddons(JSON.stringify([{
          ...install("gemini")[0], operations: ["review"], approvedMrPatch: { projectId, projectPath: project.pathWithNamespace },
        }]));
        config.codingAgentAddons = installProposals(18);
        expect(await authorize("synthetic-actor", "gemini-apikey")).toBeUndefined();
        config.codingAgentAddons = installProposals(project.id);
        const grant = await authorize("synthetic-actor", "gemini-apikey");
        expect(grant?.credentialId).toBe(credentialId);
        const replies = [event({ functionCall: { name: "read_file", args: { Path: file } } }),
          event({ text: JSON.stringify(candidate) })];
        dockerReplies.push(...replies);
        nativeReplies.push(...replies);
        expect(await run("docker-proposal", docker, socket, injection!.hostDir)).toEqual(candidate);
        expect(await run("substrate-proposal", substrateAddonGateway(config.codingAgentAddons[0])!.image, socket)).toEqual(candidate);
        expect(upstream).toHaveBeenCalledTimes(3);
        config.codingAgentAddons = install("gemini");
        expect(await grant?.isActive()).toBe(false);
        await store.updateTask(proposal.id, { status: "COMPLETED" });
        activeActor = actor;

        const originalGrant = await store.getCredentialBinding(bindingId);
        const originalAccount = await store.getCredential(credentialId);
        const failedProbe = await verify();
        expect(failedProbe.statusCode).toBe(503);
        expect(failedProbe.json().code).toBe("addon_unavailable");
        expect(await store.getCredential(credentialId)).toEqual(originalAccount);
        expect(await store.getCredentialBinding(bindingId)).toEqual(originalGrant);
        console.log("Synthetic adapter probe failed. Restore both baseline images without reauthorizing.");
      }

      if (phase === "rollback") {
        const generate = () => gateway.inject({ method: "POST", url: "/internal/substrate/claude" + resource,
          headers: { authorization: "Bearer synthetic-actor" }, payload: { model } });
        const expectDenied = async () => {
          const calls = upstream.mock.calls.length;
          expect((await resolve()).ok).toBe(false);
          expect(await inject()).toBeUndefined();
          expect((await generate()).statusCode).toBe(401);
          expect(upstream).toHaveBeenCalledTimes(calls);
        };
        const original = await authorize("synthetic-actor", "gemini-apikey");
        expect(await original?.isActive()).toBe(true);
        config.codingAgentAddons = install("other-service");
        expect(await original?.isActive()).toBe(false);
        for (const response of [await verify(), await bind()]) {
          expect(response.statusCode).toBe(409);
          expect(response.json().code).toBe("addon_service_changed");
          expect(response.json().error).toContain("重新授权");
          expect(response.body).not.toContain(key);
        }
        await expectDenied();
        console.log("Changed service rejected verification, rebinding, Docker injection and native generation");

        config.codingAgentAddons = install("gemini");
        expect(await resolve()).toMatchObject({ ok: true, credentialId, bindingId });
        expect(await inject()).toEqual(injection);
        expect((await generate()).statusCode).toBe(200);
        expect(upstream).toHaveBeenCalledTimes(2);
        const deleted = await app.inject({ method: "DELETE", url: "/api/credentials/" + credentialId, headers });
        expect(deleted.statusCode).toBe(204);
        expect(await store.getCredential(credentialId)).toBeUndefined();
        expect(await store.getCredentialBinding(bindingId)).toBeUndefined();
        await expect(stat(join(root, credentialId))).rejects.toMatchObject({ code: "ENOENT" });
        await expectDenied();
        console.log("Owner deletion cleared the credential, binding and files. Docker and Substrate refused reuse.");
      }
      await store.updateTask(task.id, { status: "COMPLETED" });
    } finally {
      await gateway.close();
      await harness.cleanup();
      await db.$disconnect();
      vi.unstubAllGlobals();
    }
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    report.push("", "The project pilot ran both claimed image digests across a switch. The control project kept its baseline selection. The first reviews after withdrawal used the original releases.");
    report.push("", "A different owner could not rebind the account. Both backends rejected a changed service identity and reuse after owner deletion.", "");
    await appendFile(process.env.GITHUB_STEP_SUMMARY, report.join("\n"));
  }
}, 240_000);
