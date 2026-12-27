import { Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Link } from "react-router-dom";
import { GuideButton, useGuide } from "./onboarding/Guide.tsx";
import { PickerGuide } from "./onboarding/ProjectGuide.tsx";
import { projectReference } from "./onboarding/checks.ts";
import {
  PROJECT_CONNECT_STATUS_BATCH,
  ProjectConnectApiError,
  connectProjects,
  disconnectProjects,
  fetchProjectConnectCandidates,
  fetchProjectConnectConfig,
  fetchProjectConnectStatus,
  type ProjectConnectCandidate,
  type ProjectConnectCandidates,
  type ProjectConnectConfig,
  type ProjectConnectMissing,
  type ProjectConnectPreviewItem,
  type ProjectConnectResult,
  type ProjectConnectStatus,
  type ProjectDisconnectResult,
} from "../api.ts";

const STATUS_LABELS: Record<ProjectConnectStatus, string> = {
  configured: "已配置",
  partial: "部分配置",
  unconfigured: "未配置",
  unknown: "检测失败",
};

/** Status classes match the design's `.st.connected/.partial/.unconnected`; `unknown` is the probe-failed tone. */
const STATUS_CLASS: Record<ProjectConnectStatus, string> = {
  configured: "connected",
  partial: "partial",
  unconfigured: "unconnected",
  unknown: "unknown",
};

export const PROJECT_CONNECT_MISSING_LABELS: Record<ProjectConnectMissing, string> = {
  bot_access: "机器人权限",
  webhook: "Webhook",
  merge_request_event: "MR 事件",
  issue_event: "Issue 事件",
  note_event: "Note 事件",
  pipeline_event: "Pipeline 事件",
  ssl_verification: "SSL 校验",
  hook_disabled: "Webhook 已被禁用",
};

const EVENT_LABELS: Record<string, string> = {
  merge_requests_events: "MR",
  issues_events: "Issue",
  note_events: "Note",
  pipeline_events: "Pipeline",
};

const ACCESS_LABELS: Record<number, string> = {
  50: "Owner",
  40: "Maintainer",
  30: "Developer",
  20: "Reporter",
  10: "Guest",
  5: "Minimal",
  0: "无",
};

/** One console page = one `connect-status` request. */
const PAGE_SIZE = PROJECT_CONNECT_STATUS_BATCH;
/** Wildcard listing cap on the server (`CANDIDATE_MAX_PAGES` × 100). */
const CANDIDATE_LIMIT = 2000;
/** Server-side cap for a single `connect` / `disconnect` POST. */
const MAX_CONNECT_PROJECTS = 100;

const ExternalIcon = () => (
  <svg aria-hidden="true" fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="12">
    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    <polyline points="15 3 21 3 21 9" />
    <line x1="10" x2="21" y1="14" y2="3" />
  </svg>
);

type StepTone = "ok" | "bad" | "skip";
interface Step {
  k: string;
  tone: StepTone;
  text: string;
}

/** One fact per line, mirroring the design's per-row 权限 / 成员 / Webhook / 审计 steps. */
function stepsFor(result: ProjectConnectResult, botUsername: string | undefined, hookUrl: string | undefined, eventLabels: string, sslLabel: string): Step[] {
  const bot = botUsername ? `@${botUsername}` : "机器人";
  if (result.error) {
    return [
      { k: "权限", tone: "bad", text: `${result.error}，未执行写操作` },
      auditStep(result, "失败", "repo_connect"),
    ];
  }
  const steps: Step[] = [{ k: "权限", tone: "ok", text: "你仍是该项目的 Maintainer / Owner，允许接入" }];
  const member = result.member;
  steps.push(
    member.action === "failed"
      ? { k: "成员", tone: "bad", text: member.error ?? "添加机器人失败" }
      : member.action === "skipped"
        ? { k: "成员", tone: "skip", text: `${bot} 已是 Developer 或更高权限，不降级，跳过` }
        : member.action === "updated"
          ? { k: "成员", tone: "ok", text: `${bot} 已提升至 Developer` }
          : { k: "成员", tone: "ok", text: `已添加 ${bot} 为 Developer` },
  );
  const hook = result.hook;
  steps.push(
    hook.action === "failed"
      ? { k: "Webhook", tone: "bad", text: hook.error ?? "写入 Webhook 失败" }
      : hook.action === "created"
        ? { k: "Webhook", tone: "ok", text: `已创建${hookUrl ? ` → ${hookUrl}` : ""}（${eventLabels} 事件 · ${sslLabel}）` }
        : { k: "Webhook", tone: "ok", text: `已补齐所需事件（${sslLabel}），保留原有事件并重写 secret` },
  );
  steps.push(auditStep(result, outcomeLabel(result.status), "repo_connect"));
  return steps;
}

/** 解除接入 outcome, one fact per line: 权限 / Webhook / 成员 / 审计. */
function disconnectStepsFor(result: ProjectDisconnectResult, botUsername: string | undefined): Step[] {
  const bot = botUsername ? `@${botUsername}` : "机器人";
  if (result.error) {
    return [
      { k: "权限", tone: "bad", text: `${result.error}，未执行写操作` },
      auditStep(result, "失败", "repo_disconnect"),
    ];
  }
  const steps: Step[] = [{ k: "权限", tone: "ok", text: "你仍是该项目的 Maintainer / Owner，允许解除" }];
  const hook = result.hook;
  steps.push(
    hook.action === "removed"
      ? { k: "Webhook", tone: "ok", text: "已删除 CI Agent 的 Webhook，之后不再接收事件" }
      : hook.action === "not_found"
        ? { k: "Webhook", tone: "skip", text: "未找到 CI Agent 的 Webhook，无需删除" }
        : hook.action === "failed"
          ? { k: "Webhook", tone: "bad", text: hook.error ?? "删除 Webhook 失败" }
          : { k: "Webhook", tone: "skip", text: "未执行" },
  );
  const member = result.member;
  steps.push(
    member.action === "removed"
      ? { k: "成员", tone: "ok", text: `已移除 ${bot} 的直接成员身份` }
      : member.action === "not_found"
        ? { k: "成员", tone: "skip", text: `${bot} 不是该项目的直接成员，无需移除` }
        : member.action === "inherited_skipped"
          ? { k: "成员", tone: "skip", text: `${bot} 的权限继承自群组，未改动` }
          : member.action === "failed"
            ? { k: "成员", tone: "bad", text: member.error ?? "移除机器人失败" }
            : { k: "成员", tone: "skip", text: "未执行" },
  );
  steps.push(auditStep(result, outcomeLabel(result.status), "repo_disconnect"));
  return steps;
}

function outcomeLabel(status: "ok" | "partial" | "failed"): string {
  return status === "ok" ? "成功" : status === "partial" ? "部分失败" : "失败";
}

/**
 * Serialises candidate listings: `begin()` refuses while one is outstanding, so
 * abandoning a slow 匹配 (by editing the pattern) cannot start another and
 * stack work on the server. Pure so it can be tested without a DOM.
 */
export function createPreviewGate() {
  let outstanding = 0;
  return {
    /** Returns false when a listing is still running; callers must not start another. */
    begin(): boolean {
      if (outstanding > 0) return false;
      outstanding += 1;
      return true;
    },
    end(): void {
      outstanding = Math.max(0, outstanding - 1);
    },
    get busy(): boolean {
      return outstanding > 0;
    },
  };
}

/**
 * Failed ids retained from earlier batches that this batch did not touch.
 * A set difference, so a project that is both non-ok and audit-failed in this
 * batch is counted once and never masks a genuinely carried-over failure.
 */
export function carriedOverFailures(allFailedIds: number[], thisBatchNeedsRetry: number[]): number {
  const thisBatch = new Set(thisBatchNeedsRetry);
  return allFailedIds.filter((id) => !thisBatch.has(id)).length;
}

/** Split ids into `connect-status` sized batches (pure, exported for tests). */
export function chunkIds<T>(list: T[], size = PAGE_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  return chunks;
}

/** The audit line states what was actually persisted, never an unconditional "已写入". */
function auditStep(result: { status: "ok" | "partial" | "failed"; audit?: { recorded: boolean; error?: string } }, outcome: string, action: "repo_connect" | "repo_disconnect"): Step {
  if (result.audit?.recorded === false) {
    return { k: "审计", tone: "bad", text: `${action} 写入失败${result.audit.error ? `：${result.audit.error}` : ""}，本次操作无审计记录` };
  }
  if (result.audit?.recorded === true) {
    return { k: "审计", tone: result.status === "ok" ? "ok" : "skip", text: `已写入 ${action}（${outcome}）` };
  }
  return { k: "审计", tone: "skip", text: `${action}（${outcome}）· 服务端未返回审计状态` };
}

/**
 * Reclassify a row from its connect result without re-probing.
 * The server's `status` is a floor: a project whose run was not `ok` is never
 * shown as configured, even if the step that failed was one the probe did
 * not list as missing (e.g. a transient member read error).
 */
function applyOutcome(item: ProjectConnectPreviewItem, outcome: ProjectConnectResult): ProjectConnectPreviewItem {
  if (outcome.error) {
    // The project vanished, was archived or the operator lost Maintainer: the
    // probe's classification no longer holds, so never leave it 已配置.
    return item.status === "configured" ? { ...item, status: "partial", missing: ["webhook"] } : item;
  }
  const memberDone = outcome.member.action !== "failed" && outcome.member.action !== "not_run";
  const hookDone = outcome.hook.action !== "failed" && outcome.hook.action !== "not_run";
  const missing = new Set<ProjectConnectMissing>(item.missing.filter((key) => (key === "bot_access" ? !memberDone : !hookDone)));
  if (!memberDone) missing.add("bot_access");
  if (!hookDone && !item.missing.includes("webhook")) {
    // The hook exists but this run could not repair or re-key it; keep the
    // row out of 已配置 with the events the run was supposed to complete.
    for (const key of item.missing) if (key !== "bot_access") missing.add(key);
    if (missing.size === 0 || [...missing].every((key) => key === "bot_access")) missing.add("webhook");
  }
  const botAccessLevel = memberDone ? Math.max(item.botAccessLevel, 30) : item.botAccessLevel;
  const hasHook = hookDone || !item.missing.includes("webhook");
  const status: ProjectConnectStatus = outcome.status === "ok" && missing.size === 0
    ? "configured"
    : botAccessLevel < 30 && !hasHook ? "unconfigured" : "partial";
  return { ...item, missing: [...missing], botAccessLevel, status };
}

/** A row the probe could not decide; keeps the candidate's path so the row stays readable. */
function unknownItem(candidate: ProjectConnectCandidate, error: string): ProjectConnectPreviewItem {
  return { ...candidate, status: "unknown", missing: [], botAccessLevel: 0, error };
}

/** Gate failures come back with empty path/url; fill them from the candidate list. */
function withCandidate(item: ProjectConnectPreviewItem, candidate: ProjectConnectCandidate | undefined): ProjectConnectPreviewItem {
  if (!candidate) return item;
  return {
    ...item,
    ...(candidate.name ? { name: candidate.name } : {}),
    pathWithNamespace: item.pathWithNamespace || candidate.pathWithNamespace,
    webUrl: item.webUrl || candidate.webUrl,
    error: item.error ?? (item.status === "unknown" ? UNKNOWN_CODE_LABELS[item.code ?? ""] ?? item.code : undefined),
  };
}

const UNKNOWN_CODE_LABELS: Record<string, string> = {
  insufficient_permission: "你不再是该项目的 Maintainer / Owner",
  project_not_found: "项目不存在或已无权访问",
  project_archived: "项目已归档",
};

/**
 * Probe one batch list, at most PAGE_SIZE ids per request. A request-level
 * failure (transport, bot identity) becomes an `unknown` row per id so the
 * table always has one row per candidate and each row keeps its own 重试.
 */
async function probeStatuses(list: ProjectConnectCandidate[], stopped?: () => boolean, onChunk?: (items: ProjectConnectPreviewItem[]) => void): Promise<ProjectConnectPreviewItem[]> {
  const byId = new Map(list.map((candidate) => [candidate.id, candidate]));
  const all: ProjectConnectPreviewItem[] = [];
  for (const chunk of chunkIds(list)) {
    if (stopped?.()) break;
    let items: ProjectConnectPreviewItem[];
    try {
      const response = await fetchProjectConnectStatus(chunk.map((candidate) => candidate.id));
      const seen = new Set<number>();
      items = response.projects.map((item) => { seen.add(item.id); return withCandidate(item, byId.get(item.id)); });
      for (const candidate of chunk) if (!seen.has(candidate.id)) items.push(unknownItem(candidate, "服务端未返回该项目的状态"));
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      items = chunk.map((candidate) => unknownItem(candidate, message));
    }
    all.push(...items);
    onChunk?.(items);
  }
  return all;
}


/** Which list a 解除接入 was launched from: the matched table or the 已接入 scan list. */
type DisconnectSource = "table" | "scan";

interface ScanState {
  /** `running` while batches are in flight; `stopped` when the operator pressed 停止; `done` after the last batch. */
  phase: "listing" | "running" | "stopped" | "done" | "failed";
  checked: number;
  total: number;
  truncated: boolean;
  items: ProjectConnectPreviewItem[];
  error?: string;
  /** Set when the state came back from sessionStorage rather than a scan in this mount. */
  restoredAt?: string;
  /** When the (finished or stopped) scan completed; carried into the cache. */
  finishedAt?: string;
}

const SCAN_CACHE_PREFIX = "ci-agent.repo-scan.";

/**
 * Cache key per signed-in user: sessionStorage already dies with the tab, and
 * the user id keeps one person's scan from surfacing to whoever logs in next
 * in the same tab.
 */
export function scanCacheKey(userId: number | undefined): string | null {
  return userId === undefined ? null : `${SCAN_CACHE_PREFIX}${userId}`;
}

/** Only finished/stopped scans are worth restoring; in-flight ones cannot resume. */
export function readScanCache(key: string | null, storage: Pick<Storage, "getItem"> | undefined): ScanState | null {
  if (!key || !storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ScanState>;
    if ((parsed.phase !== "done" && parsed.phase !== "stopped") || !Array.isArray(parsed.items) || typeof parsed.finishedAt !== "string") return null;
    return {
      phase: parsed.phase,
      checked: typeof parsed.checked === "number" ? parsed.checked : parsed.items.length,
      total: typeof parsed.total === "number" ? parsed.total : parsed.items.length,
      truncated: parsed.truncated === true,
      items: parsed.items,
      finishedAt: parsed.finishedAt,
      restoredAt: parsed.finishedAt,
    };
  } catch {
    return null;
  }
}

export function writeScanCache(key: string | null, storage: Pick<Storage, "setItem" | "removeItem"> | undefined, scan: ScanState | null): void {
  if (!key || !storage) return;
  try {
    if (!scan || (scan.phase !== "done" && scan.phase !== "stopped")) {
      storage.removeItem(key);
      return;
    }
    const { restoredAt: _restored, ...persisted } = scan;
    storage.setItem(key, JSON.stringify(persisted));
  } catch {
    // Quota or private mode: the scan still shows for this mount.
  }
}

/** 「3 分钟前」/「今天 09:12」 style stamp for the 上次扫描 hint. */
export function formatScanAge(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const date = new Date(at);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const sameDay = new Date(now).toDateString() === date.toDateString();
  return sameDay ? `今天 ${hh}:${mm}` : `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

/**
 * Settings → 仓库接入 (#83). The wildcard is a one-off selection filter that
 * expands on the server for the candidate list only; the confirm dialog then
 * submits the exact ids the operator saw, so a project created between match
 * and confirm can never be onboarded by accident. Status probing is lazy per
 * page (20 rows = one `connect-status` request) and cached per id.
 */
export function ProjectConnectSection({
  onSummary,
  gitlabUserId,
  picker = false,
  onConnectingChange,
  onConnected,
  initialProjectId,
}: {
  picker?: boolean;
  initialProjectId?: number;
  onConnectingChange?: (running: boolean) => void;
  onConnected?: () => void;
  /** "已配置 N/M" for the group heading; empty until 扫描已接入 has run. */
  onSummary?: (text: string) => void;
  /** Scopes the 已接入 scan cache to the signed-in user; no cache without it. */
  gitlabUserId?: number;
}) {
  const [pattern, setPattern] = useState(initialProjectId?.toString() ?? "");
  const guide = useGuide();
  const [inputError, setInputError] = useState<ProjectConnectApiError | null>(null);
  const [candidates, setCandidates] = useState<ProjectConnectCandidates | null>(null);
  const [page, setPage] = useState(0);
  /** Probe cache keyed by project id; a page is only requested while some of its ids are missing here. */
  const [statuses, setStatuses] = useState<Map<number, ProjectConnectPreviewItem>>(new Map());
  const [probing, setProbing] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<ProjectConnectApiError | Error | null>(null);
  const [selected, setSelected] = useState(new Map<number, ProjectConnectPreviewItem>());
  const [retryAt, setRetryAt] = useState(0);
  const cooling = retryAt > Date.now();

  useEffect(() => {
    if (!retryAt) return;
    const timer = window.setTimeout(() => setRetryAt(0), Math.max(0, retryAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [retryAt]);

  const noteRetry = useCallback((error: Error) => {
    if (error instanceof ProjectConnectApiError && error.retryAfterSeconds) {
      setRetryAt(Date.now() + error.retryAfterSeconds * 1000);
    }
  }, []);
  const [showConnected, setShowConnected] = useState(false);
  const [confirm, setConfirm] = useState<{ ids: number[]; retry: boolean } | null>(null);
  /** Where 解除接入 was launched from decides where its outcome / error is shown. */
  const [disconnectTarget, setDisconnectTarget] = useState<{ item: ProjectConnectPreviewItem; source: DisconnectSource } | null>(null);
  const [disconnectError, setDisconnectError] = useState<{ source: DisconnectSource; message: string } | null>(null);
  const [running, setRunning] = useState(false);
  /** Ids in the batch currently in flight; drives the per-row 接入中 state independently of retained results. */
  const [inFlight, setInFlight] = useState<Set<number>>(new Set());
  const [disconnecting, setDisconnecting] = useState<Set<number>>(new Set());
  const [results, setResults] = useState<Map<number, ProjectConnectResult> | null>(null);
  const [disconnectResults, setDisconnectResults] = useState<Map<number, ProjectDisconnectResult>>(new Map());
  const [runSummary, setRunSummary] = useState<{
    total: number;
    ok: number;
    partial: number;
    failed: number;
    auditFailed: number;
    /** Ids from THIS batch that still need a run, so carried-over failures are counted by set difference, not arithmetic. */
    needsRetry: number[];
  } | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // 已接入 scan: explicit, cached in sessionStorage per user so a reload or a
  // trip to another page does not cost another N×2 GitLab requests. The
  // restored copy is labelled as such (上次扫描) rather than passed off as fresh.
  const scanKey = scanCacheKey(gitlabUserId);
  const [scan, setScan] = useState<ScanState | null>(() =>
    readScanCache(scanKey, typeof window === "undefined" ? undefined : window.sessionStorage));
  useEffect(() => {
    writeScanCache(scanKey, typeof window === "undefined" ? undefined : window.sessionStorage, scan);
  }, [scan, scanKey]);
  const scanStopRef = useRef(false);
  const scanSeq = useRef(0);
  // Deployment facts (webhook target, bot, SSL) come from the server; the copy
  // never shows a placeholder or a guessed value.
  const [connectConfig, setConnectConfig] = useState<ProjectConnectConfig | null>(null);
  const [configError, setConfigError] = useState<ProjectConnectApiError | Error | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const connectedRef = useRef<HTMLDetailsElement>(null);
  const matchRef = useRef<HTMLButtonElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const connectRef = useRef<HTMLButtonElement>(null);
  const requestSeq = useRef(0);
  const requestedPattern = useRef("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    void fetchProjectConnectConfig()
      .then((data) => { if (!cancelled) { setConnectConfig(data); setConfigError(null); } })
      .catch((caught: unknown) => { if (!cancelled) setConfigError(caught instanceof Error ? caught : new Error(String(caught))); });
    return () => { cancelled = true; mounted.current = false; scanStopRef.current = true; scanSeq.current += 1; };
  }, []);

  /**
   * True while a candidate listing has not settled, including one whose result
   * the operator abandoned by editing. The server keeps working on that request
   * regardless of what the browser does, so the only way to bound concurrent
   * server-side listings is to refuse a new 匹配 until it returns.
   */
  const [previewBusy, setPreviewBusy] = useState(false);
  const previewGate = useRef(createPreviewGate());

  // Only an explicit signal means "OAuth is off". A bare 503 from the auth hook
  // is GitLab being unreachable or a token refresh failing, which is transient.
  const isOauthRequired = (failure: unknown) =>
    failure instanceof ProjectConnectApiError && failure.status === 503 && failure.code === "oauth_required";
  const oauthMissing = connectConfig?.oauthEnabled === false || isOauthRequired(configError) || isOauthRequired(error);

  // A row just 解除'd whose re-probe came back `unknown` (e.g. lost Maintainer)
  // stays listed so its 解除步骤 / 原因 remain visible instead of vanishing.
  const scannedConnected = useMemo(
    () => (scan?.items ?? [])
      .filter((item) => item.status === "configured" || item.status === "partial" || (item.status === "unknown" && disconnectResults.has(item.id)))
      .sort((a, b) => a.pathWithNamespace.localeCompare(b.pathWithNamespace)),
    [scan, disconnectResults],
  );

  useEffect(() => {
    if (!onSummary) return;
    // Nothing is known until the operator scans; never show a guessed count.
    if (!scan || scan.phase === "listing" || scan.phase === "failed" || scan.checked === 0) {
      onSummary("");
      return;
    }
    const ok = scan.items.filter((item) => item.status === "configured").length;
    onSummary(`已配置 ${ok}/${scan.checked}${scan.phase === "stopped" ? `（已停止，共 ${scan.total} 项）` : scan.truncated ? "（清单已截断）" : ""}`);
  }, [scan, onSummary]);

  const known = candidates ?? connectConfig;
  // Unknown until the config or first listing answers; copy then says "机器人"
  // and omits the URL instead of showing a placeholder.
  const botUsername = known?.botUsername;
  const hookUrl = known?.webhookUrl;
  const sslVerification = known?.sslVerification ?? true;
  const requiredEvents = known?.requiredEvents ?? [];
  const eventLabels = requiredEvents.map((event) => EVENT_LABELS[event] ?? event).join(" / ");
  const sslLabel = sslVerification ? "SSL 校验" : "不校验 SSL（http 部署）";

  const load = useCallback((raw: string) => {
    const next = raw.trim();
    if (!next || cooling || !previewGate.current.begin()) return;
    requestedPattern.current = next;
    const seq = ++requestSeq.current;
    setInputError(null);
    setError(null);
    setResults(null);
    setDisconnectResults(new Map());
    setRunSummary(null);
    setSubmitError(null);
    setShowConnected(true);
    setLoading(true);
    setPreviewBusy(true);
    void fetchProjectConnectCandidates(next, 1)
      .then((data) => {
        if (seq !== requestSeq.current) return;
        setCandidates(data);
        setPage(0);
        setStatuses(new Map());
        setProbing(new Set());
      })
      .catch((caught: unknown) => {
        if (seq !== requestSeq.current) return;
        const failure = caught instanceof Error ? caught : new Error(String(caught));
        setCandidates(null);
        noteRetry(failure);
        // Input-shaped problems go under the field; everything else is a notice.
        if (failure instanceof ProjectConnectApiError && (failure.code === "invalid_pattern" || failure.status === 404 || failure.status === 403 || failure.code === "project_archived")) {
          setInputError(failure);
          inputRef.current?.focus({ preventScroll: true });
        } else {
          setError(failure);
        }
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false);
        previewGate.current.end();
        if (!previewGate.current.busy) setPreviewBusy(false);
      });
  }, [cooling, noteRetry]);

  useEffect(() => {
    const next = pattern.trim();
    if (!next || next === requestedPattern.current || previewBusy || running || oauthMissing || cooling) return;
    const timer = window.setTimeout(() => load(next), 300);
    return () => window.clearTimeout(timer);
  }, [pattern, previewBusy, running, oauthMissing, cooling, load]);

  const loadMore = async () => {
    if (candidates?.nextPage === undefined || cooling || !previewGate.current.begin()) return;
    const seq = requestSeq.current;
    setError(null);
    setPreviewBusy(true);
    try {
      const data = await fetchProjectConnectCandidates(candidates.pattern, candidates.nextPage);
      if (!mounted.current || seq !== requestSeq.current) return;
      const previous = candidates.projects;
      const seen = new Set(previous.map((candidate) => candidate.id));
      const newProjects = data.projects.filter((candidate) => !seen.has(candidate.id));
      const projects = [...previous, ...newProjects];
      if (picker) projects.sort((left, right) => (left.matchRank ?? 2) - (right.matchRank ?? 2));
      setCandidates({ ...data, projects });
      if (!picker && newProjects.length) setPage(Math.floor(previous.length / PAGE_SIZE));
    } catch (caught) {
      if (!mounted.current || seq !== requestSeq.current) return;
      const failure = caught instanceof Error ? caught : new Error(String(caught));
      noteRetry(failure);
      setError(failure);
    } finally {
      previewGate.current.end();
      if (mounted.current) setPreviewBusy(false);
    }
  };

  const allCandidates = candidates?.projects ?? [];
  const pageCount = Math.max(1, Math.ceil(allCandidates.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const pageCandidates = useMemo(
    () => picker ? allCandidates : allCandidates.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE),
    [allCandidates, picker, safePage],
  );

  /**
   * Probe only the visible rows, retaining explicit selections on other pages.
   */
  const probe = useCallback(async (list: ProjectConnectCandidate[]) => {
    if (list.length === 0) return;
    const ids = list.map((candidate) => candidate.id);
    setProbing((current) => { const next = new Set(current); for (const id of ids) next.add(id); return next; });
    const seq = requestSeq.current;
    try {
      const items = await probeStatuses(list);
      if (!mounted.current || seq !== requestSeq.current) return;
      setStatuses((current) => {
        const next = new Map(current);
        for (const item of items) next.set(item.id, item);
        return next;
      });
      setSelected((current) => {
        const next = new Map(current);
        for (const item of items) {
          if (item.status !== "unconfigured" && item.status !== "partial") next.delete(item.id);
          else if (next.has(item.id)) next.set(item.id, item);
        }
        return next;
      });
    } finally {
      // A probe that a re-match already superseded owns nothing in `probing`
      // any more (load() reset it and newer probes may have re-added the same
      // ids); releasing here would wipe the newer request's in-flight marker.
      if (seq === requestSeq.current) {
        setProbing((current) => new Set([...current].filter((id) => !ids.includes(id))));
      }
    }
  }, []);

  // Lazy per-page probing: only ids missing from the cache and not already in
  // flight are requested, so paging back never re-probes. `probing` IS a
  // dependency: a probe superseded by a re-match drops its results, and the
  // ids it releases must be picked up again by this effect rather than sit at
  // 检测中 forever. It cannot loop — the ids `probe` adds are excluded by the
  // filter, and the ones it removes either have a status now or are re-run.
  useEffect(() => {
    const pending = pageCandidates.filter((candidate) => !statuses.has(candidate.id) && !probing.has(candidate.id));
    if (pending.length === 0) return;
    void probe(pending);
  }, [pageCandidates, statuses, probing, probe]);

  const items = useMemo(
    () => pageCandidates.map((candidate) => statuses.get(candidate.id) ?? null),
    [pageCandidates, statuses],
  );
  const probedItems = useMemo(() => items.filter((item): item is ProjectConnectPreviewItem => item !== null), [items]);
  const connectedItems = useMemo(() => probedItems.filter((item) => item.status === "configured"), [probedItems]);
  const connectableItems = useMemo(() => probedItems.filter((item) => item.status === "unconfigured" || item.status === "partial"), [probedItems]);
  // Select all applies to the page. The confirmation includes explicit selections across fetched pages.
  const visibleItems = connectableItems;
  const selectedItems = [...selected.values()];
  // "Needs another run" = the GitLab work failed OR the audit row was not
  // persisted. Re-running is idempotent on GitLab and re-attempts the audit,
  // so it is the recovery path for both.
  const failedIds = useMemo(
    () => [...(results?.values() ?? [])]
      .filter((item) => item.status !== "ok" || item.audit?.recorded === false)
      .map((item) => item.id),
    [results],
  );

  // One element, rendered wherever the current state has room for it, so the
  // entry never depends on which of the summary / error notices is showing.
  const retryButton = (
    <button
      className="btn"
      disabled={running || previewBusy}
      onClick={() => setConfirm({ ids: failedIds, retry: true })}
      ref={retryRef}
      type="button"
    >
      仅重试失败项目 ({failedIds.length})
    </button>
  );

  const toggle = (id: number, on: boolean) => {
    const item = statuses.get(id);
    setSelected((current) => {
      const next = new Map(current);
      if (on && item) next.set(id, item);
      else next.delete(id);
      return next;
    });
  };

  const toggleVisible = (on: boolean) => {
    setSelected((current) => {
      const next = new Map(current);
      for (const item of visibleItems) {
        if (on) next.set(item.id, item);
        else next.delete(item.id);
      }
      return next;
    });
  };

  /** Re-probe one id (行内 重试 / after 解除接入). Drops the cached row so the skeleton shows meanwhile. */
  const reprobe = useCallback((id: number) => {
    const candidate = allCandidates.find((item) => item.id === id);
    if (!candidate) return;
    setStatuses((current) => { const next = new Map(current); next.delete(id); return next; });
    void probe([candidate]);
  }, [allCandidates, probe]);

  /** Merge one connect response into every piece of state that mirrors it. */
  const applyConnectResults = (items: ProjectConnectResult[]) => {
    const byId = new Map<number, ProjectConnectResult>();
    for (const item of items) byId.set(item.id, item);
    setResults((current) => {
      const next = new Map(current ?? []);
      for (const [id, item] of byId) next.set(id, item);
      return next;
    });
    setDisconnectResults((current) => {
      const next = new Map(current);
      for (const id of byId.keys()) next.delete(id);
      return next;
    });
    // Cached rows are patched locally from each step's outcome so the table
    // reflects what GitLab now holds, including after a partial failure.
    setStatuses((current) => {
      const next = new Map(current);
      for (const [id, outcome] of byId) {
        const item = next.get(id);
        if (item) next.set(id, applyOutcome(item, outcome));
      }
      return next;
    });
    setSelected((current) => {
      const next = new Map(current);
      for (const item of items) if (item.status === "ok") next.delete(item.id);
      return next;
    });
    return byId;
  };

  const run = async (ids: number[]) => {
    setRunning(true);
    onConnectingChange?.(true);
    setInFlight(new Set(ids));
    setSubmitError(null);
    setRunSummary(null);
    // Earlier results stay in place until a response arrives: a network or
    // 5xx failure must not erase the failure state (and its retry entry) the
    // operator was trying to fix.
    //
    // The server caps one request at MAX_CONNECT_PROJECTS; 仅重试失败项目
    // accumulates across pages and can exceed it, so it goes out in sequential
    // chunks. Each chunk's results are merged AS THEY ARRIVE: a later chunk
    // failing must not throw away the projects an earlier chunk already
    // connected, or the operator re-submits work GitLab has already done.
    const collected: ProjectConnectResult[] = [];
    const merged = new Map(results ?? []);
    let unsent: number[] = [];
    let failure: string | null = null;
    try {
      for (let start = 0; start < ids.length; start += MAX_CONNECT_PROJECTS) {
        const chunk = ids.slice(start, start + MAX_CONNECT_PROJECTS);
        setInFlight(new Set(chunk));
        let chunkResults: ProjectConnectResult[];
        try {
          chunkResults = (await connectProjects(chunk)).results;
        } catch (caught) {
          failure = caught instanceof Error ? caught.message : String(caught);
          unsent = ids.slice(start);
          break;
        }
        collected.push(...chunkResults);
        for (const [id, item] of applyConnectResults(chunkResults)) merged.set(id, item);
      }
      if (collected.some((item) => item.status === "ok" && item.audit?.recorded)) onConnected?.();
      if (collected.length > 0) {
        // The summary describes the last run; carried-over failures from earlier
        // batches are counted separately so a green batch can't hide them.
        const ok = collected.filter((item) => item.status === "ok").length;
        const partial = collected.filter((item) => item.status === "partial").length;
        const failed = collected.length - ok - partial;
        const auditFailed = collected.filter((item) => item.audit?.recorded === false).length;
        const needsRetry = collected
          .filter((item) => item.status !== "ok" || item.audit?.recorded === false)
          .map((item) => item.id);
        setRunSummary({ total: collected.length, ok, partial, failed, auditFailed, needsRetry });
      }
      if (failure !== null) {
        // The ids never sent keep whatever result they had (typically the
        // failure being retried), so 仅重试失败项目 still lists exactly them.
        setSubmitError(
          collected.length > 0
            ? `已完成 ${collected.length} 个项目，其余 ${unsent.length} 个未提交：${failure}`
            : failure,
        );
      }
      // Focus follows the merged state: if anything (this batch or earlier) is
      // still waiting on a retry, the retry button is the next action.
      const anyPending = failure !== null
        || [...merged.values()].some((item) => item.status !== "ok" || item.audit?.recorded === false);
      window.setTimeout(() => (anyPending ? retryRef.current : matchRef.current ?? inputRef.current)?.focus({ preventScroll: true }), 0);
    } finally {
      setRunning(false);
      onConnectingChange?.(false);
      setInFlight(new Set());
    }
  };

  /**
   * 解除接入 one project, then re-probe that id so the row shows GitLab's
   * actual state (never a locally guessed one). Works for both the matched
   * table and the 已接入 scan list.
   */
  const disconnectOne = async (item: ProjectConnectPreviewItem, source: DisconnectSource) => {
    setDisconnecting((current) => new Set(current).add(item.id));
    setSubmitError(null);
    setDisconnectError(null);
    try {
      const response = await disconnectProjects([item.id]);
      const result = response.results.find((entry) => entry.id === item.id)
        ?? { id: item.id, status: "failed" as const, hook: { action: "not_run" as const }, member: { action: "not_run" as const }, error: "服务端未返回该项目的结果" };
      if (!mounted.current) return;
      setDisconnectResults((current) => new Map(current).set(item.id, result));
      setResults((current) => {
        if (!current?.has(item.id)) return current;
        const next = new Map(current);
        next.delete(item.id);
        return next;
      });
      setSelected((current) => { const next = new Map(current); next.delete(item.id); return next; });
      // Row status is refreshed in place from a fresh connect-status probe.
      const candidate: ProjectConnectCandidate = { id: item.id, pathWithNamespace: item.pathWithNamespace, webUrl: item.webUrl };
      const [fresh] = await probeStatuses([candidate]);
      if (!mounted.current || !fresh) return;
      setStatuses((current) => (current.has(item.id) ? new Map(current).set(item.id, fresh) : current));
      setScan((current) => current ? { ...current, items: current.items.map((entry) => (entry.id === item.id ? fresh : entry)) } : current);
    } catch (caught) {
      const message = `解除接入失败：${caught instanceof Error ? caught.message : String(caught)}`;
      if (source === "table") setSubmitError(message);
      else setDisconnectError({ source, message });
    } finally {
      setDisconnecting((current) => { const next = new Set(current); next.delete(item.id); return next; });
    }
  };

  /** Re-probe one 已接入 scan row in place (行内 重试 after a failed 解除接入 left it `unknown`). */
  const rescan = async (item: ProjectConnectPreviewItem) => {
    setDisconnecting((current) => new Set(current).add(item.id));
    setDisconnectError(null);
    try {
      const [fresh] = await probeStatuses([{ id: item.id, pathWithNamespace: item.pathWithNamespace, webUrl: item.webUrl }]);
      if (!mounted.current || !fresh) return;
      setStatuses((current) => (current.has(item.id) ? new Map(current).set(item.id, fresh) : current));
      setScan((current) => current ? { ...current, items: current.items.map((entry) => (entry.id === item.id ? fresh : entry)) } : current);
      // Once GitLab answers again, the stale 解除步骤 no longer describe this row.
      if (fresh.status !== "unknown") setDisconnectResults((current) => { const next = new Map(current); next.delete(item.id); return next; });
    } finally {
      setDisconnecting((current) => { const next = new Set(current); next.delete(item.id); return next; });
    }
  };

  /** 扫描已接入: candidates(`*`) then connect-status in PAGE_SIZE batches, with per-user session results. */
  const startScan = useCallback(async () => {
    if (!previewGate.current.begin()) return;
    const seq = ++scanSeq.current;
    scanStopRef.current = false;
    setPreviewBusy(true);
    setScan({ phase: "listing", checked: 0, total: 0, truncated: false, items: [] });
    let list: ProjectConnectCandidates;
    try {
      list = await fetchProjectConnectCandidates("*");
    } catch (caught) {
      previewGate.current.end();
      if (!previewGate.current.busy) setPreviewBusy(false);
      if (seq !== scanSeq.current) return;
      setScan({ phase: "failed", checked: 0, total: 0, truncated: false, items: [], error: caught instanceof Error ? caught.message : String(caught) });
      return;
    }
    previewGate.current.end();
    if (!previewGate.current.busy) setPreviewBusy(false);
    if (seq !== scanSeq.current) return;
    setScan({ phase: "running", checked: 0, total: list.projects.length, truncated: list.truncated, items: [] });
    await probeStatuses(
      list.projects,
      () => scanStopRef.current || seq !== scanSeq.current,
      (chunk) => {
        if (seq !== scanSeq.current) return;
        setScan((current) => current ? { ...current, checked: current.checked + chunk.length, items: [...current.items, ...chunk] } : current);
      },
    );
    if (seq !== scanSeq.current) return;
    setScan((current) => current
      ? { ...current, phase: scanStopRef.current ? "stopped" : "done", finishedAt: new Date().toISOString() }
      : current);
  }, []);

  const stopScan = () => { scanStopRef.current = true; };

  const counts = {
    total: allCandidates.length,
    probed: probedItems.length,
    configured: connectedItems.length,
    partial: probedItems.filter((item) => item.status === "partial").length,
    unconfigured: probedItems.filter((item) => item.status === "unconfigured").length,
    unknown: probedItems.filter((item) => item.status === "unknown").length,
  };
  const visibleSelected = visibleItems.filter((item) => selected.has(item.id)).length;
  const allVisibleChecked = visibleItems.length > 0 && visibleSelected === visibleItems.length;
  const someVisibleChecked = visibleSelected > 0 && !allVisibleChecked;
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someVisibleChecked;
  }, [someVisibleChecked]);

  const otherError = error && !isOauthRequired(error) ? error : null;
  const pageProbing = pageCandidates.some((candidate) => probing.has(candidate.id));
  const busy = running || disconnecting.size > 0;
  const overSelect = selectedItems.length > MAX_CONNECT_PROJECTS;
  const showPickerGuide = Boolean(guide && picker && !busy && !overSelect && !(previewBusy && selectedItems.length));
  const visibleProjectIds = new Set(pageCandidates.map(({ id }) => id));
  const showSearchPrompt = picker && !pattern.trim() && !loading && !candidates && !otherError && !inputError && !cooling && !running;
  const resultOverview = [...(results?.values() ?? [])].filter((result) => picker || !visibleProjectIds.has(result.id));

  if (oauthMissing) {
    return (
      <div className="notice repo-notice" role="note">
        {guide && picker && <PickerGuide oauthMissing />}
        <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14"><circle cx="12" cy="12" r="10" /><path d="M12 16v-4M12 8h.01" /></svg>
        <span>仓库接入需要 GitLab OAuth 登录，以枚举你有权配置的项目并以你的身份校验权限。当前部署为全开放模式。</span>
      </div>
    );
  }

  return (
    <>
      {showPickerGuide && <PickerGuide confirming={Boolean(confirm)}
        requestProject={inputError?.code === "invalid_pattern" || inputError?.code === "project_archived"
          ? undefined : projectReference(pattern, connectConfig?.gitlabUrl)}
        selected={selectedItems.length} result={resultOverview.length > 0}
        configured={connectedItems.length > 0 && connectedItems.length === pageCandidates.length}
        denied={Boolean(inputError || (candidates && !counts.total && candidates.nextPage === undefined)
          || probedItems.some(item => item.code === "insufficient_permission"))} />}
      <div aria-busy={loading || undefined} className="settings-card repo-card">
        <div className="repo-bar">
          <label className="sr-only" htmlFor="repo-pattern">
            搜索项目<span className="sr-only">：项目名、命名空间、路径、URL、ID 或通配符</span>
          </label>
          {picker && <Search aria-hidden="true" className="repo-search-icon" size={14} />}
          <input
            aria-describedby={inputError ? "repo-err repo-hint" : "repo-hint"}
            aria-invalid={inputError ? "true" : "false"}
            autoComplete="off"
            className="input mono repo-pattern"
            disabled={running}
            id="repo-pattern"
            onChange={(event) => {
              const text = event.currentTarget.value;
              setPattern(text);
              setInputError(null);
              setError(null);
              if (text.trim() !== requestedPattern.current) {
                requestedPattern.current = "";
                if (loading) { requestSeq.current += 1; setLoading(false); }
              }
              if (candidates && text.trim() !== candidates.pattern && !running) {
                requestSeq.current += 1;
                setCandidates(null);
                setStatuses(new Map());
                setResults(null);
                setDisconnectResults(new Map());
                setRunSummary(null);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                if (!loading && !previewBusy && !running) load(pattern);
              }
            }}
            placeholder="项目名、命名空间、完整路径、URL、ID 或 group/*"
            ref={inputRef}
            spellCheck={false}
            type={picker ? "search" : "text"}
            value={pattern}
          />
          {!picker && <button className="btn btn-primary" disabled={!pattern.trim() || loading || previewBusy || running || cooling} onClick={() => load(pattern)} ref={matchRef} type="button">
            搜索
          </button>}
          {!picker && <button className="btn" type="button" onClick={() => {
            const fold = connectedRef.current;
            if (!fold) return;
            fold.open = true;
            fold.querySelector("summary")?.focus({ preventScroll: true });
            fold.scrollIntoView({ block: "nearest" });
          }}>查看已接入</button>}
        </div>
        <p className={picker && (showSearchPrompt || candidates || otherError || loading) ? "sr-only" : "sc-hint repo-hint"} id="repo-hint">
          {picker ? "仅搜索你有权配置且未归档的项目。支持关键词、完整路径、项目 URL、数字 ID 和通配符 *。只检测当前页的状态。"
            : "只搜索你拥有 Maintainer 或 Owner 权限且未归档的项目，只检测当前页。接入时会添加机器人（Developer）并创建或修复 Webhook。通配符仅用于本次筛选。"}
        </p>
        {cooling && <p className="sc-hint repo-hint" role="status">GitLab 限流，等待结束后可以重试。</p>}
        {inputError ? <p className="sc-err repo-err" id="repo-err" role="alert">{inputError.message}</p> : null}
        {showSearchPrompt && (
          <div className="repo-search-prompt">
            <strong>搜索要接入的项目</strong>
            <span>可输入项目名称、路径、URL、数字 ID 或通配符。</span>
          </div>
        )}
        <div aria-live="polite" className="repo-summary">
          {candidates && counts.total > 0 && picker ? <span>已找到 {counts.total} 个项目</span> : candidates && counts.total > 0 ? (
            <>
              <span>已加载 <b>{counts.total}</b> 个项目</span>
              <span>本页已配置 <b>{counts.configured}</b></span>
              <span>部分配置 <b>{counts.partial}</b></span>
              <span>未配置 <b>{counts.unconfigured}</b></span>
              {counts.unknown > 0 ? <span>检测失败 <b>{counts.unknown}</b></span> : null}
              <span>已选 <b>{selectedItems.length}</b></span>
            </>
          ) : null}
        </div>

        {loading ? (
          <div aria-live="polite" className="repo-state repo-skel-wrap" role="status">
            <span className="sr-only">正在获取你可配置的项目…</span>
            <div aria-hidden="true" className="repo-skel">
              {[0, 1, 2].map((row) => (
                <div className="repo-skel-row" key={row}><i /><i /><i /><i /><i /></div>
              ))}
            </div>
          </div>
        ) : null}

        {otherError ? (
          <div className="notice error repo-notice repo-search-error" role="alert">
            <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14"><circle cx="12" cy="12" r="10" /><path d="m15 9-6 6M9 9l6 6" /></svg>
            <span>
              {otherError instanceof ProjectConnectApiError && otherError.status === 401
                ? "GitLab 登录已失效，请重新登录后再试："
                : otherError instanceof ProjectConnectApiError && otherError.code === "gitlab_unavailable"
                  ? ""
                  : "获取项目失败："}
              {otherError.message}
            </span>
            <button className="btn" disabled={previewBusy || running || cooling} onClick={() => candidates?.nextPage ? void loadMore() : load(pattern)} type="button">重试搜索</button>
          </div>
        ) : null}
        {candidates && !loading && counts.total === 0 ? (
          <div className="empty-state repo-empty">
            <div className="empty-title">没有匹配的项目</div>
            <div className="empty-hint">{candidates.nextPage === undefined ? "换个关键词，或确认你在目标项目中拥有 Maintainer / Owner 权限。" : "当前已加载的页没有匹配项。"}</div>
            {candidates.nextPage !== undefined ? (
              <button className="btn" disabled={previewBusy || busy || cooling} onClick={() => void loadMore()} type="button">加载下一页</button>
            ) : null}
          </div>
        ) : null}

        {candidates && !loading && counts.total > 0 ? (
          <>
            <div className="tbl-scroll repo-table-wrap">
              <table aria-label="匹配到的项目" className="repo-table">
                <thead>
                  <tr>
                    <th className="repo-check">
                      <label className="repo-cb">
                        <input
                          aria-label="全选本页可接入的项目（已配置与检测失败的项目不包含）"
                          checked={allVisibleChecked}
                          disabled={busy || visibleItems.length === 0}
                          onChange={(event) => toggleVisible(event.currentTarget.checked)}
                          ref={selectAllRef}
                          type="checkbox"
                        />
                      </label>
                    </th>
                    <th scope="col">项目</th>
                    <th scope="col">状态</th>
                    <th className="repo-missing" scope="col">缺失项</th>
                    <th className="repo-bot" scope="col">机器人</th>
                    <th className="repo-actions-h" scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {pageCandidates.map((candidate) => {
                    const item = statuses.get(candidate.id);
                    if (!item) return <PendingRow candidate={candidate} key={candidate.id} picker={picker} query={candidates.pattern} />;
                    if (item.status === "configured" && !showConnected) return null;
                    return (
                      <ProjectRow
                        botUsername={botUsername}
                        connected={item.status === "configured"}
                        disconnecting={disconnecting.has(item.id)}
                        disconnectResult={disconnectResults.get(item.id)}
                        eventLabels={eventLabels}
                        hookUrl={hookUrl}
                        sslLabel={sslLabel}
                        item={item}
                        key={item.id}
                        picker={picker}
                        query={candidates.pattern}
                        result={results?.get(item.id)}
                        running={inFlight.has(item.id)}
                        selected={selected.has(item.id)}
                        disabled={busy}
                        onDisconnect={() => setDisconnectTarget({ item, source: "table" })}
                        onRetry={() => reprobe(item.id)}
                        onToggle={toggle}
                      />
                    );
                  })}
                  {!picker && connectedItems.length > 0 ? (
                    <tr className="repo-fold-row">
                      <td className="repo-fold-cell" colSpan={6}>
                        <button
                          aria-expanded={showConnected}
                          className="repo-fold-btn"
                          onClick={() => setShowConnected((value) => !value)}
                          type="button"
                        >
                          其中 {connectedItems.length} 个已接入 · {showConnected ? "收起" : "展开"}
                        </button>
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>

            {picker ? (
              candidates.nextPage !== undefined && (
                <button className="btn repo-picker-more" disabled={busy || previewBusy || cooling} onClick={() => void loadMore()} type="button">
                  {previewBusy ? "加载中…" : "加载更多"}
                </button>
              )
            ) : <nav aria-label="分页" className="repo-pager">
              <button className="btn" disabled={safePage === 0 || busy} onClick={() => setPage(safePage - 1)} type="button">上一页</button>
              <span aria-live="polite" className="repo-pager-info">
                第 {safePage + 1} 页 · 已加载 {counts.total} 项{previewBusy ? " · 加载中…" : pageProbing ? " · 检测中…" : ""}
              </span>
              <button
                className="btn"
                disabled={busy || previewBusy || cooling || (safePage >= pageCount - 1 && candidates.nextPage === undefined)}
                onClick={() => safePage < pageCount - 1 ? setPage(safePage + 1) : void loadMore()}
                type="button"
              >
                下一页
              </button>
            </nav>}
          </>
        ) : null}

        {runSummary ? (
          <div aria-live="polite" className={`notice repo-notice repo-results${failedIds.length > 0 ? " warning" : " success"}`} role="status">
            <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14"><circle cx="12" cy="12" r="10" /><path d="m8.5 12.5 2.5 2.5 4.5-5" /></svg>
            <span>
              本次 {runSummary.total} 个项目：成功 {runSummary.ok} · 部分失败 {runSummary.partial} · 失败 {runSummary.failed}
              {runSummary.auditFailed > 0 ? ` · ${runSummary.auditFailed} 个项目审计写入失败` : " · 已写入审计（repo_connect）"}
              {(() => {
                const carried = carriedOverFailures(failedIds, runSummary.needsRetry);
                return carried > 0 ? ` · 另有 ${carried} 个此前失败的项目未重试` : "";
              })()}
              {runSummary.auditFailed > 0 ? " · 重试会重新写入审计" : ""}
              {failedIds.length > 0 ? " · 失败原因见项目结果" : ""}
            </span>
            {failedIds.length > 0 ? retryButton : null}
          </div>
        ) : null}
        {resultOverview.length > 0 && (
          <ul className="repo-other-results">
            {resultOverview.map((result) => (
              <li key={result.id}>
                <strong>{result.pathWithNamespace ?? `项目 ${result.id}`}</strong> · {result.status === "ok" ? "接入成功" : "接入未完成"}
                {result.error ? ` · ${result.error}` : ""}
                {picker && result.status !== "failed" && (
                  <> · <Link to={`/profile/${result.id}/connection`}>{result.status === "ok" ? "检查首评审" : "检查缺失项"}</Link></>
                )}
              </li>
            ))}
          </ul>
        )}
        {submitError ? (
          <div className="notice error repo-notice" role="alert">
            <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14"><circle cx="12" cy="12" r="10" /><path d="m15 9-6 6M9 9l6 6" /></svg>
            <span>{submitError.startsWith("解除接入失败") ? submitError : `接入请求失败：${submitError}`}</span>
            {/* No run summary to host the button (the very first chunk
                failed), yet failure rows from earlier runs still need
                their retry entry — audit-only failures show as 已配置 and
                cannot be re-ticked, so this is their only way back. */}
            {!runSummary && failedIds.length > 0 ? retryButton : null}
          </div>
        ) : null}

        {(showSearchPrompt || (candidates && counts.total > 0) || selectedItems.length > 0) && (
          <div className="repo-foot">
            <div className="repo-selection">
              <span aria-live="polite" className="repo-selected">
                已选 {selectedItems.length} 个项目{overSelect ? `（单次最多接入 ${MAX_CONNECT_PROJECTS} 个）` : ""}
              </span>
              {selectedItems.length > 0 && (
                <button
                  aria-label="清空已选"
                  className={picker ? "repo-clear-selection" : "btn"}
                  disabled={running}
                  onClick={() => { setSelected(new Map()); inputRef.current?.focus({ preventScroll: true }); }}
                  title="清空已选"
                  type="button"
                >
                  {picker ? <X aria-hidden="true" size={13} /> : "清空已选"}
                </button>
              )}
            </div>
            <button
              className="btn btn-primary"
              disabled={selectedItems.length === 0 || overSelect || running || previewBusy}
              onClick={() => setConfirm({ ids: selectedItems.map((item) => item.id), retry: false })}
              ref={connectRef}
              type="button"
            >
              {running ? "接入中…" : picker ? "接入所选项目" : "接入所选仓库"}
            </button>
          </div>
        )}
      </div>

      {!picker && <>
      <details className="sc-fold repo-connected" ref={connectedRef}>
        <summary>
          已接入的仓库
          <span className="sc-fold-sum">
            {!scan
              ? "未扫描 · 展开后点击「扫描已接入」"
              : scan.phase === "listing"
                ? "正在列出项目…"
                : scan.phase === "failed"
                  ? "扫描失败"
                  : scan.phase === "running"
                    ? `已检查 ${scan.checked}/${scan.total}`
                    : `${scannedConnected.length} 个 · 已检查 ${scan.checked}/${scan.total}${scan.phase === "stopped" ? "（已停止）" : ""}${scan.truncated ? " · 清单已截断" : ""}`}
          </span>
        </summary>
        <div className="sc-fold-body">
          <div className="repo-scan-bar">
            {scan?.phase === "running" || scan?.phase === "listing" ? (
              <button className="btn repo-conn-retry" disabled={scan.phase === "listing"} onClick={stopScan} type="button">停止</button>
            ) : (
              <button className="btn repo-conn-retry" disabled={previewBusy || busy} onClick={() => void startScan()} type="button">
                {scan ? "重新扫描已接入" : "扫描已接入"}
              </button>
            )}
            {scan && scan.phase !== "failed" ? (
              <span aria-live="polite" className="repo-scan-progress" role="status">
                <progress aria-label="扫描进度" max={Math.max(1, scan.total)} value={scan.checked} />
                <span className="repo-scan-text">
                  {scan.phase === "listing" ? "正在列出项目…" : `已检查 ${scan.checked}/${scan.total}`}
                  {scan.phase === "stopped" ? " · 已停止" : scan.phase === "done" ? " · 完成" : ""}
                </span>
              </span>
            ) : null}
          </div>
          {scan?.restoredAt ? (
            <p className="sc-hint repo-scan-restored" role="status">
              显示的是上次扫描的记录（{formatScanAge(scan.restoredAt, Date.now())}），本次登录内保留；如需最新状态请点「重新扫描已接入」。
            </p>
          ) : null}
          {scan?.truncated ? (
            <p className="sc-err repo-conn-stale" role="alert">
              你可配置的项目已超过 {CANDIDATE_LIMIT} 个，扫描清单不完整；请在上方用更具体的模式匹配查看。
            </p>
          ) : null}
          {scan?.phase === "failed" ? (
            <p className="sc-err repo-conn-stale" role="alert">
              扫描失败：{scan.error}
            </p>
          ) : null}
          <ul aria-label="已接入的仓库" className="repo-conn-list">
            {!scan ? (
              <li className="repo-conn-empty">点击「扫描已接入」后，每批检查 {PAGE_SIZE} 个可配置的项目。扫描完成或停止后，本次登录可查看结果。</li>
            ) : null}
            {scan && (scan.phase === "done" || scan.phase === "stopped") && scannedConnected.length === 0 ? (
              <li className="repo-conn-empty">{scan.checked === 0 ? "没有可配置的项目。" : "已检查的项目中没有已接入的仓库。匹配后勾选项目即可接入。"}</li>
            ) : null}
            {scannedConnected.map((item) => {
              const steps = disconnectResults.has(item.id) ? disconnectStepsFor(disconnectResults.get(item.id)!, botUsername) : [];
              const unknown = item.status === "unknown";
              return (
                <li className={unknown ? "is-unknown" : undefined} data-status={item.status} key={item.id}>
                  <div className="repo-conn-main">
                    <ProjectLink item={item} />
                    {disconnecting.has(item.id) ? (
                      <span className="st busy"><span aria-hidden="true" className="sdot" />解除中…</span>
                    ) : (
                      <ProjectConnectionBadge status={item.status} />
                    )}
                    {item.missing.length > 0 ? (
                      <span className="repo-chips">
                        {item.missing.map((key) => <span className="chip" key={key}>{PROJECT_CONNECT_MISSING_LABELS[key]}</span>)}
                      </span>
                    ) : null}
                    <span className="rc-meta">
                      {unknown ? "状态未知" : `${ACCESS_LABELS[item.botAccessLevel] ?? `Level ${item.botAccessLevel}`} · ${requiredEvents.length} 类事件 · ${sslLabel}`}
                    </span>
                    {unknown ? (
                      <button className="btn repo-conn-retry" disabled={busy || disconnecting.has(item.id)} onClick={() => void rescan(item)} type="button">重试</button>
                    ) : (
                      <button
                        className="btn repo-conn-retry repo-disconnect-btn"
                        disabled={busy || disconnecting.has(item.id)}
                        onClick={() => setDisconnectTarget({ item, source: "scan" })}
                        type="button"
                      >
                        {disconnecting.has(item.id) ? "解除中…" : "解除接入"}
                      </button>
                    )}
                  </div>
                  {unknown && item.error ? <div className="repo-step bad repo-unknown-why"><span className="rs-k">原因</span><span>{item.error}</span></div> : null}
                  {steps.length > 0 ? (
                    <div aria-label="解除步骤" className="repo-steps" role="list">
                      {steps.map((step) => (
                        <div className={`repo-step ${step.tone}`} key={step.k} role="listitem">
                          <span className="rs-k">{step.k}</span>
                          <span>{step.text}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {disconnectError?.source === "scan" ? (
            <div className="notice error repo-notice" role="alert">
              <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" viewBox="0 0 24 24" width="14"><circle cx="12" cy="12" r="10" /><path d="m15 9-6 6M9 9l6 6" /></svg>
              <span>{disconnectError.message}</span>
            </div>
          ) : null}
          <p className="sc-hint repo-conn-hint">已接入 = 机器人{botUsername ? ` @${botUsername}` : ""} 权限 ≥ Developer 且 Webhook 事件齐全；部分配置的项目也会列出。再次接入只会重写 secret，幂等。</p>
        </div>
      </details>

      <details className="sc-fold repo-help">
        <summary>
          接入会做什么
          <span className="sc-fold-sum">机器人 Developer · Webhook {requiredEvents.length > 0 ? `${requiredEvents.length} 类事件` : "事件"} · 一次性通配符</span>
        </summary>
        <div className="sc-fold-body">
          <ul className="repo-help-list">
            <li>成员：将机器人{botUsername ? <> <span className="mono">@{botUsername}</span></> : null} 加为 Developer；已是 Developer 或更高权限时跳过，从不降级。</li>
            <li>
              Webhook：{hookUrl ? <>目标 <span className="mono">{hookUrl}</span>，</> : null}事件 {eventLabels || "MR / Issue / Note / Pipeline"}（Pipeline 用于持续关注 CI 失败）。{sslVerification ? "开启 SSL 校验" : "部署为 http，不开启 SSL 校验"}，secret 重写为当前值；只修复同 URL 的 Hook，不删除其他 Hook，不重复创建。
            </li>
            <li>权限：执行前再次校验你仍是该项目的 Maintainer / Owner；否则该项目标记失败，不做任何写操作。</li>
            <li>通配符：只在本次匹配时展开；确认后仅发送项目 ID，不保存模式，新建仓库不会自动接入。</li>
            <li>检测：状态按页懒加载（每页 {PAGE_SIZE} 个一次请求）并缓存；某项检测失败不影响其他项，可行内「重试」。</li>
            <li>失败：按项目列出原因，可「仅重试失败项目」；重复接入是幂等的。</li>
            <li>解除接入：删除 CI Agent 的 Webhook 并移除机器人的直接成员身份。继承的群组权限不改动，运行中的任务不受影响。</li>
            <li>审计：每个项目写入一条 <span className="mono">repo_connect</span> / <span className="mono">repo_disconnect</span> 记录，不包含 secret。</li>
          </ul>
        </div>
      </details>

      </>}

      {confirm ? (
        <ConnectConfirmDialog
          guided={showPickerGuide}
          botUsername={botUsername}
          eventLabels={eventLabels}
          hookUrl={hookUrl}
          sslLabel={sslLabel}
          items={confirm.ids.map((id) => statuses.get(id) ?? selected.get(id)).filter((item): item is ProjectConnectPreviewItem => Boolean(item))}
          retry={confirm.retry}
          onClose={() => {
            setConfirm(null);
            (confirm.retry ? retryRef : connectRef).current?.focus({ preventScroll: true });
          }}
          onConfirm={(ids) => {
            setConfirm(null);
            void run(ids);
          }}
        />
      ) : null}
      {disconnectTarget ? (
        <DisconnectConfirmDialog
          botUsername={botUsername}
          item={disconnectTarget.item}
          onClose={() => setDisconnectTarget(null)}
          onConfirm={() => {
            const target = disconnectTarget;
            setDisconnectTarget(null);
            void disconnectOne(target.item, target.source);
          }}
        />
      ) : null}
    </>
  );
}

function highlightMatch(text: string, query: string) {
  const normalized = text.toLowerCase();
  const term = query.toLowerCase().split(/[/*\s]+/).filter(Boolean).find((word) => normalized.includes(word));
  if (!term) return text;
  const start = normalized.indexOf(term);
  const end = start + term.length;
  return <>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>;
}

function ProjectLink({ item, compact = false, query = "" }: {
  item: Pick<ProjectConnectPreviewItem, "pathWithNamespace" | "webUrl" | "name">; compact?: boolean; query?: string;
}) {
  const namespace = item.pathWithNamespace.slice(0, Math.max(0, item.pathWithNamespace.lastIndexOf("/")));
  const source = compact ? namespace : item.pathWithNamespace;
  const name = item.name || item.pathWithNamespace;
  return (
    <a className="repo-link" href={item.webUrl} rel="noopener noreferrer" target="_blank" title={`在 GitLab 中打开 ${item.pathWithNamespace}`}>
      <span className="repo-project-label">
        <span className="repo-path-t">{highlightMatch(name, query)}</span>
        {item.name && source ? <small className="mono">{highlightMatch(source, query)}</small> : null}
      </span>
      <ExternalIcon />
      <span className="sr-only">（在 GitLab 中打开）</span>
    </a>
  );
}

export function ProjectConnectionBadge({ status, english }: { status: ProjectConnectStatus; english?: boolean }) {
  return (
    <span className={`st ${STATUS_CLASS[status]}`}>
      <span aria-hidden="true" className="sdot" />
      {english ? { configured: "Configured", partial: "Partially configured", unconfigured: "Not configured", unknown: "Check failed" }[status]
        : STATUS_LABELS[status]}
    </span>
  );
}

/** Row for a candidate whose page probe has not answered yet: path is known, status is a skeleton. */
function PendingRow({ candidate, picker, query }: { candidate: ProjectConnectCandidate; picker: boolean; query: string }) {
  return (
    <tr className="repo-row is-pending" data-status="pending">
      <td className="repo-check">
        <label className="repo-cb">
          <input aria-label={`选择 ${candidate.pathWithNamespace}（检测中）`} checked={false} disabled readOnly type="checkbox" />
        </label>
      </td>
      <td className="repo-path"><ProjectLink compact={picker} item={candidate} query={picker ? query : ""} /></td>
      <td className="repo-status">
        <span className="st busy"><span aria-hidden="true" className="sdot" />检测中…</span>
      </td>
      <td className="repo-missing"><span aria-hidden="true" className="repo-skel-cell" /></td>
      <td className="repo-bot"><span aria-hidden="true" className="repo-skel-cell" /></td>
      <td className="repo-actions" />
    </tr>
  );
}

function ProjectRow({
  botUsername,
  connected = false,
  disabled,
  disconnecting,
  disconnectResult,
  eventLabels,
  hookUrl,
  sslLabel,
  item,
  picker,
  query,
  result,
  running,
  selected,
  onDisconnect,
  onRetry,
  onToggle,
}: {
  botUsername: string | undefined;
  connected?: boolean;
  disabled: boolean;
  disconnecting: boolean;
  disconnectResult?: ProjectDisconnectResult;
  eventLabels: string;
  hookUrl: string | undefined;
  sslLabel: string;
  item: ProjectConnectPreviewItem;
  picker: boolean;
  query: string;
  result?: ProjectConnectResult;
  running: boolean;
  selected: boolean;
  onDisconnect: () => void;
  onRetry: () => void;
  onToggle: (id: number, on: boolean) => void;
}) {
  const unknown = item.status === "unknown";
  const guide = useGuide();
  const steps = result
    ? stepsFor(result, botUsername, hookUrl, eventLabels, sslLabel)
    : disconnectResult ? disconnectStepsFor(disconnectResult, botUsername) : [];
  const stepsLabel = result ? "接入步骤" : "解除步骤";
  const selectable = !disabled && (item.status === "unconfigured" || item.status === "partial");
  return (
    <tr
      className={`repo-row${connected ? " is-connected" : ""}${running || disconnecting ? " running" : ""}${unknown ? " is-unknown" : ""}`}
      data-status={item.status}
      onClick={(event) => {
        // Click anywhere on the row toggles, except the link / checkbox / buttons / steps.
        if (!selectable) return;
        const target = event.target as HTMLElement;
        if (target.closest("a,input,label,button,.repo-steps")) return;
        onToggle(item.id, !selected);
      }}
    >
      <td className="repo-check">
        <label className="repo-cb">
          <input
            aria-label={`选择 ${item.pathWithNamespace}`}
            checked={selected}
            disabled={!selectable}
            onChange={(event) => onToggle(item.id, event.currentTarget.checked)}
            type="checkbox"
          />
        </label>
      </td>
      <td className="repo-path">
        <ProjectLink compact={picker} item={item} query={picker ? query : ""} />
        {unknown && item.error ? <div className="repo-step bad repo-unknown-why"><span className="rs-k">原因</span><span>{item.error}</span></div> : null}
        {steps.length > 0 ? (
          <div aria-label={stepsLabel} className="repo-steps" role="list">
            {steps.map((step) => (
              <div className={`repo-step ${step.tone}`} key={step.k} role="listitem">
                <span className="rs-k">{step.k}</span>
                <span>{step.text}</span>
              </div>
            ))}
          </div>
        ) : null}
      </td>
      <td className="repo-status">
        {running ? (
          <span className="st busy"><span aria-hidden="true" className="sdot" />接入中…</span>
        ) : disconnecting ? (
          <span className="st busy"><span aria-hidden="true" className="sdot" />解除中…</span>
        ) : (
          <ProjectConnectionBadge status={item.status} />
        )}
        {picker && unknown && <button className="btn repo-conn-retry" disabled={disabled} onClick={onRetry} type="button">重试</button>}
        {picker && guide && connected && <Link className="repo-existing-project" to={`/profile/${item.id}/connection`}>检查首评审</Link>}
      </td>
      <td className="repo-missing">
        {item.missing.length === 0 ? (
          <span className="dim">—</span>
        ) : (
          <div className="repo-chips">
            {item.missing.map((key) => <span className="chip" key={key}>{PROJECT_CONNECT_MISSING_LABELS[key]}</span>)}
          </div>
        )}
      </td>
      <td className="repo-bot">{unknown ? <span className="dim">—</span> : ACCESS_LABELS[item.botAccessLevel] ?? `Level ${item.botAccessLevel}`}</td>
      <td className="repo-actions">
        {unknown ? (
          <button className="btn repo-conn-retry" disabled={disabled} onClick={onRetry} type="button">重试</button>
        ) : item.status === "configured" || item.status === "partial" ? (
          <button className="btn repo-conn-retry repo-disconnect-btn" disabled={disabled || disconnecting} onClick={onDisconnect} type="button">
            {disconnecting ? "解除中…" : "解除接入"}
          </button>
        ) : null}
      </td>
    </tr>
  );
}

/** Shared <dialog> lifecycle: open as modal on mount, focus cancel, close on unmount. */
function useModalDialog(initialFocus?: string) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    ((initialFocus ? dialog.querySelector<HTMLElement>(initialFocus) : null) ?? cancelRef.current)?.focus();
    return () => dialog.close();
  }, [initialFocus]);
  return { dialogRef, cancelRef };
}

export function ProjectConnectPicker({ onClose, onConnected, initialProjectId }: {
  onClose: () => void; onConnected?: () => void; initialProjectId?: number;
}) {
  const { dialogRef, cancelRef } = useModalDialog("#repo-pattern");
  const [connecting, setConnecting] = useState(false);
  const close = () => { if (!connecting) onClose(); };
  return (
    <dialog
      aria-labelledby="project-connect-picker-title"
      className="skill-dialog repo-picker"
      onCancel={(event) => { event.preventDefault(); close(); }}
      ref={dialogRef}
    >
      <header className="skill-dialog-head">
        <h2 id="project-connect-picker-title">接入项目</h2>
        <GuideButton resumeOnly />
        <button aria-label="关闭接入项目" className="skill-dialog-close" disabled={connecting} onClick={close} ref={cancelRef} type="button">×</button>
      </header>
      <div className="repo-picker-body">
        <ProjectConnectSection initialProjectId={initialProjectId} picker onConnectingChange={setConnecting} onConnected={onConnected} />
      </div>
    </dialog>
  );
}

/**
 * Confirm with the exact list. Only the primary button posts, and it posts the
 * ids in this list — never the pattern.
 */
function ConnectConfirmDialog({
  guided,
  botUsername,
  eventLabels,
  hookUrl,
  sslLabel,
  items,
  retry,
  onClose,
  onConfirm,
}: {
  guided: boolean;
  botUsername: string | undefined;
  eventLabels: string;
  hookUrl: string | undefined;
  sslLabel: string;
  items: ProjectConnectPreviewItem[];
  retry: boolean;
  onClose: () => void;
  onConfirm: (ids: number[]) => void;
}) {
  const { dialogRef, cancelRef } = useModalDialog();
  const n = items.length;
  return (
    <dialog
      aria-labelledby="dlg-rc-title"
      aria-modal="true"
      className="skill-dialog auth-confirm repo-confirm"
      data-guided={guided || undefined}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === dialogRef.current) onClose(); }}
      ref={dialogRef}
    >
      <div className="skill-dialog-inner">
        <header className="skill-dialog-head">
          <span className="skill-dialog-title"><strong id="dlg-rc-title">{retry ? `重试 ${n} 个失败项目？` : `接入 ${n} 个仓库？`}</strong></span>
        </header>
        <div className="skill-dialog-body">
          <p className="dlg-text">
            将为以下项目添加机器人{botUsername ? <> <b>@{botUsername}</b></> : null}（Developer，已有更高权限不降级）并创建或修复 Webhook{hookUrl ? <> <span className="mono">{hookUrl}</span></> : null}（{eventLabels} 事件 · {sslLabel} · 重写为当前 secret）。
          </p>
          <ul aria-label="将接入的项目" className="rc-list">
            {items.map((item) => (
              <li key={item.id}>
                <span className="rc-path" title={item.pathWithNamespace}>{item.pathWithNamespace}</span>
                <span className="rc-miss">{item.missing.length > 0 ? `缺 ${item.missing.length} 项` : "已是目标配置"}</span>
                <ProjectConnectionBadge status={item.status} />
              </li>
            ))}
          </ul>
          <p className="ac-help rc-note">仅处理上述项目 ID，不会重新展开通配符；重复接入是幂等的，已是目标配置的项目会被跳过。</p>
        </div>
        <footer className="skill-dialog-foot auth-confirm-foot">
          <GuideButton resumeOnly />
          <button className="btn" onClick={onClose} ref={cancelRef} type="button">取消</button>
          <button
            className="btn btn-primary"
            disabled={n === 0}
            onClick={() => onConfirm(items.map((item) => item.id))}
            type="button"
          >
            {retry ? `确认重试 ${n} 个` : `确认接入 ${n} 个`}
          </button>
        </footer>
      </div>
    </dialog>
  );
}

/** 解除接入 confirm: states exactly what will be deleted and what will not change. */
function DisconnectConfirmDialog({
  botUsername,
  item,
  onClose,
  onConfirm,
}: {
  botUsername: string | undefined;
  item: ProjectConnectPreviewItem;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { dialogRef, cancelRef } = useModalDialog();
  return (
    <dialog
      aria-labelledby="dlg-rd-title"
      aria-modal="true"
      className="skill-dialog auth-confirm repo-confirm"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === dialogRef.current) onClose(); }}
      ref={dialogRef}
    >
      <div className="skill-dialog-inner">
        <header className="skill-dialog-head">
          <span className="skill-dialog-title"><strong id="dlg-rd-title">解除接入 {item.pathWithNamespace}？</strong></span>
        </header>
        <div className="skill-dialog-body">
          <p className="dlg-text">
            将删除 CI Agent 的 Webhook，并移除机器人{botUsername ? <> <b>@{botUsername}</b></> : null} 的直接成员身份（继承的群组权限不会改动）。该项目上正在运行的任务不受影响，但之后不再接收事件。
          </p>
          <ul aria-label="将解除接入的项目" className="rc-list">
            <li>
              <span className="rc-path" title={item.pathWithNamespace}>{item.pathWithNamespace}</span>
              <span className="rc-miss">{ACCESS_LABELS[item.botAccessLevel] ?? `Level ${item.botAccessLevel}`}</span>
              <ProjectConnectionBadge status={item.status} />
            </li>
          </ul>
          <p className="ac-help rc-note">以你的 GitLab 身份执行，会先校验你仍是该项目的 Maintainer / Owner；写入一条 <span className="mono">repo_disconnect</span> 审计记录。</p>
        </div>
        <footer className="skill-dialog-foot auth-confirm-foot">
          <button className="btn" onClick={onClose} ref={cancelRef} type="button">取消</button>
          <button className="btn btn-danger" onClick={onConfirm} type="button">确认解除接入</button>
        </footer>
      </div>
    </dialog>
  );
}
