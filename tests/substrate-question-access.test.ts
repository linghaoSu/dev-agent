import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Task } from "../packages/shared/src/types.ts";
import { createSubstrateQuestionAccess } from "../apps/server/src/modules/review-view/substrate-question-access.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(method: "apikey" | "oauth") {
  const root = await mkdtemp(path.join(tmpdir(), "private-question-"));
  dirs.push(root);
  await mkdir(path.join(root, "fixture"));
  await writeFile(path.join(root, "fixture", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "synthetic-key" }), { mode: 0o600 });
  const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
  const task = {
    id: "task", trigger: "SESSION_ASK", privateReviewQuestion: true, agent: "codex", generation: 8, headSha,
    project: { id: 1001, pathWithNamespace: "group/project" }, mergeRequest: { iid: 46 },
    runOwner: "worker", status: "RUNNING", payload: {},
  } as Task;
  const version = { id: 9, merge_request_id: 306, state: "collected", head_commit_sha: headSha,
    base_commit_sha: baseSha, start_commit_sha: startSha, diffs: [
      { old_path: "src/run.ts", new_path: "src/run.ts", diff: "@@ -1 +1 @@\n-old-side\n+selected-side" },
      { old_path: "other.ts", new_path: "other.ts", diff: "@@ -1 +1 @@\n-old\n+unrelated" },
    ] };
  const user = { id: 42, scopes: ["read_api"], accessToken: "not-sent", username: "viewer",
    accessTokenExpiresAt: new Date(Date.now() + 60000).toISOString() };
  const credential = { id: "fixture", method, agent: "codex" as const, ownerGitlabUserId: user.id,
    ownerUsername: "viewer", label: "fixture", createdAt: "", updatedAt: "" };
  const binding = {
    taskId: task.id, runOwner: "worker", gitlabUserId: user.id, credentialId: credential.id, method,
    model: method === "oauth" ? "gpt-6.2-sol" : "project-model", question: "Why?",
    projectPromptSnapshot: "Project glossary", deadline: user.accessTokenExpiresAt, inputSha256: null as string | null,
    selection: { projectId: 1001, iid: 46, generation: 8, viewId: "view", viewTaskId: "view-task", fileId: "run",
      anchor: { hunkId: "first", side: "new" as const, line: 1 },
      position: { headSha, baseSha, startSha, oldPath: "src/run.ts", newPath: "src/run.ts", newLine: 1 } },
  };
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response("synthetic output", { headers: { "content-type": method === "oauth" ? "text/event-stream; charset=UTF-8" : "application/json" } }));
  const membership = vi.fn(async () => 40);
  const getAuthorization = vi.fn(async () => ({ bearer: "synthetic-access", accountId: "synthetic-account" }));
  const resolver = createSubstrateQuestionAccess({
    config: { credentialsRoot: root }, getAuthorization, modelUpstream: { fetch },
    store: { getTask: async () => task, getCredential: async () => credential,
      listCredentialBindingsForTargets: async () => [{ id: "binding", credentialId: credential.id, credential,
        targetKind: "project", targetRef: "1001", boundByUserId: 42, boundAt: "", runnerAgent: "codex" }] },
    userAuth: { authenticateUserId: async () => user },
    gitlabForUser: () => ({
      getProject: async () => ({ id: 1001, path_with_namespace: "group/project" }),
      getMergeRequest: async () => ({ id: 306, iid: 46, project_id: 1001, state: "opened", sha: headSha,
        diff_refs: { base_sha: baseSha, start_sha: startSha, head_sha: headSha } }),
      listMergeRequestDiffVersions: async () => [version], getMergeRequestDiffVersion: async () => version,
    }),
    projectAccess: membership,
    credentialGitLab: { getUser: async () => ({ state: "active" }), getProjectMemberAll: async () => ({ access_level: 40 }),
      getGroupMemberAll: async () => undefined },
  });
  const controller = new AbortController();
  const current = vi.fn(async () => true);
  const consume = vi.fn(async () => true);
  const input = await resolver.prompt(binding, current, controller.signal);
  if (!input) throw new Error("Expected private evidence");
  binding.inputSha256 = input.inputSha256;
  const payload = { model: binding.model, input: input.prompt, store: false };
  const send = (body: unknown = payload) => resolver.responses(binding, body, current, consume, controller.signal);
  return { fetch, send, current, consume, controller, payload, input, user, task, getAuthorization, binding, membership, credential, version };
}

describe("private Substrate evidence-only Responses authority", () => {
  it.each(["oauth", "apikey"] as const)("binds %s only to the selected side, reviewed snapshot and frozen destination", async method => {
    const f = await fixture(method);
    const { prompt, inputSha256 } = f.input;
    expect(prompt).toContain("Project glossary");
    expect(prompt).toContain("selected-side");
    expect(prompt).not.toMatch(/old-side|other.ts|unrelated|not-sent|synthetic-key/);
    expect(inputSha256).toBe(createHash("sha256").update(prompt).digest("hex"));
    const result = await f.send();
    expect(await new Response(result?.stream).text()).toBe("synthetic output");
    expect(f.consume).toHaveBeenCalledOnce();
    expect(f.fetch).toHaveBeenCalledOnce();
    const [url, init] = f.fetch.mock.calls[0]!;
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body));
    if (method === "oauth") {
      expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(headers.get("authorization")).toBe("Bearer synthetic-access");
      expect(headers.get("chatgpt-account-id")).toBe("synthetic-account");
      expect(body).toEqual({ model: f.binding.model, store: false, stream: true, instructions: expect.any(String), tools: [],
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: prompt }] }] });
    } else {
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(headers.get("authorization")).toBe("Bearer synthetic-key");
      expect(headers.has("chatgpt-account-id")).toBe(false);
      expect(body).toEqual(f.payload);
      expect(f.getAuthorization).not.toHaveBeenCalled();
    }
  });

  it.each(["oauth", "apikey"] as const)("rejects %s changes, previous turns, tools and additional input before grant consumption", async method => {
    const f = await fixture(method);
    for (const patch of [{ store: true }, { model: "other" }, { input: f.payload.input + "!" }, { tools: [] },
      { conversation: "hidden" }, { previous_response_id: "other" }, { instructions: "other" }, { metadata: {} }]) {
      expect(await f.send({ ...f.payload, ...patch })).toBeUndefined();
    }
    f.version.diffs[0]!.diff += "-changed";
    expect(await f.send()).toBeUndefined();
    expect(f.consume).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each(["membership", "owner", "session", "deadline", "privacy", "worker", "invalidGrant", "cancel"] as const)(
    "stops when %s changes before upstream", async reason => {
      const f = await fixture("oauth");
      if (reason === "membership") f.membership.mockResolvedValue(10);
      if (reason === "owner") f.credential.ownerGitlabUserId++;
      if (reason === "session") f.user.accessTokenExpiresAt = new Date(0).toISOString();
      if (reason === "deadline") f.binding.deadline = new Date(0).toISOString();
      if (reason === "privacy") f.task.privateReviewQuestion = false;
      if (reason === "worker") f.task.runOwner = "other";
      if (reason === "invalidGrant") f.consume.mockResolvedValue(false);
      if (reason === "cancel") f.consume.mockImplementation(async () => { f.controller.abort(); return true; });
      expect(await f.send()).toBeUndefined();
      expect(f.fetch).not.toHaveBeenCalled();
    });

  it("does not relay upstream failure details or follow redirects", async () => {
    const f = await fixture("apikey");
    f.fetch.mockResolvedValue(new Response("upstream detail", { status: 302, headers: { location: "https://example.invalid" } }));
    expect(await f.send()).toBeUndefined();
    expect(f.fetch).toHaveBeenCalledOnce();
  });
});
