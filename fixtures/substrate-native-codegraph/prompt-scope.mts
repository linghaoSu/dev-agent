// Hosted-only. Collect synthetic Worker handoffs for the two isolated CLI runs.
// The GitLab readers, workspace, tool inventory and model replies are fixtures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createCodexNativeOAuthCredentialDelivery, createCredentialDeliveryRegistry } from "../../apps/server/src/credential-delivery.ts";
import { resolvePromptLanguage, taskPromptLanguage } from "../../apps/server/src/prompt-language.ts";
import { createProxyTaskTokenService } from "../../apps/server/src/proxy-task-token.ts";
import { decideReviewVisualVerification } from "../../apps/server/src/review-visual-verification.ts";
import { createProjectToolRuntime } from "../../apps/server/src/runtime/project-tool-runtime.ts";
import { InMemoryStore, type CreateTaskInput } from "../../apps/server/src/store.ts";
import type { ExecutePromptOptions, RunnerEvents } from "../../packages/runner/src/index.ts";
import { createEnforceWorker } from "../../tests/helpers/enforce-worker.ts";
import { mr, project, publishedQuestions, questionReaders } from "../project-capacity/workload.ts";

const rules = { all: true, promptKeywords: [], mrKeywords: [], mrLabels: [], issueLabels: [] };
const scope = project(11);
const marker = "scope-guidance-11";
const review = { changeSummary: "Checked the synthetic change.", comments: [] };
const markdown = "# Plan\n\nCheck the example in two steps.";

export async function workerInputs(kind: "docker" | "substrate") {
  assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
  const native = kind === "substrate";
  const store = new InMemoryStore();
  const root = await mkdtemp(join(process.env.RUNNER_TEMP!, "scope-"));
  const workspacePath = join(root, "mr");
  const originalFetch = globalThis.fetch;
  let configured = false;
  const tools = createProjectToolRuntime({
    store, warn: assert.fail, toolCache: { collect: async () => {} }, backend: () => ({ resolve: assert.fail }),
    settings: { forTask: async () => ({ candidates: [], discovery: "available",
      environments: configured ? [{ name: "demo", image: "demo:fixture" }] : [] }) },
  });
  try {
    await mkdir(workspacePath);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      ...args], { cwd: workspacePath, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "change-1");
    git("commit", "--allow-empty", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);
    await writeFile(join(workspacePath, "sum.js"), "export const sum = (a,b) => a+b;\n");
    git("add", "sum.js");
    git("commit", "-qm", "sum");
    const headSha = git("rev-parse", "HEAD");
    const config = {
      port: 8787, publicBaseUrl: "https://console.example", gitlabUrl: "https://gitlab.example.invalid",
      gitlabToken: "synthetic-fixture-token", botUsername: "demo", ignoredUsers: [], mrAutoFixEnabled: false,
      defaultAgent: "codex", runnerImage: "runner:fixture", workspaceRoot: root, defaultBranch: "main",
      agentGitUserName: "Fixture", agentGitUserEmail: "fixture@example.test", runnerDockerNetwork: "bridge",
      credentialsRoot: join(root, "fixture-auth"), credentialsRootHost: join(root, "fixture-auth"),
      gitlabOAuthClientId: "client", gitlabOAuthClientSecret: "synthetic-client-secret", gitlabUserTokenEncryptionKey: Buffer.alloc(32, 1).toString("base64"),
      browserArtifactRoot: join(root, "browser"),
      playwrightBrowser: { projectOrigins: { "11": ["https://preview.example"] }, proxyUrl: "http://proxy.example" },
    };
    const inputs: { name: string; prompt: string }[] = [];
    let captured: { prompt: string; browser: boolean; tools: boolean }[] = [];
    const docker = async (options: ExecutePromptOptions, events: RunnerEvents) => {
      assert(!native);
      captured.push({ prompt: options.prompt, browser: !!options.playwrightBrowser, tools: !!options.env?.CI_AGENT_PROJECT_TOOL_SOCKET });
      events.onStdout(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: markdown } }) + "\n");
      return 0;
    };
    const readers = questionReaders(45, headSha)(config.botUsername);
    await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(scope.id) },
      { perAgent: { codex: { model: "gpt-5.5" } } });
    const worker = await createEnforceWorker(store, config, {
      ensurePersistentContainer: async ({ containerName }) => containerName,
      executePrompt: docker, executePromptInContainer: docker,
    }, undefined, {
      ...readers, projectToolRuntime: tools,
      gitlabClient: { ...readers.gitlabClient, getMergeRequest: async (id, iid) => iid === 45
        ? readers.gitlabClient!.getMergeRequest!(id, iid)
        : { project_id: 11, source_project_id: 11, target_project_id: 11, iid, state: "opened", sha: headSha,
          source_branch: mr(iid).sourceBranch, target_branch: "main", diff_refs: { head_sha: headSha, base_sha: base } } },
      credentialDeliveries: native ? undefined : createCredentialDeliveryRegistry([
        createCodexNativeOAuthCredentialDelivery({ tokens: createProxyTaskTokenService(store), config })]),
      workspaceProvider: { prepareMergeRequest: async () => ({ workspacePath, headSha }),
        prepareIssue: async () => ({ workspacePath, headSha }), isWorkspaceDirty: async () => false, discardIssueWorkspace: async () => {} },
      contextProvider: {
        getIssueContext: async ({ taskId, trigger, issueIid }) => ({ taskId, trigger, contextSnapshotId: taskId, selector: "issue-plan",
          issue: { iid: issueIid, title: "Plan the example", state: "opened", description: "Check sum.js" }, notes: [],
          contextFetchedAt: new Date().toISOString(), maxItems: 10, maxBytes: 1000, includedBytes: 12, truncated: false,
          omittedItemCount: 0, redaction: { applied: false, rules: [] } }),
        hasNewerRelevantIssueNote: async () => false,
      },
      substrateReview: native ? {
        modelProvider: "codex-native-oauth", supports: () => true,
        requiresInitialReview: task => task.trigger === "SLASH_REVIEW", requiresPlan: task => task.trigger === "ISSUE_ASSIGNED_PLAN",
        resolveIssueHead: async () => ({ targetBranch: "main", targetSha: headSha }),
        usesPlaywright: task => task.payload?.substrateVisualVerification === "enabled",
        dispatch: async (task, owner, build) => {
          captured.push({ prompt: await build(), browser: task.payload?.substrateVisualVerification === "enabled",
            tools: tools.enabled(task.id, owner, kind) });
          if (task.trigger === "SESSION_ASK") return { status: "answered", targetSha: headSha, markdown };
          if (task.issue) return { status: "planned", targetSha: headSha, markdown };
          return { status: "completed", targetSha: headSha, review };
        },
      } : undefined,
    });
    const run = async (name: string, request: CreateTaskInput, language: string, source: string, browserSource: string, browser: boolean) => {
      const choice = await resolvePromptLanguage(store, scope);
      const visual = await decideReviewVisualVerification(store, scope);
      assert.deepEqual([choice.value, choice.source.layer, visual.source.layer], [language, source, browserSource]);
      captured = [];
      const task = await store.createTask(request);
      await worker.processTask(task.id);
      const saved = (await store.getTask(task.id))!;
      assert.equal(saved.status, "COMPLETED", [kind, name, saved.status, saved.workerPhase, saved.errorMessage?.split("\n")[0]?.slice(0, 100)].join(" "));
      assert.equal(taskPromptLanguage(saved), language);
      assert.equal(captured.length, 1);
      const item = captured[0]!;
      const ask = task.trigger === "SESSION_ASK";
      const count = (pattern: RegExp) => item.prompt.match(pattern)?.length ?? 0;
      const summary = { language: count(/Final output language contract:/g), en: count(/human-facing JSON text in English/g),
        zh: count(/使用简体中文/g), browser: count(/Task browser contract:/g), tools: count(/Use project-run list/g),
        project: count(/scope-guidance-11/g) };
      const enabled = configured && !ask;
      assert.deepEqual(summary, { language: Number(language !== "none"), en: Number(language === "en"), zh: Number(language === "zh-CN"),
        browser: Number(browser), tools: Number(enabled), project: Number(!ask) });
      assert.equal(item.browser, browser);
      assert.equal(item.tools, enabled);
      if (!browser) assert(!/browser|playwright|selenium|visualVerification/i.test(item.prompt));
      if (!enabled) assert(!item.prompt.includes("project-run"));
      if (ask) assert(item.prompt.includes(request.command.message));
      console.error("Worker", kind, name, source, browserSource, JSON.stringify(summary));
      inputs.push({ name, prompt: item.prompt });
    };
    const reviewInput = (iid: number): CreateTaskInput => ({ agent: "codex", project: scope, mergeRequest: mr(iid),
      generation: 1, headSha, trigger: "SLASH_REVIEW", command: { kind: "review", scope: "diff" }, payload: { object_kind: "note" } });
    const plan = (iid: number): CreateTaskInput => ({ agent: "codex", project: scope, issue: { iid, title: "Plan the example", state: "opened" },
      trigger: "ISSUE_ASSIGNED_PLAN", payload: { object_kind: "issue" } });
    await store.updateProjectSettings(11, { projectPrompt: marker });
    await run("unset", reviewInput(1), "none", "default", "system", false);
    await store.updateSystemSettings({ promptLanguage: "zh-CN", reviewVisualVerification: true, reviewVisualRules: rules });
    await run("platform", reviewInput(2), "zh-CN", "system", "system", true);
    configured = true;
    await store.updateGroupSettings("fixture", { promptLanguage: "en", reviewVisualVerification: false });
    await run("group", reviewInput(3), "en", "group", "group", false);
    await run("plan", plan(7), "en", "group", "group", false);
    await store.updateProjectSettings(11, { promptLanguage: "none", reviewVisualVerification: true, reviewVisualRules: rules });
    await run("opt-out", reviewInput(4), "none", "project", "project", true);
    await run("neutral-plan", plan(8), "none", "project", "project", false);
    configured = false;
    await store.updateProjectSettings(11, { promptLanguage: "zh-CN" });
    await run("tools-off", reviewInput(7), "zh-CN", "project", "project", true);
    configured = true;
    await store.updateProjectSettings(11, { promptLanguage: null, reviewVisualVerification: null });
    await run("restore", reviewInput(5), "en", "group", "group", false);
    const { question } = await publishedQuestions(store, 45, headSha, native);
    await run("public", question(101), "en", "group", "group", false);
    await store.updateGroupSettings("fixture", { promptLanguage: "none" });
    await run("group-none", reviewInput(8), "none", "group", "group", false);
    await store.updateGroupSettings("fixture", { promptLanguage: null, reviewVisualVerification: null });
    await run("restore-platform", reviewInput(6), "zh-CN", "system", "system", true);
    await run("platform-plan", plan(9), "zh-CN", "system", "system", false);
    await run("public-new", question(102), "zh-CN", "system", "system", false);
    return inputs;
  } finally {
    globalThis.fetch = originalFetch;
    await tools.stop();
    await rm(root, { recursive: true, force: true });
  }
}
