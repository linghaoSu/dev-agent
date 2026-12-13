import { Copy } from "lucide-react";
import { useEffect, useState } from "react";

import { fetchSystemVersionInfo, type SystemVersionInfo } from "../api.ts";
import { copyText } from "../lib/clipboard.ts";
import { formatTimestamp, labelForAgent } from "./shared.ts";
import { InlineNotice } from "./ui/inline-notice.tsx";

/**
 * 系统设置 · 版本信息 (consolidation-plan-2026-11 exception, 内核 · 设置): what this deployment is
 * running, for troubleshooting. Only what `GET /api/system/version-info` actually read is shown —
 * a field the server left out has no row, never a placeholder.
 */
export interface VersionRow {
  label: string;
  value: string;
  /** The full value for 复制全部 when `value` is shortened (a commit). */
  copy?: string;
  title?: string;
  group?: "执行镜像" | "工具与集成";
  image?: string;
  timestamp?: boolean;
  defaultBackend?: boolean;
}

const BACKEND_TEXT: Record<string, string> = { docker: "Docker", ax: "AX", sandbox: "Sandbox" };

const shortCommit = (sha: string) => sha.slice(0, 12);

/** This bundle's own commit. `typeof` keeps it safe where vite's `define` did not run (unit tests). */
export function webBuildCommit(): string {
  return typeof __CI_AGENT_BUILD_SHA__ === "string" ? __CI_AGENT_BUILD_SHA__ : "";
}

/** The rows to render, in order. `webCommit` is this bundle's own commit ("" outside a CI build). */
export function versionInfoRows(info: SystemVersionInfo, webCommit: string): VersionRow[] {
  const rows: VersionRow[] = [];
  const server = info.server.commit;
  if (server) rows.push({ label: "控制台服务 commit", value: shortCommit(server), copy: server, title: server });
  if (info.server.builtAt) rows.push({ label: "服务构建时间", value: formatTimestamp(info.server.builtAt), copy: info.server.builtAt, timestamp: true });
  if (webCommit) {
    // A partly rolled-out deploy: the browser runs one build, the server another.
    const differs = Boolean(server) && server !== webCommit;
    rows.push({
      label: "前端 commit",
      value: `${shortCommit(webCommit)}${differs ? "（与服务端不一致）" : ""}`,
      copy: `${webCommit}${differs ? "（与服务端不一致）" : ""}`,
      title: webCommit,
    });
  }
  rows.push({ label: "Node 版本", value: info.server.node });
  rows.push({ label: "服务启动时间", value: formatTimestamp(info.server.startedAt), copy: info.server.startedAt, timestamp: true });
  rows.push({ label: "运行后端", value: BACKEND_TEXT[info.backend] ?? info.backend, defaultBackend: true });
  if (info.database) {
    const { appliedCount, latestApplied, latestBundled } = info.database;
    // Names start with a timestamp, so they order as strings. Newer in the image: not applied yet.
    // Newer in the database: the image was rolled back, and nothing is pending.
    const note = !latestBundled || latestBundled === latestApplied
      ? ""
      : latestBundled > latestApplied
        ? `（镜像内最新为 ${latestBundled}，有迁移未应用）`
        : `（镜像内最新为 ${latestBundled}，数据库比镜像新，可能是回滚后的镜像）`;
    rows.push({ label: "数据库迁移", value: `已应用 ${appliedCount} 个 · 最新 ${latestApplied}${note}` });
  }
  // One row when every agent shares the default image, one per agent otherwise.
  const images = new Set(info.runners.map((runner) => runner.image));
  for (const runner of info.runners) {
    const head = images.size === 1 ? info.runners[0] === runner : true;
    if (!head) continue;
    const label = images.size === 1 ? "Runner 镜像" : `Runner 镜像 · ${labelForAgent(runner.agent)}`;
    const id = runner.imageId ? `（本机 ${runner.imageId.replace(/^sha256:/, "").slice(0, 12)}）` : "";
    rows.push({ group: "执行镜像", image: runner.image, label, value: `${runner.image}${id}`, ...(runner.imageId ? { copy: `${runner.image}（本机 ${runner.imageId}）` } : {}) });
  }
  for (const runner of info.runners) {
    if (runner.cliVersion) rows.push({ group: "工具与集成", label: `${labelForAgent(runner.agent)} CLI`, value: runner.cliVersion });
  }
  if (info.codegraph) rows.push({ group: "工具与集成", label: "CodeGraph", value: info.codegraph });
  if (info.gitlab) {
    rows.push({ group: "工具与集成", label: "GitLab", value: `${info.gitlab.version}${info.gitlab.revision ? `（${info.gitlab.revision}）` : ""}` });
  }
  return rows;
}

/** 复制全部: one `label: value` line per shown row, full values, for pasting into a chat or an issue. */
export function versionInfoText(rows: VersionRow[]): string {
  return rows.map((row) => `${row.label}: ${row.copy ?? row.value}`).join("\n");
}

function VersionValue({ row }: { row: VersionRow }) {
  if (row.image) {
    const { image } = row;
    return <details>
      <summary title={image}><code>{image.length <= 58 ? image : image.slice(0, 47) + "…" + image.slice(-10)}</code></summary>
      <code>{row.copy ?? row.value}</code>
    </details>;
  }
  if (row.timestamp) return <time dateTime={row.copy} title={row.copy}>{row.value}</time>;
  if (row.title) return <><code title={row.title}>{shortCommit(row.title)}</code>
    {row.value !== shortCommit(row.title) && <span className="version-warning">前后端版本不一致</span>}</>;
  if (row.defaultBackend) return <>{row.value} <small>具体任务可能单独调度，请以任务详情为准。</small></>;
  return <>{row.value}</>;
}

export function VersionInfoSection({ canManage }: { canManage: boolean }) {
  const [info, setInfo] = useState<SystemVersionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);

  useEffect(() => {
    if (!canManage) return;
    let cancelled = false;
    void fetchSystemVersionInfo()
      .then((answer) => {
        if (cancelled) return;
        setInfo(answer);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => { cancelled = true; };
  }, [canManage]);

  // Same gate as 部署变量: the whole block goes, heading included.
  if (!canManage) return null;
  const rows = info ? versionInfoRows(info, webBuildCommit()) : [];
  const fullText = versionInfoText(rows);

  return (
    <section className="runtime-panel version-info">
      <div className="runtime-heading">
        <h3>版本信息</h3>
        <span className="admin-creds-note">仅管理员可见</span>
        <span className="version-status" role="status">{copied === "ok" ? "已复制全部" : copied === "failed" ? "复制失败，请手动选择下方文本" : ""}</span>
        <button className="btn" data-testid="version-info-copy" type="button" disabled={!fullText}
          onClick={() => void copyText(fullText).then(ok => setCopied(ok ? "ok" : "failed"))}>
          <Copy size={14} aria-hidden="true" />复制全部
        </button>
      </div>
      <div className="runtime-surface">
        {copied === "failed" && <textarea aria-label="完整版本信息" readOnly rows={5} value={fullText} onFocus={event => event.currentTarget.select()} />}
        {error ? <InlineNotice title="加载失败" tone="error">{error}</InlineNotice> : null}
        {info === null && !error ? <p className="runtime-note">正在读取版本信息…</p> : null}
        {["服务与部署", "执行镜像", "工具与集成"].map(group => {
          const items = rows.filter(row => (row.group ?? "服务与部署") === group);
          return items.length ? <div key={group}>
            <h4>{group}</h4>
            <dl className="system-facts">
              {items.map(row => <div key={row.label}>
                <dt>{row.defaultBackend ? "默认运行后端" : row.label}</dt>
                <dd><VersionValue row={row} /></dd>
              </div>)}
            </dl>
          </div> : null;
        })}
      </div>
    </section>
  );
}
