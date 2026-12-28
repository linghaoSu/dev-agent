import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createDockerQuestionResponsesRelay } from "../../apps/server/src/modules/review-view/docker-question-relay.ts";
import type { createDockerQuestionResponsesGrants } from "../../apps/server/src/modules/review-view/docker-question-responses.ts";
import type { DockerQuestionScope } from "../../apps/server/src/modules/review-view/question-task-postgres.ts";
import { buildCodexEvidenceCommand } from "../../packages/runner/src/commands.ts";
import { finalAssistantMessage, parseAgentTranscript } from "../../packages/shared/src/index.ts";
import type { DockerPrivateEvidenceIdentity } from "../../packages/runner/src/docker-private-evidence.ts";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";
import type { prepareDockerPrivateQuestions } from "./questions.ts";

const exec = promisify(execFile);
const docker = async (...args: string[]) => (await exec("docker", args, { timeout: 15_000 })).stdout.trim();

export async function verifySocketQuestion(input: {
  scope: DockerQuestionScope;
  prompt: string;
  imageId: string;
  grants: ReturnType<typeof createDockerQuestionResponsesGrants>;
  database: Awaited<ReturnType<typeof prepareDockerPrivateQuestions>>;
}) {
  const { scope, imageId, database } = input;
  let nativeRequests = 0;
  const answer = "The selected old-side symbol is privateOld.";
  const provider = createServer(async (request, response) => {
    assert.equal(request.url, "/v1/responses");
    assert.equal(request.headers.authorization, "Bearer synthetic-socket-upstream");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    const evidence = JSON.stringify(payload.input);
    const tools = [...(payload.tools ?? []), ...payload.input.flatMap((item: { type?: string; tools?: unknown[] }) =>
      item.type === "additional_tools" ? item.tools ?? [] : [])];
    assert(tools.every(tool => tool.type === "function" && tool.name === "update_plan"));
    assert.match(evidence, /privateOld/);
    assert.match(evidence, /privateNew/);
    assert.match(evidence, /unrelatedFileChange/);
    assert.doesNotMatch(evidence, /synthetic-socket-upstream|synthetic-read-api/);
    nativeRequests++;
    response.writeHead(200, { "Content-Type": "text/event-stream" }).end(responseStream(answer, payload.model));
  });
  const directory = await mkdtemp(path.join(tmpdir(), "private-evidence-socket-"));
  const socketPath = path.join(directory, "responses.sock");
  let containerId: string | undefined;
  let revoke: (() => Promise<void>) | undefined;
  let listener: ReturnType<typeof createServer> | undefined;
  try {
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const relay = createDockerQuestionResponsesRelay({
      scope, grants: input.grants,
      upstream: new URL(`http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1/responses`),
      upstreamAuthorization: "Bearer synthetic-socket-upstream",
    });
    listener = createServer(relay.handle);
    listener.listen(socketPath);
    await once(listener, "listening");
    await chmod(socketPath, 0o666);

    const command = buildCodexEvidenceCommand({
      executable: "/usr/local/bin/codex", workspace: "/tmp",
    });
    containerId = await docker("create", "--interactive", "--pull", "never", "--network", "none",
      "--user", "65534:65534", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--log-driver", "none", "--pids-limit", "128", "--memory", "768m", "--cpus", "1",
      "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777",
      "--mount", `type=bind,source=${socketPath},target=/fixture/private-responses.sock,readonly`,
      "--env", "HOME=/tmp", "--env", "CODEX_HOME=/tmp/codex-home", "--entrypoint", "node",
      imageId, "/fixture/socket-guest.mjs", command[0]!,
      "-c", "cli_auth_credentials_store=file", "-c", "openai_base_url=http://127.0.0.1:14189/v1",
      "-c", 'model_catalog_json="/tmp/private-evidence-models.json"',
      "-c", "tools.experimental_request_user_input.enabled=false",
      "--disable", "goals",
      ...command.slice(1));
    const [container] = JSON.parse(await docker("inspect", containerId));
    assert.equal(container.State.Status, "created");
    assert.equal(container.HostConfig.NetworkMode, "none");
    assert.deepEqual(container.Mounts.filter((mount: { Type: string }) => mount.Type === "bind")
      .map((mount: { Source: string; Destination: string; RW: boolean }) => [mount.Source, mount.Destination, mount.RW]),
    [[socketPath, "/fixture/private-responses.sock", false]]);
    const identity: DockerPrivateEvidenceIdentity = {
      backend: "docker", taskId: scope.taskId, attemptId: "socket-codex", imageId, containerId,
      inputSha256: createHash("sha256").update(input.prompt).digest("hex"),
    };
    const signal = AbortSignal.timeout(60_000);
    assert.equal(await relay.authorizeResponses(identity, signal), null);
    assert.equal(await database.primary.claim(scope, identity), true);
    const grant = await relay.authorizeResponses(identity, signal);
    assert(grant);
    revoke = grant.revoke;

    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile("docker", ["start", "--attach", "--interactive", identity.containerId], {
        signal, maxBuffer: 1024 * 1024,
      }, (error, stdout, stderr) => {
        const receipts = stderr.split("\n").filter(line => /^socket-fixture [a-z_]+=[A-Za-z0-9_,:-]+$/.test(line));
        if (error) reject(new Error(`Native Codex failed over the private socket (provider requests=${nativeRequests}; ${receipts.slice(0, 25).join("; ")})`));
        else resolve(stdout);
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(`${grant.bearer}\n${input.prompt}`);
    });
    assert.equal(await docker("inspect", "--format", "{{.Id}} {{.State.Status}} {{.State.ExitCode}}", containerId),
      `${containerId} exited 0`);
    assert.equal(finalAssistantMessage(parseAgentTranscript(output.split("\n").map(message => ({
      stream: "stdout" as const, timestamp: "", message,
    })))), answer);
    assert.equal(nativeRequests, 1);
    assert.equal(await docker("rm", "-f", containerId), containerId);
    containerId = undefined;
    await revoke();
    revoke = undefined;
    assert.equal(await input.grants.verifyResponses(scope, identity, grant.bearer), false);

    const receipt = { ...identity, exitCode: 0, removed: true } as const;
    assert.equal(await database.primary.stage(scope, receipt, answer), true);
    assert.equal(await database.secondary.settle({ ...scope, gitlabUserId: scope.gitlabUserId + 1 }, receipt), false);
    assert.equal(await database.secondary.settle(scope, receipt), true);
    assert.equal(await database.primary.settle(scope, receipt), false);
    assert.equal((await database.questions.listForOwner(database.viewer)).find(question => question.id === scope.questionId)?.answer, answer);
    assert.deepEqual(await database.questions.listForOwner({ ...database.viewer, gitlabUserId: scope.gitlabUserId + 1 }), []);
    await database.assertNoTaskContext(scope.taskId, "privateOld");
    console.log("docker-private-socket network=none model=explicit_direct mount=one_readonly_socket native=verified fixed_selection=verified grant=revoked owner_only=verified removed=verified");
  } finally {
    if (containerId) await docker("rm", "-f", containerId).catch(() => undefined);
    await revoke?.().catch(() => undefined);
    listener?.closeAllConnections();
    listener?.close();
    provider.closeAllConnections();
    provider.close();
    await rm(directory, { recursive: true, force: true });
  }
}
