/**
 * 项目画像的能力模块入口（ports/capability-module.ts 的 CapabilityModule；consolidation-plan-2026-11「P2 的 MR 拆分」P2-5）。
 * 画像的三组路由（画像页与其下的输出侧过滤、回填路由，依赖页，依赖画像页）原来由 app.ts 直接注册，现在由组合根列出本模块、
 * app.ts 统一调 registerRoutes 并交入端口：
 * - GitLab：机器人身份经 ports.gitlab.asBot()；部署没有机器人客户端时 asBot 会报错，这里包一层取用函数，取不到按缺失处理，
 *   与原来「没有 gitlabClient 就不传 gitlab」一致（P2 待定 9，不改 asBot 的语义）。
 *   依赖页与依赖画像页查看者的成员项目用查看者自己的令牌，经 ports.gitlab.asUser(user)，与原来现场构造的用户身份客户端相同。
 * - 建任务与入队：ports.tasks（阶段二 2.0 E2b-1 起画像的三处入队都经它）。
 * 存储、配置、用户认证、输出侧过滤服务与恢复评论的发布器仍按现状由组合根交入（端口之外的依赖）。
 */
import type { AppConfig } from "../../config.ts";
import type { GitLabReporter } from "../../reporter.ts";
import type { GitLabUserAuth } from "../../http/gitlab-user-auth.ts";
import type { CapabilityModule, ModulePorts } from "../../ports/capability-module.ts";
import type { ModuleGitLabClient } from "../../ports/gitlab-access.ts";
import type { TaskStore } from "../../store.ts";
import { registerProfileIntegratedRoutes } from "./http/profile-integrated.ts";
import { cachedViewerProjects, registerProjectDependencyRoutes } from "./http/project-dependency.ts";
import { registerProjectProfileRoutes } from "./http/project-profile.ts";
import type { ProfileOutputFilterService } from "./output-filter.ts";

export interface ProjectProfileModuleDeps {
  store: TaskStore;
  config: AppConfig;
  userAuth: Pick<GitLabUserAuth, "enabled" | "projectAccessLevel">;
  /** 与 worker 共用的输出侧过滤服务（组合根 createModuleOutputFilter 或 index.ts 交入）。 */
  outputFilter: ProfileOutputFilterService;
  /** 发布「这条不该被过滤」的恢复评论；生产是 GitLab reporter。 */
  reporter?: Pick<GitLabReporter, "publishRestoredFinding">;
}

/** 机器人身份的客户端；部署没有时为空（路由按缺失处理，不报错）。 */
export function botClientOrUndefined(ports: Pick<ModulePorts, "gitlab">): ModuleGitLabClient | undefined {
  try {
    return ports.gitlab.asBot();
  } catch {
    return undefined;
  }
}

export function createProjectProfileModule(deps: ProjectProfileModuleDeps): CapabilityModule {
  return {
    key: "profile",
    registerRoutes(fastify, ports) {
      const { store, config, userAuth } = deps;
      const gitlab = botClientOrUndefined(ports);
      // One per-user cache for the dependency page and the 依赖画像 page (project-profile-design §2.5.9, §2.7.6).
      const viewerAccess = cachedViewerProjects(async (user) => {
        // The viewer's own token: their memberships, and whether GitLab marks them external.
        const client = ports.gitlab.asUser(user);
        const [projects, me] = await Promise.all([client.listMemberProjects({ minAccessLevel: 20, maxPages: 50 }), client.getCurrentUser()]);
        if (me.id !== user.id) throw new Error("Unexpected GitLab viewer");
        const paths = new Map<number, string>();
        for (const { id, path_with_namespace: path, archived } of projects.items) {
          if (archived || typeof path !== "string" || !path.includes("/")) continue;
          if (path.split("/").every((part) => /^[\p{L}\p{N}_.-]+$/u.test(part) && part !== "." && part !== "..")) paths.set(id, path);
        }
        return { memberIds: projects.items.map((project) => project.id), external: me.external === true, paths };
      });
      registerProjectProfileRoutes(fastify, {
        store,
        config,
        userAuth,
        viewerAccess,
        viewerGitLab: (user) => ports.gitlab.asUser(user),
        ...(gitlab ? { gitlab } : {}),
        tasks: ports.tasks,
        outputFilter: deps.outputFilter,
        ...(deps.reporter ? { reporter: deps.reporter } : {}),
      });
      registerProjectDependencyRoutes(fastify, {
        store,
        config,
        userAuth,
        ...(gitlab ? { gitlab } : {}),
        tasks: ports.tasks,
        viewerAccess,
      });
      registerProfileIntegratedRoutes(fastify, { store, config, userAuth, viewerAccess });
    },
  };
}
