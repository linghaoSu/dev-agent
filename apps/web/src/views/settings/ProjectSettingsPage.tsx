import { useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";

import { CredentialBindingsSection } from "../../components/CredentialBindingsSection.tsx";
import { ProjectConnectSection } from "../../components/ProjectConnectSection.tsx";
import { ReviewViewIgnoreRulesSection } from "../../components/ReviewViewIgnoreRulesSection.tsx";
import { ProjectPromptSettingSection } from "../../components/ProjectPromptSettingSection.tsx";
import { ReviewViewSettingSection } from "../../components/ReviewViewSettingSection.tsx";
import { ReviewAutoResolveSettingSection } from "../../components/ReviewAutoResolveSettingSection.tsx";
import { RunPreferenceSection, parentGroupPath } from "../../components/RunPreferenceSection.tsx";
import { SkillBindingSection, skillBindingFocus } from "../../components/SkillBindingSection.tsx";
import { TargetPicker } from "../../components/TargetPicker.tsx";
import type { CredentialTargetItem } from "../../api.ts";
import type { BindingCountChange } from "../../components/TargetPicker.tsx";
import { useSettingsContext } from "./SettingsLayout.tsx";

export function ProjectSettingsPage() {
  const { gitlabUserId, overview, runnersRefreshToken, skillRegistryEnabled, onUnauthorized } = useSettingsContext();
  const [repoSummary, setRepoSummary] = useState("");
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  // A skill package page links here with `?scope=project:7&label=…` (or
  // `group:fe/web`) to open that scope's slot bindings directly.
  const linked = linkedTarget(searchParams);
  // Selecting another scope and following Back use the same route component.
  const target = linked?.target ?? null;
  const targetItem = linked?.item ?? null;
  const [routeRevision, setRouteRevision] = useState(0);
  // Bind/unbind happen in CredentialBindingsSection while TargetPicker caches
  // its per-scope binding counts; this is the channel between the two.
  const [bindingCountChange, setBindingCountChange] = useState<BindingCountChange | null>(null);

  return (
    <>
      <div className="set-group">
        <div className="set-group-head">
          <h2>Runner 凭证路由</h2>
          <span>
            以你的 GitLab 身份操作，仅限你拥有 Developer 及以上权限的项目或 group · 解绑默认只能解除自己的绑定，项目 / group 的 Maintainer 可解绑别人的 · 不依赖 <span className="mono">AGENT_AUTH_MANAGER_USERS</span> 白名单
          </span>
        </div>

        <section className="settings-section">
          <div className="settings-label">
            <h3>作用域</h3>
            <p>选择要查看或绑定凭证的项目或 group。</p>
          </div>
          <div className="settings-card">
            <TargetPicker
              bindingCountChange={bindingCountChange}
              value={target}
              onChange={(_, item) => {
                if (target?.kind === item.kind && target.ref === item.ref) return;
                const next = new URLSearchParams(searchParams);
                next.set("scope", `${item.kind}:${item.ref}`);
                next.set("label", item.label);
                next.delete("slot");
                next.delete("skill");
                setSearchParams(next, { state: location.state });
              }}
            />
          </div>
        </section>

        {target && targetItem ? (
          <section className="settings-section">
            <div className="settings-label">
            <h3>Runner 凭证路由</h3>
            <p>为三个 Runner 分别选择该范围使用的凭证；未配置的 Runner 会继续向 group / system 回退。</p>
            </div>
            <CredentialBindingsSection
              key={`${target.kind}:${target.ref}`}
              heading="当前范围"
              onChanged={() => setRouteRevision((revision) => revision + 1)}
              refreshToken={runnersRefreshToken}
              target={target}
              targetLabel={targetItem.label}
              onBindingsChanged={(changedTarget, delta) =>
                setBindingCountChange((current) => ({ target: changedTarget, delta, seq: (current?.seq ?? 0) + 1 }))}
              {...(gitlabUserId !== undefined ? { currentUserId: gitlabUserId } : {})}
            />
          </section>
        ) : null}

        {/* Shares the TargetPicker above: a second selector would let the two
            blocks disagree about which scope is on screen. */}
        {target && targetItem ? (
          <RunPreferenceSection
            key={`${target.kind}:${target.ref}`}
            opencodeCatalog={overview?.agents.find((agent) => agent.agent === "opencode")?.catalog?.models}
            refreshToken={runnersRefreshToken + routeRevision}
            scope={target.kind === "project" ? { kind: "project", ref: target.ref } : { kind: "group", ref: target.ref }}
            scopeLabel={targetItem.label}
            {...(onUnauthorized ? { onUnauthorized } : {})}
            {...(target.kind === "project" && parentGroupPath(targetItem.label) !== undefined
              // A project's label IS its `path_with_namespace`, so its parent
              // group path is derivable without a second request.
              ? { groupPath: parentGroupPath(targetItem.label)! }
              : {})}
          />
        ) : null}

        {target?.kind === "project" ? <ProjectPromptSettingSection key={target.ref} projectId={target.ref} /> : null}

        {/* Same scope as the blocks above: the group / project layers of §14.8. */}
        {target && targetItem && target.kind === "project" ? (
          <ReviewViewSettingSection
            key={`review-view:project:${target.ref}`}
            projectId={target.ref}
            projectPath={targetItem.label}
            scope="project"
            {...(onUnauthorized ? { onUnauthorized } : {})}
          />
        ) : null}
        {target && targetItem && target.kind === "group" ? (
          <ReviewViewSettingSection
            key={`review-view:group:${target.ref}`}
            groupPath={target.ref}
            scope="group"
            {...(onUnauthorized ? { onUnauthorized } : {})}
          />
        ) : null}
        {/* Auto-resolve of the bot's review threads, same layers. */}
        {target && targetItem && target.kind === "project" ? (
          <ReviewAutoResolveSettingSection
            key={`review-auto-resolve:project:${target.ref}`}
            projectId={target.ref}
            projectPath={targetItem.label}
            scope="project"
            {...(onUnauthorized ? { onUnauthorized } : {})}
          />
        ) : null}
        {target && targetItem && target.kind === "group" ? (
          <ReviewAutoResolveSettingSection
            key={`review-auto-resolve:group:${target.ref}`}
            groupPath={target.ref}
            scope="group"
            {...(onUnauthorized ? { onUnauthorized } : {})}
          />
        ) : null}
        {/* §18.2 ignore rules, same layers. */}
        {target && targetItem ? (
          <ReviewViewIgnoreRulesSection
            key={`review-view-ignore:${target.kind}:${target.ref}`}
            scope={target.kind === "project"
              ? { kind: "project", projectId: target.ref, projectPath: targetItem.label }
              : { kind: "group", groupPath: target.ref }}
            {...(onUnauthorized ? { onUnauthorized } : {})}
          />
        ) : null}

        {/* Same scope as the blocks above, for the same reason. */}
        {skillRegistryEnabled && target && targetItem ? (
          <SkillBindingSection
            key={`skills:${target.kind}:${target.ref}`}
            scope={target.kind === "project"
              ? { kind: "project", ref: target.ref }
              : { kind: "group", ref: target.ref }}
            scopeLabel={targetItem.label}
            {...skillBindingFocus(searchParams)}
            {...(onUnauthorized ? { onUnauthorized } : {})}
          />
        ) : null}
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
    </>
  );
}

/** The scope a `?scope=<kind>:<ref>&label=<label>` link names, if any. */
function linkedTarget(params: URLSearchParams): { target: { kind: "project" | "group"; ref: string }; item: CredentialTargetItem } | null {
  const raw = params.get("scope") ?? "";
  const separator = raw.indexOf(":");
  const kind = raw.slice(0, separator);
  const ref = raw.slice(separator + 1).trim();
  if (separator < 0 || (kind !== "project" && kind !== "group") || !ref) return null;
  return {
    target: { kind, ref },
    item: { kind, ref, label: params.get("label")?.trim() || ref, bindingCount: 0 },
  };
}
