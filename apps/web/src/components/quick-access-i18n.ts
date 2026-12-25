export type QuickAccessLocale = "zh-CN" | "en";

export interface QuickAccessMessages {
  triggerLabel: string;
  dialogTitle: string;
  dialogDescription: string;
  searchPlaceholder: string;
  emptyText: string;
  loadingProjects: string;
  groups: {
    recentProjects: string;
    projects: string;
    groups: string;
    pages: string;
    approvals: string;
    tasks: string;
    actions: string;
  };
  pages: {
    tasks: string;
    projects: string;
    manageProjects: string;
    dependencyProfiles: string;
    usage: string;
    skills: string;
    approvals: string;
    preferences: string;
    credentials: string;
    systemAdmin: string;
    deploymentStatus: string;
    docs: string;
    gitlabProfile: string;
  };
  actions: {
    switchToLight: string;
    switchToDark: string;
    refreshData: string;
  };
  badges: {
    starred: string;
    needsReview: string;
    external: string;
  };
}

export const QUICK_ACCESS_MESSAGES: Record<QuickAccessLocale, QuickAccessMessages> = {
  "zh-CN": {
    triggerLabel: "快速访问",
    dialogTitle: "快速访问",
    dialogDescription: "搜索页面、项目、群组、任务、待审批项或快捷操作",
    searchPlaceholder: "搜索页面、项目、群组、任务或操作…",
    emptyText: "未找到匹配项",
    loadingProjects: "正在加载更多项目…",
    groups: {
      recentProjects: "最近项目",
      projects: "项目",
      groups: "群组",
      pages: "页面",
      approvals: "待审批",
      tasks: "任务",
      actions: "快捷操作",
    },
    pages: {
      tasks: "任务",
      projects: "项目",
      manageProjects: "管理项目与群组",
      dependencyProfiles: "依赖画像",
      usage: "用量",
      skills: "技能包",
      approvals: "待审批",
      preferences: "个人偏好",
      credentials: "我的凭证",
      systemAdmin: "系统管理",
      deploymentStatus: "部署状态",
      docs: "文档",
      gitlabProfile: "GitLab 个人资料",
    },
    actions: {
      switchToLight: "切换到浅色主题",
      switchToDark: "切换到深色主题",
      refreshData: "刷新当前数据",
    },
    badges: {
      starred: "星标",
      needsReview: "待我处理",
      external: "外链",
    },
  },
  en: {
    triggerLabel: "Quick access",
    dialogTitle: "Quick access",
    dialogDescription: "Search pages, projects, groups, tasks, approvals, or actions",
    searchPlaceholder: "Search pages, projects, groups, tasks, or actions...",
    emptyText: "No matching results",
    loadingProjects: "Loading more projects...",
    groups: {
      recentProjects: "Recent projects",
      projects: "Projects",
      groups: "Groups",
      pages: "Pages",
      approvals: "Approvals",
      tasks: "Tasks",
      actions: "Actions",
    },
    pages: {
      tasks: "Tasks",
      projects: "Projects",
      manageProjects: "Manage projects & groups",
      dependencyProfiles: "Dependency profiles",
      usage: "Usage",
      skills: "Skill packages",
      approvals: "Approvals",
      preferences: "Preferences",
      credentials: "My credentials",
      systemAdmin: "System administration",
      deploymentStatus: "Deployment status",
      docs: "Documentation",
      gitlabProfile: "GitLab profile",
    },
    actions: {
      switchToLight: "Switch to light theme",
      switchToDark: "Switch to dark theme",
      refreshData: "Refresh current data",
    },
    badges: {
      starred: "Starred",
      needsReview: "Needs review",
      external: "External",
    },
  },
};

export function resolveQuickAccessLocale(lang?: string): QuickAccessLocale {
  const candidate = (lang ?? (typeof document !== "undefined" ? document.documentElement.lang : "")).trim().toLowerCase();
  if (candidate.startsWith("en")) {
    return "en";
  }
  return "zh-CN";
}

export function getQuickAccessMessages(lang?: string): QuickAccessMessages {
  return QUICK_ACCESS_MESSAGES[resolveQuickAccessLocale(lang)];
}
