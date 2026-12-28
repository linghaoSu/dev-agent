/**
 * 端口：凭证与 GitLab 访问（consolidation-plan-2026-11 §2.3）。
 * 方向：能力模块 → 平台。内核实现（凭证解析与 GitLab 身份由平台负责），能力模块调用。
 * 将替换：组合根交给审查视图模块（modules/review-view/index.ts，M6d 从 app.ts 搬入）的 gitlabForUser、hasProjectAccess、modules/review-view/http/settings.ts 对
 * userAuth.projectAccessLevel 的调用、index.ts 的 harvestGitLab 装配。
 * 1.6（凭证交付接口）只改平台内部实现，本端口签名不变。
 * 阶段一 1.2 M1 定义类型。已接线：审查视图评论路由的 gitlabForUser 经 asUser（M7c，module-ports.ts 的 createModulePorts）；
 * 输出侧过滤的 embedding 凭证选择经 modelCredentials（P2-1 平台实现 model-credentials.ts，P2-2 由 modules/project-profile/embedding-client.ts
 * 经 modelCredentialsOf 取用）；机器人身份的客户端由 createServerApp 的 gitlabBot 显式交入（P2-0）；
 * 路由的 hasProjectAccess 仍按请求注入（含未启用 OAuth 时放行），不经本端口，留到 1.5 或界面阶段统一。
 */
import type { GitLabClient } from "@ci-agent/gitlab";

import type { AuthenticatedGitLabUser } from "../http/gitlab-user-auth.ts";
import type { MergeRequestLifecycle } from "../store.ts";

/**
 * 模块可用的 GitLab 调用：按现有模块文件的实际调用取并集——
 * modules/review-view/http/comments.ts 的 ReviewViewCommentsGitLab、modules/project-profile/harvest-collect.ts 的 ProfileHarvestGitLab、
 * 画像依赖扫描、范围与接口影响（modules/project-profile/dependency-scan.ts、modules/project-profile/dependency-scope.ts、modules/project-profile/export-impact.ts）、
 * 画像页面路由（modules/project-profile/http/project-profile.ts）、规则注入与上游须知
 * （modules/project-profile/inject.ts、modules/project-profile/prompt-context.ts 的 upstreamNoticeFor）、审查视图生成（modules/review-view/run.ts、
 * modules/review-view/run-evidence.ts），加 getMergeRequest。审查视图生成在任务处理器里运行，1.3 若改走处理器上下文，
 * 届时从这里收窄。
 */
export type ModuleGitLabClient = Pick<
  GitLabClient,
  | "getMergeRequest"
  | "getProject"
  | "getMergeRequestNote"
  | "createMergeRequestNote"
  | "listAllMergeRequestDiscussions"
  | "listMergeRequestContextPages"
  | "listMergeRequestNoteRenderings"
  | "createMergeRequestDiscussion"
  | "createMergeRequestDiscussionNote"
  | "updateMergeRequestNote"
  | "deleteMergeRequestNote"
  | "resolveMergeRequestDiscussion"
  | "listMergeRequestDraftNotes"
  | "getMergeRequestDraftNote"
  | "createMergeRequestDraftNote"
  | "updateMergeRequestDraftNote"
  | "deleteMergeRequestDraftNote"
  | "bulkPublishMergeRequestDraftNotes"
  | "listMergeRequestNoteAwardEmoji"
  | "createMergeRequestNoteAwardEmoji"
  | "deleteMergeRequestNoteAwardEmoji"
  | "uploadProjectFile"
  | "downloadProjectUpload"
  | "downloadProjectFileRaw"
  | "renderMarkdown"
  | "listEndedMergeRequests"
  | "listMergeRequestCommits"
  | "getCommitDiff"
  | "getFileBlame"
  | "compareRefs"
  | "getProjectFileRaw"
  | "searchReviewCode"
  | "downloadMergeRequestRawDiff"
  | "listRepositoryTree"
  | "listRepositoryDirectory"
  | "getBranchHeadSha"
  | "listRecentCommits"
  | "listMergeRequestDiffs"
  | "listMergeRequestDiffVersions"
  | "getMergeRequestDiffVersion"
  | "listMergeRequestClosesIssues"
  | "getIssue"
  | "listIssueNotes"
  | "getCommit"
  | "getPipeline"
  | "getPipelineTestReport"
  | "listMergeRequestPipelines"
  | "listPipelinesForSha"
  | "listPipelineJobsWithArtifacts"
  | "searchGroupProjects"
  | "listRecentMergeRequests"
  | "listMemberProjects"
  | "getCurrentUser"
>;

/** GitLab 项目成员级别（10 Guest … 50 Owner）；"unavailable" 表示 GitLab 没能回答，路由据此选 503 而非 403。 */
export type ProjectAccessLevel = number | "unavailable";

export interface GitLabAccessPort {
  /**
   * 机器人身份：收集、依赖扫描、读 MR。给 `requestsPerSecond` 时是限速的客户端（每个 HTTP 请求前等限速器，翻页也算），
   * 同一速率在进程内只有一个、所有调用方共用一个限速器（依赖扫描与接口变化检测，project-profile-design §2.5.2，P2-4）。
   */
  asBot(options?: { requestsPerSecond?: number }): ModuleGitLabClient;
  /** 用户身份：必须以用户名义的写操作（审查视图里的评论）。 */
  asUser(user: AuthenticatedGitLabUser): ModuleGitLabClient;
  projectAccess(user: AuthenticatedGitLabUser, projectId: number): Promise<ProjectAccessLevel>;
  mergeRequestLifecycle(projectId: number, iid: number): Promise<MergeRequestLifecycle | undefined>;
}

/**
 * 平台选出的 embedding 凭证；只给标识与说明，不给凭证材料。
 * 本端口在 1.2 只收「选哪条凭证」这一步。发起 embedding 调用（网关路径用 loadCustomProvider 解密 apiKey，
 * Copilot 路径用 copilot.createEmbeddings）自 1.6 C5 起由内核 model-embeddings.ts 完成；自 C5b 起经本端口的 embed /
 * listEmbeddingModels 调用，Copilot 连接与加密密钥只在平台（createModulePorts → modelCredentialPort），画像模块拿不到。
 * 选择这一步的签名不变。
 */
export type ResolvedModelCredential =
  | { kind: "copilot"; credentialId: string; label: string }
  | { kind: "gateway"; credentialId: string; label: string; method: string };

export interface ModelCredentialPort {
  /**
   * 项目的 embedding 凭证：preferredId（设置里选定的）→ 本项目最近评审用的 → 项目 / group / 系统绑定里第一个可用的。
   * 没有可用凭证时返回 reason，文案供 Maintainer 处理。
   */
  resolveEmbeddingCredential(
    projectId: number,
    preferredId?: string,
  ): Promise<{ credential: ResolvedModelCredential } | { credential?: undefined; reason: string }>;
  /**
   * 用平台选出的凭证做 embedding（consolidation-plan-2026-11「1.6 的 MR 拆分」C5b）：按 64 条一批、按顺序，
   * options.timeoutMs 管单次请求（默认 15 秒）。任何失败都抛出（凭证不可用时是 EmbeddingUnavailableError，文案原样），
   * 放行与否由调用方决定。凭证材料（Copilot 连接、解密网关密钥的加密密钥）只在平台，模块拿不到。
   */
  embed(
    credential: ResolvedModelCredential,
    model: string,
    texts: readonly string[],
    options?: { timeoutMs?: number },
  ): Promise<{ vectors: number[][]; promptTokens: number }>;
  /** 凭证提供的 embedding 模型：Copilot 取目录里 type 为 embeddings 的；网关取 /models 里像 embedding 的，一个都没有时取全部。 */
  listEmbeddingModels(credential: ResolvedModelCredential): Promise<Array<{ id: string; name?: string }>>;
}
