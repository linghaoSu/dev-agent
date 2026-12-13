import { Fragment, useState } from "react";
import { copyText } from "../lib/clipboard.ts";
import {
  type AgentName,
  type AuthSourceEntry,
  type AuthSourcesOverview,
  type RunnerStatusResponse,
} from "../api.ts";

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
 * Runner status backed by `GET /api/runners`, read once by `SettingsLayout`.
 *
 * The read lives there rather than here because the 运行偏好 block needs the
 * same response (`defaultAgentSelection.writable`): two fetches would let one
 * copy decide what the badge says and another decide whether the control is
 * writable, from responses that need not agree.
 */
export function RunnerSection({
  authSources,
  onOpenRoute,
  error,
  overview,
}: {
  authSources: AuthSourcesOverview | null;
  onOpenRoute: ((agent: AgentName) => void) | undefined;
  error: string | null;
  overview: RunnerStatusResponse | null;
}) {
  const [selected, setSelected] = useState("");
  if (error) {
    return <p className="runner-load-note">Runner 状态加载失败：{error}</p>;
  }
  if (!overview) {
    return <p className="runner-load-note">正在加载 Runner 状态…</p>;
  }
  if (overview.runners.length === 0) {
    return <p className="runner-load-note">部署未上报任何 Runner。</p>;
  }

  const source = overview.defaultAgentSelection?.source;
  return (
    <div className="runtime-table">
      <table aria-label="Runner 状态">
        <colgroup>{[19, 12, 12, 29, 18, 10].map((width, i) => <col key={i} style={{ width: width + "%" }} />)}</colgroup>
        <thead><tr>
          <th scope="col">Agent</th><th scope="col">状态</th><th scope="col">CLI</th>
          <th scope="col">镜像</th><th scope="col">凭证状态</th><th scope="col">操作</th>
        </tr></thead>
        <tbody>{overview.runners.map(runner => {
          const entry = authSources?.agents.find(agent => agent.agent === runner.id);
          const image = runner.image;
          const file = image.slice(image.lastIndexOf("/") + 1);
          const open = runner.id === selected;
          return <Fragment key={runner.id}>
            <tr>
              <th scope="row">
                {runner.displayName} {runner.isDefault && <span className="runtime-badge">默认</span>}
                <small>{runner.isDefault && (source === "console" ? "控制台覆盖 · " : source === "deployment" ? "部署默认 · " : "来源未上报 · ")}
                  {runner.activeTaskCount ? runner.activeTaskCount + " 项任务" : "暂无任务"}</small>
              </th>
              <td><span className={runner.state === "active" ? "runtime-active" : undefined}>{runner.state === "active" ? "运行中" : "待启用"}</span></td>
              <td title={runner.version ?? "部署未注入 CLI 版本"}><code>{runner.version ?? "—"}</code></td>
              <td title={image || "部署未上报镜像"}><code className="runtime-compact">{file.length > 27 ? file.slice(0, 16) + "…" + file.slice(-10) : file || "—"}</code></td>
              <td>{entry ? <>
                <AuthStateBadge state={effectiveState(entry)} />
                <small>{entry.source === "copilot" ? "· Copilot" : entry.source === "custom" ? "· 自定义 Provider" : null}</small>
              </> : <span className="runner-v-empty">—</span>}</td>
              <td><button type="button" className="btn" aria-expanded={open} aria-controls={"runner-" + runner.id}
                aria-label={runner.displayName + (open ? " 收起" : " 详情")} onClick={() => setSelected(open ? "" : runner.id)}>
                {open ? "收起" : "详情"}
              </button></td>
            </tr>
            <tr id={"runner-" + runner.id} hidden={!open}><td colSpan={6}>
              {open && <RunnerImage key={image} image={image} onRoute={onOpenRoute && (() => onOpenRoute(runner.id))} />}
            </td></tr>
          </Fragment>;
        })}</tbody>
      </table>
    </div>
  );
}

export function focusSystemSection(id: string) {
  const section = document.getElementById("system-" + id);
  if (!section) return;
  section.focus({ preventScroll: true });
  const pane = section.closest<HTMLElement>(".view-scroll");
  if (!pane || getComputedStyle(pane).overflowY !== "auto") {
    section.scrollIntoView({ block: "start" });
    return;
  }
  // On desktop, scrollIntoView can also shift the viewport past the fixed header.
  const margin = parseFloat(getComputedStyle(section).scrollMarginTop) || 0;
  pane.scrollTop += section.getBoundingClientRect().top - pane.getBoundingClientRect().top - margin;
}

function RunnerImage({ image, onRoute }: { image: string; onRoute: (() => void) | undefined }) {
  const [feedback, setFeedback] = useState("");
  return <div className="runtime-line">
    <div><small>完整镜像引用</small><code>{image || "部署未上报镜像"}</code></div>
    <span role="status">{feedback}</span>
    {image && <button type="button" className="btn" onClick={() => void copyText(image).then(ok => setFeedback(ok ? "已复制" : "复制失败，请手动选择"))}>复制</button>}
    {onRoute && <button type="button" className="btn" onClick={onRoute}>查看部署级路由</button>}
  </div>;
}

/**
 * The three credential states a runner row can show (D2). `configured` means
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
