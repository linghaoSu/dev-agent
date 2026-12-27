import { driver, type Alignment, type Driver, type Side } from "driver.js";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { AgentName } from "@ci-agent/shared";
import { useAgentNames } from "../../coding-agent-addons.ts";
import { copyText } from "../../lib/clipboard.ts";
import { useMediaQuery } from "../../views/review/layout.ts";
import { localSettingsReturn, projectIdValid } from "../../views/settings/scope-links.ts";
import { TaskLocaleContext, type TaskLocale } from "../task-i18n.ts";
import { accessRequest, type Permission } from "./checks.ts";

type Page = "start" | "projects" | "connection" | "binding" | "credentials" | "review";
type Position = { page: Page; projectId?: string; agent?: AgentName; verify?: true };
type Progress = Position & { credentialId?: string };

export function guidePath({ page, projectId }: Position) {
  if (page === "start") return "/tasks";
  if (page === "credentials") return "/settings/credentials";
  if (page === "projects" || !projectId || !projectIdValid(projectId)) return "/projects";
  if (page === "review") return `/tasks?project=${projectId}`;
  return `/profile/${projectId}/` + (page === "binding" ? "settings#credentials" : "connection");
}

export function guidePosition(path: string, queueProject: string | null, prior?: Progress): Progress | undefined {
  if (path === "/settings/credentials") return { ...prior, page: "credentials" };
  if (path === "/projects") return { ...(!prior?.projectId && prior), page: "projects" };
  if (path === "/tasks") return queueProject && projectIdValid(queueProject)
    ? { projectId: queueProject, page: "review" } : { page: "start" };
  const match = /^\/profile\/(\d+)(?:\/(settings|connection))?\/?$/.exec(path);
  if (!match || !projectIdValid(match[1]!)) return;
  const projectId = match[1]!;
  if (match[2] === "connection" && prior?.page === "binding") return { page: "connection", projectId };
  return {
    ...((!prior?.projectId || prior.projectId === projectId) && prior),
    projectId, page: match[2] === "settings" ? "binding" : "connection",
  };
}

export function readPosition(value: string | null, agents: AgentName[]): Position | undefined {
  if (!value) return;
  try {
    const { page, projectId, agent, verify } = JSON.parse(value);
    if (!["start", "projects", "connection", "binding", "credentials", "review"].includes(page)) return;
    if (projectId !== undefined && (typeof projectId !== "string" || !projectIdValid(projectId))) return;
    return { page, projectId, agent: agents.includes(agent) ? agent : undefined,
      ...(page === "credentials" && verify === true ? { verify: true } : {}) };
  } catch { return; }
}

export function exampleUrl(docsUrl: string, locale: TaskLocale) {
  // Self-hosted docs may predate this guide. Keep those examples in the console.
  const root = "https://linghaosu.github.io/dev-agent";
  if (![root, "https://github.com/linghaoSu/dev-agent"].includes(docsUrl?.replace(/\/$/, ""))) return;
  return root + (locale === "en" ? "" : "/zh") + "/guide/onboarding.html";
}

type Guide = Progress & {
  active: boolean;
  resume: boolean;
  start: () => void;
  restart: () => void;
  pause: () => void;
  finish: () => void;
  visit: (page: Page) => void;
  select: (agent?: AgentName, credentialId?: string, verify?: true) => void;
  example?: string;
};

const GuideContext = createContext<Guide | null>(null);
export function useGuide() {
  const guide = useContext(GuideContext);
  return guide?.active ? guide : null;
}

export function GuideProvider({ children, userId, docsUrl, empty }: {
  children: ReactNode; userId: number; docsUrl: string; empty: boolean;
}) {
  const { pathname, search, hash, state } = useLocation();
  const navigate = useNavigate();
  const agents = useAgentNames();
  // The compact shell (≤900px) has no desktop guide controls or overlay.
  const desktop = useMediaQuery("(min-width: 901px)");
  const locale = useContext(TaskLocaleContext);
  const key = "ci-agent.setup." + userId;
  const [saved, setSaved] = useState<Progress | undefined>(() => {
    try { return readPosition(localStorage.getItem(key), agents); } catch { return; }
  });
  const [active, setActive] = useState(false);
  const [completed, setCompleted] = useState(() => {
    try { return localStorage.getItem(key) === "complete"; } catch { return false; }
  });
  const resuming = useRef<string>();
  const origin = pathname === "/settings/credentials" && localSettingsReturn(state?.settingsReturn);
  const fromProject = origin && guidePosition(origin.pathname, null, saved);
  const current = guidePosition(pathname, new URLSearchParams(search).get("project"), fromProject && fromProject.projectId ? fromProject : saved);
  const { page, projectId, agent, credentialId, verify }: Progress = current ?? { page: "start" };
  useEffect(() => {
    if (!desktop) setActive(false);
    else if (!completed && !saved && empty && page === "start" && pathname === "/tasks") setActive(true);
  }, [desktop, completed, empty, page, pathname, saved]);

  useEffect(() => {
    if (!active) return;
    if (resuming.current && current && resuming.current !== guidePath(current)) return;
    resuming.current = undefined;
    if (!current || (saved?.page === "review" && pathname === "/tasks" && projectId !== saved.projectId)) {
      setActive(false);
      return;
    }
    if (saved?.page !== page || projectId !== saved.projectId) setSaved(current);
    // Keep only the route, Agent and step. Even the public credential ID stays in memory.
    try { localStorage.setItem(key, JSON.stringify({ page, projectId, agent, verify: page === "credentials" ? verify : undefined })); }
    catch { /* Storage is optional. */ }
  }, [active, pathname, search, hash, page, projectId, agent, verify, key]);

  if (!current || !desktop) return <GuideContext.Provider value={null}>{children}</GuideContext.Provider>;
  const guide: Guide = {
    ...current, active, resume: Boolean(saved), example: exampleUrl(docsUrl, locale),
    start() {
      setActive(true);
      if ((page === "start" || page === "projects") && saved && saved.page !== page) {
        resuming.current = guidePath(saved);
        navigate(resuming.current);
      } else if (page === "binding" && hash !== "#credentials") navigate(guidePath(current), { state });
    },
    restart() {
      setSaved(undefined);
      setActive(true);
      resuming.current = "/tasks";
      navigate("/tasks");
    },
    visit(target) {
      const settingsReturn = target === "binding" ? { pathname: guidePath({ page: "connection", projectId }) }
        : target === "credentials" ? { pathname, hash } : undefined;
      navigate(guidePath({ page: target, projectId }), { state: settingsReturn ? { settingsReturn } : undefined });
    },
    select(nextAgent, nextCredential, nextVerify) {
      if (agent !== nextAgent || credentialId !== nextCredential || verify !== nextVerify) {
        setSaved({ ...current, agent: nextAgent, credentialId: nextCredential, verify: nextVerify });
      }
    },
    pause() {
      resuming.current = undefined;
      setActive(false);
    },
    finish() {
      setActive(false);
      setSaved(undefined);
      setCompleted(true);
      try { localStorage.setItem(key, "complete"); } catch { /* Storage is optional. */ }
    },
  };
  return <GuideContext.Provider value={guide}>{children}</GuideContext.Provider>;
}

export function GuideButton({ resumeOnly = false }: { resumeOnly?: boolean }) {
  const guide = useContext(GuideContext);
  const en = useContext(TaskLocaleContext) === "en";
  if (!guide || (resumeOnly && (!guide.resume || guide.active))) return null;
  return <>
    {!resumeOnly && !guide.active && guide.resume && (guide.page === "start" || guide.page === "projects" || guide.page === "review") &&
      <button className="text-button guide-restart" onClick={guide.restart} type="button">{en ? "Restart guide" : "重新引导"}</button>}
    <button className="text-button guide-button" onClick={guide.active ? guide.pause : guide.start} type="button">
      {guide.active ? (en ? "Pause guide" : "暂停引导")
        : guide.resume ? (en ? "Resume guide" : "继续引导") : (en ? "Setup guide" : "接入引导")}
    </button>
  </>;
}

type Action = [label: string, run: () => void];
type Step = {
  stage: number;
  target: string;
  title: string;
  description: string;
  action?: Action;
  link?: Action;
  field?: { label: string; placeholder: string; value: string; change: (value: string) => void };
  access?: boolean;
  permission?: Permission;
  project?: string;
  side?: Side;
  align?: Alignment;
};

export function GuideStep(props: Step) {
  const guide = useGuide();
  if (!guide) return null;
  return <Popover key={[props.target, props.project ?? guide.projectId, props.permission].join(":")} {...props} guide={guide} />;
}

function Popover({ stage, target, title, description, action, link, field, side = "bottom", align = "center",
  access, guide, project, permission }: Step & { guide: Guide }) {
  const locale = useContext(TaskLocaleContext);
  const en = locale === "en";
  const [help, setHelp] = useState<"request" | "example" | "receipt">();
  const [copyStatus, setCopyStatus] = useState<boolean>();
  const reference = project ?? (guide.projectId && "#" + guide.projectId);
  const request = permission && reference ? accessRequest(reference, permission, locale) : undefined;
  const pause = en ? "Pause guide" : "暂停引导";
  const next: Action | undefined = help === "request" && request
    ? [copyStatus === undefined ? (en ? "Copy request" : "复制申请") : copyStatus ? (en ? "Copied" : "已复制")
      : (en ? "Select text to copy" : "请手动复制"), () => void copyText(request).then(setCopyStatus)]
    : help === "example" ? [en ? "See sample review" : "查看示例回执", () => setHelp("receipt")] : help ? undefined : action;
  const alternate: Action | undefined = help ? [en ? "Back" : "返回", () => setHelp(undefined)] : link;
  const handlers = useRef({ guide, next, alternate, field });
  handlers.current = { guide, next, alternate, field };
  const fieldLabel = field?.label;
  const nextLabel = next?.[0];
  const linkLabel = alternate?.[0];
  const example = guide.example;

  useEffect(() => {
    let tour: Driver | undefined;
    // Native dialogs call showModal in an effect. Anchor inside their top layer after it opens.
    const frame = requestAnimationFrame(() => {
      const element = document.querySelector<HTMLElement>(target);
      if (!element?.getClientRects().length || element.matches(":disabled")) return;
      const modal = element.closest("dialog[open]");
      if (!modal && document.querySelector("dialog[open]")) return;
      const group = stage <= 5 ? (en ? "Configure project" : "配置项目")
        : stage <= 7 ? (en ? "Authorize Agent" : "授权 Agent") : stage <= 10 ? (en ? "Verify credential and binding" : "验证凭证与绑定")
          : (en ? "First review" : "首次审查");
      tour = driver({
        animate: false, allowPageInteraction: true, allowKeyboardControl: false, overlayClickBehavior: "none",
        focus: modal || element.closest(".account-nav") ? "none" : "popover",
        overlayColor: "#131c36", overlayOpacity: 0.36, stagePadding: 6, stageRadius: 10, popoverOffset: 16,
        popoverClass: "console-guide", closeBtnLabel: pause, showProgress: true, progressText: stage + " / 11",
        showButtons: nextLabel ? ["next", "close"] : ["close"], doneBtnText: " ",
        onCloseClick: () => handlers.current.guide.pause(),
        onNextClick: () => handlers.current.next?.[1](),
        onPopoverRender(ui) {
          // Driver treats strings as HTML. Project, credential and Agent labels are plain text.
          ui.wrapper.lang = locale;
          ui.title.textContent = help === "request" ? (en ? "Ask a maintainer" : "向维护者申请")
            : help ? (en ? "Read-only example" : "只读示例") : title;
          ui.description.textContent = help === "request" && request ? request : help === "receipt"
            ? (en ? "Example only. The review for demo/web !8 reports feedback for the selected commit. Check the MR, commit and task before finishing. This example does not complete your guide."
              : "示例中，demo/web !8 的审查已回写。核对任务、提交和 MR 反馈一致后才可结束。此示例不会完成你的引导。")
            : help ? (en ? "A maintainer connects demo/web. Codex inherits a verified credential, so the author can comment /review on draft MR !8. This example creates no task."
              : "维护者接入 demo/web，Codex 已继承验证通过的凭证。作者在草稿 MR !8 评论 /review。此示例不会创建任务或消耗额度。")
            : description;
          ui.nextButton.textContent = nextLabel ?? "";
          const kicker = document.createElement("div");
          kicker.className = "guide-kicker";
          kicker.textContent = group;
          ui.title.before(kicker);
          const links = document.createElement("div");
          links.className = "guide-links";
          function button(label: string, onClick: () => void) {
            const item = document.createElement("button");
            item.type = "button";
            item.textContent = label;
            item.onclick = onClick;
            links.append(item);
          }
          if (linkLabel) button(linkLabel, () => handlers.current.alternate?.[1]());
          if (access && !help) {
            if (request) button(en ? "Request access" : "查看接入申请", () => setHelp("request"));
            const label = en ? "Try a sample" : "体验合成示例";
            if (example) {
              const sample = document.createElement("a");
              sample.textContent = label;
              sample.href = example;
              sample.target = "_blank";
              sample.rel = "noopener noreferrer";
              links.append(sample);
            } else button(label, () => setHelp("example"));
          }
          if (links.childElementCount) ui.description.after(links);
          if (fieldLabel && handlers.current.field && !help) {
            const label = document.createElement("label");
            label.className = "guide-field";
            label.textContent = fieldLabel;
            const input = document.createElement("input");
            input.autocomplete = "off";
            input.placeholder = handlers.current.field.placeholder;
            input.value = handlers.current.field.value;
            input.oninput = () => handlers.current.field?.change(input.value);
            label.append(input);
            ui.description.after(label);
          }
        },
        steps: [{ element, popover: { title: " ", description: " ", side, align } }],
      });
      tour.drive();
    });
    // Escape pauses the guide before a native dialog can cancel a login or discard a draft.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !tour?.isActive()) return;
      event.preventDefault();
      event.stopPropagation();
      handlers.current.guide.pause();
    };
    window.addEventListener("keydown", escape, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", escape, true);
      tour?.destroy();
    };
  }, [stage, target, side, align, title, description, help, access, example, nextLabel, linkLabel, fieldLabel, locale, en, pause, request]);
  return null;
}
