import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { addonForRun, addonVersionForClaim, compareAddonPilot, taskAddonVersion, validAddonPilot } from "../apps/server/src/addon-pilot.ts";
import { parseCodingAgentAddons, substrateAddonGateway } from "../apps/server/src/coding-agent-addons.ts";
import { loadConfig } from "../apps/server/src/config.ts";
import { runnerImageForAgent } from "../apps/server/src/runner-options.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";
import { releaseProcessClaimPatch } from "../apps/server/src/worker-support/misc.ts";
import type { Task } from "../packages/shared/src/types.ts";
import { enforceLaunchGate } from "./helpers/enforce-fixture.ts";

const agent = "addon-agy";
const project = { id: 17, pathWithNamespace: "fixtures/first" };
const other = { id: 18, pathWithNamespace: "fixtures/second" };
const image = (digit: string) => "registry.example.test/adapter@sha256:" + digit.repeat(64);
const base = {
  id: agent, serviceId: "gemini", displayName: "AGY", login: ["apikey"], operations: ["review"],
  image: image("1"), substrateGeminiImage: image("2"),
};
const target = {
  projectId: project.id, projectPath: project.pathWithNamespace, commit: "a".repeat(40),
  image: image("3"), substrateGeminiImage: image("4"),
};
const receipt = {
  id: agent, serviceId: base.serviceId, login: base.login, commit: target.commit,
  image: target.image, substrateGeminiImage: target.substrateGeminiImage,
};
const stable = parseCodingAgentAddons(JSON.stringify([base]))[0]!;
const pilot = compareAddonPilot(stable, target, receipt)!;
const registry = (enabled: boolean) => loadConfig({
  CODING_AGENT_ADDONS: JSON.stringify([{ ...base, pilot: { ...pilot, enabled } }]),
});

describe("single project addon review pilot", () => {
  it("requires independent source, digest and service evidence, including at startup", () => {
    expect(pilot).toMatchObject({ enabled: true, approval: expect.stringMatching(/^[a-f0-9]{64}$/) });
    for (const changed of [{ commit: "b".repeat(40) }, { image: image("5") }, { substrateGeminiImage: image("6") },
      { serviceId: "other" }, { login: ["interactive"] }, { token: "private-value" }]) {
      expect(compareAddonPilot(stable, target, { ...receipt, ...changed })).toBeUndefined();
    }
    for (const changed of [{ commit: "c".repeat(40) }, { projectId: 18 }, { image: base.image },
      { substrateGeminiImage: undefined }, { login: ["interactive"] }, { approval: "f".repeat(64) }]) {
      expect(() => parseCodingAgentAddons(JSON.stringify([{ ...base, pilot: { ...pilot, ...changed } }]))).toThrow(/pilot/);
    }
    expect(() => parseCodingAgentAddons(JSON.stringify([{ ...base, serviceId: "other", pilot }]))).toThrow(/pilot/);
    expect(compareAddonPilot({ ...stable, substrateGeminiImage: undefined }, target, receipt)).toBeUndefined();
  });

  it("keeps the dedicated AGY terminal digest out of either pilot role, including registry aliases", () => {
    for (const candidate of [target.image, target.substrateGeminiImage]) {
      const entry = { ...stable, substrateGeminiSession: { projectId: project.id, projectPath: project.pathWithNamespace,
        image: candidate.replace("/adapter@", "/terminal@") } };
      expect(compareAddonPilot(entry, target, receipt)).toBeUndefined();
      expect(validAddonPilot({ ...entry, pilot })).toBe(false);
    }
  });

  it("previews only the requested scope, emits a block after confirmation and rejects stale or secret evidence", () => {
    const cli = (args: string[], evidence: unknown = receipt) => spawnSync(process.execPath, [
      "--import", "tsx", "apps/server/src/check-coding-agent-addons.ts", "--pilot-stdin", ...args,
    ], { encoding: "utf8", input: JSON.stringify(evidence), env: {
      CODING_AGENT_ADDONS: JSON.stringify([base]), ADDON_ID: agent,
      ADDON_PROJECT_ID: String(project.id), ADDON_PROJECT_PATH: project.pathWithNamespace,
      ADDON_COMMIT: target.commit, ADDON_DOCKER_IMAGE: target.image, ADDON_SUBSTRATE_IMAGE: target.substrateGeminiImage,
    } });
    const preview = cli([]);
    expect(preview.status, preview.stderr).toBe(0);
    expect(preview.stdout).toContain("Project 17");
    expect(preview.stdout).toContain("pilot.enabled=false");
    expect(preview.stdout).not.toContain("registry.example.test");
    const hash = preview.stdout.match(/--confirm ([a-f0-9]{64})/)![1];
    const exported = cli(["--preview-json"]);
    expect(exported.status, exported.stderr).toBe(0);
    expect(JSON.parse(exported.stdout)).toEqual({
      schema: "dev-agent/addon-preview/v1", id: agent, login: base.login, explicitService: true,
      operations: base.operations, stable: { docker: image("1").split("@")[1], substrate: image("2").split("@")[1] },
      pilot: {
        projectId: 17, commit: target.commit, current: "none", impact: null,
        candidate: { docker: image("3").split("@")[1], substrate: image("4").split("@")[1] },
      },
    });
    expect(cli(["--preview-json", "--confirm", hash]).status).toBe(1);
    const incomplete = cli(["--preview-json"], { ...receipt, commit: undefined, secret: "private-value" });
    expect(incomplete.status).toBe(1);
    expect(incomplete.stdout).toBe("");
    expect(incomplete.stderr).not.toContain("private-value");
    expect(JSON.parse(cli(["--confirm", hash]).stdout)).toEqual(pilot);
    expect(cli(["--confirm", "b".repeat(64)]).status).toBe(1);
    const refused = cli([], { ...receipt, secret: "private-value" });
    expect(refused.status).toBe(1);
    expect(refused.stdout + refused.stderr).not.toContain("private-value");
  }, 30_000);

  it("exports a selected declaration only after validating the registry and any previous login methods", () => {
    const ink = { id: "addon-ink", displayName: "private-value", image: image("1"), login: ["json", "interactive"] };
    const cli = (selected: string, current: unknown, previous?: unknown) => spawnSync(process.execPath, [
      "--import", "tsx", "apps/server/src/check-coding-agent-addons.ts",
      ...(previous ? ["--previous-stdin"] : []), "--preview-json",
    ], { encoding: "utf8", input: JSON.stringify([previous]), env: {
      ADDON_ID: selected, CODING_AGENT_ADDONS: JSON.stringify([current, base]),
    } });
    const declaration = cli(ink.id, ink, ink);
    expect(declaration.status, declaration.stderr).toBe(0);
    expect(JSON.parse(declaration.stdout)).toEqual({
      schema: "dev-agent/addon-preview/v1", id: ink.id, login: ink.login, explicitService: false,
      operations: ["review", "implementation", "session"],
      stable: { docker: image("1").split("@")[1], substrate: null }, pilot: null,
    });
    for (const refused of [cli("", ink), cli(ink.id, { ...ink, image: "private-value" }),
      cli(ink.id, { ...ink, login: ["interactive"] }, ink)]) {
      expect(refused.status).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).not.toContain("private-value");
    }
  }, 30_000);

  it.each(["docker", "substrate"] as const)("keeps the original %s pin and routes only the approved project's next review", async backend => {
    const store = new InMemoryStore();
    const acquire = async (task: Task, enabled?: boolean) => {
      const entry = enabled === undefined ? stable : registry(enabled).codingAgentAddons![0];
      return (await store.claimProcessTask({
        taskId: task.id, runOwner: "fixture", workerPhase: "PREPARING",
        now: new Date().toISOString(), claimUntil: "2100-01-01T00:00:00.000Z", substrateReview: backend === "substrate",
        addonVersion: addonVersionForClaim(entry, task, backend),
      }))!;
    };
    const claim = async (enabled?: boolean, scope = project, payload: unknown = {}) => acquire(await store.createTask({
      project: scope, agent, payload, trigger: "SLASH_REVIEW", dedupeSuffix: String((await store.listTasks()).length),
    }), enabled);
    const requeue = async (task: Task) => (await store.updateTaskIfStatusAndRunOwner(task.id, "RUNNING", "fixture", {
      status: "PENDING", ...releaseProcessClaimPatch(),
    }))!;
    const selected = (enabled: boolean, task: Task) => {
      const config = registry(enabled);
      return backend === "docker" ? runnerImageForAgent(config, agent, task)
        : substrateAddonGateway(addonForRun(config.codingAgentAddons![0], task, backend))!.image;
    };
    const legacy = await claim();
    const pending = await requeue(legacy);
    const resumed = await acquire(pending, true);
    expect(resumed.startedAt).toBe(legacy.startedAt);
    expect(taskAddonVersion(resumed)).toBeUndefined();
    const before = await claim(false);
    const candidate = await claim(true, project, before.payload);
    const role = backend === "docker" ? "image" : "substrateGeminiImage";
    expect(selected(true, resumed)).toBe(base[role]);
    expect(selected(true, before)).toBe(base[role]);
    expect(selected(true, candidate)).toBe(target[role]);
    const entry = registry(true).codingAgentAddons![0];
    for (const trigger of ["MR_REVIEW_VIEW", "MR_REVIEW_VIEW_HOVER"] as const) {
      expect(addonVersionForClaim(entry, { ...candidate, trigger }, backend)).toBeUndefined();
    }
    expect(() => addonForRun(entry, candidate, backend === "docker" ? "substrate" : "docker")).toThrow(/pinned addon release/);
    expect(selected(true, await claim(true, other))).toBe(base[role]);
    expect(selected(true, await claim(true, { ...project, pathWithNamespace: other.pathWithNamespace }))).toBe(base[role]);
    expect(selected(false, candidate)).toBe(target[role]);
    expect(selected(false, await acquire(await requeue(candidate), false))).toBe(target[role]);
    expect(selected(false, await claim(false, project, candidate.payload))).toBe(base[role]);
    expect(taskAddonVersion(candidate)?.digest).toBe(target[role].split("@")[1]);
    expect(JSON.stringify(candidate.payload)).not.toContain("registry.example.test");
    expect(() => addonForRun(stable, candidate, backend)).toThrow(/pinned addon release/);
    expect(() => selected(false, { ...candidate, project: other })).toThrow(/pinned addon release/);
  });

  it("keeps a compatible binding on withdrawal and denies a new review after loss of project authorization", async () => {
    const store = new InMemoryStore();
    const credential = await store.createCredential({
      agent, method: "apikey", addonServiceId: base.serviceId, label: "fixture", ownerGitlabUserId: 7, ownerUsername: "user-7",
    });
    const grant = await store.createCredentialBinding({
      runnerAgent: agent, credentialId: credential.id, targetKind: "project", targetRef: String(project.id), boundByUserId: 7,
    });
    const preflight = (enabled: boolean, scope = project) => enforceLaunchGate(store, registry(enabled)).preflight({
      project: scope, agent, trigger: "SLASH_REVIEW", explicit: { agent }, triggerActor: { username: "user-7", gitlabUserId: 7 },
    });
    expect((await preflight(true)).admit).toBe(true);
    expect((await preflight(false)).admit).toBe(true);
    expect((await preflight(true, other)).admit).toBe(false);
    expect(await store.getCredentialBinding(grant.id)).toMatchObject({ credentialId: credential.id, targetRef: "17" });
    await store.deleteCredentialBinding(grant.id);
    expect((await preflight(false)).admit).toBe(false);
  });
});
