import {
  type AuthSourceEntry,
  type AuthSourcesOverview,
  type RunnerStatus,
  type RunnerStatusResponse,
} from "../api.ts";

/**
 * Static blurb per runner. Everything factual — state, version, image, whether
 * it is the deployment default — comes from `GET /api/runners`; only this
 * one-line role description is authored here, since the API has no field for
 * it and it carries no data claim.
 */
const RUNNER_BLURBS: Record<string, string> = {
  codex: "默认非交互 Runner",
  claude: "Claude Code Runner",
  opencode: "opencode CLI Runner",
};

/**
 * Deployment variables are injected by the environment and never returned by
 * the API, so only their NAMES are known to the browser. The design renders a
 * name → value list; without a config endpoint the value column stays "由部署
 * 环境注入", which is honest about the gap instead of fabricating a value.
 */
export const deploymentVariables = [
  { name: "GITLAB_FE_PR_TOKEN", note: "GitLab 机器人令牌" },
  { name: "GITLAB_FE_PR_TOKEN_NAME", note: "GitLab 机器人名称" },
  { name: "DEV_REGISTRY_SERVER_ADDRESS", note: "镜像仓库地址" },
  { name: "REGISTRY_USER_NAME", note: "镜像仓库用户" },
  { name: "REGISTRY_PASSWORD", note: "镜像仓库密码" },
];

/**
 * Runner cards backed by `GET /api/runners`, read once by `SettingsLayout`.
 *
 * The read lives there rather than here because the 运行偏好 block needs the
 * same response (`defaultAgentSelection.writable`): two fetches would let one
 * copy decide what the badge says and another decide whether the control is
 * writable, from responses that need not agree.
 */
export function RunnerSection({
  authSources,
  error,
  overview,
}: {
  authSources: AuthSourcesOverview | null;
  error: string | null;
  overview: RunnerStatusResponse | null;
}) {
  if (error) {
    return <p className="runner-load-note">Runner 状态加载失败：{error}</p>;
  }
  if (!overview) {
    return <p className="runner-load-note">正在加载 Runner 状态…</p>;
  }
  if (overview.runners.length === 0) {
    return <p className="runner-load-note">部署未上报任何 Runner。</p>;
  }

  return (
    <div className="runner-grid">
      {overview.runners.map((runner) => (
        <RunnerCard
          key={runner.id}
          defaultSource={overview.defaultAgentSelection?.source}
          entry={authSources?.agents.find((agent) => agent.agent === runner.id)}
          runner={runner}
        />
      ))}
    </div>
  );
}

function RunnerCard({
  defaultSource,
  entry,
  runner,
}: {
  /** Where the current default came from; decides how the default card is labelled. */
  defaultSource: "deployment" | "console" | undefined;
  entry?: AuthSourceEntry;
  runner: RunnerStatus;
}) {
  const active = runner.state === "active";
  const blurb = RUNNER_BLURBS[runner.id] ?? "执行 Runner";
  const detail = [
    runner.isDefault ? (defaultSource === "console" ? "当前默认（控制台覆盖）" : "部署默认") : null,
    runner.activeTaskCount > 0 ? `${runner.activeTaskCount} 个任务进行中` : "当前无进行中任务",
  ].filter(Boolean).join(" · ");

  return (
    <article className={active ? "runner-card on" : "runner-card"}>
      <div className="runner-top">
        <span aria-hidden="true" className="runner-dot" />
        <h3>{runner.displayName}</h3>
        <span className="runner-state">{active ? "运行中" : "待启用"}</span>
      </div>
      <p className="runner-sub">{blurb} · {detail}</p>
      {/*
        `version` is null when the deployment injected no *_CLI_VERSION, and
        the server never guesses one off the image tag. Render an em dash —
        printing "null", or scraping a number out of the tag, would be a
        fabricated version.
      */}
      <div className="runner-kv">
        <span className="runner-k">版本</span>
        <span
          className={runner.version === null ? "runner-v runner-v-empty" : "runner-v"}
          title={runner.version === null ? "部署未注入 CLI 版本" : undefined}
        >
          {runner.version ?? "—"}
        </span>
      </div>
      <div className="runner-kv">
        <span className="runner-k">镜像</span>
        <span
          className={runner.image ? "runner-v" : "runner-v runner-v-empty"}
          title={runner.image || "部署未上报镜像"}
        >
          {runner.image || "—"}
        </span>
      </div>
      {/*
        The design's "凭证" row: the credential badge, off the auth-sources
        fetch SettingsLayout already makes. Without it a runner reads "运行中"
        next to no explanation of why its tasks BLOCKED_AUTH.
      */}
      <div className="runner-kv">
        <span className="runner-k">凭证</span>
        <span className="runner-v">
          {entry ? (
            <>
              <AuthStateBadge state={effectiveState(entry)} />
              {entry.source === "copilot" ? " · Copilot" : entry.source === "custom" ? " · 自定义 Provider" : ""}
            </>
          ) : (
            <span className="runner-v-empty">—</span>
          )}
        </span>
      </div>
    </article>
  );
}

/**
 * The three credential states a runner card can show (D2). `configured` means
 * a credential exists but has never been probed; `verified` means a real probe
 * succeeded.
 */
type AuthState = "unconfigured" | "configured" | "verified";

const AUTH_STATE_TEXT: Record<AuthState, string> = {
  unconfigured: "未配置",
  configured: "已配置",
  verified: "已验证可用",
};

const AUTH_STATE_CLASS: Record<AuthState, string> = {
  unconfigured: "unset",
  configured: "configured",
  verified: "verified",
};

/**
 * Effective status. Under Copilot the CONNECTION is the credential, so a
 * connected account reads verified and a disconnected one unconfigured,
 * regardless of what native credential happens to sit on disk.
 */
function effectiveState(entry: AuthSourceEntry): AuthState {
  if (!entry.configured) return "unconfigured";
  return entry.verified?.ok ? "verified" : "configured";
}

function AuthStateBadge({ state }: { state: AuthState }) {
  return (
    <span className={`auth-badge ${AUTH_STATE_CLASS[state]}`}>
      <span aria-hidden="true" className="auth-dot" />
      {AUTH_STATE_TEXT[state]}
    </span>
  );
}
