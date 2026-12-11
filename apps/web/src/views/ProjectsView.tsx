import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";

import type { IntegratedProjectRow, IntegratedProjectsView } from "@ci-agent/shared";
import { fetchIntegratedProjects } from "../api.ts";
import { ProjectConnectPicker } from "../components/ProjectConnectSection.tsx";
import { ProjectStarButton } from "../components/ProjectStarButton.tsx";
import { InlineNotice } from "../components/ui/inline-notice.tsx";
import { OpenOtherProject } from "./profile/ProfileIntegrated.tsx";

interface ProjectBranch {
  groups: Map<string, ProjectBranch>;
  projects: IntegratedProjectRow[];
}

function projectBranches(projects: IntegratedProjectRow[]): ProjectBranch {
  const root: ProjectBranch = { groups: new Map(), projects: [] };
  for (const project of [...projects].sort((left, right) => left.path.localeCompare(right.path))) {
    let branch = root;
    for (const name of project.path.split("/").slice(0, -1)) {
      let child = branch.groups.get(name);
      if (!child) {
        child = { groups: new Map(), projects: [] };
        branch.groups.set(name, child);
      }
      branch = child;
    }
    branch.projects.push(project);
  }
  return root;
}

function ProjectTree({ branch }: { branch: ProjectBranch }) {
  return (
    <ul className="project-tree">
      {[...branch.groups].map(([name, child]) => (
        <li key={name}>
          <details open>
            <summary>{name}</summary>
            <ProjectTree branch={child} />
          </details>
        </li>
      ))}
      {branch.projects.map((project) => (
        <li className="project-tree-row" key={project.projectId}>
          <Link to={`/profile/${project.projectId}`}>
            <strong>{project.path.split("/").at(-1)}</strong>
            <code>{project.path}</code>
          </Link>
          <ProjectStarButton projectId={project.projectId} name={project.path} />
        </li>
      ))}
    </ul>
  );
}

export function ProjectsView() {
  const { pathname, search, hash } = useLocation();
  const [data, setData] = useState<IntegratedProjectsView>();
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [connectOpen, setConnectOpen] = useState(false);

  useEffect(() => {
    let live = true;
    fetchIntegratedProjects().then(
      (projects) => { if (live) setData(projects); },
      (caught: unknown) => { if (live) setError(caught instanceof Error ? caught.message : "无法读取项目"); },
    );
    return () => { live = false; };
  }, [attempt]);

  const matching = data?.projects.filter((project) => project.path.toLowerCase().includes(query.trim().toLowerCase()));
  const tree = projectBranches(matching ?? []);

  return (
    <section className="pp-page" aria-label="项目">
      <OpenOtherProject />
      <div className="pp-card">
        <div className="pp-card-head project-directory-head">
          <h2>已有任务的项目</h2>
          <div className="project-directory-actions">
            <Link className="text-button" state={{ settingsReturn: { pathname, search, hash } }} to="/settings/project">管理项目与群组</Link>
            <Link className="text-button" to="/profile/integrated">依赖画像</Link>
            <button className="btn btn-primary" onClick={() => setConnectOpen(true)} type="button">接入项目</button>
          </div>
        </div>
        {error ? (
          <InlineNotice title="读取项目失败" tone="error"
            action={<button className="text-button" type="button" onClick={() => { setError(undefined); setAttempt((value) => value + 1); }}>重试</button>}>
            {error}
          </InlineNotice>
        ) : !data ? <p className="pp-note" role="status">正在读取项目…</p> : (
          <>
            {data.all ? <p className="pp-note">管理员视角 · 显示所有已有任务的项目</p> : null}
            {data.projects.length ? (
              <>
                <label className="pp-filter pp-filter-path">项目路径
                  <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="按群组或项目路径过滤" />
                </label>
                {matching?.length ? <ProjectTree branch={tree} /> : <p className="pp-empty">没有匹配的项目。</p>}
              </>
            ) : <p className="pp-empty">你可查看的项目还没有任务。</p>}
          </>
        )}
      </div>
      {connectOpen && <ProjectConnectPicker onClose={() => setConnectOpen(false)} />}
    </section>
  );
}
