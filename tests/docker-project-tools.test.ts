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
  exec.mockImplementation((_cmd: string, args: string[], options: { env: NodeJS.ProcessEnv },
    done: (error: Error | null, stdout: string, stderr: string) => void) => {
    if (args[0] === "pull") {
      pulls.push(args.at(-1)!);
      done(online ? null : new Error(auth), "Digest: " + digest + "\n", auth);
    } else {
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
