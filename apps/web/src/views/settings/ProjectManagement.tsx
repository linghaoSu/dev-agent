import { Plus } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ProjectConnectSection } from "../../components/ProjectConnectSection.tsx";
import { TargetPicker } from "../../components/TargetPicker.tsx";
import { ProjectStarsContext } from "../../use-project-stars.ts";
import { scopeSettingsLink } from "./scope-links.ts";

function focusSection(id: string) {
  const section = document.getElementById(id);
  (section?.querySelector<HTMLInputElement>("input:not(:disabled)") ?? section)?.focus({ preventScroll: true });
  section?.scrollIntoView({ block: "start" });
}

export function ProjectManagement({ gitlabUserId, skillRegistryEnabled }: { gitlabUserId?: number; skillRegistryEnabled: boolean }) {
  const [repoSummary, setRepoSummary] = useState("");
  const [section, setSection] = useState("scope-directory");
  const stars = useContext(ProjectStarsContext);
  const { hash, state } = useLocation();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const binding = skillRegistryEnabled && (hash === "#skill-binding" || (!hash && !!params.get("slot")?.trim()));
  const targetHash = binding ? "#skill-binding" : hash === "#ignore-rules" || hash === "#credentials" ? hash : "";

  useEffect(() => {
    if (hash === "#project-connection") focusSection("project-connection");
  }, [hash]);

  return <article className="settings-view project-management">
    <header><h2>项目与群组</h2>
      <p>{binding ? "选择要绑定技能的项目或群组。确认并保存后生效。" : "选择你拥有 Developer 及以上权限的项目或群组，查看和管理设置。"}</p>
    </header>
    <nav aria-label="项目管理分区">
      <button type="button" aria-current={section === "scope-directory" ? "location" : undefined}
        onClick={() => focusSection("scope-directory")}>切换范围</button>
      <button type="button" aria-current={section === "project-connection" ? "location" : undefined}
        onClick={() => focusSection("project-connection")}>仓库接入</button>
    </nav>
    <div>
      <section id="scope-directory" aria-labelledby="directory-title" tabIndex={-1} onFocus={() => setSection("scope-directory")}>
        <header><h3 id="directory-title">切换范围</h3>
          <button className="scope-action" type="button" onClick={() => focusSection("project-connection")}>
            <Plus size={15} aria-hidden="true" />接入项目
          </button>
        </header>
        {stars?.error && <p role="alert">{stars.error}</p>}
        {/* Returning here remounts the picker and reads current counts, including unbinds. */}
        <TargetPicker value={null} directory onChange={(_, item) => {
          navigate(scopeSettingsLink(item, binding ? params : undefined, targetHash), {
            state: state ?? { settingsReturn: { pathname: "/projects/manage" } },
          });
        }} />
      </section>
      <section id="project-connection" aria-labelledby="connection-title" tabIndex={-1} onFocus={() => setSection("project-connection")}>
        <header><h3 id="connection-title">仓库接入</h3><span>{repoSummary}</span></header>
        <div className="repo-section">
          <ProjectConnectSection onSummary={setRepoSummary} {...(gitlabUserId !== undefined ? { gitlabUserId } : {})} />
        </div>
      </section>
    </div>
  </article>;
}
