import { fileReviewViewHoverDiffStore } from "./hover-diff-store.ts";
/**
 * 审查视图能力模块的入口（consolidation-plan-2026-11 §2.3，阶段一 1.2 M6d 建、M7c 改经端口）。
 * 组合根 modules/index.ts 经 createReviewViewModule 拿到本模块；app.ts 不再直接引用这里的路由与按需查询。
 * 装配原来在 app.ts 的 createServerApp 末尾（M6d 原样搬来）；M7c 起容器、目录、用户身份的 GitLab 客户端、建任务与入队、日志都取自端口，
 * 取到的值与原来逐项相同（见 module-ports.ts）。
 */
import type { FastifyRequest } from "fastify";
import type { GitLabMergeRequestDetails } from "@ci-agent/gitlab";

import { reviewViewConfig, reviewViewHoverConfig, type AppConfig } from "../../config.ts";
import type { GitLabUserAuth } from "../../http/gitlab-user-auth.ts";
import type { CapabilityModule, ModulePorts } from "../../ports/capability-module.ts";
import { CodeIndexService } from "../../services/code-index/service.ts";
import type { TaskStore } from "../../store.ts";
import { registerReviewViewCommentRoutes } from "./http/comments.ts";
import { registerReviewViewSettingsRoutes } from "./http/settings.ts";
import { registerReviewViewQuestionRoutes, type ReviewViewQuestionRoutesDeps } from "./http/questions.ts";
import { registerReviewViewRoutes } from "./http/views.ts";
import { lookupPreparer } from "./lookup-prepare.ts";
import { LookupService, LookupUnavailable, cleanupLookupLeftovers, lookupOwner } from "./lookup.ts";

/** 端口之外、模块仍按现状拿的依赖：存储、配置、请求层的权限判断（含未启用 OAuth 时放行，不经 GitLab 访问端口）。 */
export interface ReviewViewModuleDeps {
  store: TaskStore;
  config: AppConfig;
  userAuth: GitLabUserAuth;
  hasProjectAccess: (request: FastifyRequest, projectId: number, minimumAccessLevel: number) => Promise<boolean>;
  nativeSymbolProjects?: ReadonlySet<number> | undefined;
  privateQuestions?: Pick<ReviewViewQuestionRoutesDeps, "questions" | "expiresAt" | "docker" | "native">;
  /** Tells a merged MR from a closed one on the read-only banner; optional. */
  getMergeRequest?: (projectId: number, mergeRequestIid: number) => Promise<GitLabMergeRequestDetails>;
}

/** 按需查询会话：用容器执行端口起会话容器，目录取自存储区端口。按需查询关闭时为 undefined。 */
function createLookupService(deps: ReviewViewModuleDeps, ports: ModulePorts): { service: LookupService; scratchRoot: string } | undefined {
  const hover = reviewViewHoverConfig(deps.config);
  if (!hover?.lookup.enabled) return undefined;
  const scratchRoot = ports.storage.dataRoot("ondemand");
  // Labelled with this deployment: another one on the same docker host never cleans these up.
  const owner = lookupOwner(scratchRoot);
  const defaultImage = ports.containers.runnerImage();
  const service = new LookupService(hover.lookup, {
    scratchRoot,
    prepare: lookupPreparer({
      config: hover, store: deps.store,
      image: async taskId => {
        const source = taskId && await deps.store.getTask(taskId);
        if (!source) throw new LookupUnavailable("找不到生成类型信息的任务，请重新生成审查视图");
        return source.agent === deps.config.defaultAgent ? defaultImage : ports.containers.runnerImage(source.agent);
      },
    }),
    start: (spec) => ports.containers.startSession({
      name: spec.name,
      image: spec.image ?? defaultImage,
      owner,
      command: spec.command,
      mounts: spec.mounts,
      ...(spec.env ? { env: spec.env } : {}),
      memoryMb: spec.memoryMb,
    }),
    log: (message) => ports.log(message),
  });
  return { service, scratchRoot };
}

/**
 * 审查视图能力模块（consolidation-plan-2026-11 §2.3）。registerRoutes 与 start 拿平台交来的同一份端口：
 * 建任务与入队经任务入队端口，按需查询的会话容器经容器执行端口，目录经存储区端口，评论用的用户身份客户端经 GitLab 访问端口。
 * 按需查询服务在 registerRoutes 里建（评论路由要用它），start 再启动它的清理；两个入口之间只传这个服务，不保存端口。
 */
export function createReviewViewModule(deps: ReviewViewModuleDeps): CapabilityModule {
  const { store, config } = deps;
  let lookup: { service: LookupService; scratchRoot: string } | undefined;
  return {
    key: "reviewView",
    registerRoutes(fastify, ports) {
      lookup = createLookupService(deps, ports);
      const hover = reviewViewHoverConfig(config);
      const codeIndexStore = hover
        ? new CodeIndexService({ storage: ports.storage, enabled: hover.codeIndexEnabled, maxBytes: hover.codeIndexMaxBytes }).storeFor("review-view")
        : undefined;
      const privateQuestionsAvailable = deps.privateQuestions
        ? registerReviewViewQuestionRoutes(fastify, {
          ...deps.privateQuestions, blobMaxBytes: reviewViewConfig(config).blobMaxBytes, views: store, gitlab: ports.gitlab, tasks: ports.tasks,
        })
        : undefined;
      registerReviewViewSettingsRoutes(fastify, { store, config, userAuth: deps.userAuth });
      registerReviewViewRoutes(fastify, {
        store,
        config,
        hasProjectAccess: deps.hasProjectAccess,
        enqueueTask: (taskId) => ports.tasks.enqueue(taskId),
        tasks: ports.tasks,
        ...(privateQuestionsAvailable ? { privateQuestionsAvailable } : {}),
        ...(codeIndexStore ? { codeIndexStore } : {}),
        ...(hover ? { hoverDiffs: fileReviewViewHoverDiffStore(ports.storage.dataRoot("diffs")) } : {}),
        ...(deps.getMergeRequest ? { getMergeRequest: deps.getMergeRequest } : {}),
      });
      registerReviewViewCommentRoutes(fastify, {
        nativeSymbolProjects: deps.nativeSymbolProjects,
        store,
        hasProjectAccess: deps.hasProjectAccess,
        // Always the signed-in user's token: comments must never be posted as the bot.
        gitlabForUser: (user) => ports.gitlab.asUser(user),
        botUsername: config.botUsername,
        blobMaxBytes: reviewViewConfig(config).blobMaxBytes,
        // review-view-design §18.8.14 the peek reads a dependency's whole file from the hover cache (the same path in this container).
        ...(hover ? { hoverConfig: hover, hoverCacheRoot: ports.storage.dataRoot("cache") } : {}),
        // review-view-design §18.8.18 references without a precise answer come from the head's code index.
        ...(codeIndexStore ? { codeIndexStore } : {}),
        // review-view-design §18.8.19 the peek's whole-file lookups.
        ...(lookup ? { lookup: lookup.service } : {}),
      });
    },
    /** 清理上次留下的按需查询目录与会话容器、启动空闲会话清理；返回停止函数（app.ts 挂在 onClose 上）。 */
    start(ports) {
      const current = lookup;
      if (!current) return () => undefined;
      void cleanupLookupLeftovers(current.scratchRoot, (owner) => ports.containers.sweepSessions(owner));
      current.service.startSweeper();
      return () => current.service.close();
    },
  };
}
