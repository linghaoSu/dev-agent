import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDockerProjectTools } from "../packages/runner/src/docker-project-tools.ts";
import { withProjectToolPullConfig } from "../packages/runner/src/project-tool-registry.ts";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: exec }));

const repository = "registry.example.test:5000/tools/go";
const auth = Buffer.from("fixture:read-only").toString("base64");
const digest = "sha256:" + "a".repeat(64);
const baseId = "sha256:" + "b".repeat(64);
type DockerCallback = (error: Error | null, stdout: string, stderr: string) => void;

async function credential() {
  const dockerConfigDir = await mkdtemp(join(tmpdir(), "tool-config-"));
  onTestFinished(() => rm(dockerConfigDir, { recursive: true, force: true }));
  await writeFile(join(dockerConfigDir, "config.json"), JSON.stringify({
    auths: { "registry.example.test:5000": { auth }, "private.invalid": { auth: "unrelated" } },
    credsStore: "fixture", proxies: { default: { httpProxy: "http://proxy.invalid/" } },
  }));
  return { id: "project", dockerConfigDir };
}

it("supplies one registry auth only for the pull and removes it even after failure", async () => {
  const binding = await credential();
  let used = "";
  await expect(withProjectToolPullConfig(repository, binding, async dir => {
    used = dir;
    const path = join(dir, "config.json");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ auths: { "registry.example.test:5000": { auth } } });
    throw new Error("Pull interrupted");
  })).rejects.toThrow("Pull interrupted");
  await expect(stat(used)).rejects.toMatchObject({ code: "ENOENT" });
  const operation = vi.fn();
  await expect(withProjectToolPullConfig("registry.example.test/tools/go", binding, operation)).rejects.toThrow("credential unavailable");
  expect(operation).not.toHaveBeenCalled();
  await withProjectToolPullConfig("golang:1.27", undefined, async dir => {
    expect(JSON.parse(await readFile(join(dir, "config.json"), "utf8"))).toEqual({ auths: { "https://index.docker.io/v1/": {} } });
  });
});

it("pins the pulled digest, allowing an offline hit only for that exact anonymous reference", async () => {
  const backend = createDockerProjectTools();
  const signal = new AbortController().signal;
  const tagged = { image: repository + ":latest", signal };
  const pinned = { image: repository + "@" + digest, signal };
  const pullCredential = await credential();
  let online = true;
  const pulls: string[] = [];
  exec.mockImplementation((_cmd: string, args: string[], options: { env: NodeJS.ProcessEnv }, done: DockerCallback) => {
    if (args[0] === "pull") {
      expect(options).toMatchObject({ timeout: 600_000, killSignal: "SIGKILL" });
      pulls.push(args.at(-1)!);
      done(online ? null : new Error(auth), "Digest: " + digest + "\n", auth);
    } else {
      expect(options).toMatchObject({ timeout: 300_000 });
      expect(args.at(-1)).toBe(pinned.image);
      expect(options.env.DOCKER_CONFIG).not.toBe(pullCredential.dockerConfigDir);
      done(null, JSON.stringify({ Id: baseId, Size: 1234, Config: {} }), "");
    }
    return {};
  });
  await expect(backend.resolve(tagged)).resolves.toEqual({ baseId, digest });
  online = false;
  await expect(backend.resolve(pinned)).resolves.toEqual({ baseId, digest });
  await expect(backend.resolve(tagged)).rejects.toThrow(/^Docker project tool pull failed$/);
  await expect(backend.resolve({ ...pinned, pullCredential })).rejects.toThrow(/^Docker project tool pull failed$/);
  await expect(createDockerProjectTools().resolve(pinned)).rejects.toThrow("pull failed");
  expect(pulls).toEqual([tagged.image, tagged.image, pinned.image, pinned.image]);
});

it("keeps the caller's shorter cancellation on a cold pull and discards its private config", async () => {
  const stop = new AbortController();
  const pullCredential = await credential();
  const commands: string[] = [];
  let dir = "";
  exec.mockImplementation((_cmd: string, args: string[], options: { env: NodeJS.ProcessEnv; signal: AbortSignal }, done: DockerCallback) => {
    commands.push(args[0]);
    dir = options.env.DOCKER_CONFIG!;
    expect(options.signal).toBe(stop.signal);
    stop.abort();
    done(new Error(auth), "", "");
    return {};
  });
  await expect(createDockerProjectTools().resolve({ image: repository, pullCredential, signal: stop.signal }))
    .rejects.toThrow(/^Docker project tool pull failed$/);
  expect(commands).toEqual(["pull"]);
  expect(dir).not.toBe(pullCredential.dockerConfigDir);
  await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["create", "start", "commit"])("reclaims the exact Docker resources if cancelled during %s", async phase => {
  const stop = new AbortController();
  const uid = "c".repeat(64);
  const forget = vi.fn(async () => {});
  const scope = { image: repository, projectId: 1, environment: "go", taskId: "task", writable: false,
    baseDigest: digest, version: "a".repeat(64), track: async () => forget };
  const events: string[] = [];
  let name = "";
  let tag = "";
  exec.mockImplementation((_cmd: string, args: string[], options: { signal?: AbortSignal }, done: DockerCallback) => {
    if (args[0] === "image" && args[1] === "inspect") {
      done(null, JSON.stringify({ Id: baseId, Size: 1, Config: {} }), "");
      return {};
    }
    if (args[0] === "container") {
      done(null, JSON.stringify({ Id: uid, Name: "/" + name }), "");
      return {};
    }
    events.push(args[0]);
    if (args[0] === phase) stop.abort();
    if (args[0] === "create") {
      name = args[args.indexOf("--name") + 1];
      expect(options.signal).toBeUndefined();
      done(null, uid, "");
    } else if (args[0] === "start") {
      expect(options.signal).toBe(stop.signal);
      expect(options).toMatchObject({ timeout: 600_000, killSignal: "SIGKILL" });
      done(stop.signal.aborted ? new Error("aborted") : null, "", "");
    } else if (args[0] === "commit") {
      tag = args.at(-1)!;
      expect(options.signal).toBeUndefined();
      done(null, "sha256:" + "d".repeat(64), "");
    } else {
      expect(options.signal?.aborted).not.toBe(true);
      if (args[0] === "rm") expect(args.at(-1)).toBe(uid);
      else {
        expect(args.slice(0, 3)).toEqual(["image", "rm", "--no-prune"]);
        expect(args.at(-1)).toMatch(/^ci-agent-project-tool:/);
        if (tag) expect(args.at(-1)).toBe(tag);
      }
      done(null, "", "");
    }
    return {};
  });
  await expect(createDockerProjectTools().prepare({ baseId, scope, script: ":", verify: ":", signal: stop.signal }))
    .rejects.toMatchObject(phase === "start" ? { message: "Docker project tool start failed" } : { name: "AbortError" });
  expect(events).toEqual(phase === "create" ? ["create", "rm"]
    : phase === "start" ? ["create", "start", "rm", "image"] : ["create", "start", "commit", "rm", "image"]);
  expect(forget).toHaveBeenCalledOnce();
});

it("reclaims only the recorded full ID with its original tool name and accepts an already-removed resource", async () => {
  const uid = "c".repeat(64);
  const name = "project-tool-09130b26-5d40-4396-8a1d-5cced581abf3";
  const ref = { name, uid, signal: new AbortController().signal };
  const destroy = createDockerProjectTools().destroy!;
  const removed: string[] = [];
  let actual: { Id: string; Name: string } | undefined = { Id: uid, Name: "/unrelated" };
  exec.mockImplementation((_cmd: string, args: string[], _options: unknown, done: DockerCallback) => {
    expect(args.at(-1)).toBe(uid);
    if (args[0] === "rm") {
      removed.push(args.at(-1)!);
      actual = undefined;
      done(null, uid, "");
    } else if (actual) done(null, JSON.stringify(actual), "");
    else done(new Error(), "", "Error: No such container: " + uid);
    return {};
  });
  await expect(destroy({ ...ref, name: "unrelated" })).rejects.toThrow("Invalid");
  await expect(destroy({ ...ref, uid: uid.slice(0, 12) })).rejects.toThrow("Invalid");
  await expect(destroy(ref)).rejects.toThrow("ownership mismatch");
  actual = { Id: "d".repeat(64), Name: "/" + name };
  await expect(destroy(ref)).rejects.toThrow("ownership mismatch");
  expect(removed).toEqual([]);
  actual = { Id: uid, Name: "/" + name };
  await destroy(ref);
  await destroy(ref);
  expect(removed).toEqual([uid]);
});

it.each([
  { tracked: true, dockerNetwork: "", expected: "bridge" },
  { tracked: false, dockerNetwork: "none", expected: "none" },
])("prewarms on $expected only after registration and retains records on failed removal", async ({ tracked, dockerNetwork, expected }) => {
  const uid = "c".repeat(64);
  const forget = vi.fn(async () => {});
  const events: string[] = [];
  let name = "";
  exec.mockImplementation((_cmd: string, args: string[], _options: unknown, done: DockerCallback) => {
    if (args[0] === "create") {
      expect(args[args.indexOf("--network") + 1]).toBe(expected);
      name = args[args.indexOf("--name") + 1];
      events.push("create");
      done(null, uid, "");
    } else if (args[0] === "container") done(null, JSON.stringify({ Id: uid, Name: "/" + name }), "");
    else if (args[0] === "start" || args[0] === "rm") {
      events.push(args[0]);
      done(new Error(), "", "daemon unavailable");
    } else done(null, JSON.stringify({ Id: baseId, Size: 1, Config: {} }), "");
    return {};
  });
  const scope = { image: repository, projectId: 1, environment: "go", taskId: "task", writable: false,
    baseDigest: digest, version: "a".repeat(64), dockerNetwork,
    async track(container: string, id: string) {
      expect([container, id]).toEqual([name, uid]);
      events.push("track");
      if (!tracked) throw new Error("Could not register the container");
      return forget;
    },
  };
  await expect(createDockerProjectTools().prepare({ baseId, scope, script: ":", verify: ":",
    signal: new AbortController().signal })).rejects.toThrow("rm failed");
  expect(events).toEqual(tracked ? ["create", "track", "start", "rm"] : ["create", "track", "rm"]);
  expect(forget).not.toHaveBeenCalled();
});
