// Two real Workers and Postgres. Only the forge, review agent and Manager are synthetic.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import Fastify from "fastify";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { PrismaTaskStore } from "../../apps/server/src/prisma-store.ts";
import { createProjectTools } from "../../apps/server/src/project-tools.ts";
import { createProjectToolCache } from "../../apps/server/src/runtime/project-tool-cache.ts";
import { createProjectToolRuntime, type ProjectToolRuntime } from "../../apps/server/src/runtime/project-tool-runtime.ts";
import { PrismaActorRunStore } from "../../apps/server/src/runtime/substrate/actor-run-store.ts";
import { SubstrateActorService } from "../../apps/server/src/runtime/substrate/actor-service.ts";
import { SubstrateReviewDispatcher } from "../../apps/server/src/runtime/substrate/review-dispatch.ts";
import { registerSubstrateReviewIntake } from "../../apps/server/src/runtime/substrate/review-intake.ts";
import { SubstrateReviewReceipts } from "../../apps/server/src/runtime/substrate/review-receipt.ts";
import { signManagerBody } from "../../docker/substrate-review/manager-result.mjs";
import type { AgentRunner } from "../../packages/runner/src/agent-runner.ts";
import { createDockerProjectTools } from "../../packages/runner/src/docker-project-tools.ts";
import type { ProjectToolBackend } from "../../packages/runner/src/project-tools.ts";
import type { SubstrateControlClient } from "../../packages/runner/src/substrate/control.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { signedReviewActor } from "../../tests/helpers/signed-substrate-actor.ts";

const signal = AbortSignal.timeout(540_000);
const image = "localhost:5001/fixture/go:current";
const headSha = "a".repeat(40);
const actorTemplate = { atespace: "ate-demo-counter", name: "owner-review" };
const review = { changeSummary: "Synthetic review", comments: [] };
const command = { op: "run", argv: ["cat", "/etc/fixture-owner"], files: [] };
const docker = (...args: string[]) => promisify(execFile)("docker", args, { timeout: 120_000 });

export async function verifyOwnerSwitch(control: SubstrateControlClient, native: ProjectToolBackend, cli: string) {
  assert.match(process.env.DATABASE_URL!, /^postgresql:\/\/postgres:fixture@127\.0\.0\.1:[0-9]+\/project_tools_fixture$/);
  const db = new PrismaClient();
  try {
    const engine = createDockerProjectTools(process.env.RUNNER_TEMP + "/tool-images/host/usr/local/bin/project-tool-host");
    const dockerResult = await scenario("docker", engine);
    console.log(JSON.stringify(dockerResult));
    const pinned = await native.resolve({ image, signal });
    await control.createActorTemplate({
      metadata: actorTemplate, workerSelector: { matchLabels: { workload: "counter" } },
      resources: { limits: { cpuMillicores: "250", memoryBytes: "268435456" } },
      snapshotConfig: { preferredFidelity: 1, goldenSnapshotConfig: { mode: 2 } },
      containers: [{ name: "review", image: pinned.baseId, command: ["/bin/sleep", "900"] }],
    }, signal);
    return [dockerResult, await scenario("substrate", native)];
  } finally { await db.$disconnect(); }

  async function scenario(kind: "docker" | "substrate", driver: ProjectToolBackend) {
    const substrate = kind === "substrate";
    const project = { id: substrate ? 52 : 51, pathWithNamespace: "fixture/owner", defaultBranch: "main" };
    const root = process.env.RUNNER_TEMP + "/owner-" + kind;
    const config = loadConfig({ GITLAB_URL: "https://gitlab.example.invalid", RUNNER_DOCKER_NETWORK: "none",
      CODEGRAPH_INIT_ENABLED: "0", REVIEW_VIEW_ENABLED: "0", REVIEW_VIEW_HOVER_ENABLED: "0",
      WORKSPACE_ROOT: root, CREDENTIALS_ROOT: root + "/auth", CREDENTIALS_ROOT_HOST: root + "/auth" });
    const store = new PrismaTaskStore(db);
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(project.id) },
      { perAgent: { codex: { model: "gpt-5.5" } } });
    const cache = createProjectToolCache(db, undefined);
    const settings = createProjectTools({ db, gitlab: { getCiLint: async () => ({ valid: true, merged_yaml: "{}", jobs: [] }) } });
    async function configure(marker: string) {
      const { revision } = await settings.get(project.id);
      assert.equal(await settings.save(project.id, { revision, defaultEnvironment: marker,
        environments: [{ name: marker, image, prewarm: "printf " + marker + " > /etc/fixture-owner" }] },
        { username: "owner", gitlabUserId: 7, email: "fixture@example.invalid" }), "saved");
    }
    const runs = new PrismaActorRunStore(db);
    const receipts = new SubstrateReviewReceipts(db);
    const actors = new SubstrateActorService(runs, control);
    const dispatcher = substrate ? new SubstrateReviewDispatcher({
      project, modelProvider: "codex-native-oauth", gitlabOrigin: "https://gitlab.example.invalid", runs, receipts, actors,
      gitlab: { getProject: async () => ({ id: project.id, path_with_namespace: project.pathWithNamespace }),
        getMergeRequest: async (_, iid) => ({ iid, state: "opened", source_branch: "topic", target_branch: "main",
          project_id: project.id, source_project_id: project.id, diff_refs: { base_sha: "b".repeat(40), head_sha: headSha } }) },
      plan: async () => ({ atespace: actorTemplate.atespace, actorTemplate, templateVersion: "owner-1", rules: [] }),
    }) : undefined;
    const ids: string[] = [];
    const create = async (iid: number) => {
      const task = await store.createTask({ project, trigger: "SLASH_REVIEW", agent: "codex", headSha,
        mergeRequest: { iid, sourceBranch: "topic", targetBranch: "main" }, payload: substrate ? { runnerSubstrateReview: true } : {} });
      ids.push(task.id);
      return task.id;
    };
    const dispatched: string[] = [];
    const backend = { ...driver, async open(ref) {
      const session = await driver.open(ref);
      return { close: () => session.close(), async run(input) {
        dispatched.push(ref.scope.taskId);
        return session.run(input);
      } };
    } } satisfies ProjectToolBackend;
    const containers = new Set<string>();
    const launches: string[] = [];
    const pending = new Map<string, { exec(): Promise<string>; release(): void }>();
    const runner = {
      async ensurePersistentContainer({ containerName, volumeMounts }) {
        const socket = volumeMounts.find(m => m.destination === "/run/ci-agent-tools");
        assert(socket);
        await docker("run", "--name", containerName, "--network", "none", "-d", "-v", cli + ":/project-run:ro",
          "-v", socket.source + ":" + socket.destination + ":ro", "--entrypoint", "/bin/sleep", image, "900");
        containers.add(containerName);
        await docker("exec", containerName, "git", "init", "-q", "/tmp/review");
        return containerName;
      },
      async executePromptInContainer({ containerName, taskId, env }, events) {
        launches.push(taskId);
        const gate = Promise.withResolvers<void>();
        pending.set(taskId, { release: gate.resolve, async exec() {
          const result = await docker("exec", "-w", "/tmp/review", "-e", "CI_AGENT_PROJECT_TOOL_SOCKET=" + env.CI_AGENT_PROJECT_TOOL_SOCKET,
            containerName, "/project-run", "--", ...command.argv);
          return result.stdout;
        } });
        await gate.promise;
        events.onStdout(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(review) } }) + "\n");
        return 0;
      },
    } as unknown as AgentRunner;

    async function worker() {
      const replica = new PrismaTaskStore(db);
      const tools = createProjectToolRuntime({ store: replica, settings, toolCache: cache, warn: () => assert.fail("tool cleanup failed"),
        backend: route => { assert.equal(route, kind); return backend; } });
      const instance = await createEnforceWorker(replica, config, runner, undefined, {
        projectToolRuntime: tools, substrateReview: dispatcher,
        workspaceProvider: {
          async prepareMergeRequest(_, mr) {
            const workspacePath = root + "/mr-" + mr.iid;
            await mkdir(workspacePath, { recursive: true });
            return { headSha, workspacePath };
          },
          async prepareIssue() { assert.fail("Unexpected Issue"); }, isWorkspaceDirty: async () => false, discardIssueWorkspace: async () => {},
        },
      });
      return { instance, tools };
    }
    const first = await worker(), next = await worker();
    async function start(id: string, replica: typeof first) {
      let finished = false;
      const done = replica.instance.processTask(id).finally(() => { finished = true; });
      for (;;) {
        const task = await store.getTask(id);
        if (finished) { await done; assert.fail(kind + " review ended before the tool request: " + task?.status + " " + task?.errorMessage); }
        if (task?.runOwner && replica.tools.enabled(id, task.runOwner, kind) &&
          (substrate ? (await runs.get(id))?.progress.state === "running" : pending.has(id))) {
          return { owner: task.runOwner, done };
        }
        await delay(250, undefined, { signal });
      }
    }

    const nonce = randomUUID();
    const manager = generateKeyPairSync("ed25519");
    const servers: ReturnType<typeof Fastify>[] = [];
    async function client(id: string, tools: ProjectToolRuntime, priorUid?: string) {
      if (!substrate) {
        const exec = pending.get(id)!;
        return { uid: undefined, run: async () => exec.exec(), finish: async () => exec.release() };
      }
      const run = (await runs.get(id))!;
      const live = await control.getActor(run.actor, signal);
      assert(live?.status.workerAssignment?.workerPodUid);
      const uid = live.metadata.uid;
      assert.equal(run.progress.actorUid, uid);
      if (priorUid) assert.equal(uid, priorUid);
      const { headers, verify } = await signedReviewActor(live.metadata);
      const app = Fastify();
      servers.push(app);
      registerSubstrateReviewIntake(app, receipts, verify, undefined, undefined, [], undefined, tools);
      const url = "/internal/substrate/runs/" + id;
      const input = (await app.inject({ url: url + "/input", headers })).json();
      assert.equal(input.supportsProjectTools, true);
      assert.equal(input.actorUid, uid);
      assert(!Object.hasOwn(input, "projectToolSettings"));
      if (!priorUid) assert.equal((await app.inject({ url: url + "/manager-key", method: "PUT", headers,
        payload: { publicKey: manager.publicKey.export({ format: "jwk" }).x } })).statusCode, 204);
      function send(op: "result" | "project-tools", body: object) {
        const payload = JSON.stringify({ targetSha: headSha, ...body });
        const signature = signManagerBody(manager.privateKey, input, op, payload);
        return app.inject({ url: url + "/" + op, method: op === "result" ? "PUT" : "POST", payload,
          headers: { ...headers, "x-dev-agent-manager-signature": signature } });
      }
      return { uid, async run(requestId = nonce, expected = 200) {
        const reply = await send("project-tools", { nonce: requestId, command });
        assert.equal(reply.statusCode, expected);
        if (expected === 403) return;
        const result = reply.json();
        assert.equal(result.exitCode, 0, result.stderr);
        return result.stdout;
      }, async finish() { assert.equal((await send("result", { status: "completed", review })).statusCode, 204); } };
    }

    try {
      await configure("old");
      const original = await create(1);
      const initial = await start(original, first);
      const agent = await client(original, first.tools);
      assert.equal(await agent.run(), "old");
      await configure("new");
      assert.equal(await agent.run(randomUUID()), "old");
      let replacement: string;
      if (substrate) {
        await first.instance.shutdown();
        await initial.done;
        assert((await store.listRecoverableProcessTasks(new Date().toISOString())).some(t => t.id === original && t.status === "RUNNING"));
        const resumed = await start(original, next);
        replacement = resumed.owner;
        const same = await client(original, next.tools, agent.uid);
        await same.run(nonce, 403);
        assert.equal(dispatched.length, 2);
        assert.equal(await same.run(randomUUID()), "old");
        await same.finish();
        await resumed.done;
        assert.equal((await store.getTask(original))?.status, "COMPLETED");
      } else {
        // Expire a real EXECUTING claim while the original Runner is still attached.
        // Docker has no Manager nonce and must not reattach the socket or launch another Exec.
        const expired = await store.updateTask(original, { runClaimUntil: new Date(0).toISOString() });
        assert.equal(expired.workerPhase, "EXECUTING");
        assert((await store.listRecoverableProcessTasks(new Date().toISOString())).some(t => t.id === original));
        await next.instance.processTask(original);
        const retained = (await store.getTask(original))!;
        replacement = retained.runOwner!;
        assert.equal(retained.status, "RUNNING");
        assert.match(retained.errorMessage!, /without restarting/);
        assert.equal(next.tools.enabled(original, replacement, kind), false);
        await assert.rejects(agent.run(), { code: 125 });
        await agent.finish();
        await initial.done;
      }
      assert(replacement && replacement !== initial.owner);
      console.log(JSON.stringify({ kind, original, distinctOwners: true, originalCommands: dispatched.length, actorUid: agent.uid }));
      const fresh = await create(2);
      const other = await start(fresh, next);
      const newAgent = await client(fresh, next.tools);
      assert.equal(await newAgent.run(), "new");
      await newAgent.finish();
      await other.done;
      assert.equal((await store.getTask(fresh))?.status, "COMPLETED");
      assert.deepEqual(dispatched, substrate ? [original, original, original, fresh] : [original, original, fresh]);
      assert.deepEqual(launches, substrate ? [] : [original, fresh]);
      return { kind, original, fresh, changedOwner: true, originalOutput: ["old", "old"], newOutput: "new",
        originalDispatches: dispatched.length - 1, newDispatches: 1, ...(substrate
          ? { actorUid: agent.uid, sameActor: true, sameNonceStatus: 403, nextNonceOutput: "old", newTaskSameNonce: 200 }
          : { retained: "unconfirmed", staleSocketExit: 125, launches }) };
    } finally {
      for (const request of pending.values()) request.release();
      await Promise.all([first.instance.shutdown(), next.instance.shutdown()]);
      await Promise.all([first.tools.stop(), next.tools.stop(), ...servers.map(server => server.close())]);
      for (const name of containers) await docker("rm", "-f", name);
      if (substrate) for (const id of ids) {
        const run = await actors.cleanup(id, signal);
        if (run) {
          while (await control.getActor(run.actor, signal)) await delay(500, undefined, { signal });
          if (run.progress.state === "cleanup") await actors.cleanup(id, signal);
          assert.equal((await runs.get(id))?.progress.state, "released");
        }
      }
      const partition = { backend: kind, projectId: project.id };
      await cache.collect(partition, { maxBytes: 0, idleDays: 1 }, driver, signal);
      assert.equal(await db.projectToolResource.count({ where: partition }), 0);
      assert.equal(await db.projectToolVersion.count({ where: partition }), 0);
    }
  }
}
