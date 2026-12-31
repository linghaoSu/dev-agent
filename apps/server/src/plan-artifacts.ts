import { createHash, randomBytes } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  parseAgentTranscript,
  type AgentLog,
  type AgentTranscriptItem,
  type ApprovedPlanReference,
  type Task,
} from "@ci-agent/shared";
import type { AppConfig } from "./config.ts";
import type { IssuePlanArtifact } from "./store.ts";
import { buildLocalPlannotatorProxyUrl } from "./local-plannotator.ts";
import {
  extractLatestIssuePlanWorkspaceChanges,
  renderIssuePlanWorkspaceChangesMarkdown,
} from "./workspace-changes.ts";

const execFileAsync = promisify(execFileCallback);
const PLANNOTATOR_LINK_TIMEOUT_MS = 15_000;
const INTERNAL_HOSTNAMES = new Set(["localhost", "server", "web", "redis", "postgres"]);

export interface PlanArtifactSource {
  sourcePath: string;
  markdown: string;
}

export interface PlannotatorAnnotation {
  url: string;
  json: unknown;
}

export interface UnfinishedPlanSubagent {
  action: string;
  status: string;
  timestamp: string;
  threadId?: string;
  message?: string;
  nickname?: string;
  role?: string;
}

export interface PlanArtifactPublishBlocker {
  reason: "unfinished_subagent";
  subagents: UnfinishedPlanSubagent[];
}

export interface PlanArtifactPublishDecision {
  ok: true;
  unfinishedSubagents: UnfinishedPlanSubagent[];
}

export type ExecFileLike = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

type PlanArtifactLog = Pick<AgentLog, "message" | "stream"> & Partial<Pick<AgentLog, "timestamp">>;
type NormalizedPlanArtifactLog = Pick<AgentLog, "message" | "stream" | "timestamp">;

type PlanArtifactOutputSource = "structured_plan" | "assistant" | "plain_stdout" | "stdout";

interface PlanArtifactOutputSelection {
  output: string;
  source: PlanArtifactOutputSource;
  transcriptIndex?: number;
}

type IndexedUnfinishedPlanSubagent = UnfinishedPlanSubagent & { transcriptIndex: number };

interface IndexedPlanArtifactPublishBlocker {
  reason: "unfinished_subagent";
  subagents: IndexedUnfinishedPlanSubagent[];
}

export function generateArtifactAccessToken(): string {
  return randomBytes(24).toString("base64url");
}

export function hashArtifactAccessToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function buildPublicPlanSourceUrl(publicBaseUrl: string, artifactId: string, token: string): string {
  const base = new URL(publicBaseUrl);
  base.pathname = joinUrlPath(base.pathname, "web", "plans", artifactId, "source.md");
  base.search = `?token=${encodeURIComponent(token)}`;
  base.hash = "";
  return base.toString();
}

export function planReviewUrl(
  artifact: Pick<IssuePlanArtifact, "id" | "plannotatorJson" | "plannotatorUrl" | "publicSourceUrl">,
  publicBaseUrl: string,
): string | undefined {
  const annotation = artifact.plannotatorJson;
  if (isRecord(annotation) && annotation["pending"] === true) return undefined;
  if ((isRecord(annotation) && annotation["fallback"] === true) || artifact.plannotatorUrl === artifact.publicSourceUrl) {
    return buildLocalPlannotatorProxyUrl(publicBaseUrl, artifact.id);
  }
  return artifact.plannotatorUrl;
}

export function validatePublicPlanUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("PUBLIC_BASE_URL must be a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("PUBLIC_BASE_URL must use http or https");
  }
  const hostname = url.hostname.toLowerCase();
  if (
    INTERNAL_HOSTNAMES.has(hostname) ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.startsWith("127.")
  ) {
    throw new Error("PUBLIC_BASE_URL must be externally reachable for plan annotations");
  }
}

export function validatePlannotatorUrl(value: string): void {
  validatePublicPlanUrl(value);
}

export async function writePlanArtifactSource(input: {
  config: AppConfig;
  task: Task;
  artifactId: string;
  logs: PlanArtifactLog[];
  verifiedPlan?: string;
}): Promise<PlanArtifactSource> {
  const artifactRoot = input.config.plannotatorArtifactDir ?? path.join(input.config.workspaceRoot, "plan-artifacts");
  const sourceDir = path.join(artifactRoot, input.artifactId);
  const sourcePath = path.join(sourceDir, "source.md");
  const markdown = input.verifiedPlan ?? renderPlanMarkdown(input.task, input.logs);
  await mkdir(sourceDir, { recursive: true });
  await writeFile(sourcePath, markdown, "utf8");
  return { sourcePath, markdown };
}

export async function runPlannotatorAnnotate(input: {
  executable: string;
  sourceUrl: string;
  execFile?: ExecFileLike;
}): Promise<PlannotatorAnnotation> {
  validatePublicPlanUrl(input.sourceUrl);
  const execFile = input.execFile ?? execFileAsync;
  try {
    const { stdout, stderr } = await execFile(input.executable, [
      "annotate",
      input.sourceUrl,
      "--gate",
      "--json",
      "--no-jina",
    ], {
      timeout: PLANNOTATOR_LINK_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: {
        ...process.env,
        PLANNOTATOR_REMOTE: "1",
        PLANNOTATOR_SHARE: process.env.PLANNOTATOR_SHARE ?? "enabled",
      },
    });
    return annotationFromPlannotatorOutput(stdout, stderr, input.sourceUrl);
  } catch (error) {
    const output = execErrorOutput(error);
    const annotation = annotationFromPlannotatorOutputIfPresent(output.stdout, output.stderr, input.sourceUrl);
    if (annotation) {
      return annotation;
    }
    throw new Error(`Plannotator annotate failed: ${messageFromError(error)}`);
  }
}

export function extractPlannotatorUrl(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const candidate = stringValue(value["url"]) ??
    stringValue(value["annotationUrl"]) ??
    stringValue(value["annotation_url"]) ??
    stringValue(value["webUrl"]) ??
    stringValue(value["web_url"]);
  return candidate;
}

export function extractPlannotatorUrlFromText(value: string): string | undefined {
  const cleaned = stripAnsi(value);
  const candidates = cleaned.match(/https?:\/\/[^\s<>"']+/g) ?? [];
  const validCandidates: string[] = [];
  for (const rawCandidate of candidates) {
    const candidate = rawCandidate.replace(/[),.;\]]+$/, "");
    try {
      validatePlannotatorUrl(candidate);
      validCandidates.push(candidate);
    } catch {
      // Keep looking for a usable public link.
    }
  }
  return validCandidates.find(isPlannotatorShareUrl) ?? validCandidates[0];
}

export function approvedPlanReference(task: Task): ApprovedPlanReference | undefined {
  if ((task.trigger !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION" && task.trigger !== "ISSUE_PLAN_APPROVED_IMPLEMENTATION") ||
      !isRecord(task.payload)) return;
  const pin = task.payload.approvedPlan;
  if (!isRecord(pin) || typeof pin.artifactId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(pin.artifactId) ||
      typeof pin.planHash !== "string" || !/^[a-f0-9]{64}$/.test(pin.planHash) ||
      (pin.headSha !== undefined && pin.headSha !== task.headSha) ||
      (pin.generation !== undefined && pin.generation !== task.generation)) return;
  return { artifactId: pin.artifactId, planHash: pin.planHash, archivePath: "/web/plans/" + pin.artifactId };
}

export function planHash(markdown: string): string {
  return createHash("sha256").update(markdown).digest("hex");
}

export function renderPlanMarkdown(task: Task, logs: PlanArtifactLog[]): string {
  const output = selectPlanArtifactOutput(logs).output;
  const workspaceChanges = extractLatestIssuePlanWorkspaceChanges(logs);
  const title = task.issue
    ? `# Issue #${task.issue.iid} Implementation Plan`
    : `# Merge Request !${task.mergeRequest?.iid ?? "unknown"} Fix Plan`;
  return [
    title,
    "",
    `Project: ${task.project.pathWithNamespace}`,
    `Task: ${task.id}`,
    "",
    output || "No plan output was captured.",
    "",
    ...(workspaceChanges ? renderIssuePlanWorkspaceChangesMarkdown(workspaceChanges) : []),
    ...(workspaceChanges ? [""] : []),
  ].join("\n");
}

export function extractPlanOutput(logs: PlanArtifactLog[]): string {
  return selectPlanArtifactOutput(logs).output;
}

export function getPlanArtifactPublishDecision(logs: PlanArtifactLog[]): PlanArtifactPublishDecision {
  const normalizedLogs = normalizePlanArtifactLogs(logs);
  const transcript = parseAgentTranscript(normalizedLogs);
  const blocker = getIndexedTranscriptPlanArtifactPublishBlocker(transcript);
  if (!blocker) {
    return { ok: true, unfinishedSubagents: [] };
  }
  return {
    ok: true,
    unfinishedSubagents: blocker.subagents.map(publicUnfinishedPlanSubagent),
  };
}

function selectPlanArtifactOutput(logs: PlanArtifactLog[]): PlanArtifactOutputSelection {
  const normalizedLogs = normalizePlanArtifactLogs(logs);
  const transcript = parseAgentTranscript(normalizedLogs);
  return selectTranscriptPlanArtifactOutput(transcript, logs);
}

function normalizePlanArtifactLogs(logs: PlanArtifactLog[]): NormalizedPlanArtifactLog[] {
  return logs.map((log, index) => ({
    message: log.message,
    stream: log.stream,
    timestamp: log.timestamp ?? new Date(index).toISOString(),
  }));
}

function selectTranscriptPlanArtifactOutput(
  transcript: readonly AgentTranscriptItem[],
  logs: PlanArtifactLog[],
): PlanArtifactOutputSelection {
  const assistantMessages = transcript
    .map((item, index) => ({ item, index }))
    .filter((entry): entry is { item: Extract<AgentTranscriptItem, { kind: "assistant" }>; index: number } =>
      entry.item.kind === "assistant" && entry.item.message.trim().length > 0
    );
  const finalPlan = [...assistantMessages].reverse().find((entry) => isIssuePlanOutput(entry.item.message));
  if (finalPlan) {
    return {
      output: finalPlan.item.message.trim(),
      source: "structured_plan",
      transcriptIndex: finalPlan.index,
    };
  }
  const finalAssistant = [...assistantMessages].reverse()[0];
  if (finalAssistant) {
    return {
      output: finalAssistant.item.message.trim(),
      source: "assistant",
      transcriptIndex: finalAssistant.index,
    };
  }

  const plainStdout = transcript
    .filter((item): item is Extract<AgentTranscriptItem, { kind: "raw" }> =>
      item.kind === "raw" && item.reason === "plain_text" && item.stream === "stdout"
    )
    .map((item) => item.message)
    .join("\n")
    .trim();
  if (plainStdout) {
    return {
      output: plainStdout,
      source: "plain_stdout",
    };
  }

  return {
    output: logs
      .filter((log) => log.stream === "stdout")
      .map((log) => log.message)
      .join("\n")
      .trim(),
    source: "stdout",
  };
}

export function getPlanArtifactPublishBlocker(logs: PlanArtifactLog[]): PlanArtifactPublishBlocker | undefined {
  const normalizedLogs = normalizePlanArtifactLogs(logs);
  const transcript = parseAgentTranscript(normalizedLogs);
  const blocker = getIndexedTranscriptPlanArtifactPublishBlocker(transcript);
  return blocker ? publicPlanArtifactPublishBlocker(blocker) : undefined;
}

export function getTranscriptPlanArtifactPublishBlocker(
  transcript: readonly AgentTranscriptItem[],
): PlanArtifactPublishBlocker | undefined {
  const blocker = getIndexedTranscriptPlanArtifactPublishBlocker(transcript);
  return blocker ? publicPlanArtifactPublishBlocker(blocker) : undefined;
}

function getIndexedTranscriptPlanArtifactPublishBlocker(
  transcript: readonly AgentTranscriptItem[],
): IndexedPlanArtifactPublishBlocker | undefined {
  const latestByKey = new Map<string, IndexedUnfinishedPlanSubagent>();
  transcript.forEach((item, index) => {
    if (item.kind !== "subagent") {
      return;
    }
    if (item.agents.length > 0) {
      for (const agent of item.agents) {
        const key = agent.threadId || `${item.action}:${index}`;
        if (isUnfinishedSubagentStatus(agent.status)) {
          latestByKey.set(key, {
            action: item.action,
            status: agent.status,
            timestamp: item.timestamp,
            transcriptIndex: index,
            threadId: agent.threadId,
            message: agent.message,
            nickname: agent.nickname,
            role: agent.role,
          });
        } else {
          latestByKey.delete(key);
        }
      }
      return;
    }

    const key = item.agentThreads[0] ?? `${item.action}:${index}`;
    if (isUnfinishedSubagentStatus(item.status)) {
      latestByKey.set(key, {
        action: item.action,
        status: item.status,
        timestamp: item.timestamp,
        transcriptIndex: index,
        threadId: item.agentThreads[0],
      });
    } else {
      latestByKey.delete(key);
    }
  });

  const subagents = Array.from(latestByKey.values());
  return subagents.length > 0 ? { reason: "unfinished_subagent", subagents } : undefined;
}

function publicPlanArtifactPublishBlocker(
  blocker: IndexedPlanArtifactPublishBlocker,
): PlanArtifactPublishBlocker {
  return {
    reason: blocker.reason,
    subagents: blocker.subagents.map(publicUnfinishedPlanSubagent),
  };
}

function publicUnfinishedPlanSubagent(subagent: IndexedUnfinishedPlanSubagent): UnfinishedPlanSubagent {
  return {
    action: subagent.action,
    status: subagent.status,
    timestamp: subagent.timestamp,
    threadId: subagent.threadId,
    message: subagent.message,
    nickname: subagent.nickname,
    role: subagent.role,
  };
}

function isIssuePlanOutput(message: string): boolean {
  return hasIssuePlanHeading(message) ||
    hasMergeRequestPlanHeading(message) ||
    hasAtomicTasksSection(message) ||
    hasPlannedJsonPacket(message);
}

function hasIssuePlanHeading(message: string): boolean {
  return /^#{1,4}\s+Issue Plan\s*:/im.test(message);
}

function hasMergeRequestPlanHeading(message: string): boolean {
  return /^#{1,4}\s+(?:MR|Merge Request)\s+(?:Fix\s+)?Plan\s*:/im.test(message);
}

function hasAtomicTasksSection(message: string): boolean {
  return /^#{1,4}\s+Atomic Tasks\b/im.test(message) ||
    /^\|\s*id\s*\|\s*status\s*\|\s*title\s*\|/im.test(message);
}

function hasPlannedJsonPacket(message: string): boolean {
  return /"schema_version"\s*:\s*"[^"]+"/.test(message) &&
    /"status"\s*:\s*"planned"/.test(message) &&
    /"issue_ref"\s*:/.test(message);
}

function parsePlannotatorJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("Plannotator did not return JSON output");
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch (error) {
    throw new Error(`Plannotator returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function annotationFromPlannotatorOutput(
  stdout: string,
  stderr: string,
  sourceUrl: string,
): PlannotatorAnnotation {
  const annotation = annotationFromPlannotatorOutputIfPresent(stdout, stderr, sourceUrl);
  if (annotation) {
    return annotation;
  }
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("Plannotator did not return an annotation URL");
  }
  parsePlannotatorJson(stdout);
  throw new Error("Plannotator JSON output did not include an annotation URL");
}

function annotationFromPlannotatorOutputIfPresent(
  stdout: string,
  stderr: string,
  sourceUrl: string,
): PlannotatorAnnotation | undefined {
  const parsed = parseJsonIfPresent(stdout);
  const jsonUrl = extractPlannotatorUrl(parsed);
  if (jsonUrl) {
    validatePlannotatorUrl(jsonUrl);
    return { url: jsonUrl, json: parsed };
  }
  const url = extractPlannotatorUrlFromText(`${stderr}\n${stdout}`);
  if (!url) {
    return undefined;
  }
  return {
    url,
    json: {
      url,
      sourceUrl,
      mode: "share-url",
    },
  };
}

function parseJsonIfPresent(stdout: string): unknown {
  if (!stdout.trim()) {
    return undefined;
  }
  try {
    return JSON.parse(stdout.trim()) as unknown;
  } catch {
    return undefined;
  }
}

function execErrorOutput(error: unknown): { stdout: string; stderr: string } {
  if (!isRecord(error)) {
    return { stdout: "", stderr: "" };
  }
  return {
    stdout: stringValue(error["stdout"]) ?? "",
    stderr: stringValue(error["stderr"]) ?? "",
  };
}

function messageFromError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stripAnsi(value: string): string {
  return value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

function isPlannotatorShareUrl(value: string): boolean {
  try {
    return new URL(value).hostname.toLowerCase().includes("plannotator");
  } catch {
    return false;
  }
}

function isUnfinishedSubagentStatus(status: string): boolean {
  const normalized = status.replace(/[.-]/g, "_").toLowerCase();
  return normalized === "pending" || normalized === "running" || normalized === "in_progress";
}

function joinUrlPath(basePath: string, ...parts: string[]): string {
  const base = basePath.replace(/\/+$/, "");
  const suffix = parts.map((part) => encodeURIComponent(part)).join("/");
  return `${base}/${suffix}`.replace(/^\/?/, "/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
