import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Task } from "@ci-agent/shared";
import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig, reviewViewHoverConfig } from "../../apps/server/src/config.ts";
import { dockerContainerRunner } from "../../apps/server/src/container-exec/docker.ts";
import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { providerResolvedFromTask } from "../../apps/server/src/provider-config.ts";
import { HOVER_FALLBACK_TYPESCRIPT_DIR } from "../../apps/server/src/runner-image-paths.ts";
import { createLocalDockerControlledDriver } from "../../apps/server/src/task-control-runtime.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { finalAssistantMessage, parseAgentTranscript } from "../../packages/shared/src/agent-transcript.ts";
import { parseReviewMessage } from "../../packages/shared/src/review-payload.ts";
import { enforceCredentialId } from "../../tests/helpers/enforce-fixture.ts";
import { driveIncrementalReview } from "./drive.mts";
import { startIncrementalGitLab } from "./gitlab.mts";
import { stageStockOpenCodeAuth, startStockOpenCodeUpstream } from "./opencode.mts";
import { seedIncrementalReviewHistory } from "./scenario.mts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert(process.env.RUNNER_TEMP);
assert(!process.env.DOCKER_HOST || process.env.DOCKER_HOST === "unix:///var/run/docker.sock");
const databaseUrl = process.env.DATABASE_URL, redisUrl = process.env.REDIS_URL;
assert(databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1");
assert(redisUrl && new URL(redisUrl).hostname === "127.0.0.1");
const image = process.env.INCREMENTAL_FIXTURE_IMAGE;
assert(image && /^sha256:[a-f0-9]{64}$/.test(image));
const codegraph = process.argv[2] === "codegraph";
const opencode = process.argv[2] === "opencode";
const cursor = process.argv[2] === "cursor";
const scenario = codegraph || opencode || cursor ? "indexed" : process.argv[2];
assert(scenario === "indexed" || scenario === "missing-head");
const projectId = cursor ? 708 : opencode ? 707 : codegraph ? 706 : scenario === "indexed" ? 701 : 702;
const iid = cursor ? 6 : opencode ? 5 : codegraph ? 4 : scenario === "indexed" ? 1 : 2;
const root = await mkdtemp(join(process.env.RUNNER_TEMP, "incremental-review-"));
const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
const runner = new DockerAgentRunner(undefined, createLocalDockerControlledDriver("/var/run/docker.sock"));
const docker = (...args: string[]) => execFileSync("docker", args,
  { timeout: 8_000, maxBuffer: 65_536, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let gitlab: Awaited<ReturnType<typeof startIncrementalGitLab>> | undefined;
let upstream: Awaited<ReturnType<typeof startStockOpenCodeUpstream>> | undefined;
try {
  const source = join(root, "source");
  const credentials = join(root, "credentials");
  await mkdir(source);
  await mkdir(join(credentials, enforceCredentialId("codex"), "sessions"), { recursive: true, mode: 0o700 });
  let assertStockCursorReview: Parameters<typeof driveIncrementalReview>[0]["assertStockCursorReview"];
  const cursorEvidence = "review-evidence.txt";
  if (cursor) {
    const [model, credentialFile] = process.argv.slice(3);
    assert(model && credentialFile, "Cursor requires an approved model and an existing private API-key file");
    assert(docker("run", "--rm", "--pull", "never", "--network", "none", "--entrypoint", "agent", image, "--version")
      .includes("2026.09.18-9a7762b"), "The fixture must use the pinned stock Cursor CLI");
    const challenge = randomUUID();
    await writeFile(join(source, cursorEvidence), challenge + "\n");
    const id = "operator-review-cursor";
    await writeCredentialMaterial(join(credentials, id), "cursor", "apiKey", (await readFile(credentialFile, "utf8")).trim());
    await store.createCredential({ id, agent: "cursor", method: "apikey", storageDir: id,
      label: "Operator fixture Cursor binding", ownerGitlabUserId: 1, ownerUsername: "fixture" });
    await store.createCredentialBinding({ credentialId: id, runnerAgent: "cursor", targetKind: "project",
      targetRef: String(projectId), boundByUserId: 1 });
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(projectId) }, { perAgent: { cursor: { model } } });
    assertStockCursorReview = (task, logs) => {
      const provider = providerResolvedFromTask(task);
      assert(task.agent === "cursor" && provider?.nativeMethod === "apiKey" && provider.credentialId === id && provider.model === model);
      const transcript = parseAgentTranscript(logs);
      assert(transcript.some(item => item.kind === "tool" && item.status === "succeeded" && item.output.includes(challenge)),
        "The successful Cursor tool output must contain the checkout-only value");
      const reply = finalAssistantMessage(transcript);
      const comments = reply ? parseReviewMessage(reply)?.payload.comments : undefined;
      const finding = comments?.[0];
      assert(!task.reviewParseFailure && task.reviewExtractionFunnel?.parsedBlocks);
      assert(comments?.length === 1 && finding?.path === "src/calculate.ts" && finding.line === 2 && finding.body.includes(challenge),
        "The structured Cursor review must report one commit-pinned finding with the checkout-only value");
      return finding;
    };
  }
  const history = await seedIncrementalReviewHistory(source);
  const host = cursor ? docker("network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}") :
    opencode ? process.env.OPENCODE_REVIEW_HOST : undefined;
  if (opencode) {
    assert(host);
    await stageStockOpenCodeAuth(credentials);
    upstream = await startStockOpenCodeUpstream(host, history.h1);
  }
  const reviewFocus = cursor ? "The calculation must preserve its input. " +
    `Read ${cursorEvidence} from the checked-out repository. Report exactly one inline issue on src/calculate.ts line 2 ` +
    `explaining why multiplying the input breaks that contract. Include the exact contents of ${cursorEvidence} in the finding body.` : undefined;
  gitlab = await startIncrementalGitLab({ root: join(root, "gitlab"), source, history, projectId, iid, host,
    captureFindings: opencode || cursor, reviewFocus });
  const network = opencode || cursor ? "bridge" : "none";
  const config = loadConfig({
    GITLAB_URL: gitlab.origin, GITLAB_FE_PR_TOKEN: gitlab.botToken, GITLAB_FE_PR_TOKEN_NAME: gitlab.reviewer.username,
    GITLAB_WEBHOOK_SECRET: "synthetic-incremental-webhook", PUBLIC_BASE_URL: "https://dev-agent.example",
    REDIS_URL: redisUrl, WORKSPACE_ROOT: join(root, "workspaces"), CREDENTIALS_ROOT: credentials,
    CREDENTIALS_ROOT_HOST: credentials,
    CODEX_EXECUTABLE: codegraph ? "/opt/incremental-fixture/codegraph-codex.mjs" : "/opt/incremental-fixture/codex.mjs",
    RUNNER_BACKEND: "docker", RUNNER_IMAGE: image, DEFAULT_AGENT: cursor ? "cursor" : opencode ? "opencode" : "codex",
    RUNNER_DOCKER_NETWORK: network,
    CODEGRAPH_INIT_ENABLED: codegraph ? "1" : "0", BROWSER_ARTIFACT_ROOT: "", REVIEW_VIEW_ENABLED: "1",
    REVIEW_VIEW_HOVER_ROOT: join(root, "review-view"), REVIEW_VIEW_HOVER_ENABLED: "1", REVIEW_VIEW_CODE_INDEX_ENABLED: "1",
    REVIEW_VIEW_CODE_INDEX_TIMEOUT_MS: "30000", REVIEW_INCREMENTAL_ENABLED: "1",
  });
  const hover = reviewViewHoverConfig(config);
  assert(hover && config.runnerDockerNetwork === network);
  let verifiedContainer: string | undefined;
  const verified = await driveIncrementalReview({
    config, store, gitlabFixture: gitlab, history, scenario, signal: AbortSignal.timeout(150_000),
    runtime: { kind: "docker", runner },
    ...(codegraph ? { codegraph: true as const } : {}),
    ...(upstream ? { opencode: upstream } : {}),
    ...(assertStockCursorReview ? { assertStockCursorReview } : {}),
    ...(codegraph || opencode || cursor ? {
      async assertFirstRun(task: Task) {
        assert(task.containerId && task.headSha === history.h1);
        const container = await runner.containerLaunch(task.containerId);
        assert(container?.running && container.containerId && container.imageId === image);
        assert.equal(docker("inspect", "--format", "{{.HostConfig.NetworkMode}}", container.containerId), network);
        if (opencode || cursor) {
          const lifecycle = await store.getMergeRequestLifecycle(projectId, iid);
          const workspacePath = task.workspacePath;
          assert(workspacePath);
          assert.equal(workspacePath, join(config.workspaceRoot, `${projectId}-mr-${iid}`));
          assert.equal(lifecycle?.workspacePath, workspacePath);
          assert.equal(lifecycle?.containerId, task.containerId);
          const preparedHead = execFileSync("git", ["-C", workspacePath, "rev-parse", "HEAD"],
            { encoding: "utf8", timeout: 8_000 }).trim();
          assert.equal(preparedHead, task.headSha);
          console.log(`Ordinary Docker MR workspace confirmed its retained lifecycle checkout at ${preparedHead}`);
        }
        verifiedContainer = container.containerId;
      },
    } : {}),
    index: {
      async checkout(head) {
        assert(head === history.h1 || head === history.h2);
        const workDir = await mkdtemp(join(root, "index-"));
        const headDir = join(workDir, "checkout");
        execFileSync("git", ["clone", "--quiet", "--no-checkout", "--shared", source, headDir], { timeout: 10_000 });
        execFileSync("git", ["-C", headDir, "checkout", "--quiet", "--detach", head], { timeout: 10_000 });
        return { headDir, workDir };
      },
      exec: { image, run: dockerContainerRunner, timeoutMs: hover.codeIndexTimeoutMs, fallbackTypescriptDir: HOVER_FALLBACK_TYPESCRIPT_DIR },
    },
    async assertObservedRun(task, expected) {
      assert(task.containerId && task.headSha === history.h2);
      const container = await runner.containerLaunch(task.containerId);
      assert(container?.running && container.containerId && container.imageId === image);
      assert.equal(docker("inspect", "--format", "{{.HostConfig.NetworkMode}}", container.containerId), "none");
      const lifecycle = await store.getMergeRequestLifecycle(projectId, iid);
      assert(lifecycle?.status === "OPEN" && lifecycle.containerId === task.containerId && lifecycle.headSha === history.h2);
      const receipt = docker("exec", container.containerId, "cat", "/tmp/incremental-review-receipts");
      assert.equal(expected.affectedPath, history.caller);
      assert.deepEqual(receipt.split("\n").map(line => JSON.parse(line)), [
        { head: history.h1, updated: false, from: null, directCaller: false },
        { head: history.h2, updated: true, from: expected.narrowed ? history.h1 : null, directCaller: expected.narrowed },
      ]);
      verifiedContainer = container.containerId;
    },
  });
  assert(verified.containerId && verifiedContainer);
  assert.equal(await runner.containerLaunch(verifiedContainer), undefined, "Normal MR close must remove the observed Docker container");
  assert.equal(docker("ps", "-aq", "--filter", "ancestor=" + image), "", "The isolated scenario left Docker containers behind");
  console.log(JSON.stringify({ runtime: "docker", scenario: cursor ? "cursor" : opencode ? "opencode" : codegraph ? "codegraph" : scenario,
    exactCheckout: true, promptVerified: !codegraph && !opencode && !cursor,
    writebackVerified: true, lifecycleClosed: true, engineContainerRemoved: true }));
} finally {
  try {
    for (const container of docker("ps", "-aq", "--filter", "ancestor=" + image).split("\n").filter(Boolean)) {
      await runner.stopPersistentContainer(container);
    }
  } finally {
    try {
      await Promise.all([gitlab?.close(), upstream?.close(), db.$disconnect()]);
    } finally {
      if (codegraph || opencode || cursor) {
        // The real CLI and indexer create files as root in the fixture mounts.
        execFileSync("sudo", ["chown", "--no-dereference", "-R", String(process.getuid!()), root], { timeout: 10_000 });
      }
      await rm(root, { recursive: true, force: true });
    }
  }
}
