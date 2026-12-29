import { useEffect, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { useTaskMessages } from "./task-i18n.ts";

export function focusSettingsSection(id: string, block: "start" | "center" = "start") {
  const section = document.getElementById(id);
  if (!section) return;
  // A slot heading is a button. Keep it reachable by Tab after a deep link.
  if (section.tabIndex < 0) section.tabIndex = -1;
  section.focus({ preventScroll: true });
  const pane = section.closest<HTMLElement>(".view-scroll");
  if (!pane || getComputedStyle(pane).overflowY !== "auto") {
    section.scrollIntoView({ block });
    return;
  }
  // On desktop, scrollIntoView can also shift the viewport past the fixed header.
  const box = section.getBoundingClientRect();
  const inset = block === "center" ? Math.max(0, (pane.clientHeight - box.height) / 2)
    : parseFloat(getComputedStyle(section).scrollMarginTop) || 0;
  pane.scrollTop += box.top - pane.getBoundingClientRect().top - inset;
}

export function ScopeSections({ scope, skills, subgroups, children }: {
  scope: "group" | "project" | "directory"; skills: boolean; subgroups?: boolean; children: ReactNode;
}) {
  const en = useTaskMessages().locale === "en";
  const project = scope === "project";
  const directory = scope === "directory";
  const { hash, key } = useLocation();
  const first = directory ? "scope-directory" : "defaults";
  const [active, setActive] = useState(first);
  const items = directory ? { "scope-directory": en ? "Switch scope" : "切换范围", "project-connection": en ? "Repository setup" : "仓库接入" } : {
    defaults: project ? (en ? "Run preferences" : "运行偏好") : (en ? "Defaults" : "默认行为"),
    credentials: en ? "Credentials" : "凭证",
    "review-settings": en ? "Review settings" : "评审设置",
    ...(project ? { "project-prompt": en ? "Project prompt" : "全局 Prompt",
      "tool-environments": en ? "Tool environments" : "工具环境" } : {}),
    "ignore-rules": en ? "Ignore rules" : "忽略规则",
    ...(skills ? { "skill-binding": en ? "Slot skills" : "槽位技能" } : {}),
    ...(project ? { "profile-settings": en ? "Profile settings" : "画像设置" } : {}),
    ...(subgroups ? { "child-groups": en ? "Subgroups" : "子群组" } : {}),
  };
  // Keep bookmarks and return links intact. Local jumps only move focus.
  useEffect(() => {
    if (directory) {
      if (hash === "#project-connection") focusSettingsSection("project-connection");
    } else if (hash === "#credentials" || hash === "#ignore-rules" || (project && hash === "#tool-environments") ||
        (skills && hash === "#skill-binding")) {
      focusSettingsSection(hash.slice(1));
    }
  }, [directory, hash, key, project, skills]);
  return <div className="scope-layout">
    <nav className="scope-rail" aria-label={en
      ? (directory ? "Project management" : project ? "Project settings" : "Group settings")
      : (directory ? "项目管理分区" : project ? "项目设置分区" : "群组设置分区")}>
      {Object.entries(items).map(([id, label]) => <button key={id} type="button" aria-controls={id}
        aria-current={(active in items ? active : first) === id ? "location" : undefined}
        onClick={() => focusSettingsSection(id)}>{label}</button>)}
    </nav>
    <div className={directory ? "scope-sections" : "group-settings scope-sections"} onFocusCapture={event => {
      const target = event.target.closest(".scope-sections > [id]");
      if (target) setActive(target.id);
    }}>{children}</div>
  </div>;
}
