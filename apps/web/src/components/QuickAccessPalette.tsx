import type { ConnectedProject } from "@ci-agent/shared";
import {
  Activity,
  Bell,
  ExternalLink,
  FolderGit2,
  FolderKanban,
  FolderOpen,
  KeyRound,
  Layers,
  ListChecks,
  Moon,
  Network,
  Package,
  RefreshCw,
  Server,
  Settings,
  Star,
  Sun,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { fetchConnectedProjects, type ApprovalItem, type AuthSession, type Task } from "../api.ts";
import type { ThemeMode } from "../hooks.ts";
import { scopeSettingsLink } from "../views/settings/scope-links.ts";
import { getQuickAccessMessages, type QuickAccessMessages } from "./quick-access-i18n.ts";
import { useTaskMessages } from "./task-i18n.ts";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "./ui/command.tsx";

export interface QuickAccessShortcutEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  target?: EventTarget | null;
}

function targetInsideXterm(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object" || !("closest" in target)) {
    return false;
  }
  const element = target as { closest?: (selector: string) => unknown };
  return typeof element.closest === "function" && Boolean(element.closest(".xterm"));
}

/**
 * Matches Cmd+K (macOS) or Ctrl+K (Windows/Linux), including under non-Latin
 * input methods via `code === "KeyK"`. Lets `Ctrl+K` pass through inside an
 * interactive xterm terminal so shell kill-line (`^K`) keeps working.
 */
export function isQuickAccessShortcut(event: QuickAccessShortcutEvent): boolean {
  if (event.altKey || event.shiftKey) return false;
  if (!event.metaKey && !event.ctrlKey) return false;
  const isK = event.key.toLowerCase() === "k" || event.code === "KeyK";
  if (!isK) return false;
  if (event.ctrlKey && !event.metaKey && targetInsideXterm(event.target)) {
    return false;
  }
  return true;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform ?? "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export interface QuickAccessPageItem {
  id: string;
  label: string;
  keywords: string[];
  icon: LucideIcon;
  core: boolean;
  to?: string;
  href?: string;
  withSettingsReturn?: boolean;
  badge?: string;
}

export function buildQuickAccessPages(
  auth: Pick<AuthSession, "canManageAgentAuth" | "docsUrl" | "skillRegistryEnabled" | "user">,
  messages: QuickAccessMessages,
  options: { searching: boolean; approvalCount: number },
): QuickAccessPageItem[] {
  const all: QuickAccessPageItem[] = [
    {
      id: "page-tasks",
      label: messages.pages.tasks,
      keywords: ["任务", "tasks", "queue", "队列", "runs"],
      icon: ListChecks,
      core: true,
      to: "/tasks",
    },
    {
      id: "page-projects",
      label: messages.pages.projects,
      keywords: ["项目", "projects", "repositories", "repos", "仓库"],
      icon: FolderOpen,
      core: true,
      to: "/projects",
    },
    {
      id: "page-projects-manage",
      label: messages.pages.manageProjects,
      keywords: ["管理项目与群组", "manage", "projects", "groups", "项目", "群组", "接入"],
      icon: FolderKanban,
      core: false,
      to: "/projects/manage",
      withSettingsReturn: true,
    },
    {
      id: "page-profile-integrated",
      label: messages.pages.dependencyProfiles,
      keywords: ["依赖画像", "dependency", "profile", "integrated", "依赖"],
      icon: Network,
      core: false,
      to: "/profile/integrated",
    },
    {
      id: "page-dashboard",
      label: messages.pages.usage,
      keywords: ["用量", "usage", "token", "dashboard", "成本", "消耗"],
      icon: Activity,
      core: true,
      to: "/dashboard",
    },
    ...(auth.skillRegistryEnabled
      ? [
          {
            id: "page-skills",
            label: messages.pages.skills,
            keywords: ["技能包", "skills", "packages", "registry"],
            icon: Package,
            core: true,
            to: "/skills",
          },
        ]
      : []),
    {
      id: "page-approvals",
      label: messages.pages.approvals,
      keywords: ["待审批", "approvals", "plan", "计划", "审批"],
      icon: Bell,
      core: true,
      to: "/approvals",
      badge: options.approvalCount > 0 ? String(options.approvalCount) : undefined,
    },
    {
      id: "page-settings-personal",
      label: messages.pages.preferences,
      keywords: ["个人偏好", "偏好", "preferences", "settings", "个人设置"],
      icon: Settings,
      core: true,
      to: "/settings/personal#preferences",
      withSettingsReturn: true,
    },
    {
      id: "page-settings-credentials",
      label: messages.pages.credentials,
      keywords: ["我的凭证", "凭证", "credentials", "oauth", "token", "auth"],
      icon: KeyRound,
      core: true,
      to: "/settings/credentials",
      withSettingsReturn: true,
    },
    {
      id: "page-settings-system",
      label: auth.canManageAgentAuth ? messages.pages.systemAdmin : messages.pages.deploymentStatus,
      keywords: ["系统管理", "部署状态", "system", "admin", "deployment", "runners", "status"],
      icon: Server,
      core: true,
      to: "/settings/system",
      withSettingsReturn: true,
    },
    ...(auth.docsUrl
      ? [
          {
            id: "page-docs",
            label: messages.pages.docs,
            keywords: ["文档", "docs", "documentation", "guide", "help"],
            icon: ExternalLink,
            core: false,
            href: auth.docsUrl,
            badge: messages.badges.external,
          },
        ]
      : []),
    ...(auth.user.profileUrl
      ? [
          {
            id: "page-gitlab-profile",
            label: messages.pages.gitlabProfile,
            keywords: ["gitlab", "profile", "个人资料", "account"],
            icon: ExternalLink,
            core: false,
            href: auth.user.profileUrl,
            badge: messages.badges.external,
          },
        ]
      : []),
  ];
  return options.searching ? all : all.filter((item) => item.core);
}

export interface QuickAccessProjectItem {
  projectId: number;
  name: string;
  path: string;
  starred: boolean;
}

export const DEFAULT_RECENT_PROJECTS_LIMIT = 5;
export const DEFAULT_APPROVALS_LIMIT = 3;

export function buildQuickAccessProjects(input: {
  recentProjects: Task["project"][];
  connectedProjects?: ConnectedProject[];
  starredIds?: number[];
  searching: boolean;
}): QuickAccessProjectItem[] {
  const starredSet = new Set(input.starredIds ?? []);
  const recentOrder = new Map<number, number>();
  const byId = new Map<number, QuickAccessProjectItem>();

  input.recentProjects.forEach((project, index) => {
    if (project.id <= 0) return;
    if (!recentOrder.has(project.id)) recentOrder.set(project.id, index);
    if (!byId.has(project.id)) {
      byId.set(project.id, {
        projectId: project.id,
        name: project.pathWithNamespace.split("/").at(-1) ?? `#${project.id}`,
        path: project.pathWithNamespace,
        starred: starredSet.has(project.id),
      });
    }
  });

  for (const project of input.connectedProjects ?? []) {
    if (project.projectId <= 0) continue;
    const path = project.path ?? `#${project.projectId}`;
    const name = project.path?.split("/").at(-1) ?? `#${project.projectId}`;
    if (!byId.has(project.projectId)) {
      byId.set(project.projectId, {
        projectId: project.projectId,
        name,
        path,
        starred: starredSet.has(project.projectId),
      });
    }
  }

  const ordered = [...byId.values()].sort((a, b) => {
    if (a.starred !== b.starred) return a.starred ? -1 : 1;
    const aRecent = recentOrder.get(a.projectId);
    const bRecent = recentOrder.get(b.projectId);
    if (aRecent !== undefined && bRecent !== undefined) return aRecent - bRecent;
    if (aRecent !== undefined) return -1;
    if (bRecent !== undefined) return 1;
    return a.path.localeCompare(b.path);
  });

  return input.searching ? ordered : ordered.slice(0, DEFAULT_RECENT_PROJECTS_LIMIT);
}

export function extractQuickAccessGroups(connectedProjects?: ConnectedProject[]): string[] {
  const groups = new Set<string>();
  for (const project of connectedProjects ?? []) {
    const parts = project.path?.split("/").filter(Boolean) ?? [];
    for (let index = 1; index < parts.length; index += 1) {
      groups.add(parts.slice(0, index).join("/"));
    }
  }
  return [...groups].sort((a, b) => a.localeCompare(b));
}

export function buildQuickAccessApprovals(approvals: ApprovalItem[], searching: boolean): ApprovalItem[] {
  const ordered = [...approvals].sort((a, b) => {
    const aMine = Boolean(a.needsYourReview);
    const bMine = Boolean(b.needsYourReview);
    if (aMine !== bMine) return aMine ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  return searching ? ordered : ordered.slice(0, DEFAULT_APPROVALS_LIMIT);
}

export function buildQuickAccessTasks(tasks: Task[], searching: boolean): Task[] {
  if (!searching) return [];
  const seen = new Set<string>();
  const result: Task[] = [];
  for (const task of tasks) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    result.push(task);
  }
  return result;
}

function taskReference(task: Task): string {
  if (task.mergeRequest) return `!${task.mergeRequest.iid}`;
  if (task.issue) return `#${task.issue.iid}`;
  return task.id.slice(0, 8);
}

function taskTitle(task: Task): string {
  return task.mergeRequest?.title ?? task.issue?.title ?? task.project.pathWithNamespace;
}

function approvalTargetLabel(approval: ApprovalItem): string {
  const prefix = approval.target.kind === "merge_request" ? "!" : "#";
  const ref = `${prefix}${approval.target.iid}`;
  return approval.target.title ? `${ref} ${approval.target.title}` : ref;
}

export interface QuickAccessPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  auth: AuthSession;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onRefreshAll: () => Promise<void> | void;
  recentProjects: Task["project"][];
  tasks: Task[];
  approvals: ApprovalItem[];
  starredIds?: number[];
  settingsReturn: { pathname: string; search?: string; hash?: string };
  refreshRevision: number;
  onUnauthorized: (error: unknown) => boolean;
}

export function QuickAccessPalette({
  open,
  onOpenChange,
  auth,
  theme,
  onToggleTheme,
  onRefreshAll,
  recentProjects,
  tasks,
  approvals,
  starredIds,
  settingsReturn,
  refreshRevision,
  onUnauthorized,
}: QuickAccessPaletteProps) {
  const navigate = useNavigate();
  const messages = getQuickAccessMessages(useTaskMessages().locale);
  const [query, setQuery] = useState("");
  const [connectedProjects, setConnectedProjects] = useState<ConnectedProject[]>();
  const [loadingProjects, setLoadingProjects] = useState(false);
  const loadedKeyRef = useRef<string | null>(null);
  const cacheKey = `${auth.user.id}:${refreshRevision}`;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isQuickAccessShortcut(event)) return;
      event.preventDefault();
      onOpenChange(!open);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (open) {
      setQuery("");
    }
  }, [open]);

  useEffect(() => {
    if (loadedKeyRef.current !== cacheKey) {
      setConnectedProjects(undefined);
    }
  }, [cacheKey]);

  useEffect(() => {
    if (!open || loadedKeyRef.current === cacheKey) return;
    let live = true;
    setLoadingProjects(true);
    void (async () => {
      try {
        const result = await fetchConnectedProjects();
        if (!live) return;
        setConnectedProjects(result.projects);
        loadedKeyRef.current = cacheKey;
        if (result.pathsPending) {
          const next = await fetchConnectedProjects({ waitForPaths: true });
          if (live) setConnectedProjects(next.projects);
        }
      } catch (caught) {
        if (!live) return;
        onUnauthorized(caught);
      } finally {
        if (live) setLoadingProjects(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [cacheKey, onUnauthorized, open]);

  const searching = query.trim().length > 0;

  const pageItems = useMemo(
    () => buildQuickAccessPages(auth, messages, { searching, approvalCount: approvals.length }),
    [approvals.length, auth, messages, searching],
  );
  const projectItems = useMemo(
    () => buildQuickAccessProjects({ recentProjects, connectedProjects, starredIds, searching }),
    [connectedProjects, recentProjects, searching, starredIds],
  );
  const groupItems = useMemo(
    () => (searching ? extractQuickAccessGroups(connectedProjects) : []),
    [connectedProjects, searching],
  );
  const approvalItems = useMemo(
    () => buildQuickAccessApprovals(approvals, searching),
    [approvals, searching],
  );
  const taskItems = useMemo(
    () => buildQuickAccessTasks(tasks, searching),
    [searching, tasks],
  );

  const runAndClose = useCallback(
    (action: () => void) => {
      onOpenChange(false);
      action();
    },
    [onOpenChange],
  );

  return (
    <CommandDialog
      className="sm:max-w-lg"
      description={messages.dialogDescription}
      onOpenChange={onOpenChange}
      open={open}
      title={messages.dialogTitle}
    >
      <Command>
        <CommandInput
          onValueChange={setQuery}
          placeholder={messages.searchPlaceholder}
          value={query}
        />
        <CommandList>
          <CommandEmpty>{messages.emptyText}</CommandEmpty>

          {projectItems.length > 0 && (
            <CommandGroup
              heading={
                loadingProjects
                  ? `${searching ? messages.groups.projects : messages.groups.recentProjects} · ${messages.loadingProjects}`
                  : searching
                    ? messages.groups.projects
                    : messages.groups.recentProjects
              }
            >
              {projectItems.map((project) => (
                <CommandItem
                  key={`project-${project.projectId}`}
                  keywords={[project.path, String(project.projectId)]}
                  onSelect={() => runAndClose(() => navigate(`/profile/${project.projectId}`))}
                  value={`project ${project.projectId} ${project.path}`}
                >
                  {project.starred ? <Star aria-hidden="true" /> : <FolderGit2 aria-hidden="true" />}
                  <span className="truncate">{project.name}</span>
                  <span className="ml-auto truncate text-xs text-muted-foreground">{project.path}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}

          {groupItems.length > 0 && (
            <>
              <CommandSeparator />
              <CommandGroup heading={messages.groups.groups}>
                {groupItems.map((path) => (
                  <CommandItem
                    key={`group-${path}`}
                    keywords={[path]}
                    onSelect={() =>
                      runAndClose(() =>
                        navigate(scopeSettingsLink({ kind: "group", ref: path }), {
                          state: { settingsReturn },
                        }),
                      )
                    }
                    value={`group ${path}`}
                  >
                    <Layers aria-hidden="true" />
                    <span className="truncate">{path}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </>
          )}

          {pageItems.length > 0 && (
            <>
              {projectItems.length > 0 && <CommandSeparator />}
              <CommandGroup heading={messages.groups.pages}>
                {pageItems.map((page) => {
                  const Icon = page.icon;
                  return (
                    <CommandItem
                      key={page.id}
                      keywords={page.keywords}
                      onSelect={() =>
                        runAndClose(() => {
                          if (page.href) {
                            window.open(page.href, "_blank", "noopener,noreferrer");
                          } else if (page.to) {
                            navigate(page.to, page.withSettingsReturn ? { state: { settingsReturn } } : undefined);
                          }
                        })
                      }
                      value={`${page.label} ${page.keywords.join(" ")}`}
                    >
                      <Icon aria-hidden="true" />
                      <span>{page.label}</span>
                      {page.badge ? <CommandShortcut>{page.badge}</CommandShortcut> : null}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </>
          )}

          {approvalItems.length > 0 && (
            <>
              <CommandSeparator />
              <CommandGroup heading={messages.groups.approvals}>
                {approvalItems.map((approval) => {
                  const targetLabel = approvalTargetLabel(approval);
                  return (
                    <CommandItem
                      key={`approval-${approval.id}`}
                      keywords={[approval.project.pathWithNamespace, targetLabel, approval.task.id]}
                      onSelect={() => runAndClose(() => navigate("/approvals"))}
                      value={`approval ${approval.id} ${approval.project.pathWithNamespace} ${targetLabel}`}
                    >
                      <Bell aria-hidden="true" />
                      <span className="truncate">{targetLabel}</span>
                      <span className="ml-auto truncate text-xs text-muted-foreground">
                        {approval.needsYourReview ? `${messages.badges.needsReview} · ` : ""}
                        {approval.project.pathWithNamespace}
                      </span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </>
          )}

          {taskItems.length > 0 && (
            <>
              <CommandSeparator />
              <CommandGroup heading={messages.groups.tasks}>
                {taskItems.map((task) => {
                  const ref = taskReference(task);
                  const title = taskTitle(task);
                  return (
                    <CommandItem
                      key={`task-${task.id}`}
                      keywords={[task.id, ref, title, task.project.pathWithNamespace]}
                      onSelect={() =>
                        runAndClose(() =>
                          navigate(`/tasks?task=${encodeURIComponent(task.id)}`, {
                            state: { queueSelection: { userId: auth.user.id, taskId: task.id } },
                          }),
                        )
                      }
                      value={`task ${task.id} ${ref} ${title} ${task.project.pathWithNamespace}`}
                    >
                      <ListChecks aria-hidden="true" />
                      <span className="truncate">
                        {ref} {title}
                      </span>
                      <span className="ml-auto truncate text-xs text-muted-foreground">
                        {task.project.pathWithNamespace}
                      </span>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            </>
          )}

          <CommandSeparator />
          <CommandGroup heading={messages.groups.actions}>
            <CommandItem
              keywords={["主题", "theme", "dark", "light", "深色", "浅色", "外观"]}
              onSelect={() => runAndClose(onToggleTheme)}
              value={`action theme ${theme === "dark" ? messages.actions.switchToLight : messages.actions.switchToDark}`}
            >
              {theme === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
              <span>{theme === "dark" ? messages.actions.switchToLight : messages.actions.switchToDark}</span>
            </CommandItem>
            <CommandItem
              keywords={["刷新", "refresh", "reload", "同步"]}
              onSelect={() => runAndClose(() => void onRefreshAll())}
              value={`action refresh ${messages.actions.refreshData}`}
            >
              <RefreshCw aria-hidden="true" />
              <span>{messages.actions.refreshData}</span>
            </CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
