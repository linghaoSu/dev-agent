import type { GitLabMergeRequestDetails } from "@ci-agent/gitlab";
import { isCodingAgentAddon, type ActorIdentity, type AgentName, type MergeRequestRef, type ProjectRef, type Task, type TriggerType } from "@ci-agent/shared";

import { addonOperationRefusal, agyPatchRole } from "./coding-agent-addons.ts";
import type { AppConfig } from "./config.ts";
import type { BackendSupport } from "./ports/task-handler.ts";
import { isPinnedSubstrateReview } from "./runner-route.ts";
import type { SubstrateReviewDispatcher } from "./runtime/substrate/review-dispatch.ts";

export interface LaunchRunnerSupportInput {
  agent?: AgentName;
  trigger: TriggerType;
  project: ProjectRef;
  mergeRequest?: MergeRequestRef;
  issue?: Task["issue"];
  command?: Task["command"];
  headSha?: string;
  /** A console retry keeps the recorded approver, who can differ from the operator. */
  mrApproval?: { actor?: ActorIdentity; current?: GitLabMergeRequestDetails };
  /** 任务将带的 payload 里入队前已知的部分（上下文续接等）；用来细分支持情况、判断是否跟随上一个任务。 */
  payload?: unknown;
}

export type LaunchRunnerSupport = (input: LaunchRunnerSupportInput) => Promise<BackendSupport>;

export function createAddonRunnerSupport(
  config: Pick<AppConfig, "codingAgentAddons" | "integrationParams">,
  dispatcher?: SubstrateReviewDispatcher,
): LaunchRunnerSupport {
  return async input => {
    if (input.agent === "codex" && input.trigger === "MR_FIX_PLAN_APPROVED_IMPLEMENTATION"
      && dispatcher?.rejectsScopedMrApproval({ ...input, agent: input.agent, payload: input.payload,
        approvalActor: input.mrApproval?.actor }, input.mrApproval?.current)) {
      return { status: "rejected", reason: "本次审批不符合草稿合并请求的授权范围，请核对审批人、草稿状态、源项目、源分支和提交版本。" };
    }
    if (!isCodingAgentAddon(input.agent)) return { status: "supported" };
    const scope = { ...input, agent: input.agent, payload: input.payload };
    const native = isPinnedSubstrateReview(scope) || dispatcher?.requiresAddonRoute(scope);
    const reason = addonOperationRefusal(config, input.agent, input.trigger, native ? "substrate" : "docker", input.project, input.command);
    if (reason) return { status: "rejected", reason };
    if (agyPatchRole(config, input.agent, input.trigger, input.project)) {
      const source = input.mergeRequest?.sourceProject;
      if (!input.mergeRequest || (source && (source.id !== input.project.id || source.pathWithNamespace !== input.project.pathWithNamespace))
        || Object.keys(config.integrationParams ?? {}).length) {
        return { status: "rejected", reason: "AGY 单行候选只支持同项目 MR，且不能注入集成环境变量。" };
      }
    }
    if (native && !dispatcher?.forTask(scope).supportsScope(scope)) {
      return { status: "rejected", reason: "当前项目或任务上下文不支持此扩展的 Substrate 评审，请检查原生评审配置和续接选项。" };
    }
    if (native && Object.keys(config.integrationParams ?? {}).length) {
      return { status: "rejected", reason: "Substrate 扩展评审无法注入当前部署的集成环境变量，请联系部署管理员。" };
    }
    return { status: "supported" };
  };
}
