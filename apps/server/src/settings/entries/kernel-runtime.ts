import { AX_GUEST_UNAUTHENTICATED_ISOLATED, DEFAULT_RETENTION_CONFIG, DEFAULT_SKILL_STORE_ROOT, DEFAULT_WORKSPACE_BUSY_CONFIG } from "../../config.ts";
import { DEFAULT_CREDENTIALS_ROOT } from "../../credential-dirs.ts";
import { DEFAULT_SKILL_NPM_REGISTRY } from "../../skills/store.ts";
import { deploymentSetting as d, UNSET } from "../deployment.ts";
import type { SettingDefinition } from "../types.ts";

/**
 * Kernel deployment settings that kernel-deployment.ts does not hold: the
 * runner backend and AX, the per-agent CLI images, executables and config
 * directories, credentials and the provider proxy, skills, and the remaining
 * task and workspace switches. Defaults come from the constants config.ts parses with.
 */
const value = (v: string | number | boolean | string[]) => ({ value: v });
const busy = DEFAULT_WORKSPACE_BUSY_CONFIG;

/** Agents with their own runner image, CLI version, executable and config directory. */
const CLI_AGENTS = [
  { agent: "codex", configEnv: "CODEX_HOME", configDefault: "/run/secrets/codex-home" },
  { agent: "claude", configEnv: "CLAUDE_CONFIG_DIR", configDefault: "/run/secrets/claude" },
  { agent: "opencode", configEnv: "OPENCODE_CONFIG_DIR", configDefault: "/run/secrets/opencode" },
] as const;

function agentCliSettings(): SettingDefinition[] {
  return CLI_AGENTS.flatMap(({ agent, configEnv, configDefault }) => {
    const prefix = agent.toUpperCase();
    const hostEnv = agent === "codex" ? "CODEX_HOME_HOST" : `${prefix}_CONFIG_HOST`;
    return [
      d({ key: `runner.agentImage.${agent}`, owner: "kernel.runner", env: `${prefix}_RUNNER_IMAGE`, default: { fromSetting: "runner.image" }, effect: `${agent} 任务用的 runner 镜像；未设置时用通用 runner 镜像。AX 后端不读。` }),
      d({ key: `runner.agentCliVersion.${agent}`, owner: "kernel.runner", env: `${prefix}_CLI_VERSION`, default: UNSET, effect: `${agent} CLI 的版本号，只用于记录与展示。` }),
      d({ key: `runner.agentExecutable.${agent}`, owner: "kernel.runner", env: `${prefix}_EXECUTABLE`, default: UNSET, effect: `容器内 ${agent} 可执行文件路径；未设置时用镜像自带的。` }),
      d({ key: `runner.agentExecutableHost.${agent}`, owner: "kernel.runner", env: `${prefix}_EXECUTABLE_HOST`, default: UNSET, effect: `挂进 runner 的宿主机 ${agent} 可执行文件；须与容器内路径成对设置，否则不挂载。`, k8s: "podSpec" }),
      d({ key: `credential.agentConfigDir.${agent}`, owner: "kernel.credential", env: configEnv, default: value(configDefault), effect: `runner 容器里 ${agent} 的配置与登录态目录。`, k8s: "podSpec" }),
      d({ key: `credential.agentConfigHost.${agent}`, owner: "kernel.credential", env: hostEnv, default: UNSET, effect: `挂到 ${agent} 配置目录的宿主机路径；未设置时不挂载部署级登录态。`, k8s: "podSpec" }),
    ];
  });
}

/** RUNNER_BACKEND=ax only: config.ts refuses to start when a required one is missing. */
function axSettings(): SettingDefinition[] {
  const ax = (key: string, env: string, effect: string, extra: { default?: { value: string | number | boolean | null }; k8s?: "podSpec" } = {}) =>
    d({ key: `runner.ax.${key}`, owner: "kernel.runner", env, default: extra.default ?? UNSET, effect: `RUNNER_BACKEND=ax 时：${effect}`, ...(extra.k8s ? { k8s: extra.k8s } : {}) });
  const tls = (key: string, prefix: string, channel: string) => [
    ax(`${key}CaFile`, `${prefix}CA_FILE`, `${channel}的 CA 证书文件（绝对路径）。`, { k8s: "podSpec" }),
    ax(`${key}ClientCertFile`, `${prefix}CLIENT_CERT_FILE`, `${channel}的客户端证书文件，须与私钥成对设置。`, { k8s: "podSpec" }),
    ax(`${key}ClientKeyFile`, `${prefix}CLIENT_KEY_FILE`, `${channel}的客户端私钥文件，须与证书成对设置。`, { k8s: "podSpec" }),
    ax(`${key}Authority`, `${prefix}AUTHORITY`, `${channel}校验证书用的主机名。`),
  ];
  return [
    d({ key: "runner.backend", owner: "kernel.runner", env: "RUNNER_BACKEND", default: value("docker"), effect: "运行 agent 的后端：docker（本机 Docker）、ax；其他值拒绝启动。" }),
    // consolidation-plan-2026-11 2.9 R1; frozen-period exception approved in its §8 item 21 (operator-only, not shown in the console).
    d({ key: "runner.axProjects", owner: "kernel.runner", env: "RUNNER_AX_PROJECTS", default: UNSET, effect: "灰度：主后端仍是 docker 时，这些项目（项目 ID 或路径，逗号分隔或 JSON 数组）的 agent 任务改走 AX（AX 不支持的任务类型入队时拒绝并说明，不会改走 Docker）；设置后须同时配齐 AX 的必填变量，否则拒绝启动（只校验齐全与格式，不验证连通性）；不能与 RUNNER_BACKEND=ax 同时设置。未设置时不加载 AX。" }),
    ax("address", "AX_ADDRESS", "控制面地址，必填。"),
    ax("guestAddress", "AX_GUEST_ADDRESS", "Guest 通道（router）地址，必填。"),
    ax("atespace", "AX_ATESPACE", "任务所在的 atespace（DNS label），必填。"),
    ax("runnerImage", "AX_RUNNER_IMAGE", "任务沙箱用的镜像，必填；设置后取代 RUNNER_IMAGE。"),
    ax("sessionLegacyImage", "AX_SESSION_LEGACY_IMAGE", "旧会话沿用的镜像，必须带完整 sha256 digest。"),
    ax("timeoutMs", "AX_TIMEOUT_MS", "单个沙箱任务的时限（毫秒）。", { default: { value: 1_800_000 } }),
    ax("insecure", "AX_INSECURE", "控制面走明文，不能与控制面 TLS 身份同时设置；Guest 通道只在 isolated-network 模式下随之走明文，配了 Guest 客户端证书时始终走 TLS。", { default: { value: false } }),
    ...tls("control", "AX_", "控制面"),
    ...tls("guest", "AX_GUEST_", "Guest 通道"),
    ax("guestUnauthenticated", "AX_GUEST_UNAUTHENTICATED", `只接受 ${AX_GUEST_UNAUTHENTICATED_ISOLATED}：Guest 通道不做客户端认证，安全依赖 router 只对本服务可达；与 Guest 客户端证书二选一，都没有时拒绝启动。`),
    ax("httpProxy", "AX_HTTP_PROXY", "沙箱出网用的 HTTP(S) 代理 origin，不得带凭证；与 SOCKS 代理文件二选一。"),
    ax("socksProxyFile", "AX_SOCKS_PROXY_FILE", "存放 SOCKS 代理地址的服务端私有文件（绝对路径）。", { k8s: "podSpec" }),
    ax("cpuRequest", "AX_CPU_REQUEST", "沙箱的 CPU request。"),
    ax("cpuLimit", "AX_CPU_LIMIT", "沙箱的 CPU limit。"),
    ax("memoryRequest", "AX_MEMORY_REQUEST", "沙箱的内存 request。"),
    ax("memoryLimit", "AX_MEMORY_LIMIT", "沙箱的内存 limit。"),
    ax("taskWorkerOptIn", "AX_TASK_WORKER_OPT_IN", "任务沙箱调度到带此 label 值的节点（Kubernetes label 值）。"),
    ax("sessionWorkerOptIn", "AX_SESSION_WORKER_OPT_IN", "会话沙箱调度到带此 label 值的节点（Kubernetes label 值）。"),
    d({ key: "task.controlEnabled", owner: "kernel.task", env: "TASK_CONTROL_ENABLED", default: value(false), effect: "开启受控的原生 Codex 任务。支持 AX 主后端，或 Docker 主后端配置明确的 RUNNER_AX_PROJECTS 项目；灰度只对名单内已固定走 AX 的任务生效。" }),
    d({ key: "task.controlCodexModel", owner: "kernel.task", env: "TASK_CONTROL_CODEX_MODEL", default: UNSET, effect: "受控原生 Codex 任务用的模型；开启受控任务时必填。" }),
    ax("substrateAddress", "AX_SUBSTRATE_ADDRESS", "受控任务做沙箱校验用的 substrate 地址（host:port）；开启受控任务时必填。"),
    ax("substrateAuthority", "AX_SUBSTRATE_AUTHORITY", "校验 substrate 证书用的主机名。"),
    ax("substrateCaFile", "AX_SUBSTRATE_CA_FILE", "substrate 的 CA 证书文件（绝对路径）。", { k8s: "podSpec" }),
    ax("substrateTokenFile", "AX_SUBSTRATE_TOKEN_FILE", "访问 substrate 的令牌文件（绝对路径）。", { k8s: "podSpec" }),
    ax("substrateInsecure", "AX_SUBSTRATE_INSECURE", "与 substrate 之间走明文。", { default: { value: false } }),
    ax("backendStopEnabled", "AX_BACKEND_STOP_ENABLED", "受控任务结束时停止后端沙箱。", { default: { value: false } }),
    d({ key: "runner.ax.workerOperatorConfigFile", owner: "kernel.runner", env: "AX_WORKER_OPERATOR_CONFIG_FILE", default: UNSET,
      effect: "AX 工位只读管理来源的私有配置文件。适用于 AX 主后端或已启用 AX 灰度的部署。", k8s: "podSpec" }),
  ];
}

export const kernelRuntimeSettings: SettingDefinition[] = [
  ...axSettings(),
  ...agentCliSettings(),
  d({ key: "runner.substrate.actorCleanupConfigFile", owner: "kernel.runner", env: "SUBSTRATE_ACTOR_CLEANUP_CONFIG_FILE", default: UNSET,
    effect: "启用直连 Substrate 的终态 Actor 回收。文件包含作用域和 TLS 连接配置。", k8s: "podSpec" }),
  d({ key: "runner.substrate.actorJwtIssuer", owner: "kernel.runner", env: "SUBSTRATE_ACTOR_JWT_ISSUER", default: UNSET,
    effect: "启用 Substrate 评审输入和结果入口，验证已配置 HTTPS 签发方的 Actor JWT。" }),

  // Task, workspace and git
  d({ key: "storage.taskStore", owner: "kernel.storage", env: "TASK_STORE", default: UNSET, effect: "已废弃：服务总是用数据库。只接受未设置或 prisma，其他值（如 memory）拒绝启动。", cleanup: "delete" }),
  d({ key: "task.secretPatternRedactionEnabled", owner: "kernel.task", env: "SECRET_PATTERN_REDACTION_ENABLED", default: value(true), effect: "按常见密钥格式脱敏任务日志与输出。" }),
  d({ key: "workspace.defaultBranch", owner: "kernel.workspace", env: "DEFAULT_BRANCH", default: value("main"), effect: "取不到项目默认分支时使用的分支名。" }),
  d({ key: "workspace.gitCoAuthorPolicy", owner: "kernel.workspace", env: "CI_AGENT_GIT_COAUTHOR_POLICY", default: value("required"), effect: "agent 提交的 Co-authored-by：required 给每个提交追加一条机器人署名，forbid 不加且推送前拒绝任何共同作者信息；其他值拒绝启动。" }),
  d({ key: "workspace.busyRetryInitialSeconds", owner: "kernel.workspace", env: "WORKSPACE_BUSY_RETRY_INITIAL_SECONDS", default: value(busy.retryInitialMs / 1_000), effect: "工作区被占用时首次重试的等待秒数。" }),
  d({ key: "workspace.busyRetryMaxSeconds", owner: "kernel.workspace", env: "WORKSPACE_BUSY_RETRY_MAX_SECONDS", default: value(busy.retryMaxMs / 1_000), effect: "工作区占用重试的退避上限（秒），不小于首次等待。" }),
  d({ key: "workspace.busyMaxWaitMinutes", owner: "kernel.workspace", env: "WORKSPACE_BUSY_MAX_WAIT_MINUTES", default: value(busy.maxWaitMs / 60_000), effect: "等待工作区空闲的总时长（分钟），超过则任务失败；0 表示一直等待。" }),
  d({ key: "retention.workspaceDeletesPerSweep", owner: "kernel.workspace", env: "STORE_RETENTION_WORKSPACE_DELETES_PER_SWEEP", default: value(DEFAULT_RETENTION_CONFIG.workspaceDeletesPerSweep), effect: "每轮保留清理最多删除的工作区数。" }),
  d({ key: "retention.workspaceDeletePauseMs", owner: "kernel.workspace", env: "STORE_RETENTION_WORKSPACE_DELETE_PAUSE_MS", default: value(DEFAULT_RETENTION_CONFIG.workspaceDeletePauseMs), effect: "两次删除工作区之间的停顿（毫秒），减轻磁盘压力。" }),
  d({ key: "runner.pnpmStoreDir", owner: "kernel.runner", env: "PNPM_STORE_DIR", default: value("/pnpm-store"), effect: "runner 容器里 pnpm store 的路径。", k8s: "podSpec" }),
  d({ key: "runner.pnpmStoreHost", owner: "kernel.runner", env: "PNPM_STORE_HOST", default: UNSET, effect: "挂到 pnpm store 的宿主机目录；未设置时不共享 store。", k8s: "podSpec" }),

  // Credentials and the provider proxy
  d({ key: "credential.root", owner: "kernel.credential", env: "CREDENTIALS_ROOT", default: value(DEFAULT_CREDENTIALS_ROOT), effect: "服务端存放凭证作用域目录的路径。", k8s: "podSpec" }),
  d({ key: "credential.rootHost", owner: "kernel.credential", env: "CREDENTIALS_ROOT_HOST", default: UNSET, effect: "与 CREDENTIALS_ROOT 同一目录的宿主机路径，用于把凭证挂进 runner；未设置时凭证作用域不可用。", k8s: "podSpec" }),
  d({ key: "credential.managerUsers", owner: "kernel.credential", env: "AGENT_AUTH_MANAGER_USERS", default: value([]), effect: "可以绑定系统级 Agent 凭证、登记全局技能包与改系统技能绑定的 GitLab 用户名（JSON 数组或逗号分隔）。" }),
  d({ key: "credential.providerAuthDir", owner: "kernel.credential", env: "PROVIDER_AUTH_DIR", default: { fromSetting: "workspace.root", suffix: "/.provider-auth" }, effect: "模型供应方代理的登录态与令牌目录。", k8s: "podSpec" }),
  d({ key: "credential.providerProxyBaseUrl", owner: "kernel.credential", env: "PROVIDER_PROXY_BASE_URL", default: { fromSetting: "server.publicBaseUrl" }, effect: "runner 访问供应方代理与 git 凭据接口用的地址；按项目灰度时路由到 AX 的任务不读它，改用 PUBLIC_BASE_URL。" }),
  d({ key: "credential.providerProxyLegacyToken", owner: "kernel.credential", env: "PROVIDER_PROXY_LEGACY_TOKEN", default: value(true), effect: "过渡期：/proxy/copilot 仍接受部署级静态 proxy-token；off 提前关闭。", cleanup: "delete" }),
  // consolidation-plan-2026-11 2.8 N1 (freeze exception, plan §8 item 21 ②): the server's model-upstream egress proxy.
  d({ key: "gateway.serverEgressProxy", owner: "kernel.gateway", env: "SERVER_EGRESS_PROXY", default: UNSET, effect: "服务端访问模型上游（GitHub / Copilot 登录、令牌交换、目录、推理、embedding）经过的 SOCKS5 代理，只写 socks5://主机:端口；未设置时直连。自定义网关、GitLab、数据库与 AX 不走它。" }),
  d({ key: "gateway.serverEgressProxyAuthFile", owner: "kernel.gateway", env: "SERVER_EGRESS_PROXY_AUTH_FILE", default: UNSET, effect: "上面那个代理的认证凭据所在的服务端私有文件（绝对路径，一行 username:password）；须与 SERVER_EGRESS_PROXY 同设，缺失或格式不对时启动失败。", k8s: "podSpec" }),

  // Skills
  d({ key: "skills.registryEnabled", owner: "kernel.skills", env: "SKILL_REGISTRY_ENABLED", default: value(true), effect: "技能包登记总开关；0 关闭。" }),
  d({ key: "skills.storeRoot", owner: "kernel.skills", env: "SKILL_STORE_ROOT", default: value(DEFAULT_SKILL_STORE_ROOT), effect: "技能包存储目录。", k8s: "podSpec" }),
  d({ key: "skills.dirSourcesEnabled", owner: "kernel.skills", env: "SKILL_DIR_SOURCES_ENABLED", default: value(false), effect: "允许管理员从服务端目录登记技能包。" }),
  d({ key: "skills.sourceAllowedHosts", owner: "kernel.skills", env: "SKILL_SOURCE_ALLOWED_HOSTS", default: value([]), effect: "除 GitLab 实例与内置公共主机外，额外允许作为技能包 git 来源的主机（JSON 数组或逗号分隔）。" }),
  d({ key: "skills.npmRegistry", owner: "kernel.skills", env: "SKILL_NPM_REGISTRY", default: value(DEFAULT_SKILL_NPM_REGISTRY), effect: "拉取 npm 来源技能包用的 registry。" }),
];
