import type { GitLabWebhookPayload } from "@ci-agent/shared";

export interface AutoFixSourceSummary {
  kind: "discussion" | "note" | string;
  discussionId?: string;
  noteId?: string;
  noteBody?: string;
  authorUsername?: string;
  type?: string;
  resolvable?: boolean;
  resolved?: boolean;
  filePath?: string;
  line?: number;
}

export interface AutoFixPayloadSummary {
  source: AutoFixSourceSummary;
  sources: AutoFixSourceSummary[];
  pipeline?: {
    id?: string;
    url?: string;
    retry?: string;
    failedJobs: Array<{
      id?: string;
      name?: string;
      stage?: string;
      webUrl?: string;
      traceSummary?: string;
    }>;
  };
}

export function autoFixFromTaskPayload(payload: unknown): AutoFixPayloadSummary | undefined {
  if (!isRecord(payload) || !isRecord(payload["autoFix"]) || !isRecord(payload["autoFix"]["source"])) {
    return undefined;
  }
  const autoFix = payload["autoFix"];
  const source = autoFixSourceFromUnknown(autoFix["source"]);
  if (!source) {
    return undefined;
  }
  const sourceCandidates = Array.isArray(autoFix["sources"]) ? autoFix["sources"] : [autoFix["source"]];
  const sources = appendUniqueAutoFixSources(
    sourceCandidates
      .map(autoFixSourceFromUnknown)
      .filter((item): item is AutoFixSourceSummary => item !== undefined),
    source,
  );
  const pipeline = autoFixPipelineFromUnknown(autoFix["pipeline"]);
  return {
    source,
    sources,
    ...(pipeline ? { pipeline } : {}),
  };
}

export function aggregateAutoFixPayload(
  currentPayload: unknown,
  input: {
    webhookPayload: GitLabWebhookPayload;
    source: AutoFixSourceSummary;
    decision?: unknown;
    processAfter?: string;
  },
): unknown {
  const payload = isRecord(currentPayload) ? currentPayload : {};
  const autoFix = isRecord(payload["autoFix"]) ? payload["autoFix"] : {};
  const sources = Array.isArray(autoFix["sources"]) ? autoFix["sources"] : (
    isRecord(autoFix["source"]) ? [autoFix["source"]] : []
  );
  return {
    ...payload,
    webhook: input.webhookPayload,
    autoFix: {
      ...autoFix,
      source: input.source,
      sources: appendUniqueAutoFixSources(
        sources
          .map(autoFixSourceFromUnknown)
          .filter((item): item is AutoFixSourceSummary => item !== undefined),
        input.source,
      ),
      ...(input.processAfter ? { debounceUntil: input.processAfter } : {}),
      ...(input.decision ? { decision: input.decision } : {}),
    },
  };
}

export function isCommentAutoFixSource(source: { kind: string }): boolean {
  return source.kind === "discussion" || source.kind === "note";
}

export function autoFixSourceKey(source: AutoFixSourceSummary): string {
  return [
    source.kind,
    source.discussionId ?? "",
    source.noteId ?? "",
    source.noteBody ?? "",
    source.authorUsername ?? "",
    source.type ?? "",
    source.filePath ?? "",
    source.line === undefined ? "" : String(source.line),
  ].join("\0");
}

function appendUniqueAutoFixSources(
  sources: AutoFixSourceSummary[],
  source: AutoFixSourceSummary,
): AutoFixSourceSummary[] {
  const key = autoFixSourceKey(source);
  if (sources.some((item) => autoFixSourceKey(item) === key)) {
    return sources;
  }
  return [...sources, source];
}

function autoFixSourceFromUnknown(value: unknown): AutoFixSourceSummary | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const kind = stringValue(value["kind"]);
  if (!kind) {
    return undefined;
  }
  return {
    kind,
    ...(stringValue(value["discussionId"]) ? { discussionId: stringValue(value["discussionId"]) } : {}),
    ...(stringValue(value["noteId"]) ? { noteId: stringValue(value["noteId"]) } : {}),
    ...(stringValue(value["noteBody"]) ? { noteBody: stringValue(value["noteBody"]) } : {}),
    ...(stringValue(value["authorUsername"]) ? { authorUsername: stringValue(value["authorUsername"]) } : {}),
    ...(stringValue(value["type"]) ? { type: stringValue(value["type"]) } : {}),
    ...(typeof value["resolvable"] === "boolean" ? { resolvable: value["resolvable"] } : {}),
    ...(typeof value["resolved"] === "boolean" ? { resolved: value["resolved"] } : {}),
    ...(stringValue(value["filePath"]) ? { filePath: stringValue(value["filePath"]) } : {}),
    ...(numberValue(value["line"]) !== undefined ? { line: numberValue(value["line"]) } : {}),
  };
}

function autoFixPipelineFromUnknown(value: unknown): AutoFixPayloadSummary["pipeline"] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const failedJobs = Array.isArray(value["failedJobs"])
    ? value["failedJobs"].filter(isRecord).map((job) => ({
        ...(stringValue(job["id"]) ? { id: stringValue(job["id"]) } : {}),
        ...(stringValue(job["name"]) ? { name: stringValue(job["name"]) } : {}),
        ...(stringValue(job["stage"]) ? { stage: stringValue(job["stage"]) } : {}),
        ...(stringValue(job["webUrl"]) ? { webUrl: stringValue(job["webUrl"]) } : {}),
        ...(stringValue(job["traceSummary"]) ? { traceSummary: stringValue(job["traceSummary"]) } : {}),
      }))
    : [];
  return {
    ...(stringValue(value["id"]) ? { id: stringValue(value["id"]) } : {}),
    ...(stringValue(value["url"]) ? { url: stringValue(value["url"]) } : {}),
    ...(stringValue(value["retry"]) ? { retry: stringValue(value["retry"]) } : {}),
    failedJobs,
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
