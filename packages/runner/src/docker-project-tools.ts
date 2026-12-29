import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { withProjectToolPullConfig } from "./project-tool-registry.ts";
import { PROJECT_TOOL_PREPARE_TIMEOUT_MS, ProjectToolNotStartedError, type ProjectToolBackend, type ProjectToolReference,
  type ProjectToolResult, type ProjectToolScope } from "./project-tools.ts";

const ownerLabel = "io.dev-agent.project-tool.environment";
const versionLabel = "io.dev-agent.project-tool.version";
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const toolTag = "ci-agent-project-tool:";
const containerId = /^[0-9a-f]{64}$/;
const containerName = /^project-tool-(?:warm-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const missing = "(missing)";

// Never inherit host registry, context or proxy settings. Docker injects configured
// proxies into new containers even without an explicit --env argument.
function docker(args: string[], options: {
  signal?: AbortSignal; input?: string; config?: string; allowMissing?: boolean; prepare?: boolean;
} = {}): Promise<string> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile("docker", args, {
      env: { PATH: process.env.PATH, DOCKER_HOST: "unix:///var/run/docker.sock", DOCKER_CONFIG: options.config ?? "/var/empty" },
      signal: options.signal, maxBuffer: 64 * 1024 * 1024,
      timeout: options.prepare ? PROJECT_TOOL_PREPARE_TIMEOUT_MS : 300_000,
      killSignal: options.prepare ? "SIGKILL" : "SIGTERM",
    }, (error, stdout, stderr) => {
      if (!error) resolve(stdout.trim());
      else if (options.allowMissing && /no such (?:image|container|object)/i.test(stderr)) resolve(missing);
      else reject(new Error(`Docker project tool ${args[0]} failed`));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}

function environmentKey(scope: ProjectToolScope) {
  return createHash("sha256").update(JSON.stringify([
    scope.projectId, scope.environment, scope.image, scope.baseDigest,
  ])).digest("hex");
}

function byDigest(image: string, digest: string) {
  if (!digestPattern.test(digest)) throw new Error("Invalid project tool digest");
  return image.split("@", 1)[0]!.replace(/:[^/]+$/, "") + "@" + digest;
}

interface Image {
  Id: string;
  Size: number;
  RepoTags?: string[];
  Config: { Labels?: Record<string, string>; Volumes?: object };
}

async function inspect(reference: string, signal: AbortSignal, allowMissing = false): Promise<Image | undefined> {
  const raw = await docker(["image", "inspect", "--format", "{{json .}}", "--", reference], { signal, allowMissing });
  if (raw === missing && allowMissing) return;
  const image: Image = JSON.parse(raw);
  if (!digestPattern.test(image.Id) || !Number.isSafeInteger(image.Size) || image.Size < 0) {
    throw new Error("Invalid Docker tool image identity");
  }
  return image;
}

async function ownedImage({ id, scope, signal }: ProjectToolReference, allowMissing = false) {
  if (!digestPattern.test(id)) throw new Error("Invalid Docker tool image");
  const image = await inspect(id, signal, allowMissing);
  if (image && (image.Id !== id || !image.RepoTags?.some(tag => tag.replace(/^docker\.io\/library\//, "").startsWith(toolTag)) ||
      image.Config.Labels?.[ownerLabel] !== environmentKey(scope) || image.Config.Labels?.[versionLabel] !== scope.version)) {
    throw new Error("Docker tool image ownership mismatch");
  }
  return image;
}

function isolation(configured?: string, install = false) {
  const network = configured || "bridge";
  if (network === "host" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(network)) {
    throw new Error("Unsupported Docker tool network");
  }
  const caps = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID", "KILL"];
  if (install) caps.push("FSETID", "SETFCAP", "SYS_CHROOT");
  return ["--pull=never", "--user", "0:0", "--workdir", "/", "--network", network,
    "--security-opt", "no-new-privileges", "--no-healthcheck", "--log-driver", "none", "--pids-limit", "512",
    "--cap-drop", "ALL", ...caps.flatMap(cap => ["--cap-add", cap])];
}

async function destroy({ name, uid, signal }: { name: string; uid: string; signal: AbortSignal }) {
  if (!containerId.test(uid) || !containerName.test(name)) throw new Error("Invalid Docker tool container identity");
  const raw = await docker(["container", "inspect", "--format", "{{json .}}", "--", uid], { signal, allowMissing: true });
  if (raw === missing) return;
  const actual: { Id: string; Name: string } = JSON.parse(raw);
  if (actual.Id !== uid || actual.Name !== "/" + name) throw new Error("Docker tool container ownership mismatch");
  await docker(["rm", "-fv", "--", uid], { signal, allowMissing: true });
}

async function createContainer(name: string, args: string[], scope: ProjectToolScope, signal: AbortSignal) {
  signal.throwIfAborted();
  // Do not interrupt a --pull=never create between daemon acceptance and receiving its immutable ID.
  const uid = await docker(["create", "--name", name, ...args]);
  if (!containerId.test(uid)) throw new Error("Docker tool container identity unavailable");
  let forget: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= destroy({ name, uid, signal: AbortSignal.timeout(30_000) }).then(() => forget?.());
  try {
    forget = await scope.track?.(name, uid);
    signal.throwIfAborted();
    return { uid, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// A fresh host is copied into a stopped container. No bind mount, workspace,
// control socket or task credential is ever present in the tool image.
async function startHost({ id, scope, signal }: ProjectToolReference, executable: string, offline = false) {
  const name = "project-tool-" + randomUUID();
  const host = "/" + name;
  const args = ["--rm", ...isolation(offline ? "none" : scope.dockerNetwork), "--entrypoint", host, id, "hold"];
  const { uid, close } = await createContainer(name, args, scope, signal);
  try {
    await docker(["cp", executable, uid + ":" + host], { signal });
    await docker(["start", uid], { signal });
    let closed = false;
    return {
      async exec(command: "run" | "verify", request: object, signal: AbortSignal) {
        if (closed) throw new Error("Docker tool environment is closed");
        return JSON.parse(await docker(["exec", "-i", uid, host, command], { signal, input: JSON.stringify(request) }));
      },
      close() { closed = true; return close(); },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export function createDockerProjectTools(hostExecutable = "/usr/local/bin/project-tool-host"): ProjectToolBackend {
  const anonymousPins = new Set<string>();

  async function verifyCold(ref: ProjectToolReference, verify: string, tools: string[] = []) {
    const host = await startHost(ref, hostExecutable, true);
    try {
      const { digests } = await host.exec("verify", { verify, tools }, ref.signal) as { digests: Record<string, string> };
      if (tools.some(tool => !/^[0-9a-f]{64}$/.test(digests?.[tool] ?? ""))) throw new Error("Unverified tool digest");
      return digests;
    } finally {
      await host.close();
    }
  }

  return {
    destroy,
    async resolve({ image, pullCredential, signal }) {
      signal.throwIfAborted();
      const pinned = image.split("@")[1];
      // A daemon hit alone is no proof that the project may read a private image.
      if (pinned && !pullCredential && anonymousPins.has(image)) {
        const cached = await inspect(image, signal, true);
        if (cached) return { digest: pinned, baseId: cached.Id };
      }
      const receipt = await withProjectToolPullConfig(image, pullCredential, config =>
        docker(["pull", "--", image], { signal, config, prepare: true }));
      const digest = /^Digest: (sha256:[0-9a-f]{64})\s*$/m.exec(receipt)?.[1];
      if (!digest || (pinned && pinned !== digest)) throw new Error("Unconfirmed Docker project tool pull");
      const reference = byDigest(image, digest);
      const base = await inspect(reference, signal);
      // Docker commit omits VOLUME contents, including installed packages under those paths.
      if (!base || Object.keys(base.Config.Volumes ?? {}).length) throw new Error("Unsupported Docker project tool volumes");
      if (!pullCredential) {
        if (anonymousPins.size >= 1024) anonymousPins.delete(anonymousPins.values().next().value!);
        anonymousPins.add(reference);
      }
      return { digest, baseId: base.Id };
    },
    async prepare({ baseId, scope, parent, script, verify, tools, signal }) {
      if (!digestPattern.test(baseId) || !/^[0-9a-f]{64}$/.test(scope.version)) throw new Error("Invalid Docker tool base");
      // Derive only from a published, verified image. Never commit a running task's filesystem.
      const base = parent
        ? await ownedImage({ id: parent.id, scope: { ...scope, version: parent.version }, signal })
        : await inspect(byDigest(scope.image, scope.baseDigest), signal);
      const owner = environmentKey(scope);
      if (!base || (!parent && base.Id !== baseId) || Object.keys(base.Config.Volumes ?? {}).length) {
        throw new Error("Docker tool base does not belong to this environment");
      }
      const name = "project-tool-warm-" + randomUUID();
      const tag = toolTag + randomUUID();
      const args = ["-i", ...isolation(scope.dockerNetwork, true), "--entrypoint", "/bin/sh", base.Id, "-e", "-s"];
      const warm = await createContainer(name, args, scope, signal);
      try {
        let id: string;
        try {
          await docker(["start", "-ia", warm.uid], { signal, input: script || ":", prepare: true });
          signal.throwIfAborted();
          id = await docker(["commit", "--change", "LABEL " + ownerLabel + "=" + owner,
            "--change", "LABEL " + versionLabel + "=" + scope.version, warm.uid, tag]);
        } finally {
          await warm.close();
        }
        const artifact = await ownedImage({ id, scope, signal });
        const digests = await verifyCold({ id, scope, signal }, verify, tools);
        return { id, bytes: artifact!.Size, digests };
      } catch (error) {
        await docker(["image", "rm", "--no-prune", tag], { allowMissing: true });
        throw error;
      }
    },
    async verify(input) {
      try {
        await ownedImage(input);
        const digests = await verifyCold(input, input.verify, input.tools);
        return !input.digests || isDeepStrictEqual(input.digests, digests);
      } catch {
        input.signal.throwIfAborted();
        return false;
      }
    },
    async open(input) {
      await ownedImage(input);
      const host = await startHost(input, hostExecutable);
      return {
        close: host.close,
        async run({ files, argv, initialize, writable, signal }) {
          try {
            const write = input.scope.writable && writable;
            const result: ProjectToolResult & { started?: boolean } =
              await host.exec("run", { files, argv, initialize, writable: write }, signal);
            if (result.started === false) throw new ProjectToolNotStartedError("Docker tool initialization failed");
            if (!Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255 ||
                typeof result.stdout !== "string" || typeof result.stderr !== "string") throw new Error("Invalid Docker tool result");
            if (write) return result;
            return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
          } catch (error) {
            // Cancelling docker exec alone leaves the command running in the daemon.
            await host.close();
            throw error;
          }
        },
      };
    },
    async remove(input) {
      if (!await ownedImage(input, true)) return;
      // A lost DB lease can precede daemon cleanup. Keep the tag as well as the layers.
      if (await docker(["ps", "-aq", "--filter", "ancestor=" + input.id], { signal: input.signal })) {
        throw new Error("Docker project tool is in use");
      }
      await docker(["image", "rm", "--no-prune", input.id], { signal: input.signal });
    },
  };
}
