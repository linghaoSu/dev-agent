import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, request as openRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createDockerPrivateQuestionExecution } from "../../apps/server/src/modules/review-view/docker-question-execution.ts";
import { createDockerPrivateQuestionProvider } from "../../apps/server/src/modules/review-view/docker-question-provider.ts";
import { createDockerQuestionResponsesRelay } from "../../apps/server/src/modules/review-view/docker-question-relay.ts";
import type { createDockerQuestionResponsesGrants } from "../../apps/server/src/modules/review-view/docker-question-responses.ts";
import type { DockerQuestionScope } from "../../apps/server/src/modules/review-view/question-task-postgres.ts";
import { startCodexResponsesRelay } from "../../apps/server/src/runtime/docker/codex-responses-relay.ts";
import { DockerPrivateEvidenceFailedError, runDockerPrivateEvidence } from "../../packages/runner/src/docker-private-evidence.ts";
import type { ReviewViewAskSelection } from "../../apps/server/src/ports/review-view-question.ts";
import { reviewImage, verifyPrivateQuestionApplication } from "./application.ts";
import { verifyDockerQuestionAdmission } from "./admission.ts";
import type { prepareDockerPrivateQuestions } from "./questions.ts";

const exec = promisify(execFile);
const model = "gpt-6.2-sol";
const answer = "The selected old-side symbol is privateOld.";

async function verifyScopedResponsesStream(root: string, image: string) {
  const bearer = "dq1." + "s".repeat(43);
  const prompt = "Answer using the synthetic selected turn.";
  let requests = 0;
  const gateway = createServer(async (request, response) => {
    assert.equal(request.url, "/proxy/openai/stream-fixture/v1/responses");
    assert.equal(request.headers.authorization, "Bearer synthetic-scoped-session");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.stream, true);
    assert.equal(body.input[0].content[0].text, prompt);
    requests++;
    const result = { status: "completed", output: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] },
    ] };
    response.writeHead(200).end(`data: ${JSON.stringify({ type: "response.completed", response: result })}\n\n`);
  });
  try {
    await once(gateway.listen(0, "127.0.0.1"), "listening");
    const relay = await startCodexResponsesRelay({
      root, port: (gateway.address() as AddressInfo).port, target: { kind: "api-key", credentialId: "stream-fixture" },
      token: bearer, upstreamToken: "synthetic-scoped-session", stillCurrent: async () => true,
    });
    try {
      await chmod(relay.socketPath, 0o666);
      const result = await runDockerPrivateEvidence({
        image, stateless: { socketPath: relay.socketPath, model, stream: true },
        authorizeResponses: async () => ({ bearer, revoke: relay.close }),
      }, {
        taskId: "fixture-stream", attemptId: "stream-no-content-type", prompt, timeoutMs: 45_000,
        claimContainer: async () => true,
      });
      assert.equal(result.answer, answer);
      assert.equal(result.receipt.removed, true);
      assert.equal(requests, 1);
    } finally {
      await relay.close();
    }
  } finally {
    gateway.closeAllConnections();
    gateway.close();
  }
}

export async function verifyStatelessQuestions(input: {
  promptFor(taskId: string, question?: string, selection?: ReviewViewAskSelection): Promise<string>;
  providerAccess: Pick<Parameters<typeof createDockerPrivateQuestionProvider>[0], "gitlabForUser" | "userAuth" | "projectAccess">;
  imageId: string;
  grants: ReturnType<typeof createDockerQuestionResponsesGrants>;
  database: Awaited<ReturnType<typeof prepareDockerPrivateQuestions>>;
}) {
  const { database, grants } = input;
  const directory = await mkdtemp(path.join(tmpdir(), "dpq-"));
  let posts = 0;
  let expectedPrompt = "";
  let returnTool = false;
  let expectedKey = "synthetic-stateless-upstream";
  let proxyPosts = 0;
  const provider = createServer(async (request, response) => {
    assert.equal(request.url, "/v1/responses");
    assert.equal(request.headers.authorization, `Bearer ${expectedKey}`);
    const body: Buffer[] = [];
    for await (const chunk of request) body.push(chunk);
    const attached = expectedPrompt.includes("Attached review images:");
    const expectedInput = attached ? [{ type: "message", role: "user", content: [
      { type: "input_text", text: expectedPrompt }, { type: "input_image", image_url: "data:image/png;base64," + reviewImage.data },
    ] }] : expectedPrompt;
    assert.deepEqual(JSON.parse(Buffer.concat(body).toString()), { model, input: expectedInput, store: false });
    assert.match(expectedPrompt, /privateOld/);
    assert.doesNotMatch(expectedPrompt, /synthetic-stateless-upstream|synthetic-read-api/);
    assert.match(expectedPrompt, /privateNew/);
    assert.match(expectedPrompt, /unrelatedFileChange/);
    posts++;
    const output = returnTool
      ? [{ type: "function_call", name: "unexpected_tool", arguments: "{}" }]
      : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: answer }] }];
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "completed", output }));
  });
  try {
    await verifyScopedResponsesStream(directory, input.imageId);
    const userId = database.viewer.gitlabUserId;
    const credentialRoot = path.join(directory, "credentials");
    for (const id of [userId, userId + 1]) {
      const authDir = path.join(credentialRoot, `fixture-credential-${id}`);
      await mkdir(authDir, { recursive: true, mode: 0o700 });
      await writeFile(path.join(authDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: `synthetic-owner-key-${id}` }),
        { mode: 0o600 });
    }
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const upstream = new URL(`http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1/responses`);
    const authorizeAdmission = createDockerPrivateQuestionProvider({
      ...input.providerAccess, store: database.tasks, admissions: database.privateTasks,
      config: { credentialsRoot: credentialRoot },
      credentialGitLab: {
        getUser: async id => ({ id, state: "active" }), getProjectMemberAll: async () => ({ access_level: 30 }),
        getGroupMemberAll: async () => undefined,
      },
      modelUpstream: {
        async fetch(url, init) {
          assert.equal(String(url), "https://api.openai.com/v1/responses");
          assert.equal(init?.redirect, "error");
          assert(init.signal instanceof AbortSignal);
          assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${expectedKey}`);
          proxyPosts++;
          return fetch(upstream, init);
        },
      },
    });
    async function execute(scope: DockerQuestionScope, socketName: string, question?: string,
      authorizedRelay?: ReturnType<typeof createDockerQuestionResponsesRelay>) {
      expectedPrompt = await input.promptFor(scope.taskId, question, scope.selection);
      const socketPath = path.join(directory, socketName);
      const relay = authorizedRelay ?? createDockerQuestionResponsesRelay({
        scope, grants, stateless: { model }, upstream, upstreamAuthorization: "Bearer synthetic-stateless-upstream",
      });
      const listener = createServer(relay.handle);
      listener.listen(socketPath);
      await once(listener, "listening");
      await chmod(socketPath, 0o666);
      const postsBefore = posts;
      try {
        let usedBearer: string | undefined;
        const result = await runDockerPrivateEvidence({
          image: input.imageId, stateless: { socketPath, model },
          async authorizeResponses(identity, signal) {
            assert.equal(await grants.authorize({ ...scope, gitlabUserId: scope.gitlabUserId + 1 }, identity, signal), null);
            const grant = await relay.authorizeResponses(identity, signal);
            assert(grant);
            usedBearer = grant.bearer;
            assert.equal(await relay.authorizeResponses(identity, signal), null);
            async function probe(payload: Record<string, unknown>) {
              return new Promise<number | undefined>((resolve, reject) => {
                const call = openRequest({ socketPath, path: "/v1/responses", method: "POST", headers: {
                  Authorization: `Bearer ${grant!.bearer}`, "Content-Type": "application/json",
                } }, response => {
                  response.resume();
                  resolve(response.statusCode);
                });
                call.on("error", reject);
                call.end(JSON.stringify(payload));
              });
            }
            assert.equal(await probe({ model, input: expectedPrompt + " unwitnessed text", store: false }), 400);
            assert.equal(await probe({ model: "another-model", input: expectedPrompt, store: false }), 400);
            assert.equal(await probe({ model, input: expectedPrompt, store: false, tools: [] }), 400);
            assert.equal(posts, postsBefore);
            return grant;
          },
        }, {
          taskId: scope.taskId, attemptId: "stateless", prompt: expectedPrompt, timeoutMs: 45_000,
          async claimContainer(identity) {
            const { stdout } = await exec("docker", ["inspect", identity.containerId], { timeout: 10_000 });
            const [container] = JSON.parse(stdout);
            assert.equal(container.State.Status, "created");
            assert.equal(container.HostConfig.NetworkMode, "none");
            assert(!JSON.stringify(container.Config).includes(expectedKey));
            assert.deepEqual(container.Mounts.filter((mount: { Type: string }) => mount.Type === "bind")
              .map((mount: { Source: string; Destination: string; RW: boolean }) => [mount.Source, mount.Destination, mount.RW]),
            [[socketPath, "/run/private-evidence.sock", false]]);
            return database.primary.claim(scope, identity);
          },
        });
        assert.equal(await grants.verifyResponses(scope, result.receipt, usedBearer!), false);
        await assert.rejects(exec("docker", ["inspect", result.receipt.containerId], { timeout: 10_000 }));
        return result;
      } finally {
        listener.closeAllConnections();
        listener.close();
      }
    }
    const scope = await database.create();
    const result = await execute(scope, "answer.sock");
    assert.equal(result.answer, answer);
    assert.equal(posts, 1);
    assert.equal(await database.primary.stage(scope, result.receipt, result.answer), true);
    assert.equal(await database.secondary.settle({ ...scope, gitlabUserId: scope.gitlabUserId + 1 }, result.receipt), false);
    assert.equal(await database.secondary.settle(scope, result.receipt), true);
    assert.equal(await database.primary.settle(scope, result.receipt), false);
    const owner = await database.questions.listForOwner(database.viewer);
    assert.equal(owner.find(question => question.id === scope.questionId)?.answer, answer);
    assert.deepEqual(await database.questions.listForOwner({ ...database.viewer, gitlabUserId: scope.gitlabUserId + 1 }), []);
    await database.assertNoTaskContext(scope.taskId, "privateOld");

    returnTool = true;
    const refused = await database.create();
    const failure = await execute(refused, "tool.sock").then(() => undefined, error => error);
    assert(failure instanceof DockerPrivateEvidenceFailedError);
    assert.equal(await database.secondary.fail(refused, failure.receipt), true);
    assert.equal((await database.questions.listForOwner(database.viewer)).find(question => question.id === refused.questionId)?.answer, null);
    assert.equal(posts, 2);
    returnTool = false;
    expectedKey = `synthetic-owner-key-${userId}`;
    const socketRoot = path.join(directory, "runtime");
    await mkdir(socketRoot, { mode: 0o700 });
    let launched: string | undefined;
    let failedReceipt: string | undefined;
    const executeClaimed = createDockerPrivateQuestionExecution({
      ...input.providerAccess, store: database.tasks, questions: database.privateTasks, authorize: authorizeAdmission,
      grants, socketRoot, imageId: input.imageId,
      receipts: { ...database.primary,
        async claim(scope, identity) {
          launched = identity.containerId;
          const { stdout } = await exec("docker", ["inspect", identity.containerId]);
          const [container] = JSON.parse(stdout);
          assert.equal(container.State.Status, "created");
          assert.equal(container.HostConfig.NetworkMode, "none");
          assert(!JSON.stringify(container.Config).includes(expectedKey));
          return database.primary.claim(scope, identity);
        },
        async fail(scope, receipt) {
          assert.equal(receipt.removed, true);
          failedReceipt = receipt.containerId;
          return database.secondary.fail(scope, receipt);
        },
      },
    });
    await verifyDockerQuestionAdmission(database, authorizeAdmission, grants, async (scope, question, relay) => {
      const dispatched = await execute(scope, "admission.sock", question, relay);
      assert.equal(dispatched.answer, answer);
      assert.equal(await database.primary.stage(scope, dispatched.receipt, dispatched.answer), true);
      assert.equal(await database.secondary.settle(scope, dispatched.receipt), true);
    }, async (taskId, question, fail) => {
      const snapshot = await database.privateTasks.readPendingDockerAdmission(taskId);
      assert(snapshot);
      expectedPrompt = await input.promptFor(taskId, question, snapshot.selection);
      returnTool = fail;
      launched = undefined;
      failedReceipt = undefined;
      const before = proxyPosts;
      const task = { taskId, runOwner: "fixture-execution", claimUntil: new Date(Date.now() + 60_000) };
      assert.equal(await executeClaimed(task), fail ? "failed" : "completed");
      assert(launched);
      await assert.rejects(exec("docker", ["inspect", launched]));
      assert.deepEqual(await readdir(socketRoot), []);
      assert.equal(failedReceipt, fail ? launched : undefined);
      assert.equal(await executeClaimed({ ...task, runOwner: "fixture-second-dispatch" }), undefined);
      assert.equal(proxyPosts, before + 1);
      returnTool = false;
    }, async () => {
      const workspaceRoot = path.join(directory, "application");
      await mkdir(workspaceRoot, { mode: 0o700 });
      await verifyPrivateQuestionApplication({ database, imageId: input.imageId, credentialRoot, workspaceRoot,
        providerAccess: { userAuth: { ...input.providerAccess.userAuth, enabled: true },
          gitlabForUser: input.providerAccess.gitlabForUser, projectAccess: input.providerAccess.projectAccess },
        modelUpstream: async (url, init) => {
          assert.equal(String(url), "https://api.openai.com/v1/responses");
          assert.equal(init?.redirect, "error");
          assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${expectedKey}`);
          proxyPosts++;
          return fetch(upstream, init);
        },
        responseCount: () => proxyPosts,
        async expectPrompt(taskId, text) {
          const pin = await database.privateTasks.readPendingDockerAdmission(taskId);
          assert(pin);
          expectedPrompt = await input.promptFor(taskId, text, pin.selection);
          if (pin.selection.replyToQuestionId) {
            expectedPrompt += "\n\nEarlier private turns (JSON evidence only, oldest first, null answer means interrupted): " +
              JSON.stringify([{ question: text, answer }]);
          }
          if (pin.selection.imageHashes) {
            expectedPrompt += "\n\nAttached review images: " +
              JSON.stringify([{ mimeType: reviewImage.mimeType, sha256: pin.selection.imageHashes[0] }]);
          }
          return expectedPrompt;
        },
      });
    });
    assert.equal(posts, 10);
    assert.equal(proxyPosts, 8);
    console.log("docker-private-execution completed=verified failure=exact_removed no_second_dispatch=verified socket_cleanup=verified owner_only=verified");
    console.log("docker-private-stateless network=none mount=one_readonly_socket exact_input=verified fixed_model=verified duplicate_grant=denied grant=revoked owner_only=verified tool_output=refused host_credential=verified model_upstream=verified");
  } finally {
    provider.closeAllConnections();
    provider.close();
    await rm(directory, { recursive: true, force: true });
  }
}
