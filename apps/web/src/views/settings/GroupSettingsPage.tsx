import { VisualVerificationSetting } from "../../components/VisualVerificationSetting.tsx";
import { ChevronRight, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";

import { fetchConnectedProjects } from "../../api.ts";
import { CredentialBindingsSection } from "../../components/CredentialBindingsSection.tsx";
import { useTaskMessages } from "../../components/task-i18n.ts";
import { ScopeSections } from "../../components/ScopeSections.tsx";
import { GroupRows, useGroupField } from "../../components/GroupEditor.tsx";
import { ReviewAutoResolveSettingSection } from "../../components/ReviewAutoResolveSettingSection.tsx";
import { ReviewViewIgnoreRulesSection } from "../../components/ReviewViewIgnoreRulesSection.tsx";
import { ReviewViewSettingSection } from "../../components/ReviewViewSettingSection.tsx";
import { RunPreferenceSection } from "../../components/RunPreferenceSection.tsx";
import { SkillBindingSection, skillBindingFocus } from "../../components/SkillBindingSection.tsx";
import { copyText } from "../../lib/clipboard.ts";
import { scopeSettingsLink } from "./scope-links.ts";
import { useSettingsContext } from "./SettingsLayout.tsx";

function groupUrl(path: string) {
  return scopeSettingsLink({ kind: "group", ref: path });
}

function parents(path: string) {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

export function GroupBreadcrumbs({ path, fromProject = false }: { path: string; fromProject?: boolean }) {
  const { state, pathname, search, hash } = useLocation();
  const en = useTaskMessages().locale === "en";
  const targetState = fromProject ? { settingsReturn: { pathname, search, hash } } : state;
  const ancestors = fromProject ? [...parents(path), path] : parents(path);
  return <nav className="group-crumbs" aria-label={en ? "Group path" : "群组路径"}>
    <Link to="/projects">{en ? "Projects" : "项目"}</Link>
    {ancestors.map((parent) => (
      <Link key={parent} state={targetState} title={parent} to={groupUrl(parent)}>{parent.split("/").at(-1)}</Link>
    ))}
  </nav>;
}

function useChildGroups(path: string) {
  const { state } = useLocation();
  const [groups, setGroups] = useState<string[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setFailed(false);
    // The connected directory is already filtered for the signed-in user.
    // A project directly under this namespace is not itself a subgroup.
    void fetchConnectedProjects().then(({ projects }) => {
      if (!live) return;
      const children = new Set<string>();
      for (const project of projects) {
        if (!project.path?.startsWith(path + "/")) continue;
        const [child, next] = project.path.slice(path.length + 1).split("/");
        if (child && next) children.add(child);
      }
      setGroups([...children]);
    }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [attempt, path]);
  if (failed) return <p id="child-groups" role="alert">无法读取子群组。<button className="text-button" type="button" onClick={() => setAttempt(attempt + 1)}>重试</button></p>;
  return groups?.length ? <section id="child-groups" className="group-children">
    <h3>子群组</h3>
    {groups.map(child => <Link key={child} state={state} to={groupUrl(path + "/" + child)}>
      {child}<ChevronRight aria-hidden="true" size={13} />
    </Link>)}
  </section> : null;
}

export function GroupSettingsPage({ path }: { path: string }) {
  const { gitlabUserId, overview, runnersRefreshToken, skillRegistryEnabled, onUnauthorized } = useSettingsContext();
  const [params] = useSearchParams();
  const en = useTaskMessages().locale === "en";
  const { state, hash } = useLocation();
  const [revision, setRevision] = useState(0);
  const [copyStatus, setCopyStatus] = useState("");
  const activeField = useGroupField();
  const childGroups = useChildGroups(path);
  const [showMore, setShowMore] = useState(false);
  const auth = onUnauthorized ? { onUnauthorized } : {};
  const scope = { kind: "group", ref: path } as const;

  return <article className="group-settings" aria-labelledby="group-title">
    <header>
      <h2 id="group-title">{path.split("/").at(-1)}</h2>
      <Link className="text-button scope-switch" state={state} to="/projects/manage">{en ? "Switch scope" : "切换范围"}</Link>
      <p>{path} <button aria-label="复制群组路径" className="text-button" type="button"
        onClick={async () => setCopyStatus(await copyText(path) ? "已复制" : "复制失败")}><Copy size={12} /></button>
        <span role="status">{copyStatus}</span></p>
    </header>
    <details className="group-inheritance">
      <summary>{en ? "Show inheritance order" : "查看继承顺序"}</summary>
      <div><strong>{path}</strong>{en ? "This group" : "本群组"}</div>
      {parents(path).reverse().map(parent => <div key={parent}>
        <Link state={state} to={groupUrl(parent)}>{parent}</Link>{en ? "Parent group" : "上级群组"}
      </div>)}
      <div><span>{en ? "Platform" : "系统级"}</span>{en ? "Managed by administrators" : "由管理员设置"}</div>
    </details>
    <ScopeSections scope="group" skills={Boolean(skillRegistryEnabled)} subgroups={Boolean(childGroups)}>
      <GroupRows value={activeField}>
        <section id="defaults">
          <h3 className="group-default-heading">{en ? "Defaults" : "默认行为"}
            <button type="button" className="text-button group-preference-more" aria-expanded={showMore}
              onClick={() => {
                if (showMore && activeField[0].startsWith("more.") && !activeField[1]("")) return;
                setShowMore(!showMore);
              }}>{en ? (showMore ? "Hide model settings" : "More model settings") : (showMore ? "收起其他模型与推理设置" : "其他模型与推理设置")}</button>
          </h3>
          <RunPreferenceSection scope={scope} scopeLabel={path} refreshToken={runnersRefreshToken + revision} showMoreAgents={showMore}
            opencodeCatalog={overview?.agents.find(agent => agent.agent === "opencode")?.catalog?.models} {...auth} />
        </section>
        <section id="credentials">
          <h3>凭证</h3>
          <p>本群组的 Maintainer、Owner 或系统管理员可移除他人当前生效的绑定。</p>
          <CredentialBindingsSection target={scope} targetLabel={path} heading="本群组" refreshToken={runnersRefreshToken}
            onChanged={() => setRevision(value => value + 1)}
            {...(gitlabUserId !== undefined ? { currentUserId: gitlabUserId } : {})} />
        </section>
        <section id="review-settings">
          <h3>评审设置</h3>
          <p>选择后立即保存。选择「继承」可恢复上层设置。</p>
          <div className="group-setting-list">
            <ReviewViewSettingSection scope="group" groupPath={path} compact {...auth} />
            <ReviewAutoResolveSettingSection scope="group" groupPath={path} {...auth} />
            <VisualVerificationSetting scope={{ kind: "group", groupPath: path }} {...auth} />
          </div>
        </section>
        <div id="ignore-rules">
          <ReviewViewIgnoreRulesSection scope={{ kind: "group", groupPath: path }} {...auth} />
        </div>
        {skillRegistryEnabled && <SkillBindingSection scope={scope} scopeLabel={path} openBinding={hash === "#skill-binding"}
          {...skillBindingFocus(params)} {...auth} />}
        {childGroups}
      </GroupRows>
    </ScopeSections>
  </article>;
}
