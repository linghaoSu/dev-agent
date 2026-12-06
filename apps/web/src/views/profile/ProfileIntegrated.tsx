/**
 * Integrated projects in the project profile.
 * 依赖画像 — the integrated projects the viewer may list and, per project, its
 * upstream and downstream. An edge whose other end the viewer may not read is
 * a 「无权限项目」 placeholder (§2.7.6).
 */
import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import type { IntegratedEdge, IntegratedProjectDetail, IntegratedProjectsView } from "@ci-agent/shared";
import { ApiError, fetchIntegratedProjectDetail, fetchIntegratedProjects, type BindingTarget } from "../../api.ts";
import { TargetPicker } from "../../components/TargetPicker.tsx";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";

const messageOf = (caught: unknown, fallback: string) => (caught instanceof ApiError || caught instanceof Error ? caught.message : fallback);
const shortTime = (iso: string | null | undefined) => (iso ? iso.slice(0, 16).replace("T", " ") : "—");
const STATUS: Record<string, string> = { ok: "已扫描", empty: "没有清单", no_access: "bot 无读权限", error: "扫描失败" };

function useLoad<T>(load: () => Promise<T>): { data: T | null; error: string | null } {
  const [state, setState] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
    let live = true;
    setState({ data: null, error: null });
    load().then(
      (data) => live && setState({ data, error: null }),
      (caught) => live && setState({ data: null, error: messageOf(caught, "读取失败") }),
    );
    return () => {
      live = false;
    };
  }, [load]);
  return state;
}

function Languages({ languages }: { languages: Array<"Go" | "TS"> }) {
  return <span className="pp-int-langs">{languages.map((lang) => <span className={`pp-badge ${lang === "Go" ? "st-candidate" : "cat"}`} key={lang}>{lang}</span>)}</span>;
}

/** The original project search, kept in the page head (§10 I5). */
export function OpenOtherProject() {
  const navigate = useNavigate();
  const [target, setTarget] = useState<BindingTarget | null>(null);
  return (
    <div className="pp-int-picker">
      <span className="pp-note">打开其他项目的画像（列出你有 Developer 及以上权限的项目；Reporter 可直接打开 /profile/项目 ID）</span>
      <TargetPicker
        projectsOnly
        value={target}
        onChange={(next) => {
          setTarget(next);
          if (next.kind === "project") navigate(`/profile/${next.ref}`);
        }}
      />
    </div>
  );
}

export function IntegratedListPage() {
  const navigate = useNavigate();
  const load = useCallback(() => fetchIntegratedProjects(), []);
  const { data, error } = useLoad(load);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "down" | "api">("all");
  return (
    <div className="pp-page">
      <div className="pp-crumb">项目画像 › 依赖画像</div>
      <div className="pp-head">
        <div>
          <h1>依赖画像</h1>
          <p className="pp-lead">已集成项目（出现过评审、修复、计划等任务）及它们的上下游。依赖每天巡扫一次，只扫已集成项目和它们直接依赖的发布方。{data && !data.all ? "列表只含你有 Reporter 及以上权限的项目。" : ""}</p>
        </div>
      </div>
      <OpenOtherProject />
      {data?.all ? <InlineNotice tone="warning" title="管理员视角 · 显示全部">列表不按成员过滤，依赖两端都显示路径。普通用户只看到自己有 Reporter 权限的项目，其余一端显示为「无权限项目」。</InlineNotice> : null}
      {error ? <InlineNotice tone="error" title="读取失败">{error}</InlineNotice> : null}
      {!data && !error ? <p className="pp-note">读取中…</p> : null}
      {data ? (
        <section className="settings-card">
          <div className="pp-scan-strip">
            <span>范围：已集成 <b>{data.scope.integrated}</b></span>
            <span>补扫上游 <b>{data.scope.upstream}</b>（含 {data.scope.mirrors} 个镜像库）</span>
            <span>最近清单扫描 <b>{shortTime(data.scope.lastScannedAt)}</b></span>
          </div>
          <div className="pp-filters">
            <label className="pp-filter pp-filter-path">项目路径<input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="按路径过滤" /></label>
            <div className="pp-chips" role="group" aria-label="筛选">
              {([["all", "全部"], ["down", "有下游"], ["api", "有接口根"]] as const).map(([id, label]) => (
                <button className={filter === id ? "on" : ""} key={id} onClick={() => setFilter(id)} type="button">{label}</button>
              ))}
            </div>
          </div>
          <ProjectTable data={data} query={query} filter={filter} onOpen={(id) => navigate(`/profile/integrated/${id}`)} />
        </section>
      ) : null}
      {data?.all && data.upstream.length > 0 ? (
        <section className="settings-section">
          <div className="settings-label"><h3>补扫上游（未集成，只扫清单）</h3><p>已集成项目直接依赖的发布方；不解析它们自己的依赖、不做符号扫描。仅管理员可见。</p></div>
          <div className="settings-card">
            <table className="pp-table">
              <thead><tr><th>项目</th><th>角色</th><th>被谁依赖</th></tr></thead>
              <tbody>
                {data.upstream.map((row) => (
                  <tr key={row.projectId}>
                    <td><code>{row.path}</code> <span className="pp-when">{row.visibility}</span></td>
                    <td>{row.mirrorOf ? <span className="pp-badge">镜像 → {row.mirrorOf}</span> : <span className="pp-badge st-candidate">发布方</span>}</td>
                    <td className="pp-when">{row.dependents.length ? row.dependents.join("、") : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}

function ProjectTable({ data, query, filter, onOpen }: { data: IntegratedProjectsView; query: string; filter: "all" | "down" | "api"; onOpen: (id: number) => void }) {
  if (data.projects.length === 0) {
    return <p className="pp-empty">你还没有可查看的已集成项目。列表只含你在 GitLab 上有 Reporter 及以上权限的已集成项目；请维护者把你加为成员，或在项目里请求 bot 评审一次 MR 来集成它。</p>;
  }
  const rows = data.projects
    .filter((row) => !query || row.path.includes(query.trim()))
    .filter((row) => filter === "all" || (filter === "down" ? row.downstream > 0 : row.apiRoots > 0));
  if (rows.length === 0) return <p className="pp-empty">没有匹配的项目</p>;
  const hidden = (count: number) => (count > 0 ? <span className="pp-faint" title={`其中 ${count} 个是你无权限的项目`}>（{count} 个无权限）</span> : null);
  return (
    <table className="pp-table">
      <thead><tr><th>项目</th><th>语言</th><th className="num">上游</th><th className="num">下游</th><th>发布</th><th>清单扫描</th></tr></thead>
      <tbody>
        {rows.map((row) => (
          <tr className="pp-row" key={row.projectId} onClick={() => onOpen(row.projectId)}>
            <td><Link to={`/profile/integrated/${row.projectId}`} onClick={(event) => event.stopPropagation()}><code>{row.path}</code></Link> <span className="pp-when">{row.visibility}</span></td>
            <td><Languages languages={row.languages} /></td>
            <td className="num">{row.upstream}{hidden(row.upstreamHidden)}</td>
            <td className="num">{row.downstream}{hidden(row.downstreamHidden)}</td>
            <td><span className="pp-when">{row.published} 个包</span>{row.apiRoots > 0 ? <> <span className="pp-badge st-candidate">接口根</span></> : null}</td>
            <td><span className="pp-when">{STATUS[row.manifestStatus ?? ""] ?? "未扫描"} {shortTime(row.manifestScannedAt)}</span></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function IntegratedDetailPage() {
  const { projectId = "" } = useParams();
  const load = useCallback(() => fetchIntegratedProjectDetail(projectId), [projectId]);
  const { data, error } = useLoad(load);
  return (
    <div className="pp-page">
      <div className="pp-crumb"><Link to="/profile/integrated">依赖画像</Link> › <code>{data?.project.path ?? projectId}</code></div>
      {error ? <InlineNotice tone="error" title="读取失败">{error}</InlineNotice> : null}
      {!data && !error ? <p className="pp-note">读取中…</p> : null}
      {data ? <Detail data={data} /> : null}
    </div>
  );
}

function Detail({ data }: { data: IntegratedProjectDetail }) {
  const { project } = data;
  const lockedUp = data.upstream.filter((edge) => !edge.project).length;
  const lockedDown = data.downstream.filter((edge) => !edge.project).length;
  return (
    <>
      <div className="pp-head">
        <div>
          <h1>{project.path}</h1>
          <div className="pp-project-line"><span className="pp-badge st-active">已集成</span><Languages languages={project.languages} /><span>上游 {data.upstream.length} · 下游 {data.downstream.length}</span></div>
        </div>
      </div>
      {data.all ? <InlineNotice tone="warning" title="管理员视角 · 显示全部">依赖两端都显示路径。</InlineNotice> : null}
      <div className="pp-int-legend">
        <span><span className="pp-badge st-active">已集成</span> 出现过评审 / 修复 / 计划任务</span>
        <span><span className="pp-badge st-candidate">补扫上游</span> 没集成，只扫清单</span>
        <span>经由镜像：依赖经镜像库解析到源项目</span>
        <span>无权限项目：不显示路径与名称</span>
      </div>
      <div className="pp-int-graph">
        <Column title="上游 · 本项目依赖谁" edges={data.upstream} locked={lockedUp} direction="up" empty="没有内部依赖" />
        <div className="pp-int-mid">
          <div className="pp-int-node pp-int-self">
            <div className="pp-int-node-head"><div className="pp-int-title"><code>{project.path}</code><span className="pp-faint">项目 ID {project.projectId} · {project.visibility}</span></div></div>
            <div className="pp-int-self-body">
              <h3>发布的包</h3>
              {project.published.length === 0 ? <p className="pp-faint">没有</p> : project.published.map((pkg) => (
                <div className="pp-int-kv" key={`${pkg.ecosystem}:${pkg.packageName}`}><code>{pkg.packageName}</code><span className="pp-faint">{pkg.consumers ? `${pkg.consumers} 个下游` : "无下游"}</span></div>
              ))}
              {project.apiRoots.length > 0 ? (
                <>
                  <h3>接口根</h3>
                  {project.apiRoots.map((root) => <div className="pp-int-kv" key={root.rootPath}><code>{root.rootPath || "."}/</code><span className="pp-badge st-candidate">proto</span></div>)}
                </>
              ) : null}
              <h3>清单扫描</h3>
              <span className="pp-when">{STATUS[project.manifestStatus ?? ""] ?? "未扫描"} {shortTime(project.manifestScannedAt)}</span>
              <Link className="text-button" to={`/profile/${project.projectId}/dependencies`}>打开项目画像 →</Link>
            </div>
          </div>
        </div>
        <Column title="下游 · 谁依赖本项目" edges={data.downstream} locked={lockedDown} direction="down" empty="没有已集成项目依赖它（没集成的下游不在扫描范围内）" />
      </div>
      <p className="pp-note">引用处数来自符号扫描（默认分支）。下游只统计已集成项目。</p>
    </>
  );
}

function Column({ title, edges, locked, direction, empty }: { title: string; edges: IntegratedEdge[]; locked: number; direction: "up" | "down"; empty: string }) {
  return (
    <div className="pp-int-col">
      <div className="pp-int-col-head"><h2>{title} <span className="pp-count">{edges.length}</span></h2>{locked ? <span className="pp-faint">{locked} 个无权限</span> : null}</div>
      {edges.length === 0 ? <div className="pp-int-empty">{empty}</div> : edges.map((edge, index) => <EdgeNode edge={edge} direction={direction} key={edge.project?.projectId ?? `hidden-${index}`} />)}
    </div>
  );
}

function EdgeNode({ edge }: { edge: IntegratedEdge; direction: "up" | "down" }) {
  const rows = edge.packages.map((pkg) => (
    <div className="pp-int-pkg" key={`${pkg.ecosystem}:${pkg.packageName}:${pkg.manifestPath ?? ""}`}>
      <div>
        <code>{pkg.packageName}</code>
        <div className="pp-int-spec">{pkg.versionSpec !== undefined ? `${pkg.versionSpec}${pkg.manifestPath ? ` · ${pkg.manifestPath}` : ""}` : "引用了本项目的这个包"}</div>
      </div>
      <div className="pp-int-refs">{pkg.references === null ? <span className="pp-faint">未做符号扫描</span> : <><b>{pkg.references}</b> 处引用</>}</div>
    </div>
  ));
  if (!edge.project) {
    return (
      <div className="pp-int-node pp-int-locked">
        <div className="pp-int-node-head">
          <div className="pp-int-title"><strong>无权限项目</strong><span className="pp-faint">你在该项目没有 Reporter 权限，路径与名称已隐藏</span></div>
          <span className="pp-badge cat">{edge.packages[0]?.ecosystem === "go" ? "Go" : "npm"}</span>
        </div>
        <div className="pp-int-pkgs">{rows}</div>
      </div>
    );
  }
  const { project } = edge;
  return (
    <div className="pp-int-node">
      <div className="pp-int-node-head">
        <div className="pp-int-title">
          {project.listed ? <Link to={`/profile/integrated/${project.projectId}`}><code>{project.path}</code></Link> : <code>{project.path}</code>}
          {project.via ? <span className="pp-faint">{"path" in project.via ? <>经由镜像 <code>{project.via.path}</code></> : "经由一个你无权限的镜像库"}</span> : null}
          {!project.listed && project.integrated ? <span className="pp-faint">可读，但你不是成员，不在你的列表里</span> : null}
        </div>
        <span className="pp-int-tags">
          {project.integrated ? <span className="pp-badge st-active">已集成</span> : <span className="pp-badge st-candidate">补扫上游</span>}
          <span className="pp-when">{project.visibility}</span>
        </span>
      </div>
      <div className="pp-int-pkgs">{rows}</div>
    </div>
  );
}
