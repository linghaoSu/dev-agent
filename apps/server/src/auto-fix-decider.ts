import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AgentRunner } from "@ci-agent/runner";
import type { AgentName, MergeRequestRef, ProjectRef, TaskStatus } from "@ci-agent/shared";
import type { AutoFixSourceSummary } from "./auto-fix-payload.ts";
import type { AppConfig } from "./config.ts";
import {
  assertInjectionUnderEnforce,
  MissingCredentialInjectionError,
  resolveCredentialInjection,
  type CredentialInjection,
  type MissingCredentialInjectionCause,
} from "./credential-injection.ts";
import type { CredentialResolution } from "./credential-resolver.ts";
import { groupPathFromProjectPath, resolveRunPreference } from "./preference-resolver.ts";
import { runnerEnvForMergeRequest, runnerExecutables, runnerImageForAgent, runnerVolumeMounts } from "./runner-options.ts";
import type { CreateAuditEventInput, TaskStore } from "./store.ts";
import { extractBalancedJsonObjects, extractFencedJsonBlocks } from "./json-extraction.ts";

export type MergeRequestAutoFixSourceSummary = AutoFixSourceSummary;

export interface ActiveMergeRequestAutoFixTaskSummary {
  id: string;
  status: TaskStatus;
  createdAt: string;
  source?: MergeRequestAutoFixSourceSummary;
}

export interface MergeRequestAutoFixDecisionInput {
  project: ProjectRef;
  mergeRequest: MergeRequestRef;
  headSha: string;
  source: MergeRequestAutoFixSourceSummary;
  activeAutoFixTasks: ActiveMergeRequestAutoFixTaskSummary[];
}

export interface MergeRequestAutoFixDecision {
  shouldFix: boolean;
  shouldSupersedeActiveFix: boolean;
  reason: string;
}

export interface MergeRequestAutoFixDecider {
  decide(input: MergeRequestAutoFixDecisionInput): Promise<MergeRequestAutoFixDecision>;
}

export const permissiveMergeRequestAutoFixDecider: MergeRequestAutoFixDecider = {
  async decide(input) {
    return {
      shouldFix: true,
      shouldSupersedeActiveFix: input.activeAutoFixTasks.length > 0,
      reason: "permissive fallback",
    };
  },
};

/**
 * 无触发者的 system 层解析。入参不带 explicit / actorless——actorless 由 index.ts
 * 的闭包固定为 true，调用点无从关闭。
 */
export interface AutoFixDeciderCredentialResolver {
  (input: { agent: AgentName; projectId: number; projectPath: string }): Promise<CredentialResolution>;
}

export type AutoFixDeciderStore = Pick<TaskStore, "createAuditEvent" | "listRunPreferences" | "getCredential">;

export interface AutoFixDeciderLogger {
  info(msg: string): void;
  warn(obj: unknown, msg: string): void;
}

export function createRunnerMergeRequestAutoFixDecider(input: {
  config: AppConfig;
  runner: AgentRunner;
  store: AutoFixDeciderStore;
  resolveCredential: AutoFixDeciderCredentialResolver;
  logger?: AutoFixDeciderLogger;
}): MergeRequestAutoFixDecider {
  const { config, runner, store, resolveCredential, logger } = input;
  const fallbackAgent = config.autoFixDecisionAgent ?? config.defaultAgent;
  return {
    async decide(decisionInput) {
      const project = decisionInput.project;
      let decisionAgent = fallbackAgent;
      try {
        const preference = await resolveRunPreference({
          store,
          scope: {
            projectId: String(project.id),
            ...(groupPathFromProjectPath(project.pathWithNamespace)
              ? { groupPath: groupPathFromProjectPath(project.pathWithNamespace) }
              : {}),
          },
          fallbackAgent,
        });
        decisionAgent = preference.agent;
      } catch (error) {
        logger?.warn({ err: error }, "auto-fix decision preference resolution failed; using the deployment default agent");
      }

      let resolution: CredentialResolution;
      try {
        resolution = await resolveCredential({
          agent: decisionAgent,
          projectId: project.id,
          projectPath: project.pathWithNamespace,
        });
      } catch (error) {
        // 解析器只把 GitLab 成员查询不可用转成 denied；store 抛错会原样透出。
        // 不再「不注入、挂全局凭证」继续判定：本次不修，下一个触发事件会重新判定。
        logger?.warn({ err: error }, "auto-fix decision credential resolution failed; not fixing this time");
        return credentialLookupErrorDecision();
      }
      if (!resolution.ok) {
        await store.createAuditEvent(deniedAuditInput({
          decisionInput,
          resolution,
          agent: decisionAgent,
        })).catch(() => undefined);
        logger?.info(
          `auto-fix 判定的凭证解析被拒：reason=${resolution.reason} agent=${decisionAgent} projectId=${project.id}`,
        );
        return {
          shouldFix: false,
          shouldSupersedeActiveFix: false,
          // 不带 CredentialDeniedReason：该串经 recordIgnoredMergeRequestAutoFix
          // 落进任务 errorMessage，而任务详情对项目 REPORTER+ 可读，会把
          // 「某人被停用 / 丢了访问权限」这类他人权限事实外泄。具体 reason 只进
          // 上面的日志与 credential_denied 审计。
          reason: "credential scope denied",
        };
      }

      let injection: CredentialInjection | undefined;
      try {
        injection = await resolveCredentialInjection({
          config,
          agent: decisionAgent,
          credentialId: resolution.credentialId,
          getCredential: (id) => store.getCredential(id),
        });
      } catch (error) {
        // 查询失败 ≠ 无凭证，但也不再以全局凭证起决策容器：本次不修。
        logger?.warn({ err: error }, "auto-fix decision credential lookup failed; not fixing this time");
        return credentialLookupErrorDecision();
      }
      try {
        // 本路径没有 provider 路由，容器里没有任何 provider 代理 env，
        // 走的恒是原生路由——故显式传 "default"，让 copilot 凭证（无 hostDir、
        // 令牌只能经代理注入）在这里被拦下，而不是让决策容器以完全未登录的
        // CLI 跑起来、最后以 runner 退出码伪装成崩溃。
        assertInjectionUnderEnforce(injection, "default");
      } catch (error) {
        if (error instanceof MissingCredentialInjectionError) {
          logger?.warn({ err: error }, error.message);
          await store.createAuditEvent(injectionDeniedAuditInput({
            decisionInput,
            agent: decisionAgent,
            credentialId: resolution.credentialId,
            reason: error.reason,
          })).catch(() => undefined);
          return {
            shouldFix: false,
            shouldSupersedeActiveFix: false,
            reason: "credential scope denied",
          };
        }
        throw error;
      }
      await store.createAuditEvent(usedAuditInput({
        decisionInput,
        resolution,
        agent: decisionAgent,
      })).catch(() => undefined);

      return runDecision({
        config,
        runner,
        decisionInput,
        decisionAgent,
        injection,
      });
    },
  };
}

/**
 * 凭证解析 / 注入查询抛错时的判定。该串经 recordIgnoredMergeRequestAutoFix 落进任务
 * errorMessage（项目 REPORTER+ 可读），故不带错误原文。auto-fix 由事件驱动，下一个
 * 触发事件会重新判定，不需要额外重试。
 */
export const AUTO_FIX_CREDENTIAL_LOOKUP_ERROR_REASON =
  "credential gate / injection lookup error（凭证门禁 / 凭证注入查询异常，本次不自动修复）";

function credentialLookupErrorDecision(): MergeRequestAutoFixDecision {
  return { shouldFix: false, shouldSupersedeActiveFix: false, reason: AUTO_FIX_CREDENTIAL_LOOKUP_ERROR_REASON };
}

function deniedAuditInput(input: {
  decisionInput: MergeRequestAutoFixDecisionInput;
  resolution: Extract<CredentialResolution, { ok: false }>;
  agent: AgentName;
}): CreateAuditEventInput {
  const { decisionInput, resolution, agent } = input;
  return {
    action: "credential_denied",
    source: "system",
    projectId: decisionInput.project.id,
    mergeRequestIid: decisionInput.mergeRequest.iid,
    // 字段名与 credential-gate.ts 的 result JSON 逐字一致：AuditTimeline.tsx
    // 按同一套键渲染中文。该路径没有 task 行，故不能复用那边的构造函数。
    result: JSON.stringify({
      reason: resolution.reason,
      retryable: resolution.retryable,
      requestedAgent: agent,
      exclusions: resolution.exclusions,
    }),
  };
}

/**
 * 解析命中了凭证、但它在本路径上无法注入（copilot 凭证走原生路由 / 未配
 * CREDENTIALS_ROOT_HOST）。`reason` 取 MissingCredentialInjectionCause，与
 * CredentialDeniedReason 是两套取值，故另用 `injectionCause` 键，避免污染
 * 按 reason 聚合的口径。
 */
function injectionDeniedAuditInput(input: {
  decisionInput: MergeRequestAutoFixDecisionInput;
  agent: AgentName;
  credentialId: string;
  reason: MissingCredentialInjectionCause;
}): CreateAuditEventInput {
  const { decisionInput, agent, credentialId, reason } = input;
  return {
    action: "credential_denied",
    source: "system",
    projectId: decisionInput.project.id,
    mergeRequestIid: decisionInput.mergeRequest.iid,
    credentialId,
    result: JSON.stringify({
      injectionCause: reason,
      retryable: false,
      requestedAgent: agent,
    }),
  };
}

function usedAuditInput(input: {
  decisionInput: MergeRequestAutoFixDecisionInput;
  resolution: Extract<CredentialResolution, { ok: true }>;
  agent: AgentName;
}): CreateAuditEventInput {
  const { decisionInput, resolution, agent } = input;
  return {
    action: "credential_used",
    source: "system",
    projectId: decisionInput.project.id,
    mergeRequestIid: decisionInput.mergeRequest.iid,
    credentialId: resolution.credentialId,
    result: JSON.stringify({
      source: resolution.source,
      ownerUsername: resolution.ownerUsername,
      agent,
      method: resolution.method,
    }),
  };
}

async function runDecision(input: {
  config: AppConfig;
  runner: AgentRunner;
  decisionInput: MergeRequestAutoFixDecisionInput;
  decisionAgent: AgentName;
  /** 必填：决策容器只挂解析出的凭证目录，不再有全局凭证回落。 */
  injection: CredentialInjection;
}): Promise<MergeRequestAutoFixDecision> {
  const { config, runner, decisionInput, decisionAgent, injection } = input;
  const workspaceHostPath = await mkdtemp(path.join(os.tmpdir(), "ci-agent-auto-fix-decision-"));
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    const exitCode = await runner.executePrompt({
      taskId: `auto-fix-decision-${Date.now()}`,
      agent: decisionAgent,
      prompt: buildMergeRequestAutoFixDecisionPrompt(decisionInput),
      projectPath: decisionInput.project.pathWithNamespace,
      sourceBranch: decisionInput.mergeRequest.sourceBranch,
      runnerImage: runnerImageForAgent(config, decisionAgent),
      env: runnerEnvForMergeRequest(config, injection),
      executables: runnerExecutables(config),
      volumeMounts: runnerVolumeMounts(config, {
        agent: decisionAgent,
        credentialInjection: { hostDir: injection.hostDir },
      }),
      workspaceHostPath,
    }, {
      onStdout: (line) => stdout.push(line),
      onStderr: (line) => stderr.push(line),
    });
    if (exitCode !== 0) {
      return {
        shouldFix: false,
        shouldSupersedeActiveFix: false,
        reason: `auto-fix decision runner exited with code ${exitCode}`,
      };
    }
    return parseMergeRequestAutoFixDecision(stdout.join("\n"));
  } catch (error) {
    return {
      shouldFix: false,
      shouldSupersedeActiveFix: false,
      reason: `auto-fix decision failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    await rm(workspaceHostPath, { recursive: true, force: true }).catch(() => undefined);
    void stderr;
  }
}

export function buildMergeRequestAutoFixDecisionPrompt(input: MergeRequestAutoFixDecisionInput): string {
  return [
    "You are a lightweight gate for an automated GitLab merge request fix workflow.",
    "Decide whether the newly added MR comment asks for code, test, config, documentation, or behavior changes that should start a new automated fix.",
    "",
    "Return only a JSON object with this exact shape:",
    "{\"shouldFix\":boolean,\"shouldSupersedeActiveFix\":boolean,\"reason\":\"short reason\"}",
    "",
    "Rules:",
    "- Set shouldFix=true only when the new comment is an actionable change request for the MR.",
    "- Set shouldFix=false for ordinary discussion, questions, acknowledgements, compliments, status chatter, or non-actionable explanations.",
    "- If activeAutoFixTasks is empty, shouldSupersedeActiveFix must be false.",
    "- If activeAutoFixTasks is not empty, set shouldSupersedeActiveFix=true only when the new actionable request should replace the active fix attempt.",
    "- If the new comment is only a duplicate, clarification without new work, or can wait for the active fix result, set shouldSupersedeActiveFix=false.",
    "- When uncertain, prefer shouldFix=false to avoid unnecessary automated code changes.",
    "",
    "Input JSON:",
    JSON.stringify({
      project: input.project,
      mergeRequest: input.mergeRequest,
      headSha: input.headSha,
      newComment: input.source,
      activeAutoFixTasks: input.activeAutoFixTasks,
    }, null, 2),
  ].join("\n");
}

export function parseMergeRequestAutoFixDecision(output: string): MergeRequestAutoFixDecision {
  for (const candidate of jsonCandidates(output).reverse()) {
    const parsed = parseJsonObject(candidate);
    const decision = decisionFromUnknown(parsed);
    if (decision) {
      return decision;
    }
  }
  return {
    shouldFix: false,
    shouldSupersedeActiveFix: false,
    reason: "auto-fix decision output did not contain a valid JSON decision",
  };
}

function decisionFromUnknown(value: unknown): MergeRequestAutoFixDecision | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.shouldFix === "boolean" && typeof value.shouldSupersedeActiveFix === "boolean") {
    return {
      shouldFix: value.shouldFix,
      shouldSupersedeActiveFix: value.shouldSupersedeActiveFix,
      reason: typeof value.reason === "string" && value.reason.trim()
        ? value.reason.trim().slice(0, 500)
        : "auto-fix decision returned no reason",
    };
  }
  const nestedText = [
    value.text,
    value.message,
    value.output,
    value.result,
    Array.isArray(value.content) ? value.content.map((item) => isRecord(item) ? item.text : undefined).join("\n") : undefined,
  ].filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  for (const text of nestedText) {
    for (const candidate of jsonCandidates(text).reverse()) {
      const decision = decisionFromUnknown(parseJsonObject(candidate));
      if (decision) {
        return decision;
      }
    }
  }
  return undefined;
}

function jsonCandidates(output: string): string[] {
  const raw: string[] = [];
  raw.push(...extractFencedJsonBlocks(output));
  raw.push(...extractBalancedJsonObjects(output));
  return raw;
}

function parseJsonObject(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
