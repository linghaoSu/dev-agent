import { CheckCircle2, ChevronDown, ChevronRight, CircleAlert, Clock3 } from "lucide-react";
import { Fragment, useEffect, useState, type CSSProperties } from "react";
import { Link, useLocation } from "react-router-dom";

import { scopeSettingsLink } from "./settings/scope-links.ts";
import type { ConnectedProject } from "@ci-agent/shared";
import { ApiError, fetchConnectedProjects } from "../api.ts";
import { ProjectConnectPicker } from "../components/ProjectConnectSection.tsx";
import { DirectoryGuide } from "../components/onboarding/ProjectGuide.tsx";
import { ProjectStarButton } from "../components/ProjectStarButton.tsx";
import { InlineNotice } from "../components/ui/inline-notice.tsx";
import { formatTimestamp, relativeTime } from "../components/shared.ts";

interface ProjectBranch {
  path: string;
  names: string[];
  groups: Map<string, ProjectBranch>;
  projects: ConnectedProject[];
  count: number;
}

function projectBranches(projects: ConnectedProject[]): ProjectBranch {
  const root: ProjectBranch = { path: "", names: [], groups: new Map(), projects: [], count: projects.length };
  for (const project of projects) {
    const parents = project.path?.split("/").slice(0, -1) ?? [];
    let branch = root;
    for (const name of parents) {
      let child = branch.groups.get(name);
      if (!child) {
        child = { path: [branch.path, name].filter(Boolean).join("/"), names: [name], groups: new Map(), projects: [], count: 0 };
        branch.groups.set(name, child);
      }
      child.count += 1;
      branch = child;
    }
    branch.projects.push(project);
  }
  return root;
}

function projectState(task: ConnectedProject["lastTask"]) {
  switch (task?.status) {
    case "COMPLETED": return { label: "最近运行成功", tone: "success", icon: CheckCircle2 };
    case "BLOCKED_AUTH": return { label: "认证阻塞", tone: "warn", icon: CircleAlert };
    case "BLOCKED_CREDENTIAL_SCOPE": return { label: "凭证权限受限", tone: "warn", icon: CircleAlert };
    case "FAILED":
    case "FAILED_POLICY": return { label: "最近运行失败", tone: "warn", icon: CircleAlert };
    case "COMPLETED_WITH_POLICY_VIOLATION": return { label: "运行有警告", tone: "warn", icon: CircleAlert };
    case "RUNNING": return { label: "运行中", tone: "neutral", icon: Clock3 };
    case "PENDING": return { label: "等待运行", tone: "neutral", icon: Clock3 };
    default: return { label: task ? "运行状态未知" : "暂无运行记录", tone: "unknown", icon: Clock3 };
  }
}

interface ProjectRowsProps {
  branch: ProjectBranch;
  depth: number;
  collapsed: Set<string>;
  toggle: (path: string) => void;
  settingsReturn: { pathname: string; search: string; hash: string };
}

function ProjectRows({ branch, depth, collapsed, toggle, settingsReturn }: ProjectRowsProps) {
  const indent = { "--project-depth": Math.min(depth, 7) } as CSSProperties;
  return (
    <>
      {[...branch.groups.values()].map((group) => {
        const names = [...group.names];
        let tail = group;
        while (!tail.projects.length && tail.groups.size === 1) {
          tail = tail.groups.values().next().value!;
          names.push(...tail.names);
        }
        const open = !collapsed.has(tail.path);
        const Icon = open ? ChevronDown : ChevronRight;
        return (
          <Fragment key={tail.path}>
            <tr className="project-table-group" style={indent}>
              <td colSpan={4}>
                <div>
                  <button aria-expanded={open} onClick={() => toggle(tail.path)} title={tail.path} type="button">
                    <Icon size={14} aria-hidden="true" />
                    <strong>{names.join(" / ")}</strong>
                    <span>{tail.count} 个项目</span>
                  </button>
                  <Link className="text-button" state={{ settingsReturn }} to={scopeSettingsLink({ kind: "group", ref: tail.path })}>查看群组</Link>
                </div>
              </td>
            </tr>
            {open && <ProjectRows branch={tail} depth={depth + 1} collapsed={collapsed} toggle={toggle} settingsReturn={settingsReturn} />}
          </Fragment>
        );
      })}
      {branch.projects.map((project) => {
        const name = project.path?.split("/").at(-1) ?? `项目 #${project.projectId}`;
        const { icon: Icon, label, tone } = projectState(project.lastTask);
        const created = project.lastTask?.createdAt;
        return (
          <tr key={project.projectId} style={indent}>
            <th scope="row">
              <Link title={project.path} to={`/profile/${project.projectId}`}>{name}</Link>
            </th>
            <td><span className="project-table-status" data-tone={tone}><Icon size={14} aria-hidden="true" />{label}</span></td>
            <td className="project-table-activity">{created ? <time dateTime={created} title={formatTimestamp(created)}>{relativeTime(created)}</time> : "—"}</td>
            <td><ProjectStarButton projectId={project.projectId} name={project.path ?? name} /></td>
          </tr>
        );
      })}
    </>
  );
}

const projectFilters = [["all", "全部"], ["success", "运行正常"], ["attention", "需要关注"], ["nested", "子群组"]] as const;

export function ProjectsView() {
  const { pathname, search, hash } = useLocation();
  const settingsReturn = { pathname, search, hash };
  const [data, setData] = useState<ConnectedProject[]>();
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<(typeof projectFilters)[number][0]>("all");
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [attempt, setAttempt] = useState(0);
  const [connectOpen, setConnectOpen] = useState(false);

  useEffect(() => {
    let live = true;
    async function load() {
      let displayed = false;
      try {
        const result = await fetchConnectedProjects();
        if (!live) return;
        setData(result.projects);
        setError(undefined);
        displayed = true;
        // A timed-out listing is still running in the viewer's shared server cache.
        // Join it once. Missing paths alone can mean the viewer has no access.
        if (result.pathsPending) {
          const next = await fetchConnectedProjects({ waitForPaths: true });
          if (live) setData(next.projects);
        }
      } catch (caught) {
        if (!live) return;
        if (displayed && !(caught instanceof ApiError && [401, 403].includes(caught.status))) return;
        setData(undefined);
        setError(caught instanceof Error ? caught.message : "无法读取项目");
      }
    }
    void load();
    return () => { live = false; };
  }, [attempt]);

  const reload = () => { setError(undefined); setAttempt((value) => value + 1); };
  const toggle = (path: string) => setCollapsed((before) => {
    const next = new Set(before);
    if (!next.delete(path)) next.add(path);
    return next;
  });
  const keyword = query.trim().toLowerCase();
  const matching = data?.filter((project) => {
    const tone = projectState(project.lastTask).tone;
    return (!keyword || project.path?.toLowerCase().includes(keyword) || String(project.projectId).includes(keyword))
      && (filter !== "success" || tone === "success")
      && (filter !== "attention" || tone === "warn" || tone === "unknown")
      && (filter !== "nested" || (project.path?.split("/").length ?? 0) >= 4);
  }) ?? [];

  return (
    <section className="pp-page project-directory" aria-labelledby="project-directory-title">
      <div className="project-directory-head">
        <h2 id="project-directory-title">已接入项目</h2>
        <div className="project-directory-actions">
          <div aria-label="项目筛选" className="pp-chips" role="group">
            {projectFilters.map(([key, label]) => (
              <button aria-pressed={filter === key} className={filter === key ? "on" : ""} key={key} onClick={() => setFilter(key)} type="button">{label}</button>
            ))}
          </div>
          <button className="project-connect-button" onClick={() => setConnectOpen(true)} type="button">接入项目</button>
        </div>
      </div>
      <div className="project-directory-tools">
        <input aria-label="按群组、项目或 ID 过滤已接入项目" onChange={(event) => setQuery(event.target.value)} placeholder="过滤项目" type="search" value={query} />
        <Link className="text-button" state={{ settingsReturn }} to="/projects/manage">管理项目与群组</Link>
        <Link className="text-button" to="/profile/integrated">依赖画像</Link>
      </div>
      {error ? (
        <InlineNotice title="读取项目失败" tone="error"
          action={<button className="text-button" onClick={reload} type="button">重试</button>}>{error}</InlineNotice>
      ) : !data ? <p className="pp-note" role="status">正在读取项目…</p> : (
        <div className="project-table-wrap">
          <table className="project-tree" aria-labelledby="project-directory-title">
            <thead><tr><th scope="col">群组和项目</th><th scope="col">运行状态</th><th scope="col" className="project-table-activity">最近活动</th><th scope="col" aria-label="星标" /></tr></thead>
            <tbody><ProjectRows branch={projectBranches(matching)} depth={0} collapsed={collapsed} toggle={toggle} settingsReturn={settingsReturn} /></tbody>
          </table>
          {!matching.length && <p className="pp-empty">{data.length ? "没有匹配的项目。" : "你可查看的项目尚未接入。"}</p>}
        </div>
      )}
      {connectOpen ? <ProjectConnectPicker onClose={() => setConnectOpen(false)} onConnected={reload} />
        : (data || error) && <DirectoryGuide connected={Boolean(data?.length)}
          retry={error ? reload : undefined} open={() => setConnectOpen(true)} />}
    </section>
  );
}
