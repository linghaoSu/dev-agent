import { browserPreviewUrlForTask } from "./browser-artifacts.ts";
import type { AgentName, Task } from "@ci-agent/shared";
import type { DockerVolumeMount } from "@ci-agent/runner";
import { ARTIFACT_BLOBS_CONTAINER_ROOT } from "./artifacts/types.ts";
import type { AppConfig } from "./config.ts";
import type { CredentialInjection } from "./credential-injection.ts";
import { PROXY_TOKEN_CONTAINER_PATH } from "./proxy-token-file.ts";
import { RUNNER_SKILL_ROOT } from "./skills/resolver.ts";
import { protectedGitHooksEnv } from "./workspace.ts";

const DEFAULT_CODEX_HOME = "/run/secrets/codex-home";
const DEFAULT_CLAUDE_CONFIG_DIR = "/run/secrets/claude";
const DEFAULT_OPENCODE_CONFIG_DIR = "/run/secrets/opencode";
const DEFAULT_CURSOR_CONFIG_DIR = "/run/secrets/cursor";
const DEFAULT_PNPM_STORE_DIR = "/pnpm-store";

export function runnerEnvForTask(
  task: Task,
  config: AppConfig,
  injection?: CredentialInjection,
  // 2.9 R4a: whether this task runs on AX (main backend, or a rollout task routed to AX); only then the AX proxy applies.
  onAx = config.runnerBackend === "ax",
): Record<string, string> {
  // project-profile §2.5.8: the notice draft reads one prepared input file. Its agent gets no GitLab
  // token, git identity or integration params: an MR description it reads cannot steer it into
  // acting as the bot.
  if (task.trigger === "PROFILE_CHANGE_NOTICE") return { ...protectedGitHooksEnv(), ...credentialDirEnv(config, injection) };
  if (onAx && task.trigger === "SESSION_ASK") {
    // AX ask consumes prepared MR inputs. The prompt process has no GitLab
    // credential or generic integration values, even on a mixed deployment.
    return { ...axProxyEnv(config, true), ...protectedGitHooksEnv(), ...credentialDirEnv(config, injection) };
  }
  if (onAx && task.trigger === "CI_REBASE") {
    return { ...axProxyEnv(config, true), ...gitIdentityEnv(config), ...protectedGitHooksEnv(), ...credentialDirEnv(config, injection) };
  }
  return {
    ...(task.issue && !task.mergeRequest
      ? runnerEnvForIssue(config, injection, onAx)
      : runnerEnvForMergeRequest(config, injection, onAx)),
    ...browserTaskEnv(task, config),
  };
}

/**
 * Env for tasks that prepared a design-source manifest. Only the manifest path
 * is injected: the blob store is mounted read-only, so an agent opens the
 * pinned file directly and needs no service URL or bearer token.
 */
export function artifactCapabilitiesEnv(
  capabilitiesFilePath: string | undefined,
): Record<string, string> {
  return capabilitiesFilePath ? { AGENT_CAPABILITIES_FILE: capabilitiesFilePath } : {};
}

export function runnerEnvForMergeRequest(
  config: AppConfig,
  injection?: CredentialInjection,
  onAx = config.runnerBackend === "ax",
): Record<string, string> {
  return {
    // First, so every runner-owned key after it wins on a clash. Config
    // parsing already rejects reserved keys; this is defence in depth.
    ...(config.integrationParams ?? {}),
    ...gitlabCliEnv(config),
    ...axProxyEnv(config, onAx),
    ...gitIdentityEnv(config),
    ...protectedGitHooksEnv(),
    ...credentialDirEnv(config, injection),
    ...pnpmStoreEnv(config),
    ...codegraphEnv(config),
    ...browserEnv(config),
  };
}

export function runnerEnvForIssue(
  config: AppConfig,
  injection?: CredentialInjection,
  onAx = config.runnerBackend === "ax",
): Record<string, string> {
  return {
    // First, so every runner-owned key after it wins on a clash. Config
    // parsing already rejects reserved keys; this is defence in depth.
    ...(config.integrationParams ?? {}),
    ...gitlabCliEnv(config),
    ...axProxyEnv(config, onAx),
    ...gitIdentityEnv(config),
    ...protectedGitHooksEnv(),
    ...credentialDirEnv(config, injection),
    ...pnpmStoreEnv(config),
    ...codegraphEnv(config),
    ...browserEnv(config),
  };
}

export function runnerEnvForSession(
  config: AppConfig,
  user: { accessToken: string; username: string; name?: string; email?: string },
  injection?: CredentialInjection,
  // 2.9 R5: whether this Session runs on AX (main backend, or a rollout task's console Session); only then the AX proxy applies.
  onAx = config.runnerBackend === "ax",
): Record<string, string> {
  const host = gitlabHostname(config.gitlabUrl);
  const name = user.name || user.username;
  const email = user.email || `${user.username}@users.noreply.gitlab`;
  return {
    GITLAB_TOKEN: user.accessToken,
    GITLAB_URL: config.gitlabUrl,
    GITLAB_HOST: host,
    GL_HOST: host,
    GLAB_NO_PROMPT: "true",
    ...axProxyEnv(config, onAx),
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
    ...protectedGitHooksEnv(),
    ...credentialDirEnv(config, injection),
    ...pnpmStoreEnv(config),
    ...codegraphEnv(config),
  };
}

/** Private AX launch input; never inherit arbitrary server proxy variables. */
export function axProxyEnv(config: AppConfig, onAx: boolean): Record<string, string> {
  if (!onAx || (!config.ax?.httpProxy && !config.ax?.socksProxyFile)) return {};
  const proxy = config.ax?.httpProxy;
  // Repository credentials, public plan downloads and internal services keep their existing route.
  const bypass = `localhost,127.0.0.1,.svc,.cluster.local,${gitlabHostname(config.gitlabUrl)},${gitlabHostname(config.publicBaseUrl)}`;
  return { ...(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy,
    http_proxy: proxy, https_proxy: proxy, all_proxy: proxy } : {}), NO_PROXY: bypass, no_proxy: bypass };
}

/**
 * 三个 *_CONFIG_DIR 变量的唯一产出点。注入缺省（仅未接线的调用点）时
 * 给全局的各变量；已解析时只给该 agent 一个变量，copilot 无凭证目录
 * 则一个都不给。env 值与挂载 destination 共用 credentialContainerDir，永不漂移。
 */
function credentialDirEnv(
  config: AppConfig,
  injection: CredentialInjection | undefined,
): Record<string, string> {
  if (!injection) {
    return {
      CODEX_HOME: codexHome(config),
      CLAUDE_CONFIG_DIR: claudeConfigDir(config),
      OPENCODE_CONFIG_DIR: opencodeConfigDir(config),
      CURSOR_CONFIG_DIR: cursorConfigDir(config),
    };
  }
  if (!injection.hostDir) {
    return {};
  }
  return { [credentialDirEnvKey(injection.agent)]: credentialContainerDir(injection.agent, config) };
}

export function credentialDirEnvKey(agent: AgentName): string {
  switch (agent) {
    case "codex":
      return "CODEX_HOME";
    case "claude":
      return "CLAUDE_CONFIG_DIR";
    case "opencode":
      return "OPENCODE_CONFIG_DIR";
    case "cursor":
      return "CURSOR_CONFIG_DIR";
  }
}

export function runnerExecutables(config: AppConfig): Partial<Record<AgentName, string>> {
  return {
    ...(config.codexExecutable ? { codex: config.codexExecutable } : {}),
    ...(config.claudeExecutable ? { claude: config.claudeExecutable } : {}),
    ...(config.opencodeExecutable ? { opencode: config.opencodeExecutable } : {}),
    ...(config.cursorExecutable ? { cursor: config.cursorExecutable } : {}),
  };
}

/**
 * Image a container for `agent` is launched from: the per-agent override
 * (`<AGENT>_RUNNER_IMAGE`) when the deployment set one, else the shared
 * `RUNNER_IMAGE`. A retained MR container is keyed on its image, so switching
 * an MR to an agent with a different image recreates the container.
 */
export function runnerImageForAgent(config: AppConfig, agent: AgentName): string {
  return config.runnerImages?.[agent] ?? config.runnerImage;
}

export interface RunnerVolumeMountOptions {
  /**
   * 必填。只有收窄分支（见 credentialMountsNarrowed）决定挂哪一条；必填是为了让后续切换开关
   * 时无需再逐个找调用点补参数。
   */
  agent: AgentName;
  /**
   * 已解析凭证的注入通道。**字段存在即代表调用点已接线**：此时收窄分支严格使用
   * `hostDir`，为 undefined 就产出零条凭证挂载，绝不回落全局目录（否则 copilot 或
   * 目录缺失会把全局凭证挂进容器）。字段整体缺省才回落 globalCredentialHostDir，
   * 只供尚未接线的调用点使用（控制台原生探针、无闸门的会话等）；凭证查询抛错
   * 不再走这里，而是按「凭证门禁 / 凭证注入查询异常」重试或失败。
   *
   * 只在收窄分支被读；未接线的 retained 路径下整条被忽略，调用方不要据此判断
   * 凭证是否生效。
   */
  credentialInjection?: { hostDir?: string };
  /**
   * retained MR 容器路径。仍未接线（`credentialInjection` 缺省）的调用点即使在
   * enforce 下也保持三目录全挂：reconciliation 只有 config.defaultAgent，与容器
   * 真实 agent 不符时收窄会让 persistentContainerMismatchReason 的「期望挂载必须
   * 存在」检查判定 mismatch → 重建 → 丢会话。worker 侧能拿到 task.agent 与本次
   * 解析结果，接线后按 credentialInjection 收窄。
   */
  retained?: boolean;
  /**
   * 技能存储的只读挂载开关，默认 true。凭证 verify 探针传 false：那个容器只跑
   * `codex login status`，不需要任何技能。
   */
  skillStore?: boolean;
  /**
   * 任务级代理令牌文件的宿主机路径。只被 `runnerVolumeMountsForTask`（ephemeral）
   * 消费；`runnerVolumeMountsForMergeRequestLifecycle` 与 `runnerVolumeMounts` 一律
   * 忽略——retained 容器的挂载集合必须跨任务恒定，挂一条 taskId 路径会让
   * `persistentContainerMismatchReason` 每个任务都判 mismatch → 重建 → 丢会话。
   */
  proxyTokenFile?: string;
}

/**
 * 「容器挂的是单个凭证目录，还是三目录全挂的全局 CODEX_HOME」的唯一判据。
 *
 * 读 Codex 会话历史的目录必须与这里同源（见 `codexHistoryDirForRun`）：读写分叉会让
 * native-resume 永远 not_found、promote 永远落空。P2-7 解除 retained 限制时只改这一处。
 */
export function credentialMountsNarrowed(
  options: { retained?: boolean; credentialInjection?: unknown },
): boolean {
  // retained 路径只有在调用点已接线（credentialInjection 字段存在）时才收窄，
  // 未接线的 retained 调用点仍走全挂。
  return options.retained !== true || options.credentialInjection !== undefined;
}

export function runnerVolumeMounts(
  config: AppConfig,
  options: RunnerVolumeMountOptions,
): DockerVolumeMount[] {
  // 未接线的 retained 路径保持三目录全挂 + codex 宿主别名，
  // 收窄条件见 credentialMountsNarrowed。
  const narrowed = credentialMountsNarrowed(options);
  // 字段缺省（仅未接线的调用点）回落该 agent 的全局目录。
  const credentialHostDir = options.credentialInjection
    ? options.credentialInjection.hostDir
    : globalCredentialHostDir(options.agent, config);
  return [
    ...(narrowed
      ? [
          ...credentialMounts(options.agent, credentialHostDir, config),
        ]
      : [
          ...codexHomeMounts(config),
          optionalMount(config.claudeConfigHost, claudeConfigDir(config), false),
          optionalMount(config.opencodeConfigHost, opencodeConfigDir(config), false),
          optionalMount(config.cursorConfigHost, cursorConfigDir(config), false),
        ]),
    ...runnerExecutableMounts(config),
    optionalMount(config.pnpmStoreHost, pnpmStoreDir(config), false),
    // The whole skill store, read-only and constant (prompt-skill-separation
    // stage 4). Published versions are immutable, so one mount serves every
    // binding and version, and a retained container's mount set never changes
    // when a binding does.
    ...(options.skillStore === false ? [] : [optionalMount(config.skillStoreRoot, RUNNER_SKILL_ROOT, true)]),
  ].filter((mount): mount is DockerVolumeMount => Boolean(mount));
}

/**
 * Ephemeral (non-retained) task mounts: task-private browser dir (RW) plus the
 * stable RO capabilities parent. Caps use a parent mount so file paths stay
 * under `/run/ci-agent/artifact-caps/<taskId>/` without baking taskId into the
 * mount destination (same layout as retained MR containers).
 */
type TaskMountScope = Pick<Task, "id"> & Partial<Pick<Task, "project" | "mergeRequest">>;

export function runnerVolumeMountsForTask(
  task: TaskMountScope,
  config: AppConfig,
  extra: DockerVolumeMount[] = [],
  options: RunnerVolumeMountOptions,
): DockerVolumeMount[] {
  const taskBrowserDir = browserTaskArtifactDir(task, config);
  return [
    ...runnerVolumeMounts(config, options),
    optionalMount(taskBrowserDir, taskBrowserDir, false),
    ...artifactVolumeMounts(config),
    ...(options.proxyTokenFile
      ? [{ source: options.proxyTokenFile, destination: PROXY_TOKEN_CONTAINER_PATH, readOnly: true }]
      : []),
    ...extra,
  ].filter((mount): mount is DockerVolumeMount => Boolean(mount));
}

/**
 * Retained MR container mounts — lifecycle-stable across sequential tasks on
 * the same MR. Browser parent is MR-scoped (not the full BROWSER_ARTIFACT_ROOT);
 * caps parent is the shared private-task-caps tree (RO). Task-id-specific paths
 * live *inside* those parents so ensurePersistentContainer can reuse the container.
 */
export function runnerVolumeMountsForMergeRequestLifecycle(
  task: TaskMountScope,
  config: AppConfig,
  extra: DockerVolumeMount[] = [],
  options: RunnerVolumeMountOptions,
): DockerVolumeMount[] {
  const mrBrowserRoot = mergeRequestBrowserArtifactRoot(task, config);
  return [
    // retained 容器与 reconciliation 两侧的期望集合必须一致，否则会互相把对方
    // 建的容器判为 mismatch，形成重建抖动。
    ...runnerVolumeMounts(config, { ...options, retained: true }),
    optionalMount(mrBrowserRoot, mrBrowserRoot, false),
    ...artifactVolumeMounts(config),
    ...extra,
  ].filter((mount): mount is DockerVolumeMount => Boolean(mount));
}

/** Host path for private task capabilities (under ARTIFACT_ROOT, not browser root). */
export function taskCapabilitiesHostDir(taskId: string, config: AppConfig): string | undefined {
  if (!config.artifactRoot) {
    return undefined;
  }
  return `${config.artifactRoot}/private-task-caps/${taskId}`;
}

export function taskCapabilitiesContainerDir(taskId: string): string {
  return `/run/ci-agent/artifact-caps/${taskId}`;
}

/**
 * Stable RO mount of the entire private-task-caps tree. Destination does not
 * include taskId so retained MR containers are not recreated per task.
 * Agents only receive their own path via AGENT_CAPABILITIES_FILE; the tree is RO.
 */
export function taskCapabilitiesVolumeMount(
  config: AppConfig,
): DockerVolumeMount | undefined {
  if (!config.artifactRoot) {
    return undefined;
  }
  return {
    source: `${config.artifactRoot}/private-task-caps`,
    destination: "/run/ci-agent/artifact-caps",
    // default docker format is :ro unless readOnly === false
  };
}

/**
 * Stable RO mount of the content-addressed blob store, so an agent opens a
 * pinned design file directly instead of downloading it. Blob names are
 * digests, so the destination stays constant across tasks and a retained MR
 * container never needs recreating when the pinned set changes; each task
 * still only learns the digests listed in its own capabilities file.
 */
export function artifactBlobsVolumeMount(
  config: Pick<AppConfig, "artifactRoot">,
): DockerVolumeMount | undefined {
  if (!config.artifactRoot) {
    return undefined;
  }
  return {
    source: `${config.artifactRoot}/blobs`,
    destination: ARTIFACT_BLOBS_CONTAINER_ROOT,
  };
}

/**
 * 凭证轴涉及的全部容器内 destination：三个 agent 的凭证目录，加上 codex 的宿主
 * 路径别名（`codexHomeMounts` 在 host 路径与容器路径不同名时会多挂一条）。
 *
 * 供「拿不到本次凭证解析结果」的调用点（reconciliation）整条排除凭证轴比对用：
 * 它只有 `DEFAULT_AGENT`，按它构造出的期望必然是三目录全挂，用来判 mismatch 会
 * 在 enforce 下把 worker 收窄建出的在途容器重建成全挂形态——凭证边界反而被这次
 * 重建绕开。
 */
export function credentialAxisDestinations(config: AppConfig): string[] {
  return [...new Set([
    codexHome(config),
    claudeConfigDir(config),
    opencodeConfigDir(config),
    cursorConfigDir(config),
    ...(config.codexHomeHost ? [config.codexHomeHost] : []),
  ])];
}

/**
 * Destinations this deployment manages dynamically. Registering the artifact
 * mounts keeps them exact-set: when ARTIFACT_ROOT is removed the expected list
 * no longer contains them, so a retained container that still carries them is
 * recreated instead of quietly keeping design-source access alive after the
 * feature was turned off.
 *
 * 凭证目录（credentialContainerDir）只在调用点已接线并解析出注入时进入期望集合：
 * 未接线调用点不传第二参，期望集合与接入本函数之前逐字相同，已有 retained 容器
 * 因此不会被 exact-set 判为 mismatch。
 */
export function managedMountDestinations(
  config: AppConfig,
  injection?: CredentialInjection,
): string[] {
  return [
    ...(config.skillStoreRoot ? [RUNNER_SKILL_ROOT] : []),
    "/run/ci-agent/artifact-caps",
    ARTIFACT_BLOBS_CONTAINER_ROOT,
    ...(injection ? [credentialContainerDir(injection.agent, config)] : []),
  ];
}

/** RO artifact mounts shared by ephemeral and retained runner containers. */
export function artifactVolumeMounts(config: AppConfig): DockerVolumeMount[] {
  return [taskCapabilitiesVolumeMount(config), artifactBlobsVolumeMount(config)]
    .filter((mount): mount is DockerVolumeMount => Boolean(mount));
}

/** MR-scoped browser root (stable for retained container lifecycle). */
export function mergeRequestBrowserArtifactRoot(
  task: Partial<Pick<Task, "project" | "mergeRequest">>,
  config: Pick<AppConfig, "browserArtifactRoot">,
): string | undefined {
  if (!config.browserArtifactRoot || !task.mergeRequest || !task.project) {
    return undefined;
  }
  return `${config.browserArtifactRoot}/mr/${task.project.id}/${task.mergeRequest.iid}`;
}

export function browserTaskArtifactDir(
  task: Pick<Task, "id"> & Partial<Pick<Task, "project" | "mergeRequest">>,
  config: Pick<AppConfig, "browserArtifactRoot">,
): string | undefined {
  if (!config.browserArtifactRoot) {
    return undefined;
  }
  const mrRoot = mergeRequestBrowserArtifactRoot(task, config);
  if (mrRoot) {
    return `${mrRoot}/${task.id}`;
  }
  return `${config.browserArtifactRoot}/${task.id}`;
}

/**
 * Read/cleanup candidates in preference order. MR tasks created before the
 * lifecycle-scoped mount rollout wrote to the legacy root-level task dir; only
 * fall back to it when the preferred nested directory does not exist.
 */
export function browserTaskArtifactDirCandidates(
  task: Pick<Task, "id"> & Partial<Pick<Task, "project" | "mergeRequest">>,
  config: Pick<AppConfig, "browserArtifactRoot">,
): string[] {
  const preferred = browserTaskArtifactDir(task, config);
  if (!preferred) {
    return [];
  }
  if (!task.mergeRequest || !task.project || !config.browserArtifactRoot) {
    return [preferred];
  }
  return [preferred, `${config.browserArtifactRoot}/${task.id}`];
}

/**
 * 容器内凭证目录。env 侧（`CODEX_HOME` / `CLAUDE_CONFIG_DIR` /
 * `OPENCODE_CONFIG_DIR`）与挂载 destination 共用这一处定义：runner-entrypoint.sh
 * 的 link_agent_config_dir 按 env 值建软链，两侧一旦漂移，软链会指向没挂上的空目录。
 */
export function credentialContainerDir(agent: AgentName, config: AppConfig): string {
  switch (agent) {
    case "codex":
      return config.codexHome ?? DEFAULT_CODEX_HOME;
    case "claude":
      return config.claudeConfigDir ?? DEFAULT_CLAUDE_CONFIG_DIR;
    case "opencode":
      return config.opencodeConfigDir ?? DEFAULT_OPENCODE_CONFIG_DIR;
    case "cursor":
      return config.cursorConfigDir ?? DEFAULT_CURSOR_CONFIG_DIR;
  }
}

/**
 * 全局配置里该 agent 的宿主凭证目录：只剩未接线调用点（控制台原生探针、无闸门的
 * 会话等）使用；injection 查询抛错不再回落这里。
 */
export function globalCredentialHostDir(agent: AgentName, config: AppConfig): string | undefined {
  switch (agent) {
    case "codex":
      return config.codexHomeHost;
    case "claude":
      return config.claudeConfigHost;
    case "opencode":
      return config.opencodeConfigHost;
    case "cursor":
      return config.cursorConfigHost;
  }
}

/**
 * 单个 agent 的凭证目录挂载，至多一条，且永不产生宿主路径别名。P2-4 会把
 * hostDir 换成按 credentialId 解析出的目录，因此这里只接受「一个宿主目录」，
 * 不感知它来自全局配置还是凭证行。一律 RW：CLI 需要回写刷新后的 token。
 */
export function credentialMounts(
  agent: AgentName,
  hostDir: string | undefined,
  config: AppConfig,
): DockerVolumeMount[] {
  const mount = optionalMount(hostDir, credentialContainerDir(agent, config), false);
  return mount ? [mount] : [];
}

/**
 * 四条 CLI 可执行文件挂载（RO）。任何起容器的路径都需要它们，包括只挂单个凭证
 * 目录的验证探针——没有可执行文件，探针连 `login status` 都跑不起来。
 */
export function runnerExecutableMounts(config: AppConfig): DockerVolumeMount[] {
  return [
    optionalMount(config.codexExecutableHost, config.codexExecutable),
    optionalMount(config.claudeExecutableHost, config.claudeExecutable),
    optionalMount(config.opencodeExecutableHost, config.opencodeExecutable),
    optionalMount(config.cursorExecutableHost, config.cursorExecutable),
  ].filter((mount): mount is DockerVolumeMount => Boolean(mount));
}

/**
 * Mounts for a credential interactive-login container (#82 P2-9): that one
 * credential directory (RW — the CLI writes the auth file it produces) plus
 * the CLI binaries. Nothing else: no workspace, no artifact store, no pnpm
 * store, no other agent's credentials. `hostDir === undefined` (no
 * CREDENTIALS_ROOT_HOST) yields no credential mount at all, and the caller
 * must refuse rather than start a container over an empty directory.
 */
export function interactiveLoginMounts(
  agent: AgentName,
  hostDir: string | undefined,
  config: AppConfig,
): DockerVolumeMount[] {
  return [...credentialMounts(agent, hostDir, config), ...runnerExecutableMounts(config)];
}

/**
 * Env for that container: the one `*_CONFIG_DIR` variable the agent's CLI needs
 * to find its own directory, plus the image's initialization hooks turned off.
 * Deliberately not any of the task env builders — a login flow has no use for
 * GitLab tokens, the pnpm store or the browser/proxy credentials, and handing
 * them to a container started on a personal credential widens that
 * credential's blast radius for nothing.
 *
 * The three `*_ENABLED=0` keys matter as much as the omissions: left on, the
 * entrypoint runs `rtk init -g` — which writes into the very directory this
 * credential is mounted at — and a global `codegraph install`, both before the
 * device code the user is waiting for ever appears.
 */
export function interactiveLoginEnv(agent: AgentName, config: AppConfig): Record<string, string> {
  return {
    [credentialDirEnvKey(agent)]: credentialContainerDir(agent, config),
    ...(agent === "cursor" ? { NO_OPEN_BROWSER: "1" } : {}),
    RTK_INIT_ENABLED: "0",
    CODEGRAPH_INSTALL_ENABLED: "0",
    CODEGRAPH_INIT_ENABLED: "0",
  };
}

function codexHomeMounts(config: AppConfig): DockerVolumeMount[] {
  const source = config.codexHomeHost;
  const destination = codexHome(config);
  const canonicalMount = optionalMount(source, destination, false);
  if (!canonicalMount) {
    return [];
  }
  if (!source?.startsWith("/") || source === destination) {
    return [canonicalMount];
  }
  return [
    canonicalMount,
    { source, destination: source, readOnly: false },
  ];
}

function optionalMount(
  source: string | undefined,
  destination: string | undefined,
  readOnly = true,
): DockerVolumeMount | undefined {
  if (!source || !destination) {
    return undefined;
  }
  return {
    source,
    destination,
    ...(readOnly === false ? { readOnly } : {}),
  };
}

function codexHome(config: AppConfig): string {
  return credentialContainerDir("codex", config);
}

function claudeConfigDir(config: AppConfig): string {
  return credentialContainerDir("claude", config);
}

function opencodeConfigDir(config: AppConfig): string {
  return credentialContainerDir("opencode", config);
}

function cursorConfigDir(config: AppConfig): string {
  return credentialContainerDir("cursor", config);
}

export function pnpmStoreDir(config: AppConfig): string {
  return config.pnpmStoreDir ?? DEFAULT_PNPM_STORE_DIR;
}

function pnpmStoreEnv(config: AppConfig): Record<string, string> {
  const storeDir = pnpmStoreDir(config);
  return config.pnpmStoreHost ? {
    PNPM_STORE_DIR: storeDir,
    NPM_CONFIG_STORE_DIR: storeDir,
  } : {};
}

function codegraphEnv(config: AppConfig): Record<string, string> {
  return {
    CODEGRAPH_TELEMETRY: "0",
    CODEGRAPH_INSTALL_ENABLED: enabledEnvValue(config.codegraphInstallEnabled),
    CODEGRAPH_INIT_ENABLED: enabledEnvValue(config.codegraphInitEnabled),
  };
}

function browserEnv(config: AppConfig): Record<string, string> {
  return {
    ...(config.seleniumRemoteUrl ? { SELENIUM_REMOTE_URL: config.seleniumRemoteUrl } : {}),
    ...(config.seleniumPreviewUrl ? { SELENIUM_PREVIEW_URL: config.seleniumPreviewUrl } : {}),
    ...(config.seleniumVideoDir ? { SELENIUM_VIDEO_DIR: config.seleniumVideoDir } : {}),
    ...(config.seleniumOpenWaitMs === undefined ? {} : {
      SELENIUM_OPEN_WAIT_MS: String(config.seleniumOpenWaitMs),
    }),
    ...(config.browserArtifactRoot ? { BROWSER_ARTIFACT_ROOT: config.browserArtifactRoot } : {}),
    ...(config.browserRecordingEnabled === undefined ? {} : {
      BROWSER_RECORDING_ENABLED: config.browserRecordingEnabled ? "1" : "0",
    }),
  };
}

function browserTaskEnv(
  task: Pick<Task, "id"> & Partial<Pick<Task, "project" | "mergeRequest">>,
  config: AppConfig,
): Record<string, string> {
  const dir = browserTaskArtifactDir(task, config);
  const preview = browserPreviewUrlForTask(config, task.id);
  return {
    ...(dir ? { BROWSER_TASK_ARTIFACT_DIR: dir } : {}),
    ...(preview ? { SELENIUM_PREVIEW_URL: preview } : {}),
  };
}

/**
 * If this task already has an immutable pin file, return env (+ optional mount)
 * so interactive session / resume injects the original Artifact capabilities.
 */
export function artifactSessionInjection(
  task: Pick<Task, "id">,
  config: AppConfig,
  options?: { includeMount?: boolean },
): {
  env: Record<string, string>;
  volumeMounts: DockerVolumeMount[];
  containerFile?: string;
  hostFile?: string;
} {
  const hostDir = taskCapabilitiesHostDir(task.id, config);
  if (!hostDir) {
    return { env: {}, volumeMounts: [] };
  }
  const hostFile = `${hostDir}/agent-capabilities.json`;
  const containerFile = `${taskCapabilitiesContainerDir(task.id)}/agent-capabilities.json`;
  // Caller should verify hostFile exists before relying on env; this helper only builds paths.
  const mounts = options?.includeMount === false ? [] : artifactVolumeMounts(config);
  return {
    hostFile,
    containerFile,
    env: artifactCapabilitiesEnv(containerFile),
    volumeMounts: mounts,
  };
}

function enabledEnvValue(value: boolean | undefined): string {
  return value === false ? "0" : "1";
}

function gitlabCliEnv(config: AppConfig): Record<string, string> {
  const host = gitlabHostname(config.gitlabUrl);
  return {
    GITLAB_FE_PR_TOKEN: config.gitlabToken,
    GITLAB_FE_PR_TOKEN_NAME: config.botUsername,
    GITLAB_TOKEN: config.gitlabToken,
    GITLAB_URL: config.gitlabUrl,
    GITLAB_HOST: host,
    GL_HOST: host,
    GLAB_NO_PROMPT: "true",
  };
}

function gitIdentityEnv(config: AppConfig): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: config.agentGitUserName,
    GIT_AUTHOR_EMAIL: config.agentGitUserEmail,
    GIT_COMMITTER_NAME: config.agentGitUserName,
    GIT_COMMITTER_EMAIL: config.agentGitUserEmail,
  };
}

function gitlabHostname(gitlabUrl: string): string {
  try {
    return new URL(gitlabUrl).hostname;
  } catch {
    return gitlabUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
  }
}
