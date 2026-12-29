import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ProjectToolRun, ProjectToolScope } from "../packages/runner/src/project-tools.ts";
import type { SubstrateActor, SubstrateActorTemplate, SubstrateEgressRule, SubstrateRef, SubstrateTag } from "../packages/runner/src/substrate/control.ts";
import { projectToolChannel } from "../apps/server/src/runtime/substrate/project-tool-channel.ts";
import { createSubstrateProjectTools, projectManifestDigest } from "../apps/server/src/runtime/substrate/project-tools.ts";

vi.mock("../apps/server/src/runtime/substrate/project-tool-channel.ts", () => ({ projectToolChannel: vi.fn() }));

const atespace = "synthetic";
const sha = "a".repeat(64);
const baseDigest = "sha256:" + sha;
const scope: ProjectToolScope = { image: "example.invalid/go:1", projectId: 101, environment: "go", taskId: "MR-A",
  version: "b".repeat(64), baseDigest, writable: true, pullCredential: { id: "fixture", dockerConfigDir: "/synthetic/auth" } };
const signal = new AbortController().signal;
const tools = ["golangci-lint"];
const verify = "golangci-lint version";
const input = { scope, baseId: "example.invalid/go@" + baseDigest, script: "install-fixture", verify, tools, signal };
const digests = { "golangci-lint": sha };
const files = [{ path: "main.go", content: Buffer.from("return 2").toString("base64"), executable: false }];
const metadata = (ref: SubstrateRef) => ({ ...ref, uid: randomUUID(), version: "1" });
const publicRules: SubstrateEgressRule[] = [{ tlsPassthrough: { hostnames: ["packages.example.invalid"] } }];

function fixture(opts: { fidelity?: number; loseRoot?: boolean; failCheckpoint?: boolean; failRun?: boolean; failDelete?: boolean } = {}) {
  const templates = new Map<string, SubstrateActorTemplate>();
  const actors = new Map<string, SubstrateActor>();
  const tags = new Map<string, SubstrateTag>();
  const markers = new Map<string, string>();
  const launches: { source?: string; uid: string; rules: readonly SubstrateEgressRule[] }[] = [];
  const warms: string[] = [];
  const scripts: string[] = [];
  const calls: (ProjectToolRun & { uid: string })[] = [];
  const deletedTags: string[] = [];
  const control: Parameters<typeof createSubstrateProjectTools>[0]["control"] = {
    async getActorTemplate(ref) { return templates.get(ref.name); },
    async createActorTemplate(spec) {
      const template = { ...spec, metadata: metadata(spec.metadata) };
      templates.set(spec.metadata.name, template);
      return template;
    },
    async getActor(ref) { return actors.get(ref.name); },
    async createActor(spec) {
      const actor: SubstrateActor = { ...spec, metadata: metadata(spec.metadata), status: { state: 1, assignedNode: "" } };
      if (spec.sourceTag && !opts.loseRoot) markers.set(actor.metadata.uid, markers.get(spec.sourceTag.name)!);
      actors.set(actor.metadata.name, actor);
      return actor;
    },
    async startActor(ref, rules) {
      const actor = actors.get(ref.name)!;
      launches.push({ source: actor.sourceTag?.name, uid: actor.metadata.uid, rules });
      actor.status.state = 2;
      return { actor, resumed: true };
    },
    async checkpointActor(ref) {
      if (opts.failCheckpoint) throw new Error("fixture snapshot service unavailable");
      const actor = actors.get(ref.name)!;
      actor.status = { ...actor.status, state: 1, lastAssignedGeneration: 7, snapshots: [
        { uuid: randomUUID(), owner: 1, generation: 6, fidelity: 2, durableSnapshot: { state: 2 } },
        { uuid: randomUUID(), owner: 1, generation: 7, fidelity: opts.fidelity ?? 2, durableSnapshot: { state: 2 } },
      ] };
      return actor;
    },
    async createPrivateRootfsTag(ref, source, templateUid) {
      const tag: SubstrateTag = { metadata: metadata(ref), scope: 1, sourceActor: source, status: {
        actorTemplateUid: templateUid, sourceActorUid: source.uid,
        snapshot: { uuid: randomUUID(), owner: 2, generation: 7, fidelity: 2, durableSnapshot: { state: 2 } },
      } };
      tags.set(ref.name, tag);
      markers.set(ref.name, markers.get(source.uid)!);
      return tag;
    },
    async getTag(ref) { return tags.get(ref.name); },
    async deleteTag(ref) {
      const tag = tags.get(ref.name)!;
      expect(ref.uid).toBe(tag.metadata.uid);
      tags.delete(ref.name);
      deletedTags.push(ref.name);
      return tag;
    },
    async deleteActor(ref) {
      if (opts.failDelete) throw new Error("native delete unavailable");
      const actor = actors.get(ref.name)!;
      expect(ref.uid).toBe(actor.metadata.uid);
      actors.delete(ref.name);
      return actor;
    },
  };
  vi.mocked(projectToolChannel).mockImplementation((_endpoint, actor) => ({
    async ready() {},
    async warm(marker, script, _signal, previous) {
      if (markers.get(actor.uid) !== previous) throw new Error("missing parent ROOTFS proof");
      scripts.push(script);
      warms.push(actor.uid);
      markers.set(actor.uid, marker);
      return 4096;
    },
    async verify(marker, _verify, names) {
      if (markers.get(actor.uid) !== marker) throw new Error("cold start did not restore ROOTFS");
      return Object.fromEntries(names.map(name => [name, sha]));
    },
    async run(req) {
      calls.push({ ...req, uid: actor.uid });
      if (opts.failRun) throw new Error("response lost");
      return { exitCode: 0, stdout: "ok", stderr: "", ...(req.writable ? { files } : {}) };
    },
    close() {},
  }));
  const backend = createSubstrateProjectTools({
    control, atespace, workerSelector: { pool: "synthetic" }, resources: { cpuMillicores: 1000 },
    helperImage: "example.invalid/host@" + baseDigest,
    async readEndpoint() {
      return { origin: "https://router.example.invalid", tls: { ca: Buffer.alloc(0), cert: Buffer.alloc(0), key: Buffer.alloc(0) } };
    },
    rules: [...publicRules, { https: { hostnames: ["git.example.invalid"], effects: {
      replaceHeaders: [{ header: "Authorization", credentialUri: "fixture-secret" }],
    } } }],
  });
  return { backend, control, templates, actors, tags, launches, warms, calls, deletedTags, scripts };
}

describe("Substrate project tool environments", () => {
  it("pins one exact Linux manifest and rejects unknown or ambiguous variants", () => {
    const arch = (architecture: string, digest: string) => ({ Descriptor: { digest, platform: { architecture, os: "linux" } } });
    const arm = arch("arm64", "sha256:" + "c".repeat(64));
    const amd = arch("amd64", baseDigest);
    expect(projectManifestDigest([arm, amd], "linux/amd64")).toBe(baseDigest);
    expect(projectManifestDigest({ Descriptor: { digest: baseDigest } }, "linux/arm64")).toBe(baseDigest);
    expect(() => projectManifestDigest([arm], "linux/amd64")).toThrow();
    expect(() => projectManifestDigest([amd, amd], "linux/amd64")).toThrow();
  });

  it("publishes only after a separate offline restore, then shares the verified Tag across MR-A, MR-B and Issue", async () => {
    const { backend, templates, actors, tags, launches, calls, warms } = fixture();
    const artifact = await backend.prepare(input);
    const ref = { id: artifact.id, scope, signal };
    expect(artifact).toMatchObject({ bytes: 4096, digests });
    expect(artifact.temporary).toBeUndefined();
    expect(actors.size).toBe(0);
    expect(tags.size).toBe(1);
    expect(launches.map(c => c.rules)).toEqual([publicRules, []]);
    expect(launches[0].source).toBeUndefined();
    expect(launches[1].source).toBe([...tags.keys()][0]);
    expect(launches[0].uid).not.toBe(launches[1].uid);
    const [template] = templates.values();
    expect(template.snapshotConfig?.preferredFidelity).toBe(2);
    expect(template.containers[0].image).toBe(input.baseId);
    expect(template.volumes?.[0].image?.reference).toBe("example.invalid/host@" + baseDigest);
    expect(JSON.stringify(template)).not.toMatch(/fixture-secret|synthetic\/auth|main\.go|install-fixture/);
    expect(calls).toHaveLength(0);
    const task = await backend.open(ref);
    const run = { signal, argv: ["golangci-lint", "run"], files, writable: true };
    expect((await task.run(run)).files).toEqual(files);
    await task.run({ ...run, files: [] });
    expect(calls[0].uid).toBe(calls[1].uid);
    expect(calls[1].files).toEqual([]);
    await task.close();
    for (const taskId of ["MR-B", "Issue"]) {
      const readOnly = { ...ref, scope: { ...scope, taskId, writable: false } };
      expect(await backend.verify({ ...readOnly, verify, tools, digests })).toBe(true);
      expect(launches.at(-1)?.rules).toEqual([]);
      const session = await backend.open(readOnly);
      expect((await session.run(run)).files).toBeUndefined();
      expect(calls.at(-1)?.writable).toBe(false);
      expect(calls.at(-1)?.uid).not.toBe(calls[0].uid);
      await session.close();
    }
    expect(warms).toHaveLength(1);
    expect(actors.size).toBe(0);
    await backend.remove({ ...ref, scope: { ...scope, taskId: "cache-cleanup", pullCredential: undefined } });
    expect(tags.size).toBe(0);
  });

  it.each([{ fidelity: 1 }, { loseRoot: true }, { failCheckpoint: true }])(
    "discards unusable snapshots and reheats a clean, single-task Actor for %o", async opts => {
      const { backend, actors, tags, warms, deletedTags } = fixture(opts);
      const artifact = await backend.prepare(input);
      expect(artifact).toMatchObject({ temporary: true, digests });
      expect(artifact.missReason).toContain("ROOTFS");
      expect(tags.size).toBe(0);
      expect(deletedTags).toHaveLength("loseRoot" in opts ? 1 : 0);
      expect(warms).toHaveLength(2);
      expect(warms[0]).not.toBe(warms[1]);
      expect(actors.size).toBe(1);
      const ref = { id: artifact.id, scope, signal };
      expect(await backend.verify({ ...ref, verify, tools, digests })).toBe(false);
      await expect(backend.open({ ...ref, scope: { ...scope, taskId: "MR-B" } })).rejects.toThrow();
      const task = await backend.open(ref);
      await expect(backend.open(ref)).rejects.toThrow();
      await task.close();
      await backend.remove(ref);
      expect(actors.size).toBe(0);
    });

  it("warms only the delta on a clean parent clone, counts both layers and leaves the parent reusable", async () => {
    const { backend, tags, launches, scripts } = fixture();
    const first = await backend.prepare(input);
    const parent = { id: first.id, version: scope.version, bytes: first.bytes, fullScript: "install-all" };
    const child = { ...scope, version: "c".repeat(64) };
    const second = await backend.prepare({ ...input, scope: child, parent, script: "install-delta" });
    expect(scripts).toEqual([input.script, "install-delta"]);
    expect(second.bytes).toBe(first.bytes + 4096);
    expect(launches[2].source).toBe(first.id.split(":")[0]);
    expect(launches[3].source).toBe(second.id.split(":")[0]);
    expect(launches[3].rules).toEqual([]);
    expect(tags.size).toBe(2);
    await backend.remove({ id: second.id, scope: child, signal });
    expect(await backend.verify({ id: first.id, scope, signal, tools, verify, digests })).toBe(true);
  });

  it("rebuilds the full recipe on a broken parent or a downgraded child snapshot", async () => {
    const settings = { fidelity: 2 };
    const { backend, tags, scripts, actors } = fixture(settings);
    const first = await backend.prepare(input);
    const parent = { id: first.id, version: scope.version, bytes: first.bytes, fullScript: "install-all" };
    const child = { ...scope, version: "c".repeat(64) };
    const childInput = { ...input, scope: child, parent, script: "install-delta" };
    settings.fidelity = 1;
    const temporary = await backend.prepare(childInput);
    expect(temporary.temporary).toBe(true);
    expect(scripts).toEqual([input.script, "install-delta", "install-all"]);
    await backend.remove({ id: temporary.id, scope: child, signal });
    expect(actors.size).toBe(0);
    expect(tags.size).toBe(1);
    settings.fidelity = 2;
    await backend.remove({ id: first.id, scope, signal });
    const rebuilt = await backend.prepare(childInput);
    expect(rebuilt.missReason).toContain("父版本");
    expect(rebuilt.bytes).toBe(4096);
    expect(scripts.at(-1)).toBe("install-all");
    await expect(backend.prepare({ ...childInput, scope: { ...child, projectId: 99 } })).rejects.toThrow("ownership");
  });

  it("rejects a changed project, base, environment, credentials, script version, tool digest, fidelity or native identity", async () => {
    const { backend, tags, actors } = fixture();
    const artifact = await backend.prepare(input);
    const ref = { id: artifact.id, scope, signal, verify, tools, digests };
    for (const change of [{ environment: "helm" }, { projectId: 2 }, { baseDigest: "sha256:" + "f".repeat(64) },
      { pullCredential: { id: "other" } }, { version: "d".repeat(64) }]) {
      expect(await backend.verify({ ...ref, scope: { ...scope, ...change } })).toBe(false);
    }
    expect(await backend.verify({ ...ref, digests: { "golangci-lint": "0".repeat(64) } })).toBe(false);
    const [tag] = tags.values();
    tag.status!.snapshot!.fidelity = 1;
    await expect(backend.open(ref)).rejects.toThrow();
    expect(actors.size).toBe(0);
    tag.metadata.uid = randomUUID();
    await expect(backend.remove(ref)).rejects.toThrow();
    expect(tags.size).toBe(1);
  });

  it("drops the Actor without replay when a command response is lost", async () => {
    const { backend, calls, actors } = fixture({ failRun: true });
    const { id } = await backend.prepare(input);
    const task = await backend.open({ id, scope, signal });
    await expect(task.run({ files, argv: ["helm", "lint", "chart"], writable: true, signal })).rejects.toThrow("response lost");
    expect(calls).toHaveLength(1);
    expect(actors.size).toBe(0);
    await task.close();
    await backend.remove({ id, scope, signal });
  });

  it.each(["create", "resume", "copy"])("reclaims an interrupted %s without fallback or command dispatch", async phase => {
    const { backend, control, actors, tags, calls, deletedTags, warms } = fixture();
    const stop = new AbortController();
    const release = vi.fn(async () => {});
    const tracked = { ...scope, track: async () => release };
    const start = vi.spyOn(control, "startActor");
    if (phase === "create") {
      const create = control.createActor;
      vi.spyOn(control, "createActor").mockImplementationOnce(async (spec, signal) => {
        const actor = await create(spec, signal);
        stop.abort();
        signal?.throwIfAborted(); // The control plane has already persisted the Actor.
        return actor;
      });
    } else if (phase === "resume") {
      start.mockImplementationOnce(async () => {
        stop.abort();
        throw stop.signal.reason;
      });
    } else {
      const copy = control.createPrivateRootfsTag;
      vi.spyOn(control, "createPrivateRootfsTag").mockImplementationOnce(async (...args) => {
        const tag = await copy(...args);
        stop.abort();
        args[3]?.throwIfAborted();
        return tag;
      });
    }
    await expect(backend.prepare({ ...input, signal: stop.signal, scope: tracked })).rejects.toMatchObject({ name: "AbortError" });
    expect(start).toHaveBeenCalledTimes(phase === "create" ? 0 : 1);
    if (phase !== "create") expect(start).toHaveBeenCalledWith(expect.anything(), publicRules, stop.signal, "project-tool");
    expect(release).toHaveBeenCalledTimes(1);
    expect(actors.size).toBe(0);
    expect(tags.size).toBe(0);
    expect(deletedTags).toHaveLength(phase === "copy" ? 1 : 0);
    expect(warms).toHaveLength(phase === "copy" ? 1 : 0);
    expect(calls).toHaveLength(0);
  });

  it("tracks each producer, offline verifier and task Actor before start and untracks after confirmed deletion", async () => {
    const { backend, actors, launches } = fixture();
    const released = vi.fn();
    const track = vi.fn(async (name: string, uid: string) => {
      expect(actors.get(name)?.metadata.uid).toBe(uid);
      expect(launches.some(row => row.uid === uid)).toBe(false);
      return async () => {
        expect(actors.has(name)).toBe(false);
        released(uid);
      };
    });
    const tracked = { ...scope, track };
    const { id } = await backend.prepare({ ...input, scope: tracked });
    const ref = { id, scope: tracked, signal };
    expect(await backend.verify({ ...ref, verify, tools, digests })).toBe(true);
    const task = await backend.open(ref);
    expect(track).toHaveBeenCalledTimes(4);
    expect(released).toHaveBeenCalledTimes(3);
    await task.close();
    await task.close();
    expect(released).toHaveBeenCalledTimes(4);
    expect(actors.size).toBe(0);
    await backend.remove(ref);
  });

  it("keeps failed cleanup recorded and limits crash recovery to the original tool Actor UID", async () => {
    const options = { failDelete: false };
    const { backend, actors } = fixture(options);
    const { id } = await backend.prepare(input);
    const untrack = vi.fn(async () => {});
    const task = await backend.open({ id, scope: { ...scope, track: async () => untrack }, signal });
    const [actor] = actors.values();
    const resource = { name: actor.metadata.name, uid: actor.metadata.uid, signal };
    options.failDelete = true;
    await expect(task.close()).rejects.toThrow("native delete unavailable");
    expect(untrack).not.toHaveBeenCalled();
    options.failDelete = false;
    await expect(backend.destroy!({ ...resource, uid: randomUUID() })).rejects.toThrow("identity changed");
    await expect(backend.destroy!({ ...resource, name: "ci-review-" + randomUUID() })).rejects.toThrow("Invalid");
    expect(actors.size).toBe(1);
    await backend.destroy!(resource);
    await backend.destroy!(resource);
    expect(actors.size).toBe(0);
    await backend.remove({ id, scope, signal });
  });

  it("discards an unrecorded Actor without ever starting it", async () => {
    const { backend, actors, launches } = fixture();
    const tracked = { ...scope, track: async () => { throw new Error("lease expired"); } };
    await expect(backend.prepare({ ...input, scope: tracked })).rejects.toThrow("lease expired");
    expect(actors.size).toBe(0);
    expect(launches).toHaveLength(0);
  });
});
