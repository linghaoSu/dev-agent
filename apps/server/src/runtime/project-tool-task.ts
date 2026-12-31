import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createTaskRedactor, type Task } from "@ci-agent/shared";
import { PROJECT_TOOL_PREPARE_TIMEOUT_MS, ProjectToolNotStartedError, type ProjectToolBackend, type ProjectToolResult, type ProjectToolScope,
  type ProjectToolSession } from "@ci-agent/runner/src/project-tools.ts";
import { z } from "zod";
import type { ProjectToolEnvironment, ProjectTools, ProjectToolTaskSettings } from "../project-tools.ts";
import { REVIEW_TRIGGERS, triggerTraits } from "../trigger-traits.ts";
import { isIssueContextTask, isMergeRequestPlanTask } from "../worker-support/issue-plan.ts";
import type { ProjectToolCache, ToolLease, ToolPartition, ToolRecipe, ToolVersion } from "./project-tool-cache.ts";

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/);
const version = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/);
const path = z.string().min(1).max(4096).refine(text => !/[\x00-\x1f\\]/.test(text) &&
  text.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"));
const files = z.array(z.object({ path, content: z.string().base64(), executable: z.boolean() }).strict()).max(50_000);
const args = z.array(z.string().refine(value => !value.includes("\0"))).min(1).max(1024)
  .refine(argv => argv[0] && Buffer.byteLength(JSON.stringify(argv)) <= 64 * 1024);
const selection = { env: identifier.optional(), fallback: identifier.optional(), use: z.record(identifier, version).optional() };
const ticket = z.string().uuid();
const environmentName = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const request = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list") }).strict(),
  z.object({ op: z.literal("prepare"), ...selection, tool: environmentName.optional() }).strict(),
  z.object({ op: z.literal("wait"), ticket }).strict(),
  z.object({ op: z.literal("run"), ...selection, ticket: ticket.optional(), argv: args, files }).strict(),
  z.object({ op: z.literal("install"), env: identifier.optional(), tool: identifier, version, argv: args,
    // Source labels cannot carry URL credentials, query parameters or fragments into the task log.
    source: z.string().min(1).max(512).regex(/^[a-zA-Z0-9][a-zA-Z0-9./:+_~-]*$/) }).strict(),
]);

export type ProjectToolImagePins = Record<string, Awaited<ReturnType<ProjectToolBackend["resolve"]>>>;
type Command = z.infer<typeof request>;
type Preparation = {
  ticket: string; command: Extract<Command, { op: "prepare" }>; stop: AbortController;
  result: Promise<ProjectToolResult>; budget: AbortSignal; idle?: NodeJS.Timeout; resume?: () => void;
};
type Reply = ProjectToolResult & { ticket?: string; ready?: boolean };
type Prepared = { version: ToolVersion; available: string[]; session: ProjectToolSession; initialized: boolean; close(): Promise<void> };
type Execution = {
  task: Task; runOwner: string; kind: ToolPartition["backend"]; backend: ProjectToolBackend;
  settings: ProjectToolTaskSettings; credentials: ProjectTools["resolvePullCredential"]; cache: ProjectToolCache;
  imagePins?: ProjectToolImagePins; saveState?(pins: ProjectToolImagePins): Promise<void>;
  dockerNetwork?: string; platform: string; signal: AbortSignal; log(message: string): Promise<void>;
  secrets?: (string | undefined)[];
};

export function canUseProjectTools(task: Task) {
  if (task.privateReviewQuestion || task.command?.kind === "ask") return false;
  return REVIEW_TRIGGERS.has(task.trigger) || isIssueContextTask(task) || isMergeRequestPlanTask(task) ||
    triggerTraits(task.trigger).writesToRepo || task.trigger === "MR_REVIEW_VIEW";
}

export const projectToolInstructions = [
  "Use project-run list to see confirmed environments, CI jobs, project pins and cached COMMAND=VERSION choices for environments already opened.",
  "Run project-run [--env NAME] [--fallback COMPATIBLE_NAME] -- COMMAND ARG... at the repository root. Use --env to match the CI job. Without --env, project-run prefers the project default, then the CI default, then a confirmed environment named after the command. Supply a confirmed compatible fallback when one exists.",
  "Cold setup can take up to 10 minutes before the command starts. Allow time for setup and execution. Wait for the original process instead of starting a duplicate.",
  "The tool sees the current project files. Only authorized implementation tasks retain project edits. Do not pass secrets or use this to publish changes.",
  "If a tool is missing, first confirm its absence in the selected environment. Install it without asking for approval via project-run install --env NAME --tool COMMAND --version VERSION --source SOURCE -- INSTALLER ARG... . Use an allowed package source without credentials. This runs in a clean image without the project. Respect project pins. Select a saved version with --use COMMAND=VERSION.",
  "Only retry safe operations. Report each check, environment and result. Keep real check failures as failures. List unavailable checks separately as unverified with the reason. Never report an unexecuted check as passing.",
].join("\n");

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
const recipe = ({ tool, version, source, argv }: ToolRecipe): ToolRecipe => ({ tool, version, source, argv });
const same = (a: ToolRecipe[], b: ToolRecipe[]) => a.length === b.length && a.every(i => {
  const other = b.find(t => t.tool === i.tool);
  return other && isDeepStrictEqual(recipe(i), recipe(other));
});
const probe = (tools: string[]) =>
  ["set -e", ...tools.map(name => "command -v " + quote(name) + " >/dev/null"), ":"].join("\n");
const installScript = (tools: ToolRecipe[], prewarm = "") =>
  ["set -e", prewarm, ...tools.map(i => i.argv.map(quote).join(" ")), ":"].join("\n");
class ChangedToolError extends Error {}

function preparationStopped(signal: AbortSignal) {
  const reason = signal.reason?.name;
  const status = reason === "TimeoutError" ? "超时" : reason === "AbortError" ? "已取消" : "中断";
  return "环境准备" + status + "，命令未启动。";
}

export function chooseInstalls(versions: { installs: ToolRecipe[] }[], preferred: Record<string, string>, add?: ToolRecipe) {
  const chosen = new Map<string, ToolRecipe>();
  for (const { installs } of versions) {
    for (const install of installs) {
      if (chosen.has(install.tool)) continue;
      if (Object.hasOwn(preferred, install.tool) && preferred[install.tool] !== install.version) continue;
      chosen.set(install.tool, recipe(install));
    }
  }
  if (add && chosen.get(add.tool)?.version !== add.version) chosen.set(add.tool, recipe(add));
  return [...chosen.values()];
}

export function createProjectToolTask(input: Execution) {
  const { backend, cache, task, settings } = input;
  const partition = { projectId: task.project.id, backend: input.kind };
  const writable = triggerTraits(task.trigger).writesToRepo;
  const ciImage = settings.candidates.find(candidate => candidate.isDefault)?.image;
  const ciDefaultEnvironment = settings.environments.find(env => env.image === ciImage)?.name;
  const resources = new Map<string, Prepared>();
  const pins = new Map(input.imagePins && Object.entries(input.imagePins));
  const controller = new AbortController();
  const lifetime = AbortSignal.any([input.signal, controller.signal]);
  const redactor = createTaskRedactor({ secrets: input.secrets ?? [] });
  const log = (message: string) => input.log(redactor.redact("[project-run] " + message));
  let executing: Promise<Reply> | undefined;
  let preparing: Preparation | undefined;
  let prepared: { ticket: string; command: Preparation["command"]; environment: string } | undefined;

  async function obtain(env: ProjectToolEnvironment, signal: AbortSignal, use?: Record<string, string>, add?: ToolRecipe) {
    const current = resources.get(env.name);
    if (current && !add && !use) return current;
    const pullCredential = env.pullCredentialId && await input.credentials(task.project.id, env.image, env.pullCredentialId);
    if (env.pullCredentialId && !pullCredential) throw new Error("Pull binding expired");
    let pinned = pins.get(env.name);
    if (!pinned) {
      pinned = await backend.resolve({ image: env.image, pullCredential: pullCredential || undefined, signal });
      if (input.saveState) await input.saveState({ ...Object.fromEntries(pins), [env.name]: pinned });
      pins.set(env.name, pinned);
    }
    const base = { projectId: task.project.id, taskId: task.id, environment: env.name, writable, image: env.image,
      baseDigest: pinned.digest, dockerNetwork: input.dockerNetwork, pullCredential: pullCredential || undefined };
    const scoped = (version: string): ProjectToolScope => ({ ...base, version,
      track: (name, uid) => cache.track(partition, { taskId: task.id, runOwner: input.runOwner }, version, name, uid),
    });
    const family = hash([partition, input.platform, env.name, env.image, pinned.digest, env.prewarm, env.pullCredentialId]);
    const preferred = { ...use, ...(add && { [add.tool]: add.version }), ...settings.tools };
    if (add && Object.hasOwn(preferred, add.tool) && preferred[add.tool] !== add.version) throw new Error("Pinned version");
    const expected = new Map<string, string>();
    let retry: ToolRecipe[] | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      signal.throwIfAborted();
      const versions = await cache.list(family);
      const known = [...(current ? [current.version] : []), ...versions];
      for (const row of known) {
        for (const i of row.installs) expected.set(i.tool + "=" + i.version, i.digest);
      }
      const desired = chooseInstalls([...(retry ? [{ installs: retry }] : []), ...known], preferred, add);
      if (desired.length > 64 || Object.entries(use ?? {}).some(([k, v]) => !desired.some(t => t.tool === k && t.version === v))) {
        throw new Error("Requested tool version unavailable");
      }
      if (current && same(current.version.installs, desired)) return current;
      const tools = desired.map(t => t.tool);
      const verify = probe(tools);
      const lease: ToolLease = { id: randomUUID(), taskId: task.id, runOwner: input.runOwner };
      // Never rebuild a previously verified prefix from its network sources just to add a tool.
      const prior = !retry && versions.filter(row => row.installs.length <= desired.length &&
        same(row.installs, desired.slice(0, row.installs.length))).sort((a, b) => b.installs.length - a.installs.length)[0];
      const hit = prior && prior.installs.length === desired.length;
      if (prior) {
        if (!await cache.acquire(partition, prior.id, lease)) continue;
        const names = prior.installs.map(i => i.tool);
        const digests = Object.fromEntries(prior.installs.map(i => [i.tool, i.digest]));
        if (!await backend.verify({ id: prior.artifact, scope: scoped(prior.id), signal,
          tools: names, verify: probe(names), digests }).catch(() => false)) {
          await cache.release(lease, !signal.aborted);
          retry = desired;
          continue;
        }
      }
      const scope = scoped(hit ? prior.id : randomBytes(32).toString("hex"));
      let version: ToolVersion;
      let temporary = false;
      let reason = retry ? "恢复失败，已重新预热" : "新版本";
      if (hit) {
        version = prior;
      } else {
        const fullScript = installScript(desired, env.prewarm);
        const parent = prior ? { id: prior.artifact, version: prior.id, bytes: prior.bytes, fullScript } : undefined;
        const script = prior ? installScript(desired.slice(prior.installs.length)) : fullScript;
        let artifact;
        let kept = false;
        try {
          try {
            artifact = await backend.prepare({ baseId: pinned.baseId, scope, script, verify, signal, tools, parent });
          } finally {
            if (prior) await cache.release(lease);
          }
          temporary = !!artifact.temporary;
          if (artifact.missReason) reason = artifact.missReason;
          const digests = artifact.digests;
          const installs = desired.map(i => {
            const digest = digests?.[i.tool];
            if (!digest || !/^[0-9a-f]{64}$/.test(digest)) throw new Error("Tool digest unavailable");
            const original = expected.get(i.tool + "=" + i.version);
            if (original && digest !== original) throw new ChangedToolError();
            return { ...i, digest };
          });
          version = { id: scope.version, artifact: artifact.id, bytes: artifact.bytes, installs };
          signal.throwIfAborted();
          if (!temporary && !await cache.publish(partition, family, versions.map(v => v.id), lease, {
            ...version, image: env.image, environment: env.name, baseDigest: pinned.digest,
          })) { retry = undefined; continue; }
          kept = true;
        } finally {
          if (!kept && artifact) await backend.remove({ id: artifact.id, scope, signal: AbortSignal.timeout(30_000) }).catch(() => {});
        }
      }

      const release = (retire: boolean) => temporary
        ? backend.remove({ id: version.artifact, scope, signal: AbortSignal.timeout(30_000) })
        : cache.release(lease, retire);
      let session: ProjectToolSession;
      try {
        session = await backend.open({ id: version.artifact, scope, signal });
      } catch (err) {
        await release(!signal.aborted);
        if (retry || signal.aborted) throw err;
        retry = desired;
        continue;
      }
      const available = [...new Set([version, ...versions].flatMap(row => row.installs.map(i => i.tool + "=" + i.version)))];
      const ready: Prepared = { version, available, session, initialized: false, async close() {
        try { await session.close(); } finally { await release(false); }
      } };
      if (preparing?.budget === signal) {
        const job = preparing;
        // Between polls the client may have gone away. Keep the previous
        // version active until another wait arrives or the idle timer cancels.
        if (job.idle && !signal.aborted) {
          await new Promise<void>(resolve => {
            const resume = () => {
              signal.removeEventListener("abort", resume);
              job.resume = undefined;
              resolve();
            };
            job.resume = resume;
            signal.addEventListener("abort", resume, { once: true });
          });
        }
        if (signal.aborted) {
          await ready.close();
          signal.throwIfAborted();
        }
      }
      resources.set(env.name, ready);
      await current?.close();
      await log(env.name + " " + pinned.digest + (hit ? " 缓存命中" : " 缓存未命中，" + reason));
      for (const i of version.installs) await log([env.name, i.tool, i.version, i.source, "sha256:" + i.digest].join(" "));
      return ready;
    }
    throw new Error("Concurrent cache update");
  }

  const fail = async (message: string): Promise<ProjectToolResult> => {
    await log("未验证 " + message);
    return { stdout: "", stderr: "未验证 " + message + "\n", exitCode: 125 };
  };
  async function execute(cmd: Exclude<Command, { op: "wait" }>, signal: AbortSignal, chosen?: string): Promise<ProjectToolResult> {
    if (cmd.op === "list") {
      const environments = settings.environments.map(({ name, image }) => ({ name, image,
        jobs: settings.candidates.find(c => c.image === image)?.jobs ?? [],
        available: resources.get(name)?.available,
        installed: resources.get(name)?.version.installs.map(({ tool, version, source, digest }) => ({ tool, version, source, digest })),
      }));
      return { stdout: JSON.stringify({ environments, defaultEnvironment: settings.defaultEnvironment, ciDefaultEnvironment,
        tools: settings.tools, discovery: settings.discovery, writable }) + "\n", stderr: "", exitCode: 0 };
    }
    // Check raw arguments before JSON escaping can hide a credential.
    const parameters = cmd.op === "install" ? [cmd.tool, cmd.version, cmd.source, ...cmd.argv]
      : cmd.op === "prepare" ? [cmd.tool ?? ""] : cmd.argv;
    if (parameters.some(value => redactor.redact(value) !== value)) return fail("工具参数不得包含密钥。");
    const commandMatch = cmd.op === "run" ? cmd.argv[0] : cmd.op === "prepare" ? cmd.tool : undefined;
    const initial = cmd.env ?? settings.defaultEnvironment ?? commandMatch;
    const selected = settings.environments.find(env => env.name === initial);
    if (cmd.op === "install") {
      if (!selected) return fail("请选择已确认的工具环境。");
      if (settings.tools && Object.hasOwn(settings.tools, cmd.tool) && settings.tools[cmd.tool] !== cmd.version) {
        return fail(cmd.tool + " 须使用项目指定版本 " + settings.tools[cmd.tool]);
      }
      try {
        const ready = await obtain(selected, signal, undefined, recipe(cmd));
        const installed = ready.version.installs.find(t => t.tool === cmd.tool)!;
        return { stdout: [cmd.tool, installed.version, installed.source, "sha256:" + installed.digest].join(" ") + "\n", stderr: "", exitCode: 0 };
      } catch (err) {
        return fail(selected.name + (err instanceof ChangedToolError ? " 补装改变了已有版本的内容，已丢弃本次结果。"
          : " 安装或验证失败，请检查软件源与版本。"));
      }
    }
    for (const [tool, desired] of Object.entries(cmd.use ?? {})) {
      if (settings.tools && Object.hasOwn(settings.tools, tool) && settings.tools[tool] !== desired) {
        return fail(tool + " 须使用项目指定版本 " + settings.tools[tool]);
      }
    }
    const defaultFallback = !cmd.env && initial !== ciDefaultEnvironment ? ciDefaultEnvironment : undefined;
    const argv = cmd.op === "prepare" ? [cmd.tool ?? "tool"] : cmd.argv;
    const alternate = settings.environments.find(env => env !== selected && env.name === (cmd.fallback ?? defaultFallback ?? commandMatch));
    const command = argv[0].split("/").pop() || "command";
    const target = /^(make|go|helm|npm|pnpm|yarn|cargo|dotnet)$/.test(command) && /^[a-zA-Z][a-zA-Z0-9_.-]{0,62}$/.test(argv[1] ?? "")
      ? " " + argv[1] : "";
    const label = redactor.redact(command.replace(/[^A-Za-z0-9_+.-]/g, "_").slice(0, 64) + target);
    const attempted: string[] = [];
    for (const env of chosen && chosen === alternate?.name ? [alternate] : [selected, alternate]) {
      if (!env) continue;
      attempted.push(env.name);
      const ready = signal.aborted ? undefined : chosen === env.name ? resources.get(env.name)
        : await obtain(env, signal, cmd.use).catch(() => undefined);
      // Only report a fallback once we have actually tried preparing it.
      if (env === alternate && selected && chosen !== env.name && !signal.aborted) {
        await log(selected.name + " 准备失败，改用 " + env.name + " 复试。");
      }
      if (ready && !signal.aborted) {
        if (cmd.op === "prepare") return { stdout: env.name, stderr: "", exitCode: 0 };
        try {
          const result = await ready.session.run({ files: cmd.files, argv: cmd.argv,
            initialize: ready.initialized ? undefined : env.initialize, writable, signal });
          ready.initialized = true;
          await log(env.name + " " + label + " 退出码 " + result.exitCode);
          const { stdout, stderr, exitCode } = result;
          return { ...(writable ? result : { stdout, stderr, exitCode }),
            stderr: "[project-run] " + env.name + " " + label + " exit=" + exitCode + "\n" + stderr };
        } catch (error) {
          resources.delete(env.name);
          await ready.close().catch(() => {});
          if (!(error instanceof ProjectToolNotStartedError)) return fail(env.name + " " + label + " 执行状态未知，未自动重放。");
        }
      }
      if (signal.aborted) {
        const prior = attempted.length > 1 ? attempted[0] + " 准备失败，" : "";
        return fail(prior + env.name + " " + label + " " + preparationStopped(signal));
      }
      if (env !== selected || !alternate) await log(env.name + " 准备失败。");
    }
    return fail(label + (attempted.length ? " 在 " + attempted.join("、") + " 准备或初始化失败。" : " 没有可用的已确认兼容环境。"));
  }

  // End each signed request well inside its credential window. Only the
  // environment survives a wait, never a queued command or project snapshot.
  async function waitForEnvironment(job: Preparation, client: AbortSignal): Promise<Reply> {
    clearTimeout(job.idle);
    job.idle = undefined;
    const signal = AbortSignal.any([client, job.budget]);
    let wake!: () => void;
    const poll = new Promise<undefined>(resolve => { wake = () => resolve(undefined); });
    const cancel = (reason: unknown) => {
      job.stop.abort(reason);
      wake();
      // A late open may still own a lease. Keep the job until cleanup can see it.
      void job.result.finally(() => { if (preparing === job) preparing = undefined; });
    };
    const onAbort = () => cancel(signal.reason);
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      job.resume?.();
    }
    const timer = setTimeout(wake, 45_000);
    try {
      const result = await Promise.race([job.result, poll]);
      if (signal.aborted) {
        // execute records the attempted environments once the backend settles.
        return { stdout: "", stderr: "未验证 " + preparationStopped(signal) + "\n", exitCode: 125 };
      }
      if (!result) {
        job.idle = setTimeout(() => cancel(new DOMException("Project tool wait abandoned", "NetworkError")), 30_000);
      } else {
        preparing = undefined;
        if (result.exitCode !== 0) return result;
        prepared = { ticket: job.ticket, command: job.command, environment: result.stdout };
      }
      return { stdout: "", stderr: "", exitCode: 0, ticket: job.ticket, ready: !!result };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async function dispatch(raw: unknown, signal: AbortSignal): Promise<Reply> {
    const parsed = request.safeParse(raw);
    if (!parsed.success) return fail("工具参数或工作区文件不符合要求。");
    const cmd = parsed.data;
    if (cmd.op === "wait") {
      if (!preparing || preparing.ticket !== cmd.ticket || preparing.stop.signal.aborted) {
        return fail("环境准备请求已失效，命令未启动。");
      }
      return waitForEnvironment(preparing, signal);
    }
    if (preparing) return fail("环境正在准备，命令未启动。");
    if (cmd.op === "list") return execute(cmd, signal);
    // Record this request before setup or execution, including on an already-open image.
    if (input.saveState) await input.saveState(Object.fromEntries(pins));
    const previous = prepared;
    prepared = undefined;
    if (cmd.op === "prepare") {
      const stop = new AbortController();
      const budget = AbortSignal.any([lifetime, stop.signal, AbortSignal.timeout(PROJECT_TOOL_PREPARE_TIMEOUT_MS)]);
      const result = execute(cmd, budget).catch(() => ({ stdout: "", stderr: "未验证 环境准备失败，命令未启动。\n", exitCode: 125 }));
      preparing = { ticket: randomUUID(), command: cmd, result, stop, budget };
      return waitForEnvironment(preparing, signal);
    }
    if (cmd.op === "run" && cmd.ticket) {
      const prior = previous?.command;
      // Older project-run clients omitted the executable when --fallback was explicit.
      const needsHint = !cmd.fallback || prior?.tool !== undefined;
      const hint = needsHint && environmentName.safeParse(cmd.argv[0]).success ? cmd.argv[0] : undefined;
      if (!previous || !prior || cmd.ticket !== previous.ticket || cmd.env !== prior.env || cmd.fallback !== prior.fallback ||
          hint !== prior.tool || !isDeepStrictEqual(cmd.use, prior.use)) return fail("环境准备请求已失效，命令未启动。");
      return execute(cmd, signal, previous.environment);
    }
    return execute(cmd, signal);
  }

  return {
    async run(raw: unknown, signal: AbortSignal): Promise<Reply> {
      if (executing || lifetime.aborted) return fail("环境正在使用或任务已结束。");
      executing = dispatch(raw, AbortSignal.any([lifetime, signal]));
      try { return await executing; } finally { executing = undefined; }
    },
    async close() {
      controller.abort();
      clearTimeout(preparing?.idle);
      await preparing?.result;
      await executing?.catch(() => {});
      await Promise.allSettled(Array.from(resources.values(), ready => ready.close()));
      resources.clear();
      await cache.collect(partition, settings, backend, AbortSignal.timeout(30_000));
    },
  };
}
