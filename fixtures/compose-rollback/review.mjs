// Run inside the installed Server image. Only the review handler is synthetic.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { runLaneTask } from "./src/lane-task-runner.ts";
import { PrismaTaskStore } from "./src/prisma-store.ts";

const { FIXTURE_ROOT: root, FIXTURE_REVISION: headSha, FIXTURE_SUBSTRATE_IMAGE: substrate, RUNNER_IMAGE: docker } = process.env;
assert.equal(new URL(process.env.DATABASE_URL).hostname, "postgres");
assert.match(headSha, /^[a-f0-9]{40}$/);
const db = new PrismaClient();
const store = new PrismaTaskStore(db);
try {
  for (const [backend, image] of [["docker", docker], ["substrate", substrate]]) {
    assert.match(image, /@sha256:[a-f0-9]{64}$/);
    const project = { id: 7, pathWithNamespace: "synthetic/rollback" };
    const started = performance.now();
    const task = await store.createTask({ project, trigger: "SLASH_REVIEW", agent: "codex", headSha,
      payload: { runnerRoute: backend, fixtureImage: image } });
    await runLaneTask({
      async run(ctx) {
        await ctx.markExecuting();
        const command = backend === "docker" ? `
          cd /fixture/work
          test "$(git -c safe.directory=/fixture/work rev-parse HEAD)" = "$1"
          export DEV_AGENT_AUTH_DIR=/tmp CI_AGENT_RUNNER_AGENT=addon-ink
          echo '{"apiKey":"synthetic-ink"}' > /tmp/auth.json
          echo 'Review sum.js' | /fixture/dev-agent-addon run --model ink-model
        ` : `
          cp -a /fixture/work/. /workspace
          chown -R node:node /workspace
          cp /fixture/dev-agent-addon /fixture/ci-agent-claude-review /usr/local/bin/
          node /fixture/verify-substrate.mjs "$1"
        `;
        const output = execFileSync("docker", ["run", "--pull", "never", "--network", "none", "--rm", "--entrypoint", "sh",
          "-v", `${root}:/fixture:ro`, image, "-ec", command, "sh", headSha], { encoding: "utf8", timeout: 30_000 });
        if (backend === "docker") {
          assert.deepEqual(JSON.parse(JSON.parse(output).result).comments, [{ path: "sum.js", line: 1, title: "Sum subtracts" }]);
        } else {
          assert(output.includes("Substrate runner " + headSha));
        }
        return { status: "COMPLETED", summary: "sum.js:1 Sum subtracts" };
      },
    }, task, { store, runOwner: () => "rollback-" + task.id,
      claimUntil: now => new Date(now.getTime() + 60_000).toISOString(), startClaimHeartbeat: () => () => {} });
    const saved = await store.getTask(task.id);
    assert.equal(saved.status, "COMPLETED", saved.errorMessage);
    assert.equal(saved.headSha, headSha);
    assert.equal(saved.payload.runnerRoute, backend);
    console.log("synthetic-task-ms", backend, Math.ceil(performance.now() - started));
    console.log(backend, task.id, headSha, image, "sum.js:1 Sum subtracts");
  }
} finally {
  await db.$disconnect();
}
