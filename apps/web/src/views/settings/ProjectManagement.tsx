import { useEffect, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { ProjectConnectSection } from "../../components/ProjectConnectSection.tsx";
import { TargetPicker } from "../../components/TargetPicker.tsx";
import { scopeSettingsLink } from "./scope-links.ts";

export function ProjectManagement({ gitlabUserId, skillRegistryEnabled }: { gitlabUserId?: number; skillRegistryEnabled: boolean }) {
  const [repoSummary, setRepoSummary] = useState("");
  const { hash, state } = useLocation();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const binding = skillRegistryEnabled && hash === "#skill-binding";

  useEffect(() => {
    if (hash === "#project-connection") document.getElementById("project-connection")?.scrollIntoView();
  }, [hash]);

  return (
    <div className="settings-view">
      <div className="set-group">
        <div className="set-group-head">
          <h2>管理项目与群组</h2>
          <span>以你的 GitLab 身份操作，需要目标项目或群组的 Developer 及以上权限。</span>
        </div>
        <section className="settings-section">
          <div className="settings-label">
            <h3>选择范围</h3>
            <p>{binding ? "选择要绑定技能的项目或群组。" : "选择项目或群组，查看该范围的设置。"}</p>
          </div>
          <div className="settings-card">
            {/* Returning here remounts the picker and reads current counts, including unbinds. */}
            <TargetPicker value={null} onChange={(_, item) => {
              navigate(scopeSettingsLink(item, binding ? params : undefined, binding ? hash : ""), {
                state: state ?? { settingsReturn: { pathname: "/projects/manage" } },
              });
            }} />
          </div>
        </section>
      </div>

      <div className="set-group" id="project-connection">
        <div className="set-group-head">
          <h2>仓库接入</h2>
          <span>
            以你的 GitLab 身份操作，只对你拥有 Maintainer / Owner 权限的项目生效 · 不依赖 <span className="mono">AGENT_AUTH_MANAGER_USERS</span> 白名单
          </span>
          {repoSummary ? <span className="gh-meta">{repoSummary}</span> : null}
        </div>

        <section className="settings-section">
          <div className="settings-label">
            <h3>GitLab 仓库接入</h3>
            <p>为项目添加机器人（Developer）并创建或修复 Webhook。通配符只用于本次筛选，不会保存；新建的仓库不会自动接入。</p>
          </div>
          <div className="repo-section">
            <ProjectConnectSection onSummary={setRepoSummary} {...(gitlabUserId !== undefined ? { gitlabUserId } : {})} />
          </div>
        </section>
      </div>
    </div>
  );
}
