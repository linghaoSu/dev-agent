import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { withProjectToolPullConfig } from "./project-tool-registry.ts";
import { ProjectToolNotStartedError, type ProjectToolBackend, type ProjectToolReference,
  type ProjectToolResult, type ProjectToolScope } from "./project-tools.ts";

const ownerLabel = "io.dev-agent.project-tool.environment";
const versionLabel = "io.dev-agent.project-tool.version";
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const toolTag = "ci-agent-project-tool:";

// Never inherit host registry, context or proxy settings. Docker injects configured
// proxies into new containers even without an explicit --env argument.
function docker(args: string[], options: {
  signal?: AbortSignal; input?: string; config?: string; allowMissing?: boolean;
} = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("docker", args, {
      env: { PATH: process.env.PATH, DOCKER_HOST: "unix:///var/run/docker.sock", DOCKER_CONFIG: options.config ?? "/var/empty" },
      signal: options.signal, timeout: 300_000, maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) resolve(stdout.trim());
      else if (options.allowMissing && /no such (?:image|container|object)/i.test(stderr)) resolve("");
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
  if (!raw && allowMissing) return;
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

function isolation(network = "bridge", install = false) {
  if (network === "host" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(network)) {
    throw new Error("Unsupported Docker tool network");
  }
  const caps = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID", "KILL"];
  if (install) caps.push("FSETID", "SETFCAP", "SYS_CHROOT");
  return ["--pull=never", "--user", "0:0", "--workdir", "/", "--network", network,
    "--security-opt", "no-new-privileges", "--no-healthcheck", "--log-driver", "none", "--pids-limit", "512",
    "--cap-drop", "ALL", ...caps.flatMap(cap => ["--cap-add", cap])];
}

async function discard(container: string) {
  await docker(["rm", "-fv", container], { allowMissing: true });
}

// A fresh host is copied into a stopped container. No bind mount, workspace,
// control socket or task credential is ever present in the tool image.
async function startHost(id: string, network: string | undefined, executable: string, signal: AbortSignal) {
  const name = "project-tool-" + randomUUID();
  const host = "/" + name;
  const args = ["create", "--rm", "--name", name, ...isolation(network), "--entrypoint", host, id, "hold"];
  try {
    const container = await docker(args, { signal });
    if (!/^[0-9a-f]{64}$/.test(container)) throw new Error("Docker tool container identity unavailable");
    await docker(["cp", executable, container + ":" + host], { signal });
    await docker(["start", container], { signal });
    let closing: Promise<void> | undefined;
    return {
      async exec(command: "run" | "verify", request: object, signal: AbortSignal) {
        if (closing) throw new Error("Docker tool environment is closed");
        return JSON.parse(await docker(["exec", "-i", container, host, command], { signal, input: JSON.stringify(request) }));
      },
      close: () => closing ??= discard(container),
    };
  } catch (error) {
    await discard(name);
    throw error;
  }
}

export function createDockerProjectTools(hostExecutable = "/usr/local/bin/project-tool-host"): ProjectToolBackend {
  const anonymousPins = new Set<string>();

  async function verifyCold(id: string, verify: string, tools: string[] = [], signal: AbortSignal) {
    const host = await startHost(id, "none", hostExecutable, signal);
    try {
      const { digests } = await host.exec("verify", { verify, tools }, signal) as { digests: Record<string, string> };
      if (tools.some(tool => !/^[0-9a-f]{64}$/.test(digests?.[tool] ?? ""))) throw new Error("Unverified tool digest");
      return digests;
    } finally {
      await host.close();
    }
  }

  return {
    async resolve({ image, pullCredential, signal }) {
      const pinned = image.split("@")[1];
      // A daemon hit alone is no proof that the project may read a private image.
      if (pinned && !pullCredential && anonymousPins.has(image)) {
        const cached = await inspect(image, signal, true);
        if (cached) return { digest: pinned, baseId: cached.Id };
      }
      const receipt = await withProjectToolPullConfig(image, pullCredential, config =>
        docker(["pull", "--", image], { signal, config }));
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
      const args = ["run", "-i", "--name", name, ...isolation(scope.dockerNetwork, true), "--entrypoint", "/bin/sh", base.Id, "-e", "-s"];
      try {
        let id: string;
        try {
          await docker(args, { signal, input: script || ":" });
          signal.throwIfAborted();
          id = await docker(["commit", "--change", "LABEL " + ownerLabel + "=" + owner,
            "--change", "LABEL " + versionLabel + "=" + scope.version, name, tag]);
        } finally {
          await discard(name);
        }
        const artifact = await ownedImage({ id, scope, signal });
        const digests = await verifyCold(id, verify, tools, signal);
        return { id, bytes: artifact!.Size, digests };
      } catch (error) {
        await docker(["image", "rm", "--no-prune", tag], { allowMissing: true });
        throw error;
      }
    },
    async verify(input) {
      try {
        await ownedImage(input);
        const digests = await verifyCold(input.id, input.verify, input.tools, input.signal);
        return !input.digests || isDeepStrictEqual(input.digests, digests);
      } catch {
        input.signal.throwIfAborted();
        return false;
      }
    },
    async open(input) {
      await ownedImage(input);
      const host = await startHost(input.id, input.scope.dockerNetwork, hostExecutable, input.signal);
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
