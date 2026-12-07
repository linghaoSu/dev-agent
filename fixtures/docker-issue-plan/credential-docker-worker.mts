import assert from "node:assert/strict";
import { once } from "node:events";

import { PrismaClient } from "../../apps/server/node_modules/@prisma/client/index.js";
import { loadConfig } from "../../apps/server/src/config.ts";
import { PrismaTaskStore, type PrismaTaskStoreClient } from "../../apps/server/src/prisma-store.ts";
import { createDockerDisposableCredentialOwner } from "../../apps/server/src/runtime/docker/credential-reservation.ts";
import { WorkspaceProvider } from "../../apps/server/src/workspace.ts";
import { GitLabClient } from "../../packages/gitlab/src/client.ts";
import { DockerAgentRunner } from "../../packages/runner/src/docker-runner.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert(process.send);

try {
  const input = once(process, "message");
  process.send("ready");
  const [{ taskId, gitlabUrl, image, workspaceRoot, credentialRoot }] = await input as [{
    taskId: string; gitlabUrl: string; image: string; workspaceRoot: string; credentialRoot: string;
  }];
  const databaseUrl = process.env.DATABASE_URL;
  assert(databaseUrl && new URL(databaseUrl).hostname === "127.0.0.1");
  assert.equal(new URL(gitlabUrl).hostname, "127.0.0.1");
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const config = loadConfig({ GITLAB_URL: gitlabUrl, GITLAB_FE_PR_TOKEN: "synthetic-gitlab-token", GITLAB_FE_PR_TOKEN_NAME: "fixture-bot",
    PUBLIC_BASE_URL: "https://dev-agent.example", RUNNER_BACKEND: "docker", RUNNER_IMAGE: image, RUNNER_DOCKER_NETWORK: "none",
    CODEX_EXECUTABLE: "/opt/fixture/hold-credential", CODEGRAPH_INIT_ENABLED: "0",
    WORKSPACE_ROOT: workspaceRoot, CREDENTIALS_ROOT: credentialRoot, CREDENTIALS_ROOT_HOST: credentialRoot });
  const db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    const store = new PrismaTaskStore(db as unknown as PrismaTaskStoreClient);
    const worker = await createEnforceWorker(store, config, new DockerAgentRunner(), undefined, {
      gitlabClient: new GitLabClient({ baseUrl: gitlabUrl, token: config.gitlabToken }),
      workspaceProvider: new WorkspaceProvider({ gitlabUrl, gitlabToken: config.gitlabToken, gitlabUsername: config.botUsername,
        workspaceRoot, defaultBranch: "main" }),
      ownDockerDisposableCredential: createDockerDisposableCredentialOwner(db),
    });
    await worker.processTask(taskId);
  } finally {
    await db.$disconnect();
  }
} catch {
  console.error("Docker credential fixture Worker failed");
  process.exitCode = 1;
}
