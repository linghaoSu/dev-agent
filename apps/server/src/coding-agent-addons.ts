import { ADDON_OPERATIONS, isCodingAgentAddon, type AddonCapabilities, type AddonOperation, type AgentName,
  type CodingAgentAddonId, type ProjectRef, type Task, type TriggerType } from "@ci-agent/shared";
import { z } from "zod";
import { pilotSchema, pinnedImage, validAddonPilot } from "./addon-pilot.ts";

import type { AppConfig } from "./config.ts";
import { AGENT_NAMES } from "./default-agent.ts";
import { isPinnedSubstrateReview, savedRunnerRoute } from "./runner-route.ts";
import { triggerTraits } from "./trigger-traits.ts";

const scopedProject = z.object({
  projectId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  projectPath: z.string().regex(/^[a-zA-Z0-9_-][\w.-]*(?:\/[a-zA-Z0-9_-][\w.-]*)+$/),
}).strict();
const addon = z.object({
  id: z.custom<CodingAgentAddonId>(isCodingAgentAddon),
  serviceId: z.string().regex(/^[a-z][a-z0-9.-]{0,62}$/).optional(),
  displayName: z.string().trim().min(1).max(64),
  image: pinnedImage,
  substrateAnthropicImage: pinnedImage.optional(),
  substrateGeminiImage: pinnedImage.optional(),
  dockerGeminiReview: z.boolean().optional(),
  approvedMrPatch: scopedProject.optional(),
  substrateGeminiSession: scopedProject.extend({ image: pinnedImage }).strict().optional(),
  pilot: pilotSchema.optional(),
  operations: z.array(z.enum(ADDON_OPERATIONS)).min(1).max(ADDON_OPERATIONS.length)
    .refine(values => new Set(values).size === values.length).optional(),
  login: z.array(z.enum(["apikey", "json", "interactive"])).min(1).max(3).refine(values => new Set(values).size === values.length),
}).strict()
  .refine(validAddonPilot, { path: ["pilot"] })
  .refine(entry => entry.dockerGeminiReview === undefined || (entry.id === "addon-agy" &&
    (!entry.operations || entry.operations.includes("review"))), { path: ["dockerGeminiReview"] })
  // Never combine the proposal-only route with general container write or session permissions.
  .refine(entry => !entry.approvedMrPatch || (entry.id === "addon-agy"
    && entry.operations?.length === 1 && entry.operations[0] === "review"), { path: ["approvedMrPatch"] })
  .refine(entry => !entry.substrateGeminiSession || (entry.id === "addon-agy" && entry.substrateGeminiImage
    && entry.operations?.includes("review")
    && ![entry.image, entry.substrateGeminiImage].some(image =>
      image.split("@")[1] === entry.substrateGeminiSession!.image.split("@")[1])), { path: ["substrateGeminiSession"] })
  .refine(entry => entry.id !== "addon-agy" || !entry.login.includes("json"), { path: ["login"] })
  .refine(entry => entry.id === "addon-agy" ? !entry.substrateAnthropicImage : !entry.substrateGeminiImage,
    { path: ["substrate"] });

export type CodingAgentAddon = z.infer<typeof addon>;

export class AddonConfigError extends Error {}

export function parseCodingAgentAddons(raw: string | undefined, defaultAgent?: string): CodingAgentAddon[] {
  let input: unknown;
  try {
    input = raw?.trim() ? JSON.parse(raw) : [];
  } catch {
    throw new AddonConfigError("CODING_AGENT_ADDONS must be a JSON array");
  }
  if (!Array.isArray(input)) throw new AddonConfigError("CODING_AGENT_ADDONS must be a JSON array");
  const entries: CodingAgentAddon[] = [];
  const errors = new Set<string>();
  const ids = new Set<string>();
  for (const [index, entry] of input.entries()) {
    const at = "CODING_AGENT_ADDONS[" + index + "]";
    // Diagnose duplicates even when one of the entries also has a bad image or login.
    if (isCodingAgentAddon(entry?.id)) {
      if (ids.has(entry.id)) errors.add(at + ".id: duplicate ID");
      ids.add(entry.id);
    }
    const parsed = addon.safeParse(entry);
    if (parsed.success) entries.push(parsed.data);
    else for (const { path: [field] } of parsed.error.issues) {
      // Raw values and Zod messages can contain credentials or private registry names.
      if (field === "login") errors.add(at + ".login: missing, duplicate or unsupported adapter login method");
      else if (field === "serviceId") errors.add(at + ".serviceId: invalid service identity");
      else if (field === "pilot") errors.add(at + ".pilot: invalid project or release approval, check the approved receipt before switching");
      else if (field === "operations") errors.add(at + ".operations: empty, duplicate or unsupported operation");
      else if (field === "image" || field === "substrateAnthropicImage" || field === "substrateGeminiImage") {
        errors.add(at + "." + field + ": missing image or invalid SHA-256 pin");
      } else if (field === "substrate") errors.add(at + ": incompatible Substrate image type");
      else errors.add(at + (field ? "." + field : "") + ": invalid or unknown field");
    }
  }
  if (isCodingAgentAddon(defaultAgent) && !ids.has(defaultAgent)) {
    errors.add("DEFAULT_AGENT must name an installed coding agent addon");
  }
  if (errors.size) throw new AddonConfigError([...errors].join("\n"));
  return entries;
}

export function configuredAgents(config: Pick<AppConfig, "codingAgentAddons">): AgentName[] {
  return [...AGENT_NAMES, ...(config.codingAgentAddons ?? []).map(entry => entry.id)];
}

export function codingAgentAddon(config: Pick<AppConfig, "codingAgentAddons">, id: AgentName) {
  const entry = config.codingAgentAddons?.find(entry => entry.id === id);
  if (entry?.pilot && !validAddonPilot(entry)) throw new AddonConfigError("Addon pilot approval does not match the selected release");
  return entry;
}

/** Only ordinary Docker MR reviews opt into the AGY task-token protocol. */
export function usesDockerGeminiReview(config: Pick<AppConfig, "codingAgentAddons">, task: Task): boolean {
  return task.agent === "addon-agy" && !!task.mergeRequest && !task.privateReviewQuestion &&
    (task.trigger === "MR_ASSIGNED_REVIEW" || task.trigger === "SLASH_REVIEW") &&
    !isPinnedSubstrateReview(task) && savedRunnerRoute(task) !== "ax" &&
    codingAgentAddon(config, task.agent)?.dockerGeminiReview === true;
}

/** A task-detail terminal is a separate scoped role. It grants no general session or publication capability. */
export function agyTerminalImage(config: Pick<AppConfig, "codingAgentAddons">, project: ProjectRef) {
  const entry = codingAgentAddon(config, "addon-agy");
  const scope = entry?.substrateGeminiSession;
  if (scope?.projectId === project.id && scope.projectPath === project.pathWithNamespace &&
      substrateAddonGateway(entry)?.gateway === "gemini-apikey") return scope.image;
}

export function agyPatchRole(config: Pick<AppConfig, "codingAgentAddons">, agent: AgentName | undefined,
  trigger: TriggerType, project?: ProjectRef): "plan" | "publish" | undefined {
  if (agent !== "addon-agy" || !project) return;
  const scope = codingAgentAddon(config, agent)?.approvedMrPatch;
  if (!scope || scope.projectId !== project.id || scope.projectPath !== project.pathWithNamespace) return;
  if (trigger === "MR_FIX_PLAN") return "plan";
  if (trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION") return "publish";
}

export const addonCredentialMessages = {
  addon_unavailable: "扩展不可用，请管理员检查 CODING_AGENT_ADDONS、Runner 配置和镜像中的 /usr/local/bin/dev-agent-addon",
  addon_service_changed: "扩展的授权服务已变更，请新建凭证，重新授权并绑定",
  addon_login_changed: "扩展的登录方式已变更，请新建凭证，重新授权并绑定",
};

export function addonCredentialIssue(config: Pick<AppConfig, "codingAgentAddons">,
  credential: { agent?: AgentName; method: string; addonServiceId?: string; addonLoginMethod?: string }): keyof typeof addonCredentialMessages | undefined {
  if (!isCodingAgentAddon(credential.agent)) return;
  const installed = codingAgentAddon(config, credential.agent);
  if (!installed) return "addon_unavailable";
  if (installed.serviceId !== credential.addonServiceId) return "addon_service_changed";
  // Old OAuth rows do not identify a login path. An import could later have been renewed
  // interactively, so even the original create event cannot safely disambiguate them.
  const compatible = credential.method === "apikey" ? installed.login.includes("apikey")
    : credential.method === "oauth" && installed.login.some(method => method !== "apikey" &&
      (credential.addonLoginMethod === undefined || method === credential.addonLoginMethod));
  if (!compatible) return "addon_login_changed";
}

// The review gateway and its operator probe must use the same fixed service origins.
export const REVIEW_API_KEY_ORIGINS = {
  "claude-apikey": "https://api.anthropic.com",
  "gemini-apikey": "https://generativelanguage.googleapis.com",
} as const;

export function substrateAddonGateway(entry: CodingAgentAddon | undefined) {
  if (entry?.operations && !entry.operations.includes("review")) return;
  if (entry?.substrateGeminiImage) return { gateway: "gemini-apikey" as const, image: entry.substrateGeminiImage };
  if (entry?.substrateAnthropicImage) return { gateway: "claude-apikey" as const, image: entry.substrateAnthropicImage };
}

/** A declaration can narrow the adapter contract, never enable a new native route. */
export function addonCapabilities(entry: CodingAgentAddon, nativeReviewEnabled: boolean): AddonCapabilities {
  return {
    docker: entry.operations ?? ADDON_OPERATIONS,
    substrate: nativeReviewEnabled && substrateAddonGateway(entry) ? ["review"] : [],
  };
}

function addonOperation(trigger: TriggerType): AddonOperation | undefined {
  switch (trigger) {
    case "SESSION_CLOSE": // Cleanup must remain possible after disabling an adapter.
    case "MR_REVIEW_VIEW_HOVER":
    case "PROFILE_DEPENDENCY_SCAN":
    case "SKILL_COMMAND":
      return;
    case "SESSION_OPEN":
    case "SESSION_ASK":
      return "session";
    case "MR_FIX_PLAN":
    case "MR_FIX_PLAN_REVISED":
    case "ISSUE_ASSIGNED_PLAN":
    case "ISSUE_PLAN_REVISED":
      return "implementation";
    default:
      return triggerTraits(trigger).writesToRepo ? "implementation" : "review";
  }
}

const operationLabels = { review: "评审", implementation: "实施", session: "交互会话" };

export const agyIssueLoginRequired = "AGY 只读 Issue 规划需要绑定已验证的 Google 交互登录凭证。";

// Only the explicit comment opts in. Keep label-driven planning and approvals on their existing routes.
export function isAgyIssuePlan(task: Pick<Task, "trigger" | "command"> & { agent?: AgentName }): boolean {
  return task.trigger === "ISSUE_ASSIGNED_PLAN" && task.agent === "addon-agy" &&
    task.command?.kind === "issue-plan" && task.command.agent === task.agent;
}

export function addonOperationRefusal(config: Pick<AppConfig, "codingAgentAddons">,
  agent: AgentName | undefined, trigger: TriggerType, backend: keyof AddonCapabilities, project?: ProjectRef,
  command?: Task["command"]): string | undefined {
  if (!isCodingAgentAddon(agent)) return;
  const issuePlan = isAgyIssuePlan({ agent, trigger, command });
  const operation = issuePlan ? "review" : addonOperation(trigger);
  if (!operation) return;
  const entry = codingAgentAddon(config, agent);
  if (!entry) return addonCredentialMessages.addon_unavailable;
  if (issuePlan && !entry.login.includes("interactive")) return "AGY 只读 Issue 规划需要启用 Google 交互式登录。";
  if (agyPatchRole(config, agent, trigger, project) && (backend === "docker" || entry.substrateGeminiImage)) return;
  const capabilities = addonCapabilities(entry, true);
  if (backend === "substrate" && !issuePlan && trigger !== "MR_ASSIGNED_REVIEW" && trigger !== "SLASH_REVIEW") {
    return `Substrate 扩展仅支持指派首评和 /review，无法使用 ${agent} 执行此${operationLabels[operation]}操作。`;
  }
  if (!capabilities[backend].includes(operation)) {
    if (backend === "substrate" && capabilities.docker.includes("review")) {
      return `未为 ${agent} 配置兼容的 Substrate 评审镜像，请联系部署管理员。`;
    }
    return `${agent} 在 ${backend === "docker" ? "Docker" : "Substrate"} 未启用${operationLabels[operation]}，请联系部署管理员检查 operations。`;
  }
}
