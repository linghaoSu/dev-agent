/**
 * 平台交给能力模块的端口实现（consolidation-plan-2026-11 §2.3，「1.2 的 MR 拆分」M7b 起逐个补上）。
 * createModulePorts 给出一整份 ModulePorts（M7c）：任务入队（M7b）、容器执行（container-exec/docker.ts）、
 * GitLab 访问、模型凭证（model-credentials.ts，P2-1）、存储区（storage-area.ts）与日志。
 * 设置读侧（settings/read-port.ts，整理期退出漏项 X3）。
 * 端口类型见 ports/；这里是内核实现，由组合根（modules/index.ts）与 worker 构造后交给模块，模块只经端口类型使用，不直接引用本文件。
 */
import { GitLabClient } from "@ci-agent/gitlab";

import { reviewViewHoverConfig, type AppConfig } from "./config.ts";
import { dockerContainerExecution } from "./container-exec/docker.ts";
import type { GitLabUserAuth } from "./http/gitlab-user-auth.ts";
import type { ContainerExecutionPort, ScopedAxToolRun } from "./ports/container-exec.ts";
import type { ModulePorts } from "./ports/capability-module.ts";
import type { ModuleGitLabClient } from "./ports/gitlab-access.ts";
import type { StorageAreaPort } from "./ports/settings-retention.ts";
import type { ModuleTaskCreateResult, ModuleTaskRequest, TaskEnqueuePort } from "./ports/task-enqueue.ts";
import { runnerImageForAgent } from "./runner-options.ts";
import { settingsReadPort } from "./settings/read-port.ts";
import { modelCredentialPort, type ModelCredentialDeps, type ModelCredentialStore } from "./model-credentials.ts";
import { hoverRootStorageArea } from "./storage-area.ts";
import { scopedAxProjectAllowed, type LaunchRunnerSupport } from "./launch-runner-support.ts";
import type { CreateTaskInput, TaskStore } from "./store.ts";

/** 端口请求转成存储层的建任务输入：字段同名一一对应，dedupeKey 即 CreateTaskInput.dedupeSuffix。 */
function createTaskInputOf(request: ModuleTaskRequest): CreateTaskInput {
  if (!request.agent) {
    // 端口约定不给 agent 时由平台按 项目 → group → 系统 解析；解析在第一个不带 agent 的使用方出现时实现，之前缺了直接报错。
    // P2 的画像任务都自己带 agent，不需要平台解析（consolidation-plan-2026-11「P2 的 MR 拆分」一节「不做的」）。
    throw new Error(`任务入队端口：${request.trigger} 任务没有给 agent，平台的 agent 解析尚未实现`);
  }
  return {
    trigger: request.trigger,
    project: request.project,
    ...(request.mergeRequest ? { mergeRequest: request.mergeRequest } : {}),
    agent: request.agent,
    payload: request.payload,
    ...(request.headSha !== undefined ? { headSha: request.headSha } : {}),
    ...(request.lastReviewedSha !== undefined ? { lastReviewedSha: request.lastReviewedSha } : {}),
    ...(request.generation !== undefined ? { generation: request.generation } : {}),
    dedupeSuffix: request.dedupeKey,
    ...(request.dedupeAcrossStatuses ? { dedupeAcrossStatuses: true } : {}),
    ...(request.processAfter !== undefined ? { processAfter: request.processAfter } : {}),
    ...(request.triggerActor ? { triggerActor: request.triggerActor } : {}),
  };
}

export interface TaskEnqueuePortDeps {
  store: Pick<TaskStore, "tryCreateTask" | "addLog" | "updateTaskIfStatus">;
  /** 放进队列；没有队列的进程（只建任务、由别处入队）不给，调用 enqueue 时报错。 */
  enqueue?: (taskId: string) => Promise<void>;
  /**
   * 运行环境判定（阶段二 2.0 E2b-2）：与入队闸门共用 index.ts 的同一个实例，名单分支（2.9 R4b）两边同时生效（launchRouteConfig）。
   * 不给时不判定（测试装配）。
   */
  runnerSupport?: LaunchRunnerSupport;
  projectSnapshot?: {
    config: Pick<AppConfig, "runnerBackend" | "axProjects">;
    gitlab?: Pick<ModuleGitLabClient, "getProject" | "getBranchHeadSha">;
    substrateChangeNoticeProject?: Pick<ModuleTaskRequest["project"], "id" | "pathWithNamespace">;
  };
}

export function taskEnqueuePort(deps: TaskEnqueuePortDeps): TaskEnqueuePort {
  const selectsNativeProfile = ({ trigger, agent, mergeRequest, project }: ModuleTaskRequest) => {
    const selected = deps.projectSnapshot?.substrateChangeNoticeProject;
    return selected && (trigger === "PROFILE_CHANGE_NOTICE" || trigger === "PROFILE_HARVEST") && agent === "codex" && !mergeRequest
      && project.id === selected.id && project.pathWithNamespace === selected.pathWithNamespace;
  };
  const runnerRefusal = async (request: ModuleTaskRequest): Promise<string | undefined> => {
    if (!deps.runnerSupport || selectsNativeProfile(request)) return undefined;
    const support = await deps.runnerSupport(request);
    return support.status === "rejected" ? support.reason : undefined;
  };
  return {
    runnerRefusal,
    async create(request): Promise<ModuleTaskCreateResult> {
      const refused = await runnerRefusal(request);
      if (refused !== undefined) return { created: false, refused };
      const input = createTaskInputOf(request);
      const snapshot = deps.projectSnapshot;
      const native = selectsNativeProfile(request);
      if (snapshot && !input.mergeRequest && (native ||
        ((input.trigger === "PROFILE_HARVEST" || input.trigger === "PROFILE_CHANGE_NOTICE")
          && scopedAxProjectAllowed(snapshot.config, input.project)))) {
        const runtime = native ? "Substrate" : "AX";
        const { gitlab } = snapshot;
        if (!gitlab) return { created: false, refused: `无法读取项目的提交，未创建 ${runtime} 任务。` };
        const project = await gitlab.getProject(input.project.id);
        if (!project?.default_branch || project.id !== input.project.id || project.path_with_namespace !== input.project.pathWithNamespace) {
          return { created: false, refused: `无法确认项目的默认分支，未创建 ${runtime} 任务。` };
        }
        const headSha = native ? await gitlab.getBranchHeadSha(project.id, project.default_branch)
          : input.headSha ?? await gitlab.getBranchHeadSha(project.id, project.default_branch);
        if (!/^[a-f0-9]{40}$/.test(headSha) || (native && input.headSha !== undefined && input.headSha !== headSha)) {
          return { created: false, refused: `无法确认项目的提交，未创建 ${runtime} 任务。` };
        }
        input.headSha = headSha;
        input.project = { ...input.project, defaultBranch: project.default_branch };
      }
      const result = await deps.store.tryCreateTask(input);
      return result.created ? { created: true, task: result.task } : { created: false, existing: result.task };
    },
    async enqueue(taskId, options) {
      if (!deps.enqueue) throw new Error(`任务入队端口：这个进程没有任务队列，不能入队 ${taskId}`);
      // 现有队列没有延迟入队；要延迟的任务用 ModuleTaskRequest.processAfter。
      if (options?.delayMs) throw new Error(`任务入队端口：不支持 delayMs，${taskId} 请改用 processAfter`);
      await deps.enqueue(taskId);
    },
    async cancelIfPending(taskId, reason) {
      const cancelled = await deps.store.updateTaskIfStatus(taskId, "PENDING", {
        status: "CANCELLED",
        completedAt: new Date().toISOString(),
        errorMessage: reason,
      });
      return cancelled !== undefined;
    },
    async addLog(taskId, message) {
      await deps.store.addLog(taskId, "system", message);
    },
  };
}

export interface ModulePortsDeps {
  store: TaskEnqueuePortDeps["store"] & Pick<TaskStore, "getMergeRequestLifecycle"> & ModelCredentialStore & Pick<TaskStore, "getProfileSettings" | "getProfileHarvestState">;
  config: AppConfig;
  scopedAxToolRun?: ContainerExecutionPort["scopedAxRun"];
  substrateChangeNoticeProject?: NonNullable<TaskEnqueuePortDeps["projectSnapshot"]>["substrateChangeNoticeProject"];
  userAuth: Pick<GitLabUserAuth, "projectAccessLevel">;
  enqueue: (taskId: string) => Promise<void>;
  /** 任务入队端口的运行环境判定（阶段二 2.0 E2b-2）；生产由 index.ts 交与入队闸门同一个实例，不给时不判定。 */
  runnerSupport?: LaunchRunnerSupport;
  /** 机器人身份的 GitLab 客户端；没有时 asBot 报错（审查视图不用它）。 */
  gitlabBot?: ModuleGitLabClient;
  /**
   * 按速率构造限速的机器人客户端（asBot({ requestsPerSecond })，P2-4）；index.ts 给真实实现
   * （GitLabClient 的 beforeRequest 接 gitlab-rate-limit.ts 的限速器）。同一速率只构造一次。没有时限速的 asBot 报错。
   */
  gitlabBotRateLimited?: (requestsPerSecond: number) => ModuleGitLabClient;
  /**
   * 输出侧过滤发起 embedding 调用用的 Copilot 连接与加密密钥（consolidation-plan-2026-11「1.6 的 MR 拆分」C5b）：
   * 只交给模型凭证端口，模块拿不到。index.ts / app.ts 给的是原来交给输出侧过滤服务的同一个实例与同一把密钥。
   */
  copilot?: ModelCredentialDeps["copilot"];
  encryptionKey?: Buffer;
  log: (message: string) => void;
}

/**
 * 平台交给模块的整份端口（M7c）。生产由 index.ts 构造一次，经 createServerApp 的 modulePorts 交给每个模块的
 * registerRoutes 与 start（M8-pre；M8a 起 worker 的评审钩子共用同一份）；没传时（用例）组合根的 registerCapabilityModules 自己构造一份。
 */
export function createModulePorts(deps: ModulePortsDeps): ModulePorts {
  const { config } = deps;
  const hover = reviewViewHoverConfig(config);
  const storage: StorageAreaPort = hover
    ? hoverRootStorageArea(hover)
    : {
        dataRoot(area) {
          // 存储区目前都在悬停根目录下（storage-area.ts）；没配置悬停根目录时没有可分配的目录。
          throw new Error(`存储区端口：没有配置 REVIEW_VIEW_HOVER_ROOT，无法分配 ${area} 目录`);
        },
      };
  // One rate-limited client (and so one limiter) per rate for the whole process (P2-4).
  const rateLimitedBots = new Map<number, ModuleGitLabClient>();
  return {
    tasks: taskEnqueuePort({ store: deps.store, enqueue: deps.enqueue, ...(deps.runnerSupport ? { runnerSupport: deps.runnerSupport } : {}),
      projectSnapshot: { config, ...(deps.gitlabBot ? { gitlab: deps.gitlabBot } : {}),
        substrateChangeNoticeProject: deps.substrateChangeNoticeProject } }),
    containers: {
      ...dockerContainerExecution({ runnerImage: () => runnerImageForAgent(config, config.defaultAgent), log: deps.log }),
      ...(deps.scopedAxToolRun ? { scopedAxRun: deps.scopedAxToolRun,
        canRunScopedAxTool: (project: ScopedAxToolRun["project"]) => scopedAxProjectAllowed(config, project) } : {}),
    },
    gitlab: {
      asBot(options) {
        const rps = options?.requestsPerSecond;
        if (rps !== undefined) {
          if (!deps.gitlabBotRateLimited) throw new Error("GitLab 访问端口：这个进程没有限速的机器人身份 GitLab 客户端");
          let client = rateLimitedBots.get(rps);
          if (!client) {
            client = deps.gitlabBotRateLimited(rps);
            rateLimitedBots.set(rps, client);
          }
          return client;
        }
        if (!deps.gitlabBot) throw new Error("GitLab 访问端口：这个进程没有机器人身份的 GitLab 客户端");
        return deps.gitlabBot;
      },
      // Always the user's own token: what a module does in the user's name must never go out as the bot.
      asUser: (user) => new GitLabClient({ baseUrl: config.gitlabUrl, token: user.accessToken, authType: "bearer" }),
      projectAccess: (user, projectId) => deps.userAuth.projectAccessLevel(user, projectId),
      mergeRequestLifecycle: (projectId, iid) => deps.store.getMergeRequestLifecycle(projectId, iid),
    },
    // 设置读侧（整理期退出漏项 X3）：按注册表 key 读生效值与来源，与「生效配置与来源」接口同一个判定。
    settings: settingsReadPort({ store: deps.store }),
    modelCredentials: modelCredentialPort({
      store: deps.store,
      ...(deps.copilot ? { copilot: deps.copilot } : {}),
      ...(deps.encryptionKey ? { encryptionKey: deps.encryptionKey } : {}),
    }),
    storage,
    log: deps.log,
  };
}
