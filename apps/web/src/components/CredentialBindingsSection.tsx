import { useAgentNames } from "../coding-agent-addons.ts";
import { CredentialQuotaInfo } from "./credentials/CredentialQuotaInfo.tsx";
import { useCallback, useEffect, useRef, useState, type ComponentProps, type SyntheticEvent } from "react";

import { Link, useInRouterContext, useLocation } from "react-router-dom";

import {
  bindingErrorMessage,
  createCredentialBinding,
  deleteCredentialBinding,
  fetchCredentialBindingModels,
  fetchCredentialBindings,
  fetchMyCredentials,
  verifyCredential,
  orderCredentialFallbacks,
  prioritizeCredentialBinding,
  saveBindingModelMapping,
  updateCredentialDistribution,
  CodedApiError,
  type BindingTarget,
  type CopilotCatalogModel,
  type CredentialBinding,
  type CredentialDistributionMap,
  type CredentialDistributionMode,
  type CredentialView,
  type InheritedFallbackLayer,
} from "../api.ts";
import { formatTimestamp, labelForAgent } from "./shared.ts";
import { GroupEditor, GroupRows, useActiveField, useGroupField } from "./GroupEditor.tsx";
import { InlineNotice } from "./ui/inline-notice.tsx";
import { GuideButton, useGuide } from "./onboarding/Guide.tsx";
import { BindingGuide, BindingStatusGuide } from "./onboarding/BindingGuide.tsx";

type RunnerAgent = NonNullable<CredentialView["agent"]>;

export const RUNNER_AGENTS: readonly RunnerAgent[] = ["codex", "claude", "opencode"];

export function cancelModelMapping(event: Pick<SyntheticEvent, "preventDefault">, busy: boolean, onCancel: () => void): void {
  if (busy) event.preventDefault();
  else onCancel();
}

export function bindingMatchesRunner(binding: CredentialBinding, runner: RunnerAgent): boolean {
  if (binding.runnerAgent) return binding.runnerAgent === runner;
  return binding.method === "copilot" ? runner === "codex" || runner === "claude" : binding.agent === runner;
}

export function credentialMatchesRunner(credential: CredentialView, runner: RunnerAgent): boolean {
  if (credential.method === "copilot") return runner === "codex" || runner === "claude";
  if (credential.method === "openai_responses") return runner === "codex";
  if (credential.method === "openai_chat") return runner === "codex" || runner === "opencode";
  if (credential.method === "anthropic_messages" || credential.method === "openai_chat_as_anthropic") return runner === "claude" || runner === "opencode";
  return credential.agent === runner;
}

export function selectedRunnerBinding(
  bindings: readonly CredentialBinding[],
  runner: RunnerAgent,
): CredentialBinding | undefined {
  const serverResolved = bindings.some((binding) => binding.effectiveForAgents !== undefined || binding.effective !== undefined);
  return bindings.find((binding) =>
    (binding.effectiveForAgents !== undefined
      ? binding.effectiveForAgents.includes(runner)
      : !serverResolved || binding.effective === true) &&
    binding.disabledReason === undefined &&
    !bindingNeedsModelMapping(binding) &&
    bindingMatchesRunner(binding, runner));
}

function bindingNeedsModelMapping(binding: CredentialBinding): boolean {
  return binding.modelSlots?.some((slot) => slot.required && !(slot.model ?? "").trim()) ?? false;
}

function methodText(method: CredentialBinding["method"]): string {
  if (method === "copilot") return "GitHub Copilot";
  if (method === "openai_responses") return "OpenAI Responses";
  if (method === "openai_chat") return "OpenAI Chat Completions";
  if (method === "anthropic_messages") return "Anthropic Messages";
  return method === "apikey" ? "API Key" : "登录产物";
}

const DISTRIBUTION_LABELS: Record<CredentialDistributionMode, string> = {
  priority: "主备顺序（默认）",
  weighted_quota: "按剩余额度加权",
  highest_quota: "最高剩余额度优先",
};

const DISTRIBUTION_HINTS: Record<CredentialDistributionMode, string> = {
  priority: "主凭证优先，耗尽或达保底时按顺序回退。",
  weighted_quota: "按套餐容量与高于保底额度的剩余量加权随机分配。",
  highest_quota: "优先分配给当前有效剩余额度最高的凭证。",
};

const PLAN_MULTIPLIERS: Record<string, number> = {
  free: 0.25, go: 0.25, plus: 1, team: 1, business: 1, edu: 1, edu_plus: 1,
  enterprise: 2, ent26: 2, enterprise_cbp_automation: 2, enterprise_cbp_usage_based: 2,
  prolite: 5, self_serve_business_prolite: 5, pro: 20, edu_pro: 20, promax: 40,
};

function estimatedCapacity(binding: CredentialBinding, now: number): number {
  const shortReserve = Math.max(0, Math.min(99, binding.reserveQuotaPercent ?? 0));
  const weeklyReserve = Math.max(0, Math.min(99, binding.reserveQuotaWeeklyPercent ?? 0));
  const quota = binding.quota;
  let multiplier = 1;
  let headroom: number | undefined;
  if (quota && (quota.source === "codex" || quota.source === "copilot")) {
    if (quota.source === "codex" && quota.planType) {
      multiplier = PLAN_MULTIPLIERS[quota.planType.toLowerCase()] ?? 1;
    } else if (quota.source === "copilot" && quota.entitlement && quota.entitlement > 0) {
      multiplier = Math.max(0.1, quota.entitlement / 300);
    }
    const active = quota.windows.filter((w) =>
      w.unit === "percent" &&
      (quota.source === "codex"
        ? w.resetsAt !== undefined && w.resetsAt > now
        : w.resetsAt === undefined || w.resetsAt > now),
    );
    if (active.length > 0) {
      headroom = Math.min(...active.map((w) => {
        const floor = w.minutes !== undefined && w.minutes > 1440 ? weeklyReserve : shortReserve;
        return Math.max(0, w.remaining - floor);
      }));
    }
  }
  const effectiveHeadroom = headroom !== undefined ? headroom : Math.max(1, 100 - Math.max(shortReserve, weeklyReserve));
  return Math.max(1, effectiveHeadroom * multiplier);
}

function optionText(binding: CredentialBinding, currentUserId?: number): string {
  const mine = binding.ownerGitlabUserId === currentUserId ? "我" : `@${binding.ownerUsername}`;
  return `${binding.label} · ${mine} · ${methodText(binding.method)}`;
}

type DeploymentClear = { runner: RunnerAgent; rows: CredentialBinding[] };

function sharedRoute(row: CredentialBinding) {
  return !row.runnerAgent && row.method === "copilot";
}

function visibleRows(rows: CredentialBinding[], runner: RunnerAgent, userId?: number) {
  const current = selectedRunnerBinding(rows, runner);
  return rows.filter(row => bindingMatchesRunner(row, runner) &&
    (row.projectFallback || row.ownerGitlabUserId === userId || row.id === current?.id));
}

function deploymentRows(rows: CredentialBinding[], runner: RunnerAgent, userId?: number) {
  return visibleRows(rows, runner, userId).filter(row => row.targetKind === "system" && row.targetRef === undefined);
}

/** Fixed runner routes shared by project, group and system scopes. */
export function CredentialBindingsSection({
  target,
  targetLabel,
  heading,
  hint,
  currentUserId,
  defaultAgent,
  focusRequest,
  routeRequest,
  initialCanPrioritize = false,
  initialCanUnbindOthers = false,
  refreshToken = 0,
  initialBindings,
  initialBindingsError,
  initialCredentials,
  initialDistributionModes,
  initialInheritedFallbacks,
  onBindingsChanged,
  onChanged,
}: {
  target: BindingTarget;
  targetLabel: string;
  heading: string;
  hint?: string;
  currentUserId?: number;
  defaultAgent?: RunnerAgent | undefined;
  focusRequest?: string | undefined;
  routeRequest?: { agent: RunnerAgent } | undefined;
  /** Ready-data companion for static rendering in tests; live requests replace it. */
  initialCanPrioritize?: boolean;
  initialCanUnbindOthers?: boolean;
  refreshToken?: number;
  initialBindings?: CredentialBinding[];
  /** Failed-snapshot companion for static rendering; a successful read clears it. */
  initialBindingsError?: string;
  initialCredentials?: CredentialView[];
  initialDistributionModes?: CredentialDistributionMap;
  initialInheritedFallbacks?: Partial<Record<RunnerAgent, InheritedFallbackLayer[]>>;
  onBindingsChanged?: (target: BindingTarget, delta: 1 | -1) => void;
  onChanged?: () => void;
}) {
  const installed = useAgentNames();
  const [bindings, setBindings] = useState<CredentialBinding[]>(initialBindings ?? []);
  // Uninstalling an addon must not hide the bindings its users already created.
  const agents = [...installed];
  for (const binding of bindings) {
    const runner = binding.runnerAgent ?? binding.agent;
    if (runner && !agents.includes(runner)) agents.push(runner);
  }
  const [projectFallbackAgents, setProjectFallbackAgents] = useState<RunnerAgent[]>([]);
  const [exhaustedAgents, setExhaustedAgents] = useState<RunnerAgent[]>([]);
  const [distributionModes, setDistributionModes] = useState<CredentialDistributionMap>(initialDistributionModes ?? {});
  const [inheritedFallbacks, setInheritedFallbacks] = useState<Partial<Record<RunnerAgent, InheritedFallbackLayer[]>>>(
    initialInheritedFallbacks ?? {},
  );
  const [bindingsError, setBindingsError] = useState<string | null>(initialBindingsError ?? null);
  const [bindingsLoading, setBindingsLoading] = useState(initialBindings === undefined && !initialBindingsError);
  const [credentials, setCredentials] = useState<CredentialView[]>(initialCredentials ?? []);
  const [credentialsError, setCredentialsError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [oauthMissing, setOauthMissing] = useState(false);
  const [success, setSuccess] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const unbindTrigger = useRef<HTMLButtonElement | null>(null);
  const [clearing, setClearing] = useState<DeploymentClear | null>(null);
  const [clearError, setClearError] = useState<string | null>(null);
  const clearTrigger = useRef<HTMLSelectElement | null>(null);
  const mappingTrigger = useRef<HTMLElement | null>(null);
  const section = useRef<HTMLDivElement | null>(null);
  const [confirming, setConfirming] = useState<CredentialBinding | null>(null);
  const [mapping, setMapping] = useState<{ binding: CredentialBinding; prioritizeAfterSave: boolean; appendTo?: CredentialBinding } | null>(null);
  const [canPrioritize, setCanPrioritize] = useState(initialCanPrioritize);
  const [canUnbindOthers, setCanUnbindOthers] = useState(initialCanUnbindOthers);
  const requestSeq = useRef(0);
  const active = useActiveField();
  const guide = useGuide();
  const guided = target.kind === "project" && guide?.page === "binding" && guide.projectId === target.ref;
  const focusAgent = guided && guide.agent ? guide.agent : defaultAgent;
  const systemField = useGroupField(routeRequest ? "credential." + routeRequest.agent : "");
  const inRouter = useInRouterContext();
  const opened = useRef<string>();
  const targetKey = target.kind === "system" ? "system" : `${target.kind}:${target.ref}`;

  const load = useCallback(() => {
    const seq = ++requestSeq.current;
    setBindingsLoading(true);
    setError(null);
    setCanUnbindOthers(false);
    void Promise.allSettled([fetchCredentialBindings(target), fetchMyCredentials()]).then(([list, mine]) => {
      if (seq !== requestSeq.current) return;
      setBindingsLoading(false);
      if (list.status === "fulfilled") {
        setBindings(list.value.bindings);
        setProjectFallbackAgents(list.value.projectFallbackAgents ?? []);
        setExhaustedAgents(list.value.exhaustedAgents ?? []);
        setDistributionModes(list.value.distributionModes ?? {});
        setInheritedFallbacks(list.value.inheritedFallbacks ?? {});
        setBindingsError(null);
        setCanPrioritize(list.value.canPrioritize === true);
        setCanUnbindOthers(list.value.canUnbindOthers);
        setOauthMissing(false);
      } else {
        setOauthMissing(list.reason instanceof CodedApiError && list.reason.code === "oauth_required");
        setBindingsError(bindingErrorMessage(list.reason));
      }
      if (mine.status === "fulfilled") {
        setCredentials(mine.value);
        setCredentialsError(null);
      } else {
        setCredentials([]);
        setCredentialsError(bindingErrorMessage(mine.reason));
      }
    });
    // target is an object literal at every call site; targetKey is its stable identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  useEffect(() => load(), [load, refreshToken]);

  // The checklist arrives before either the selected Agent or its routes.
  // A later refresh must never reopen a dismissed row or steal focus.
  useEffect(() => {
    if (!focusRequest) { opened.current = undefined; return; }
    if (!active || target.kind !== "project" || focusRequest === opened.current) return;
    if (active[0]) { opened.current = focusRequest; return; }
    if (!focusAgent || bindingsLoading || bindingsError) return;
    opened.current = focusRequest;
    active[1]("credential." + focusAgent);
  }, [active, target.kind, focusRequest, focusAgent, bindingsLoading, bindingsError]);

  // Runner details may arrive while the list is loading. Honour each jump
  // once, including a repeat visit to an already expanded credential.
  const visited = useRef<typeof routeRequest>();
  useEffect(() => {
    if (!routeRequest || routeRequest === visited.current || target.kind !== "system") return;
    if (bindingsLoading || bindingsError || busy || confirming || clearing || mapping) return;
    visited.current = routeRequest;
    const key = "credential." + routeRequest.agent;
    if (systemField[0] === key) {
      section.current?.querySelector("select")?.focus({ preventScroll: true });
    } else {
      setSuccess(null);
      setError(null);
      systemField[1](key);
    }
  }, [routeRequest, systemField, target.kind, bindingsLoading, bindingsError, busy, confirming, clearing, mapping]);

  const clearDeployment = async ({ runner, rows }: DeploymentClear) => {
    if (target.kind !== "system" || busy || !canUnbindOthers || bindingsLoading || bindingsError) return;
    setBusy(true);
    let removed = 0;
    let failure = "";
    try {
      const fresh = await fetchCredentialBindings(target);
      const latest = deploymentRows(fresh.bindings, runner, currentUserId);
      if (!fresh.canUnbindOthers || latest.length !== rows.length || rows.some(row =>
        !row.revision || sharedRoute(row) || !latest.some(item => item.id === row.id && item.revision === row.revision &&
          item.label === row.label && item.ownerGitlabUserId === row.ownerGitlabUserId && !sharedRoute(item)))) {
        throw new Error("绑定已变化，请核对后重试");
      }
      // Remove fallbacks before the current winner so a partial failure cannot promote an older credential.
      const current = selectedRunnerBinding(latest, runner);
      for (const row of [...rows.filter(item => item.id !== current?.id), ...(current ? [current] : [])]) {
        await deleteCredentialBinding(target, row.id, row.revision);
        removed++;
      }
    } catch (caught) {
      failure = bindingErrorMessage(caught);
    }
    // A lost response may still have committed. Never infer success from the local selection.
    ++requestSeq.current;
    try {
      const fresh = await fetchCredentialBindings(target);
      setBindings(fresh.bindings);
      setProjectFallbackAgents(fresh.projectFallbackAgents ?? []);
      setExhaustedAgents(fresh.exhaustedAgents ?? []);
      setDistributionModes(fresh.distributionModes ?? {});
      setInheritedFallbacks(fresh.inheritedFallbacks ?? {});
      setCanUnbindOthers(fresh.canUnbindOthers);
      setBindingsError(null);
      const remaining = deploymentRows(fresh.bindings, runner, currentUserId);
      if (failure || remaining.length) {
        setClearError([failure || "绑定已变化", `已确认解绑 ${removed}/${rows.length} 份`,
          remaining.length ? "当前仍绑定：" + remaining.map(item => item.label).join("、") : "当前已无绑定"].join("。"));
      } else {
        setSuccess(`${labelForAgent(runner)} 部署级路由已清除`);
      }
    } catch (caught) {
      setBindingsError(bindingErrorMessage(caught));
      setCanUnbindOthers(false);
      setClearError(`${failure} 已确认解绑 ${removed}/${rows.length} 份，无法确认最终状态，请重试读取。`);
    } finally {
      setBindingsLoading(false);
      setBusy(false);
      setClearing(null);
      if (removed) onChanged?.();
    }
  };

  const reorder = async (primary: CredentialBinding, ids: string[]) => {
    setBusy(true);
    setSuccess(null);
    try {
      await orderCredentialFallbacks(target, primary, ids);
      onChanged?.();
      load();
    } catch (caught) {
      setError(bindingErrorMessage(caught));
    } finally { setBusy(false); }
  };

  const selectCredential = async (runner: RunnerAgent, select: HTMLSelectElement | HTMLButtonElement, appendTo?: CredentialBinding) => {
    const value = select.value;
    setClearError(null);
    if (!value) {
      if (target.kind !== "system" || !canUnbindOthers || busy || bindingsLoading || bindingsError) return;
      const rows = deploymentRows(bindings, runner, currentUserId);
      if (!rows.length) return;
      setSuccess(null);
      setError(null);
      if (rows.some(sharedRoute)) {
        setClearError("旧版 Copilot 绑定由 Codex 和 Claude Code 共用。请在对应行逐条检查并处理共享绑定后再试。");
        return;
      }
      if (!(select instanceof HTMLSelectElement)) return;
      clearTrigger.current = select;
      setClearing({ runner, rows });
      return;
    }
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      mappingTrigger.current = select;
      if (appendTo) {
        const existing = bindings.find(b => value === "binding:" + b.id);
        const item = existing ?? await createCredentialBinding(target, value.slice("credential:".length), runner, true);
        if (!existing) onBindingsChanged?.(target, 1);
        if (bindingNeedsModelMapping(item)) {
          setMapping({ binding: item, prioritizeAfterSave: false, appendTo });
          load();
          return;
        }
        await reorder(appendTo, [...(appendTo.fallbackIds ?? []), item.id]);
        return;
      }
      if (value.startsWith("binding:")) {
        const shared = target.kind !== "system";
        const binding = bindings.find((item) => item.id === value.slice("binding:".length));
        if (!binding) throw new Error("绑定已变化，请刷新后重试");
        if (shared && binding.ownerGitlabUserId !== currentUserId && !canPrioritize) {
          throw new Error(`需要${target.kind === "project" ? "项目" : "群组"} Maintainer 及以上权限或系统管理员`);
        }
        if (!shared && binding.ownerGitlabUserId !== currentUserId) throw new Error("只能切换到自己的凭证");
        if (bindingNeedsModelMapping(binding)) {
          setMapping({ binding, prioritizeAfterSave: true });
          return;
        }
        await prioritizeCredentialBinding(target, binding.id, runner);
        setSuccess(`${labelForAgent(runner)} 已切换为「${binding.label}」`);
        onChanged?.();
      } else {
        const shared = target.kind !== "system";
        const resume = bindings.find(item => value === "resume:" + item.id);
        const credential = credentials.find((item) => item.id === (resume?.credentialId ?? value.slice("credential:".length)));
        if (!credential) throw new Error("凭证已变化，请刷新后重试");
        if (guided) guide.select(runner, credential.id);
        const created = await createCredentialBinding(target, credential.id, runner, false, resume?.id);
        if (bindingNeedsModelMapping(created)) {
          setMapping({ binding: created, prioritizeAfterSave: !shared });
          setSuccess(`请先为 ${labelForAgent(runner)} 完成模型映射`);
        } else {
          setSuccess(shared ? `已添加「${credential.label}」` : `${labelForAgent(runner)} 已使用「${credential.label}」`);
        }
        if (!resume) onBindingsChanged?.(target, 1);
        onChanged?.();
      }
      load();
    } catch (caught) {
      setError(bindingErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const unbind = async (binding: CredentialBinding) => {
    setBusy(true);
    setError(null);
    setClearError(null);
    setSuccess(null);
    try {
      await deleteCredentialBinding(target, binding.id);
      setSuccess(`已移除「${binding.label}」`);
      onBindingsChanged?.(target, -1);
      onChanged?.();
      load();
    } catch (caught) {
      setError(bindingErrorMessage(caught));
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  };

  const refreshUsage = async (id: string) => {
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const { verified } = await verifyCredential(id);
      load();
      if (!verified.ok) setError(verified.message);
      else setSuccess("验证完成。用量以供应商返回的数据为准。");
    } catch (caught) {
      setError(bindingErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const changeDistribution = async (runner: RunnerAgent, mode: CredentialDistributionMode) => {
    if (target.kind === "system" || !canPrioritize || busy) return;
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const result = await updateCredentialDistribution(target, runner, mode);
      setDistributionModes(result.distributionModes);
      setSuccess(`${labelForAgent(runner)} 负载分布已设为「${DISTRIBUTION_LABELS[mode]}」`);
      onChanged?.();
      load();
    } catch (caught) {
      setError(bindingErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const canUnbind = (binding: CredentialBinding) =>
    target.kind === "system" ||
    canUnbindOthers ||
    (currentUserId !== undefined && binding.boundByUserId === currentUserId);

  if (oauthMissing) {
    return (
      <div className="settings-card" data-testid="credential-bindings">
        {guided && <BindingStatusGuide error />}
        <InlineNotice tone="warning">本部署未启用 GitLab OAuth，凭证路由不可用。</InlineNotice>
      </div>
    );
  }

  const system = target.kind === "system";
  const project = target.kind === "project";
  const showGuide = guided && !busy && !bindingsLoading && !confirming;
  const failed = Boolean(bindingsError || credentialsError || error);
  const shared = !system;
  const scope = project ? "本项目" : system ? "部署级" : "本群组";
  const scopeName = project ? "项目" : "群组";
  const route = (runner: RunnerAgent) => {
    const available = installed.includes(runner);
    const runnerBindings = visibleRows(bindings, runner, currentUserId);
    const effective = selectedRunnerBinding(bindings, runner);
    const current = runnerBindings.find(b => b.primary && b.runnerAgent === runner) ?? (effective?.projectFallback ? undefined : effective);
    const primary = current?.primary && current.ownerGitlabUserId === currentUserId ? current : undefined;
    const ids = primary?.fallbackIds ?? [];
    const ordered = ids.flatMap(id => runnerBindings.filter(b => b.id === id));
    const listed = current ? [current, ...ordered] : [];
    const contributions = runnerBindings.filter(b => b.projectFallback)
      .sort((a, b) => a.boundAt.localeCompare(b.boundAt) || a.id.localeCompare(b.id));
    const pending = runnerBindings.filter(b => !listed.includes(b) && !b.projectFallback &&
      (b.disabledReason || bindingNeedsModelMapping(b) || b.primary === undefined));
    const move = (index: number, delta: number) => {
      const next = [...ids];
      const [id] = next.splice(index, 1);
      if (delta) next.splice(index + delta, 0, id!);
      if (primary) void reorder(primary, next);
    };
    const usingContribution = projectFallbackAgents.includes(runner) || effective?.projectFallback;
    const depleted = exhaustedAgents.includes(runner);
    const inheritedLayers = shared ? (inheritedFallbacks[runner] ?? []) : [];
    const activeInherited = inheritedLayers.find((layer) => layer.activeFallback);
    const distributionMode: CredentialDistributionMode = shared ? (distributionModes[runner] ?? "priority") : "priority";
    const poolBindings = shared
      ? [...listed, ...contributions].filter(
        (b) => !b.disabledReason && !bindingNeedsModelMapping(b) && b.quotaState !== "exhausted" && b.quotaState !== "reserved",
      )
      : [];
    const now = Date.now();
    const poolCapacities = new Map(poolBindings.map((b) => [b.id, estimatedCapacity(b, now)]));
    const totalCapacity = [...poolCapacities.values()].reduce((sum, value) => sum + value, 0);
    const highestPoolId = distributionMode === "highest_quota" && poolBindings.length > 0
      ? [...poolBindings].sort((a, b) => (poolCapacities.get(b.id) ?? 0) - (poolCapacities.get(a.id) ?? 0))[0]?.id
      : undefined;
    const inactive = (depleted || runnerBindings.length > 0) && !current;
    const resumable = (b: CredentialBinding) => shared && b.runnerAgent === runner && b.primary === false &&
      !b.projectFallback && !b.disabledReason && b.ownerGitlabUserId === currentUserId &&
      !runnerBindings.some(row => row.fallbackIds?.includes(b.id)) && credentials.some(c => c.id === b.credentialId);
    const boundIds = new Set(runnerBindings.map(binding => binding.credentialId));
    const candidates = credentials.filter(credential => credential.disabledReason === undefined &&
      credentialMatchesRunner(credential, runner) && !boundIds.has(credential.id));
    const activeInheritedLabel = activeInherited
      ? activeInherited.source === "group" ? `群组 ${activeInherited.layerRef}` : "系统部署级"
      : undefined;
    const row = {
      label: labelForAgent(runner) + (system ? "" : " 凭证") + (runner === defaultAgent ? "（默认 Agent）" : ""),
      value: depleted
        ? (activeInheritedLabel ? "本层达限 · 上级兜底生效中" : "已绑定，额度耗尽")
        : distributionMode !== "priority" && poolBindings.length > 1
          ? `${DISTRIBUTION_LABELS[distributionMode]}（${poolBindings.length} 份可用）`
          : current?.label ?? (usingContribution ? `${scopeName}兜底生效中`
            : activeInheritedLabel ? `继承${activeInheritedLabel}兜底`
              : inactive ? "暂无可用凭证" : system ? "未设置" : scope + "未绑定"),
      source: depleted
        ? (activeInheritedLabel ? `已自动回退至${activeInheritedLabel}兜底` : "等待额度恢复或配置其他可用凭证")
        : distributionMode !== "priority" && poolBindings.length > 1
          ? DISTRIBUTION_HINTS[distributionMode]
          : usingContribution ? "已使用成员提供的兜底凭证"
            : current ? methodText(current.method) + " · @" + current.ownerUsername
              : activeInheritedLabel ? `本层未绑定，任务使用${activeInheritedLabel}兜底`
                : inactive ? "请检查绑定状态或模型映射" : system ? "无部署级路由" : project ? "未查询上层凭证" : "按上级群组和系统路由查找",
    };
    return <GroupEditor key={runner} field={"credential." + runner} busy={busy} rows={[row]} onSelect={() => {
      if (busy || confirming || mapping || clearing) return false;
      setError(null);
      setSuccess(null);
    }}>
      <div className="runner-route" data-runner={runner} data-testid={`runner-route-${runner}`}>
        {showGuide && !failed && !mapping && <BindingGuide runner={runner} defaultAgent={defaultAgent}
          bindings={runnerBindings} candidates={candidates} effective={effective} inherited={Boolean(activeInherited)}
          available={available} distributed={distributionMode !== "priority"}
          currentUserId={currentUserId} />}
        {!available && <small className="pp-note">此 Agent 未安装，请联系管理员检查扩展配置。已有绑定仍可查看。</small>}
        <div className="runner-route-controls">
          <small>{shared ? `第一份凭证自动成为主凭证，后续添加的凭证依次兜底。Developer 及以上可将自己的兜底设为主凭证，${scopeName} Maintainer 及以上或系统管理员可将任一兜底设为主凭证或调整负载分布。` :
            primary ? "主凭证不可用时，按编号依次尝试。切换主要凭证后，原主凭证排到第 1 位。" :
            current ? "只能切换到自己的凭证。切换后原所有者的列表暂停使用。" : "选择自己的主凭证，选择后立即保存。"}</small>
          {inRouter && available && <PersonalCredentialsLink agent={runner} />}
        </div>
        {shared && (runnerBindings.length >= 2 || distributionMode !== "priority") && (
          <div className="credential-distribution-bar" data-testid={`runner-distribution-bar-${runner}`}>
            <label htmlFor={`dist-${targetKey}-${runner}`}>负载分布</label>
            <span className="runner-route-select credential-distribution-select">
              <select
                aria-label={`${labelForAgent(runner)} 负载分布模式`}
                data-testid={`runner-distribution-${runner}`}
                disabled={busy || !canPrioritize}
                id={`dist-${targetKey}-${runner}`}
                onChange={(event) => void changeDistribution(runner, event.currentTarget.value as CredentialDistributionMode)}
                value={distributionMode}
              >
                <option value="priority">{DISTRIBUTION_LABELS.priority}</option>
                <option value="weighted_quota">{DISTRIBUTION_LABELS.weighted_quota}</option>
                <option value="highest_quota">{DISTRIBUTION_LABELS.highest_quota}</option>
              </select>
            </span>
            <span>{DISTRIBUTION_HINTS[distributionMode]}{!canPrioritize ? `（仅${scopeName} Maintainer 及以上或管理员可修改）` : ""}</span>
          </div>
        )}
        {pending.length > 0 && <small>已绑定 {runnerBindings.length} 份凭证</small>}
        {!current && !effective && !usingContribution && !depleted && !contributions.length && !activeInherited && <small>未配置</small>}
        <ul className="credential-order" aria-label={labelForAgent(runner) + " 凭证列表"}>
          {[...listed, ...contributions, ...pending].map(binding => {
            const index = ids.indexOf(binding.id);
            const mine = binding.ownerGitlabUserId === currentUserId;
            const personal = mine ? credentials.find(row => row.id === binding.credentialId) : undefined;
            const first = binding.id === current?.id;
            const inPool = distributionMode !== "priority" && poolCapacities.has(binding.id);
            const sharePercent = distributionMode === "weighted_quota" && inPool && totalCapacity > 0
              ? Math.round(((poolCapacities.get(binding.id) ?? 0) / totalCapacity) * 100)
              : undefined;
            const isHighest = distributionMode === "highest_quota" && binding.id === highestPoolId;
            const roleBadge = distributionMode !== "priority"
              ? inPool
                ? { className: "credential-pool-badge", text: "负载池" }
                : binding.quotaState === "exhausted"
                  ? { className: "credential-paused-badge empty", text: "已耗尽" }
                  : binding.quotaState === "reserved"
                    ? { className: "credential-paused-badge reserved", text: "达保底" }
                    : { className: undefined, text: "未启用" }
              : {
                className: first ? "credential-main" : undefined,
                text: binding.projectFallback ? `${scopeName}兜底` : first ? "主凭证" : index >= 0 ? String(index + 1) : "未启用",
              };
            return <li key={binding.id}>
              <span className={roleBadge.className}>{roleBadge.text}</span>
              <div><strong>{binding.label}</strong>
                <div>{methodText(binding.method)} · {mine ? "我" : "@" + binding.ownerUsername}</div>
                {binding.disabledReason ? "已失效" : bindingNeedsModelMapping(binding) ? "需模型映射" :
                  binding.quotaState === "reserved" ? "已达保底，暂停分配" :
                    binding.quotaState === "exhausted" ? "额度已耗尽" :
                      sharePercent !== undefined ? <span className="credential-weight-hint">预计占比 {sharePercent}%</span> :
                        isHighest ? <span className="credential-weight-hint">当前最高余量</span> :
                          binding.id === effective?.id ? "当前生效" : null}
                {first && distributionMode === "priority" && <small> · 切换于 {formatTimestamp(binding.boundAt)}</small>}
                {mine && binding.modelSlots && <div className="runner-route-mapping-value">
                  {binding.modelSlots.map(slot => slot.label + " " + ((slot.model ?? slot.defaultModel) || "未配置")).join(" · ")}
                </div>}
              </div>
              <div className="credential-usage">
                <CredentialQuotaInfo
                  quota={binding.quota ?? personal?.quota}
                  reserveQuotaPercent={binding.reserveQuotaPercent ?? personal?.reserveQuotaPercent}
                  reserveQuotaWeeklyPercent={binding.reserveQuotaWeeklyPercent ?? personal?.reserveQuotaWeeklyPercent}
                />
                {mine && personal?.agent === "codex" && personal.method === "oauth" && !personal.disabledReason && !personal.readOnlyMigrated &&
                  <button type="button" disabled={busy} onClick={() => void refreshUsage(personal.id)}>验证并刷新用量</button>}
              </div>
              <div className="credential-actions">
                {project && inRouter && !guided && personal && (binding.disabledReason || personal.disabledReason || personal.verifiedOk === false) &&
                  <PersonalCredentialsLink credentialId={personal.id} />}
                {shared && distributionMode === "priority" && (canPrioritize || mine) && !first && (binding.projectFallback || index >= 0) &&
                  <button type="button" disabled={busy || !!binding.disabledReason || bindingNeedsModelMapping(binding)}
                    value={`binding:${binding.id}`} onClick={event => void selectCredential(runner, event.currentTarget)}>
                    设为主凭证
                  </button>}
                {!shared && index >= 0 && <>
                  <button type="button" disabled={busy || !!binding.disabledReason} value={`binding:${binding.id}`}
                    onClick={event => void selectCredential(runner, event.currentTarget)}>设为主要</button>
                  <button type="button" disabled={busy || index === 0} onClick={() => move(index, -1)}>上移</button>
                  <button type="button" disabled={busy || index === ids.length - 1} onClick={() => move(index, 1)}>下移</button>
                </>}
                {mine && binding.modelSlots && <button className="runner-route-map-edit" type="button" disabled={busy}
                  onClick={event => {
                    mappingTrigger.current = event.currentTarget;
                    setMapping({ binding, prioritizeAfterSave: false });
                  }}>模型映射</button>}
                {index >= 0 ? <button className="runner-route-unbind" type="button" disabled={busy}
                  onClick={() => move(index, 0)}>移除</button> : canUnbind(binding) &&
                  <button className="runner-route-unbind" data-testid={`unbind-${binding.id}`} type="button"
                    aria-label={`解绑「${binding.label}」`} disabled={busy}
                    onClick={event => { unbindTrigger.current = event.currentTarget; setConfirming(binding); }}>
                    {first && mine ? "解绑" : "移除"}
                  </button>}
              </div>
            </li>;
          })}
        </ul>
        <div className="runner-route-controls">
          <span className="runner-route-select">
            <select
              aria-label={`${labelForAgent(runner)} ${shared ? "添加凭证" : primary ? "添加兜底凭证" : "使用的凭证"}`}
              data-testid={`runner-credential-${runner}`}
              disabled={busy || !available}
              onChange={(event) => void selectCredential(runner, event.currentTarget, shared ? undefined : primary)}
              value={shared ? "" : current ? `binding:${current.id}` : inactive ? "inactive" : ""}
            >
              {inactive && <option disabled value="inactive">暂无可用凭证</option>}
              <option value="" disabled={!system || !canUnbindOthers}>{shared ? "＋ 添加凭证" : system ? "不设置" : "未选择凭证"}</option>
              {!shared && primary && <option disabled value={`binding:${primary.id}`}>＋ 添加兜底凭证</option>}
              {runnerBindings.filter(b => !primary || (!b.projectFallback && !listed.includes(b) && b.runnerAgent === runner)).map((binding) => (
                <option
                  disabled={(shared && !resumable(binding)) || binding.ownerGitlabUserId !== currentUserId || binding.disabledReason !== undefined}
                  key={binding.id}
                  value={resumable(binding) ? `resume:${binding.id}` : `binding:${binding.id}`}
                >
                  {resumable(binding) && "重新加入 · "}{optionText(binding, currentUserId)}{system && sharedRoute(binding) ? " · Codex、Claude Code 共用" : ""}{binding.disabledReason ? " · 已失效" : ""}
                </option>
              ))}
              {candidates.map((credential) => (
                <option key={credential.id} value={`credential:${credential.id}`}>
                  {credential.label} · 我的未绑定凭证 · {methodText(credential.method)}
                </option>
              ))}
            </select>
          </span>
          {busy ? <small>正在保存…</small> : shared ? <small>{candidates.length || runnerBindings.some(resumable) ? `${scopeName}任务会使用这份凭证的额度。` : "暂无匹配的未绑定凭证，请在「我的凭证」中添加。"}</small> : primary && <span className="credential-next" aria-live="polite">
            下个任务预计使用　{usingContribution ? `${scopeName}兜底` : effective ? (!ids.includes(effective.id) ? effective.label :
              "兜底 " + (ids.indexOf(effective.id) + 1) + " · " + effective.label) : "本层无可用凭证"}
          </span>}
        </div>
        {shared && inheritedLayers.length > 0 && (
          <div className="credential-inherited" data-testid={`runner-inherited-${runner}`}>
            <div className="credential-inherited-head">
              <strong>上级兜底</strong>
              <span>{activeInherited ? "本层暂无可用凭证，已自动回退至上级兜底" : "当本层凭证全部耗尽、达保底或不可用时自动按层级回退"}</span>
            </div>
            {inheritedLayers.map((layer) => (
              <div
                key={`${layer.source}:${layer.layerRef ?? ""}`}
                className={`credential-inherited-layer${layer.activeFallback ? " active" : ""}`}
              >
                <div className="credential-inherited-layer-head">
                  <strong>{layer.source === "group" ? `群组 ${layer.layerRef}` : "系统部署级"}</strong>
                  <span>
                    可用 {layer.availableCount} / {layer.totalCount}
                    {layer.distributionMode && layer.distributionMode !== "priority"
                      ? ` · ${DISTRIBUTION_LABELS[layer.distributionMode]}`
                      : ""}
                    {layer.activeFallback && <span className="credential-inherited-active"> · 当前回退生效中</span>}
                  </span>
                </div>
                <ul className="credential-inherited-items">
                  {layer.items.map((item) => (
                    <li key={item.id}>
                      <div>
                        <strong>{item.label}</strong>
                        <div>
                          {methodText(item.method)}
                          {item.ownerUsername ? ` · @${item.ownerUsername}` : ""}
                          {item.quotaState === "reserved" ? " · 已达保底" : item.quotaState === "exhausted" ? " · 已耗尽" : ""}
                        </div>
                      </div>
                      <CredentialQuotaInfo
                        quota={item.quota}
                        reserveQuotaPercent={item.reserveQuotaPercent}
                        reserveQuotaWeeklyPercent={item.reserveQuotaWeeklyPercent}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
        {system && <small className="mono">ci/{runner === "claude" ? "claude-runner" : `${runner}-runner`}</small>}
      </div>
    </GroupEditor>;
  };

  // A credential request can finish after another row has opened. Keep the
  // response, confirmation and required mapping outside the collapsible row.
  const feedback = <>
      {!bindingsLoading && !bindingsError && (credentialsError ? (
        <InlineNotice title="无法读取你的凭证" tone="error">{credentialsError}</InlineNotice>
      ) : credentials.length === 0 && bindings.length === 0 && !exhaustedAgents.length ? (
        <InlineNotice tone="info">
          还没有可选凭证，请先在「{inRouter ? <PersonalCredentialsLink /> : "我的凭证"}」中新建凭证。
        </InlineNotice>
      ) : null)}
      {error && error !== credentialsError ? <InlineNotice title="操作失败" tone="error">{error}</InlineNotice> : null}
      {success && !bindingsLoading && !bindingsError ? <InlineNotice tone="success">{success}</InlineNotice> : null}

      {clearError && <InlineNotice title="部署级路由" tone="error">{clearError}</InlineNotice>}
      {clearing ? (
        <UnbindConfirmDialog
          deployment={clearing}
          busy={busy}
          onCancel={() => {
            setClearing(null);
            requestAnimationFrame(() => clearTrigger.current?.focus({ preventScroll: true }));
          }}
          onConfirm={() => void clearDeployment(clearing)}
        />
      ) : null}
      {confirming ? (
        <UnbindConfirmDialog
          binding={confirming}
          busy={busy}
          onCancel={() => {
            setConfirming(null);
            requestAnimationFrame(() => unbindTrigger.current?.focus({ preventScroll: true }));
          }}
          onConfirm={() => void unbind(confirming)}
        />
      ) : null}
      {mapping ? (
        <ModelMappingDialog
          binding={mapping.binding}
          onCancel={() => {
            setMapping(null);
            requestAnimationFrame(() => {
              const control = mappingTrigger.current;
              (control?.isConnected ? control : section.current?.querySelector("select"))?.focus({ preventScroll: true });
            });
          }}
          prioritizeAfterSave={mapping.prioritizeAfterSave}
          onSaved={(updated) => {
            if (mapping.appendTo) {
              setMapping(null);
              void reorder(mapping.appendTo, [...(mapping.appendTo.fallbackIds ?? []), updated.id]);
              return;
            }
            setBindings((items) => items.some((item) => item.id === updated.id)
              ? items.map((item) => item.id === updated.id ? updated : item)
              : [updated, ...items]);
            setMapping(null);
            setSuccess(mapping.prioritizeAfterSave
              ? `${labelForAgent(updated.runnerAgent!)} 已切换为「${updated.label}」`
              : `${labelForAgent(updated.runnerAgent!)} 的模型映射已保存`);
            onChanged?.();
            load();
          }}
          target={target}
        />
      ) : null}
  </>;
  const rows = !bindingsLoading && !bindingsError && (
    <div className="group-setting-list credential-route-list">{agents.map(route)}</div>
  );
  return <div ref={section} className="runner-routes" data-testid="credential-bindings" role="group"
    aria-label={heading + " · " + targetLabel}>
    {showGuide && (failed || mapping || !active?.[0].startsWith("credential.")) &&
      <BindingStatusGuide mapping={Boolean(mapping)} error={failed}
        open={focusAgent && active ? () => active[1]("credential." + focusAgent) : undefined} />}
    <p className="binding-hint">每个 Runner 单独设置。{shared ? `添加的凭证可供${scopeName}任务使用，额度余量对${scopeName} Developer 及以上可见。` : "只能选择自己的凭证，兜底列表和用量仅本人可见。"}</p>
    {hint && <p className="binding-hint">{hint}</p>}
    {project && !defaultAgent && <p className="binding-hint">默认 Agent 未确认</p>}
    {bindingsError ? (
      <InlineNotice
        action={<button className="btn" disabled={bindingsLoading} onClick={load} type="button">{bindingsLoading ? "重试中…" : "重试"}</button>}
        title="无法确认凭证路由"
        tone="error"
      >
        {bindingsError}
      </InlineNotice>
    ) : bindingsLoading ? <p className="binding-hint">正在读取凭证路由…</p> : null}
    {system ? <GroupRows value={systemField}>{rows}</GroupRows> : rows}
    {feedback}
  </div>;
}

function PersonalCredentialsLink({ agent, credentialId }: { agent?: RunnerAgent; credentialId?: string }) {
  const { pathname, search, hash } = useLocation();
  const guide = useGuide();
  return <Link to="/settings/credentials" state={{ settingsReturn: { pathname, search, hash }, focusCredentialId: credentialId }}
    onClick={() => { if (agent && guide?.page === "binding" && agent !== guide.agent) guide.select(agent); }}>
    {credentialId ? "检查我的凭证" : "我的凭证"}
  </Link>;
}

export function ProjectCredentialRows({ projectId, ...props }: {
  projectId: string;
} & Pick<ComponentProps<typeof CredentialBindingsSection>, "defaultAgent" | "focusRequest" | "currentUserId" | "refreshToken" | "onChanged" | "onBindingsChanged">) {
  return <section className="group-settings" aria-label="项目凭证">
    <section>
      <h3>凭证</h3>
      <p>项目 #{projectId} · 选择凭证后立即保存。默认只能解绑自己的绑定，项目 Maintainer 及以上或系统管理员也能移除列表中的其他绑定。</p>
      <CredentialBindingsSection target={{ kind: "project", ref: projectId }} targetLabel={"#" + projectId}
        heading="凭证" {...props} />
    </section>
  </section>;
}

function ModelMappingDialog({
  binding,
  target,
  onCancel,
  onSaved,
  prioritizeAfterSave,
}: {
  binding: CredentialBinding;
  target: BindingTarget;
  onCancel: () => void;
  onSaved: (binding: CredentialBinding) => void;
  prioritizeAfterSave: boolean;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const slots = binding.modelSlots ?? [];
  const [draft, setDraft] = useState<Record<string, string>>(() =>
    Object.fromEntries(slots.map((slot) => [slot.key, slot.model ?? ""])),
  );
  const [catalog, setCatalog] = useState<CopilotCatalogModel[]>([]);
  const [catalogState, setCatalogState] = useState<"loading" | "loaded" | "error">("loading");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const missingRequired = slots.some((slot) => slot.required && !(draft[slot.key] ?? "").trim());
  const listId = `binding-models-${binding.id}`;

  const loadCatalog = useCallback(async (refresh: boolean) => {
    setCatalogState("loading");
    setError(null);
    try {
      const result = await fetchCredentialBindingModels(target, binding.id, refresh);
      setCatalog(result.models);
      setCatalogState("loaded");
    } catch (caught) {
      setCatalogState("error");
      setError(bindingErrorMessage(caught));
    }
  }, [binding.id, target]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    void loadCatalog(false);
    return () => dialog.close();
  }, [loadCatalog]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const models = Object.fromEntries(
        slots.flatMap((slot) => {
          const model = (draft[slot.key] ?? "").trim();
          return model ? [[slot.key, model]] : [];
        }),
      );
      onSaved(await saveBindingModelMapping(target, binding.id, models, prioritizeAfterSave));
    } catch (caught) {
      setError(bindingErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      aria-label={`${labelForAgent(binding.runnerAgent!)} 模型映射`}
      className="skill-dialog route-mapping-dialog"
      onCancel={(event) => cancelModelMapping(event, busy, onCancel)}
      ref={dialogRef}
    >
      <div className="skill-dialog-inner">
        <header className="skill-dialog-head route-mapping-head">
          <GuideButton resumeOnly />
          <span className="skill-dialog-title">
            <strong>{labelForAgent(binding.runnerAgent!)} · {methodText(binding.method)}</strong>
            <span>凭证「{binding.label}」</span>
          </span>
          <button className="btn" disabled={busy || catalogState === "loading"} onClick={() => void loadCatalog(true)} type="button">
            {catalogState === "loading" ? "获取中…" : "刷新模型列表"}
          </button>
        </header>
        <div className="skill-dialog-body route-mapping-body">
          <datalist id={listId}>
            {catalog.map((model) => <option key={model.id} value={model.id}>{model.name ?? model.id}</option>)}
          </datalist>
          {slots.map((slot) => (
            <label className="route-mapping-field" key={slot.key}>
              <span>
                <strong>{slot.label}</strong>
              </span>
              <input
                className="agent-auth-input mono"
                disabled={busy}
                list={listId}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setDraft((current) => ({ ...current, [slot.key]: value }));
                }}
                placeholder={slot.defaultModel || "输入或选择模型 ID"}
                spellCheck={false}
                value={draft[slot.key] ?? ""}
              />
              <small>{slot.required
                ? "此 Provider 需要明确选择一个模型。"
                : <>留空使用建议值：<span className="mono">{slot.defaultModel}</span></>}</small>
            </label>
          ))}
          <p className="route-mapping-catalog-state">
            {catalogState === "loaded"
              ? `已获取 ${catalog.length} 个可用模型，也可以手动输入模型 ID。`
              : catalogState === "error"
                ? "模型列表暂不可用，仍可手动输入模型 ID。"
                : "正在获取此凭证可用的模型列表…"}
          </p>
          {error ? <InlineNotice title="模型映射操作失败" tone="error">{error}</InlineNotice> : null}
        </div>
        <footer className="skill-dialog-foot auth-confirm-foot">
          {slots.some((slot) => !slot.required) ? (
            <button
              className="btn"
              disabled={busy}
              onClick={() => setDraft(Object.fromEntries(slots.map((slot) => [slot.key, ""])))}
              type="button"
            >
              恢复建议值
            </button>
          ) : null}
          <span className="route-mapping-spacer" />
          <button className="btn" disabled={busy} onClick={onCancel} type="button">取消</button>
          <button className="btn btn-primary" disabled={busy || missingRequired} onClick={() => void save()} type="button">
            {busy ? "保存中…" : "保存映射"}
          </button>
        </footer>
      </div>
    </dialog>
  );
}

function UnbindConfirmDialog({
  binding,
  deployment,
  busy,
  onCancel,
  onConfirm,
}: {
  binding?: CredentialBinding;
  deployment?: DeploymentClear;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const title = deployment ? `清除 ${labelForAgent(deployment.runner)} 的部署级路由？` : `解绑「${binding?.label}」？`;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || dialog.open) return;
    dialog.showModal();
    cancelRef.current?.focus();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      aria-label={title}
      className="skill-dialog auth-confirm"
      onCancel={event => cancelModelMapping(event, busy, onCancel)}
      ref={dialogRef}
    >
      <div className="skill-dialog-inner">
        <header className="skill-dialog-head">
          <span className="skill-dialog-title"><strong>{title}</strong></span>
        </header>
        <div className="skill-dialog-body">
          {deployment ? <>
            <p>选择「不设置」将解绑以下 {deployment.rows.length} 份部署级凭证：</p>
            <ul>{deployment.rows.map(row => <li key={row.id}>
              {optionText(row)}{row.disabledReason ? " · 已失效" : bindingNeedsModelMapping(row) ? " · 需模型映射" : ""}
            </li>)}</ul>
            <p>后续任务不再使用该 Runner 的部署级兜底。不会删除凭证，也不更改其他 Runner、项目或群组的绑定。解绑会停止使用这些凭证的保留容器并取消相关运行中任务，包括其他范围共用这些凭证的任务。</p>
          </> : <>
            {binding && sharedRoute(binding) && <p>这是 Codex 和 Claude Code 共用的绑定，解绑会同时影响两个 Runner。</p>}
            <p>会停止使用该凭证的保留容器并取消相关运行中任务。换下的凭证不会自动恢复。</p>
          </>}
          <p>账号凭证会保留。系统会撤销相关凭证签发的临时令牌，其他范围共用该凭证的任务也可能中断。</p>
        </div>
        <footer className="skill-dialog-foot auth-confirm-foot">
          <button className="btn" disabled={busy} onClick={onCancel} ref={cancelRef} type="button">取消</button>
          <button className="btn btn-danger" disabled={busy} onClick={onConfirm} type="button">{deployment ? "确认清除" : "确认解绑"}</button>
        </footer>
      </div>
    </dialog>
  );
}
