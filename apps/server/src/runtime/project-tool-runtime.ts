import type { Task } from "@ci-agent/shared";
import type { ProjectToolBackend } from "@ci-agent/runner/src/project-tools.ts";
import type { ProjectTools, ProjectToolTaskSettings } from "../project-tools.ts";
import type { TaskStore } from "../store.ts";
import type { ProjectToolCache, ToolPartition } from "./project-tool-cache.ts";
import { canUseProjectTools, createProjectToolTask, projectToolInstructions, type ProjectToolImagePins } from "./project-tool-task.ts";

type Kind = ToolPartition["backend"];
type ReviewToolState = { taskId: string; pins: ProjectToolImagePins; nonces: string[] };
type Active = {
  id: string; kind: Kind; generation: number; head?: string;
  session: ReturnType<typeof createProjectToolTask>; settings: ProjectToolTaskSettings; seen: Set<string>;
};

export function createProjectToolRuntime(input: {
  settings: ProjectTools; toolCache: ProjectToolCache; store: Pick<TaskStore, "getTask" | "addLog" | "setTaskPayloadKeyIfStatus">;
  backend(kind: Kind, projectId: number): ProjectToolBackend | undefined;
  warn(): void;
}) {
  const { toolCache: cache, store, settings } = input;
  const active = new Map<string, Active>();
  async function close(taskId: string, owner: string) {
    const current = active.get(owner);
    if (current?.id !== taskId) return;
    active.delete(owner);
    await current.session.close().catch(input.warn);
  }

  async function sweep() {
    for (const partition of await cache.partitions()) {
      const { backend, projectId } = partition;
      if (backend !== "docker" && backend !== "substrate") continue;
      const driver = input.backend(backend, projectId);
      if (driver) await cache.collect({ backend, projectId }, await settings.forTask(projectId), driver, AbortSignal.timeout(60_000));
    }
  }
  let collecting: Promise<void> | undefined;
  function collect() {
    collecting ??= sweep().catch(input.warn).finally(() => { collecting = undefined; });
  }
  const timer = setInterval(collect, 15 * 60_000);
  timer.unref();

  return {
    collect,
    async configured(projectId: number) {
      return settings.forTask(projectId).then(s => !!s.environments.length, () => false);
    },

    forReview(task: Task, runOwner: string, signal: AbortSignal, secrets: () => (string | undefined)[]) {
      return {
        prepare: (saved?: ProjectToolTaskSettings) => this.prepare(task, runOwner, "substrate", signal, secrets(), undefined, saved),
        snapshot: () => this.enabled(task.id, runOwner, "substrate") ? active.get(runOwner)?.settings : undefined,
      };
    },

    async prepare(task: Task, runOwner: string, kind: Kind, signal: AbortSignal, secrets: (string | undefined)[],
      dockerNetwork?: string, saved?: ProjectToolTaskSettings) {
      if (!canUseProjectTools(task)) return [];
      const current = active.get(runOwner);
      if (current) return current.id === task.id && current.kind === kind ? [projectToolInstructions] : [];
      const log = async (text: string) => { await store.addLog(task.id, "system", text); };
      try {
        const state = saved ?? await settings.forTask(task.project.id, task.headSha, signal);
        if (!state.environments.length) return [];
        if (!saved && (state.discovery === "unavailable" || state.discovery === "unresolved")) {
          await log("[project-run] " + (state.discovery === "unavailable" ? "无法读取该提交的 CI 配置" : "CI 镜像包含未解析变量") +
            "，仅使用项目已确认的工具环境。");
        }
        const backend = input.backend(kind, task.project.id);
        if (!backend) throw new Error("Missing tool backend");
        signal.throwIfAborted();
        // Manual reruns can copy the source payload but have a different task ID.
        const prior = (task.payload as { projectToolState?: ReviewToolState })?.projectToolState;
        const restored = saved && prior?.taskId === task.id ? prior : undefined;
        const seen = new Set(restored?.nonces);
        const session = createProjectToolTask({ task, runOwner, kind, backend, settings: state, cache,
          imagePins: restored?.pins,
          saveState: kind === "substrate" ? async pins => {
            if (!await store.setTaskPayloadKeyIfStatus({ id: task.id, status: "RUNNING", liveRunOwner: runOwner,
              key: "projectToolState", value: { taskId: task.id, pins, nonces: [...seen] } })) throw new Error("Project tool claim changed");
          } : undefined,
          credentials: settings.resolvePullCredential, signal, dockerNetwork, secrets, log,
          platform: process.platform + "/" + process.arch });
        active.set(runOwner, { id: task.id, kind, generation: task.generation ?? 1, head: task.headSha, session, settings: state, seen });
        return [projectToolInstructions];
      } catch {
        signal.throwIfAborted();
        await log("[project-run] 项目工具环境不可用，依赖此环境的检查请单列为未验证。");
        return ["Project tool environments are unavailable. Report checks that require them as unverified."];
      }
    },

    enabled(taskId: string, owner: string, kind: Kind) {
      const current = active.get(owner);
      return current?.id === taskId && current.kind === kind;
    },

    async run(taskId: string, owner: string, kind: Kind, request: unknown, signal: AbortSignal, nonce?: string) {
      const current = active.get(owner);
      if (!current || current.id !== taskId || current.kind !== kind) return;
      const authorized = async () => {
        const task = await store.getTask(taskId);
        return !signal.aborted && active.get(owner) === current && task?.status === "RUNNING" &&
          task.runOwner === owner && (task.generation ?? 1) === current.generation && task.headSha === current.head &&
          Date.parse(task.runClaimUntil ?? "") > Date.now() && canUseProjectTools(task);
      };
      if (!await authorized()) return;
      if (kind === "substrate") {
        if (!nonce || current.seen.has(nonce)) return;
        current.seen.add(nonce);
      }
      const result = await current.session.run(request, signal);
      if (await authorized()) return result;
    },

    close,
    async stop() {
      clearInterval(timer);
      await Promise.all([collecting, ...Array.from(active, ([owner, current]) => close(current.id, owner))]);
    },
  };
}

export type ProjectToolRuntime = ReturnType<typeof createProjectToolRuntime>;
