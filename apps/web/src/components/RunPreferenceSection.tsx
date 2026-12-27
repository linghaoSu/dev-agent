import { useAgentNames } from "../coding-agent-addons.ts";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { AGENT_EFFORT_LABEL, WEB_AGENT_EFFORT_OPTIONS } from "../agent-effort.ts";
import { labelForAgent } from "./shared.ts";
import { useTaskMessages } from "./task-i18n.ts";
import { PromptLanguageRow } from "./PromptLanguageRow.tsx";
import { GroupEditor, GroupRows, useActiveField, useGroupField, type GroupRow } from "./GroupEditor.tsx";
import {
  emptyPreferenceDraft,
  fetchEffectivePreference,
  fetchPreference,
  preferenceBodyFromDraft,
  preferenceDraftFromView,
  preferenceErrorMessage,
  savePreference,
  type AgentName,
  type EffectivePreferenceView,
  type ScopedPreferencePatch,
  type OpencodeCatalogModel,
  type PreferenceDraft,
  type PreferenceScope,
  type PreferenceSource,
  type PreferenceView,
} from "../api.ts";
import { CodedApiError } from "../api.ts";

/**
 * Without this sentence a preference reads as a soft suggestion. It is not: the
 * chosen agent having no usable credential in that scope fails the task.
 */
const HARD_FAIL_TEXT = "偏好选定的 agent 在该项目无可用凭证时，任务会硬失败，不会自动切换到其它 agent。";

const DEFAULT_AGENT_UNWRITABLE_TEXT = "服务端未配置 PROVIDER_AUTH_DIR，选择无法持久化";
const DEFAULT_AGENT_UNSUPPORTED_TEXT = "此部署未启用默认 Runner 切换";
const DEFAULT_AGENT_UNKNOWN_TEXT = "Runner 状态未取到，暂时无法确认能否保存默认 Agent";
const NO_EFFORT_TIERS_TEXT = "该模型无推理档位";
const OPENCODE_MODEL_PLACEHOLDER = "例如 github-copilot/claude-fable-5.1（provider/model）";
const PROVIDER_ROUTED_MODEL_TEXT = "该 Agent 经 Provider 路由，模型由凭证路由的模型映射决定";
const OPENCODE_MODEL_REQUIRED_TEXT = "opencode 模型为必填项，请使用 provider/model 格式";
const GROUP_PATH_MISSING_TEXT = "未包含群组层配置，暂时无法确认父群组的偏好来源";
const LOADING_TEXT = "正在读取该层的运行偏好…";

/**
 * Until the first read succeeds the draft is empty for a reason the user cannot
 * see — nothing was fetched yet — and the PUT replaces the whole scope, so a
 * save from that state would clear every field already stored. The form is
 * therefore inert outside `ready`.
 */
export type PreferenceLoadState = "loading" | "error" | "ready";

/**
 * Whether the deployment can persist a default agent. `unknown` is not
 * `writable`: the runner read may simply have failed, and offering a control
 * whose save may be refused is worse than saying the status is unavailable.
 */
export type DefaultAgentState = "unknown" | "unsupported" | "unwritable" | "writable";

const SCOPE_LABELS: Record<string, string> = {
  project: "项目",
  group: "群组",
  system: "系统",
  default: "部署默认",
};

/** Exported for P1b-6, which renders the same source layer on task detail. */
export function sourceLabel(source: PreferenceSource, english = false): string {
  const labels: Record<string, string> = english
    ? { project: "Project", group: "Group", system: "System", default: "Deployment default" } : SCOPE_LABELS;
  const base = labels[source.scopeKind] ?? source.scopeKind;
  if (source.scopeKind === "group" && source.scopeRef) return `${base} ${source.scopeRef}`;
  return base;
}

/**
 * A field's provenance, as the chip beside the control states it.
 *  - "own"        → 「本层自定义」
 *  - "deployFile" → 「部署文件」: the system value comes from models.json /
 *    default-agent.json, so nobody set it in the console.
 *  - "inherit"    → 「沿用上层：<value>（<layer>）」, degrading to a bare
 *    「沿用上层」 when the upper value cannot be known.
 *  - "suppressed" → no chip at all.
 */
export interface FieldSource {
  kind: "own" | "deployFile" | "inherit" | "suppressed";
  /** The upper layer's current value; absent when it cannot be known. */
  value?: string;
  /** The upper layer's Chinese name, from `sourceLabel`. */
  layer?: string;
  dirty: boolean;
}

/**
 * Fixed positions in the resolution chain, larger being further away.
 *
 * The explicit comparison keeps any source below the current scope from being
 * mislabeled as 「沿用上层」.
 */
const SCOPE_RANK: Record<string, number> = {
  project: 0,
  group: 1,
  system: 2,
  default: 3,
};

/**
 * `draftValue` / `savedValue` are already normalised to "" for "unset": `null`
 * and `""` mean the same thing on the two sides, and comparing them unnormalised
 * would call an untouched form dirty.
 */
export function fieldSource(input: {
  scopeKind: PreferenceScope["kind"];
  scopeRef?: string | null;
  draftValue: string;
  savedValue: string;
  /** system only: this field's `view.effectiveSource` entry. */
  valueSource?: "row" | "legacyFile" | "unset";
  effective?: { value: string | null; source: PreferenceSource };
  /** With the scoped layers off, a value sourced from one of them is not applied. */
  layeredOff: boolean;
  display?: (raw: string) => string;
}): FieldSource {
  const { draftValue, effective, layeredOff, savedValue, scopeKind, scopeRef, valueSource } = input;
  const display = input.display ?? ((raw: string) => raw);
  const dirty = draftValue !== savedValue;

  if (draftValue !== "") {
    // `valueSource` only tells own from deployFile: it is computed per AGENT,
    // not per field, so an agent that sets just `model` in models.json reports
    // "legacyFile" for its empty `effort` too. Whether THIS field has a value on
    // this layer is `draftValue`'s answer alone, which is why the check is here.
    // After a save the server flips `effectiveSource` to "row" on its own, so
    // this stays 「部署文件」 while the edit is unsaved rather than predicting it.
    if (scopeKind === "system" && valueSource === "legacyFile") return { kind: "deployFile", dirty };
    return { kind: "own", dirty };
  }
  // Just cleared on this layer: the upper value is not knowable without a second
  // resolve that excludes this layer, and inventing one would be a lie.
  if (savedValue !== "") return { kind: "inherit", dirty: true };
  if (!effective || effective.value === null) return { kind: "inherit", dirty: false };
  const kind = effective.source.scopeKind;
  if (layeredOff && kind !== "system" && kind !== "default") return { kind: "suppressed", dirty: false };
  const parentGroup = scopeKind === "group" && kind === "group" && effective.source.scopeRef
    && scopeRef?.startsWith(`${effective.source.scopeRef}/`);
  if (!parentGroup && (SCOPE_RANK[kind] ?? 0) <= (SCOPE_RANK[scopeKind] ?? 0)) {
    return { kind: "suppressed", dirty: false };
  }
  return {
    kind: "inherit",
    value: display(effective.value),
    layer: sourceLabel(effective.source),
    dirty: false,
  };
}

/** The chip's wording; "suppressed" has none, and its chip is not rendered. */
export function fieldSourceText(source: FieldSource, scopeKind: PreferenceScope["kind"] = "project"): string {
  if (source.kind === "suppressed") return "";
  const unsaved = source.dirty ? "（未保存）" : "";
  if (source.kind === "own") return `本层自定义${unsaved}`;
  if (source.kind === "deployFile") return `部署文件${unsaved}`;
  if (scopeKind === "system") {
    return source.value === undefined ? `使用默认${unsaved}` : `使用默认：${source.value}${unsaved}`;
  }
  if (source.value === undefined) return `沿用上层${unsaved}`;
  return `沿用上层：${source.value}（${source.layer}）${unsaved}`;
}

/** The first option / placeholder: it names the upper value when one is known. */
export function inheritOptionLabel(source: FieldSource, scopeKind: PreferenceScope["kind"] = "project"): string {
  if (scopeKind === "system") return source.value === undefined ? "使用默认" : `使用默认：${source.value}`;
  return source.value === undefined ? "沿用上层" : `沿用上层：${source.value}`;
}

function scopeDescription(scopeKind: PreferenceScope["kind"], scopeLabel: string): string {
  if (scopeKind === "system") {
    return `设置整个部署的默认 Agent 与各 Runner 的模型 / 推理强度。Codex / Claude 未填写时使用 Runner / CLI 默认，opencode 模型必填；群组和项目可覆盖这里。${HARD_FAIL_TEXT}`;
  }
  if (scopeKind === "group") {
    return `设置群组 ${scopeLabel} 的默认 Agent 与各 Runner 的模型 / 推理强度。未填写时依次使用父群组和系统默认。${HARD_FAIL_TEXT}`;
  }
  return `设置项目 ${scopeLabel} 的默认 Agent 与各 Runner 的模型 / 推理强度。未填写时依次使用所属群组和系统默认。${HARD_FAIL_TEXT}`;
}

function emptyScopeText(scopeKind: PreferenceScope["kind"]): string {
  if (scopeKind === "system") return "尚未配置部署偏好；请先选择 opencode 模型";
  if (scopeKind === "group") return "未设置群组偏好，使用父群组 / 系统配置";
  return "未设置项目偏好，使用群组 / 系统配置";
}

/** The parent group of `a/b/c` is `a/b`; a label with no slash has none. */
export function parentGroupPath(label: string | undefined): string | undefined {
  if (!label) return undefined;
  const index = label.lastIndexOf("/");
  return index > 0 ? label.slice(0, index) : undefined;
}

function isOauthMissing(error: unknown): boolean {
  const code = error instanceof CodedApiError ? error.code : undefined;
  return code === "oauth_required" || code === "oauth_required_for_scope";
}

function isForbidden(error: unknown): boolean {
  return error instanceof CodedApiError && (error.code === "forbidden" || error.code === "write_scope_required");
}

/** What the first read left behind, as one value the effect can apply as-is. */
export interface PreferenceLoadResult {
  loadState: PreferenceLoadState;
  view: PreferenceView | null;
  loadError: string | null;
  /**
   * Whether pressing 「重试」 can plausibly change the answer. A deployment
   * without OAuth, or a group the caller cannot read, refuses every attempt,
   * and a retry button there only claims the failure is temporary.
   */
  retryable: boolean;
}

/** The state every read starts from, including the one a 「重试」 kicks off. */
export function pendingPreferenceLoad(): PreferenceLoadResult {
  return { loadState: "loading", view: null, loadError: null, retryable: false };
}

export function preferenceLoadResult(
  outcome: { ok: true; view: PreferenceView } | { ok: false; error: unknown },
): PreferenceLoadResult {
  if (outcome.ok) {
    return { loadState: "ready", view: outcome.view, loadError: null, retryable: false };
  }
  return {
    loadState: "error",
    view: null,
    loadError: preferenceErrorMessage(outcome.error),
    retryable: !isOauthMissing(outcome.error) && !isForbidden(outcome.error),
  };
}

/** The draft a load result hands the form: server values, or empty until then. */
export function preferenceDraftFromLoad(result: PreferenceLoadResult): PreferenceDraft {
  return result.view ? preferenceDraftFromView(result.view) : emptyPreferenceDraft();
}

/**
 * The 「运行偏好」 block, shared by project, group and system scopes.
 *
 * Only system saves replace the form. Each project or group row submits
 * just its own field, including an explicit null to restore inheritance.
 */
export function RunPreferenceSection({
  scope,
  scopeLabel,
  children,
  projectCredentials,
  showMoreAgents = true,
  providerRoutedAgents,
  effortCatalog,
  opencodeCatalog,
  readOnly,
  defaultAgentState,
  refreshToken,
  onSaved,
  onUnauthorized,
}: {
  scope: PreferenceScope;
  scopeLabel: string;
  children?: ReactNode;
  projectCredentials?: (agent?: AgentName) => ReactNode;
  showMoreAgents?: boolean;
  /** System overview; project/group reads carry their own scope-resolved routes. */
  providerRoutedAgents?: readonly AgentName[];
  /**
   * Values the effort control may offer per agent. codex and
   * claude come from the fixed table; opencode's come from the saved model's
   * catalog entry, so an empty array means "this model has no tiers". Omit it
   * entirely while the catalog is still unknown.
   */
  effortCatalog?: Partial<Record<AgentName, readonly string[]>>;
  /** opencode model ids the runner probed, offered as suggestions. */
  opencodeCatalog?: readonly Pick<OpencodeCatalogModel, "id" | "variants">[];
  /** system only: must be the server's `overview.readOnly`, not the session flag. */
  readOnly?: boolean;
  /** system only: anything but `writable` restricts the default-agent control. */
  defaultAgentState?: DefaultAgentState;
  refreshToken?: number;
  onSaved?: () => void;
  onUnauthorized?: (error: unknown) => void;
}) {
  const agents = useAgentNames();
  const en = useTaskMessages().locale === "en";
  const [view, setView] = useState<PreferenceView | null>(null);
  const [draft, setDraft] = useState<PreferenceDraft>(emptyPreferenceDraft);
  const [effective, setEffective] = useState<EffectivePreferenceView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<PreferenceLoadState>("loading");
  const [retryable, setRetryable] = useState(false);
  /** Bumped by 「重试」; re-runs both reads without touching `refreshToken`. */
  const [retryToken, setRetryToken] = useState(0);
  // Set once the server has refused a write: the project/group layers are
  // optimistically writable, because the group access level is not reported by
  // the targets API at all and guessing it here would need a second rule.
  const [refusal, setRefusal] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const localField = useGroupField();
  const projectField = useActiveField() ?? localField;
  const [moreProjectRows, setMoreProjectRows] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err" | "warn"; text: string } | null>(null);

  const scopeKey = `${scope.kind}:${"ref" in scope ? scope.ref : ""}`;
  const effectiveQuery = scope.kind === "project"
    ? { projectId: scope.ref }
    : scope.kind === "group"
      ? { groupPath: scope.ref }
      : {};
  const effectiveKey = JSON.stringify(effectiveQuery);
  const effectiveRead = useRef(0);

  const loadEffective = useCallback(() => {
    // A failed effective read only hides the source chips: it is auxiliary
    // information and must not take the form down with it.
    const read = ++effectiveRead.current;
    void fetchEffectivePreference(JSON.parse(effectiveKey) as { projectId?: string; groupPath?: string })
      .catch(() => null)
      .then(next => { if (read === effectiveRead.current) setEffective(next); });
  }, [effectiveKey]);

  useEffect(() => {
    let cancelled = false;
    setRefusal(null);
    setFeedback(null);
    const apply = (result: PreferenceLoadResult) => {
      if (cancelled) return;
      setView(result.view);
      setDraft(preferenceDraftFromLoad(result));
      setLoadError(result.loadError);
      setLoadState(result.loadState);
      setRetryable(result.retryable);
    };
    apply(pendingPreferenceLoad());
    void fetchPreference(scope)
      .then((next) => apply(preferenceLoadResult({ ok: true, view: next })))
      .catch((caught: unknown) => {
        apply(preferenceLoadResult({ ok: false, error: caught }));
        if (cancelled) return;
        if (caught instanceof CodedApiError && caught.status === 401) onUnauthorized?.(caught);
      });
    return () => {
      cancelled = true;
    };
    // `scopeKey` stands in for `scope`, which is a fresh object each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, refreshToken, retryToken]);

  // `retryToken` is a dependency here too: a network blip takes both reads down
  // together, and a retry that restored only the form would leave the source
  // chips missing until a full page reload.
  useEffect(() => loadEffective(), [loadEffective, refreshToken, retryToken]);

  const oauthMissing = loadError !== null && view === null && scope.kind !== "system"
    && loadError === preferenceErrorMessage(new CodedApiError(503, "", "oauth_required"));
  const locked = Boolean(readOnly || view?.readOnly) || oauthMissing || refusal !== null;
  const save = (patch?: ScopedPreferencePatch) => {
    if (saving || locked || loadState !== "ready" || (scope.kind !== "system" && !patch)) return;
    setSaving(true);
    setFeedback(null);
    const request = scope.kind !== "system" && patch
      ? savePreference(scope, patch)
      : savePreference(scope, preferenceBodyFromDraft(draft, scope.kind));
    void request
      .then((next) => {
        setView(next);
        setDraft(preferenceDraftFromView(next));
        loadEffective();
        onSaved?.();
        setFeedback(next.preferenceMirrorFailed
          ? { tone: "err", text: "保存未完成：运行偏好记录写入失败，下一次任务不会使用本次修改" }
          : patch && !next.layeredPreferenceEffective
            ? { tone: "warn", text: "已保存，分层偏好暂未生效。请联系管理员检查系统偏好同步状态。" }
            : { tone: "ok", text: "已保存 · 下一次任务启动生效" });
      })
      .catch((caught: unknown) => {
        const text = preferenceErrorMessage(caught);
        // The project and group layers are optimistically writable: the targets
        // API does not report a group access level at all, so the server's 403
        // is the only honest judge, and one rule beats two.
        if (isForbidden(caught) || isOauthMissing(caught)) setRefusal(text);
        if (caught instanceof CodedApiError && caught.status === 401) onUnauthorized?.(caught);
        setFeedback({ tone: "err", text });
      })
      .finally(() => setSaving(false));
  };

  const language = <PromptLanguageRow key={scopeKey} scope={scope} locked={locked || saving} onUnauthorized={onUnauthorized} />;
  if (scope.kind !== "system") {
    const current = effective?.groupPathMissing && effective.layeredPreferenceEffective ? null : effective;
    const active = current?.defaultAgent.value;
    const renderScope = (content: ReactNode) => scope.kind === "project"
      ? <GroupRows value={projectField}>
        <div id="defaults">{content}</div>
        {projectCredentials?.(active ?? undefined)}
        {children}
      </GroupRows>
      : content;
    if (!view) return renderScope(<div className="run-pref-note" data-testid="run-preference">
      <span className={loadError ? "run-pref-note err" : ""} role={loadError ? "alert" : "status"}>{loadError ?? LOADING_TEXT}</span>
      {retryable && <button type="button" className="btn" onClick={() => setRetryToken(token => token + 1)}>重试</button>}
    </div>);
    const project = scope.kind === "project";
    const source = (from: PreferenceSource) => from.scopeKind === scope.kind && from.scopeRef === scope.ref
      ? (project ? "来源为本项目" : "来源为本群组") : "来源为" + sourceLabel(from);
    const disabled = locked || saving;
    const reset = () => { setDraft(preferenceDraftFromView(view)); setFeedback(null); };
    const row = (summary: GroupRow, patch: ScopedPreferencePatch) => {
      const agent = "agent" in patch ? patch.agent : null;
      const routed = Boolean(agent && view.providerRoutedAgents?.includes(agent));
      const fixed = routed && patch.field === "model";
      const extra = agent && (agent !== active || patch.field === "effort");
      const key = agent ? (extra ? "more." : "") + agent + "." + patch.field : patch.field;
      const saved = patch.field === "defaultAgent" ? view.defaultAgent : view.perAgent?.[patch.agent]?.[patch.field];
      const update = (value: string) => {
        if (patch.field === "defaultAgent") setDraft({ ...draft, defaultAgent: value as AgentName | "" });
        else setDraft({ ...draft, perAgent: { ...draft.perAgent,
          [patch.agent]: { ...(draft.perAgent[patch.agent] ?? { model: "", effort: "" }), [patch.field]: value } } });
        setFeedback(null);
      };
      return <GroupEditor key={key} field={key} busy={saving} dirty={!fixed && (saved ?? null) !== patch.value}
        onSelect={() => saving ? false : reset()} rows={[summary]}>{close =>
        <div className="group-preference-field">
          {patch.field === "defaultAgent" ? (
            <select aria-label="默认 Agent" className="agent-select" data-testid="run-preference-default-agent"
              disabled={disabled} value={draft.defaultAgent} onChange={event => update(event.currentTarget.value)}>
              <option value="">沿用上层</option>
              {agents.map(name => <option key={name} value={name}>{labelForAgent(name)}</option>)}
            </select>
          ) : (
            <AgentPreferenceRow agent={patch.agent} inlineField={patch.field} providerRouted={routed}
              disabled={disabled} draft={draft.perAgent[patch.agent] ?? { model: "", effort: "" }} effortOptions={effortOptionsFor(patch.agent, effortCatalog)}
              layeredOff={!view.layeredPreferenceEffective} modelRequired={false} onChange={next => update(next[patch.field])}
              saved={{ model: view.perAgent?.[patch.agent]?.model ?? "", effort: view.perAgent?.[patch.agent]?.effort ?? "" }}
              scopeKind={scope.kind} scopeRef={scope.ref}
              {...(patch.agent === "opencode" && opencodeCatalog ? { modelSuggestions: opencodeCatalog } : {})}
              {...(current?.perAgent[patch.agent] ? { effective: current.perAgent[patch.agent]! } : {})} />
          )}
          <div className="group-preference-actions">
            {!fixed && <button className="text-button" type="button" disabled={disabled || !patch.value}
              data-testid="run-preference-clear" onClick={event => {
                update("");
                event.currentTarget.closest(".group-preference-field")
                  ?.querySelector<HTMLElement>("select:enabled, input:enabled")?.focus({ preventScroll: true });
              }}>清除本项</button>}
            <button className="btn" type="button" disabled={saving} onClick={close}>取消</button>
            {!fixed && <button className="btn btn-primary" type="button" data-testid="run-preference-save"
              disabled={disabled || (saved ?? null) === patch.value} onClick={() => save(patch)}>{saving ? "保存中…" : "保存"}</button>}
          </div>
          {saved && !patch.value && <small>保存后沿用上层设置</small>}
          {(refusal || feedback) && <span role={refusal || feedback?.tone === "err" ? "alert" : "status"}
            className={refusal || feedback?.tone === "err" ? "run-pref-note err" :
              feedback?.tone === "warn" ? "run-pref-note warn" : "run-pref-note"}>{refusal ?? feedback?.text}</span>}
        </div>}
      </GroupEditor>;
    };
    const agentRow = (agent: AgentName, field: "model" | "effort") => {
      const resolved = current?.perAgent[agent]?.[field];
      const mapped = field === "model" && view.providerRoutedAgents?.includes(agent);
      const label = field === "model" ? "模型" : AGENT_EFFORT_LABEL[agent] ?? "推理强度";
      return row({ label: labelForAgent(agent) + " " + (field === "model" ? "默认模型" : label),
        value: mapped ? "由凭证路由指定" : !current ? "生效值未确认" : resolved?.value ?? "使用默认" + label,
        source: mapped ? "来源为凭证绑定的模型映射" : resolved?.value ? source(resolved.source)
          : !current ? "展开查看已保存的设置" : "未指定" + label,
      }, { agent, field, value: draft.perAgent[agent]?.[field].trim() || null });
    };
    const rows = <div className="group-setting-list" data-testid="run-preference">
      {row({ label: "默认 Agent", value: active ? labelForAgent(active) : "无法确认生效偏好",
        source: !view.layeredPreferenceEffective ? "未启用分层偏好，仅使用系统设置"
          : active && current ? source(current.defaultAgent.source) : "展开查看已保存的设置",
      }, { field: "defaultAgent", value: draft.defaultAgent || null })}
      {language}
      {active && agentRow(active, "model")}
      {(project ? moreProjectRows : showMoreAgents) && agents.map(agent => <div key={agent}>
        {active !== agent && agentRow(agent, "model")}
        {agentRow(agent, "effort")}
      </div>)}
    </div>;
    if (!project) return rows;
    return renderScope(<section className="group-settings" aria-label={en ? "Project run preferences" : "项目运行偏好"}>
      <section>
        <h3 className="group-default-heading">{en ? "Run preferences" : "运行偏好"}
          <button type="button" className="text-button group-preference-more" aria-expanded={moreProjectRows}
            onClick={() => {
              if (projectField[0].startsWith("more.") && !projectField[1]("", reset)) return;
              setMoreProjectRows(!moreProjectRows);
            }} disabled={saving}>{en ? (moreProjectRows ? "Hide model settings" : "More model settings") : (moreProjectRows ? "收起其他模型与推理设置" : "其他模型与推理设置")}</button>
        </h3>
        <p>{scopeDescription(scope.kind, view.projectPath ?? `#${scope.ref}`)}</p>
        {view.readOnly && <p className="run-pref-note">{en ? "Your GitLab access is read-only. You can inspect project preferences." : "当前 GitLab 授权为只读，无法修改项目运行偏好。"}</p>}
        {effective?.groupPathMissing && <p className="run-pref-note warn">{GROUP_PATH_MISSING_TEXT}</p>}
        {rows}
      </section>
    </section>);
  }
  return <>
    <RunPreferenceForm
      busy={saving}
      draft={draft}
      effective={effective}
      feedback={feedback}
      locked={locked}
      loadState={loadState}
      notice={oauthMissing
        ? { tone: "err", text: "本部署未启用 GitLab OAuth，该作用域的运行偏好不可用。" }
        : refusal
          ? { tone: "err", text: refusal }
          : loadError
            ? { tone: "err", text: loadError }
            : loadState === "loading"
              ? { tone: "ok", text: LOADING_TEXT }
              : null}
      onClear={() => {
        setDraft(emptyPreferenceDraft());
        setFeedback(null);
      }}
      onDraft={setDraft}
      onSave={() => save()}
      scopeKind={scope.kind}
      scopeLabel={scopeLabel}
      view={view}
      {...(retryable ? { onRetry: () => setRetryToken((token) => token + 1) } : {})}
      {...(providerRoutedAgents ? { providerRoutedAgents } : {})}
      {...(effortCatalog ? { effortCatalog } : {})}
      {...(opencodeCatalog ? { opencodeCatalog } : {})}
      {...(defaultAgentState !== undefined ? { defaultAgentState } : {})}
    />
    {view && <GroupRows value={localField}>
      <div className="group-settings"><div className="group-setting-list">{language}</div></div>
    </GroupRows>}
  </>;
}

/**
 * The block's markup, with every input already decided by its caller.
 *
 * Split out from the fetching wrapper so the states that matter — locked,
 * refused, degraded mirror, missing group layer — can be rendered and asserted
 * directly; driving them through `fetch` would need a DOM this suite does not
 * have.
 */
export function RunPreferenceForm({
  busy,
  providerRoutedAgents,
  defaultAgentState,
  draft,
  effective,
  effortCatalog,
  feedback,
  loadState,
  locked,
  notice,
  onClear,
  onDraft,
  onRetry,
  onSave,
  opencodeCatalog,
  scopeKind,
  scopeLabel,
  view,
}: {
  busy: boolean;
  providerRoutedAgents?: readonly AgentName[];
  defaultAgentState?: DefaultAgentState;
  draft: PreferenceDraft;
  effective: EffectivePreferenceView | null;
  effortCatalog?: Partial<Record<AgentName, readonly string[]>>;
  feedback: { tone: "ok" | "err" | "warn"; text: string } | null;
  /** Required: a caller that forgets it would ship the empty-save bug again. */
  loadState: PreferenceLoadState;
  locked: boolean;
  notice: { tone: "ok" | "err"; text: string } | null;
  onClear: () => void;
  onDraft: (next: PreferenceDraft) => void;
  onRetry?: () => void;
  onSave: () => void;
  opencodeCatalog?: readonly Pick<OpencodeCatalogModel, "id" | "variants">[];
  scopeKind: PreferenceScope["kind"];
  scopeLabel: string;
  view: PreferenceView | null;
}) {
  const agents = useAgentNames();
  const en = useTaskMessages().locale === "en";
  const loading = loadState === "loading";
  const failed = loadState === "error";
  // Not merely "busy": before the first successful read the draft is empty
  // because nothing arrived, and the PUT replaces the whole scope.
  const disabled = locked || busy || loading || failed;
  const routedAgents = view?.providerRoutedAgents ?? providerRoutedAgents;
  const untouched = draft.defaultAgent === ""
    && agents.every((agent) => !draft.perAgent[agent]?.model && !draft.perAgent[agent]?.effort);
  const opencodeModelRequired = scopeKind === "system"
    && loadState === "ready"
    && !routedAgents?.includes("opencode");
  const opencodeModelMissing = opencodeModelRequired && !draft.perAgent.opencode?.model.trim();

  // The system layer keeps working under `legacy` through `models.json`, so the
  // warning belongs to the three layers that genuinely stop applying.
  const layeredOff = scopeKind !== "system" && view !== null && !view.layeredPreferenceEffective;
  const defaultAgentHint = scopeKind !== "system" || defaultAgentState === undefined
    ? null
    : defaultAgentState === "unknown"
      ? DEFAULT_AGENT_UNKNOWN_TEXT
      : defaultAgentState === "unsupported"
        ? DEFAULT_AGENT_UNSUPPORTED_TEXT
        : defaultAgentState === "unwritable"
          ? DEFAULT_AGENT_UNWRITABLE_TEXT
          : null;
  const defaultAgentDisabled = disabled || defaultAgentHint !== null;

  // A fallback that excluded the group can read the system defaults but
  // cannot name the actual inherited value. Legacy mode applies system only.
  const inherited = effective?.groupPathMissing && effective.layeredPreferenceEffective ? undefined : effective;
  const defaultAgentSource = fieldSource({
    draftValue: draft.defaultAgent,
    layeredOff,
    savedValue: view?.defaultAgent ?? "",
    scopeKind,
    scopeRef: view?.scopeRef,
    display: (raw) => labelForAgent(raw as AgentName),
    ...(inherited ? { effective: inherited.defaultAgent } : {}),
    ...(view?.effectiveSource ? { valueSource: view.effectiveSource.defaultAgent } : {}),
  });

  return (
    <section className="settings-section" data-testid="run-preference">
      <div className="settings-label">
        <h3>{en ? "Run preferences" : "运行偏好"}</h3>
        <p>{scopeDescription(scopeKind, scopeLabel)}</p>
      </div>
      <div className="settings-card run-pref-card">
        {notice ? <p className={notice.tone === "err" ? "run-pref-note err" : "run-pref-note"}>{notice.text}</p> : null}
        {effective?.groupPathMissing ? <p className="run-pref-note warn">{GROUP_PATH_MISSING_TEXT}</p> : null}

        <label className="pref-row run-pref-row">
          <div className="pref-label">
            <strong>默认 Agent</strong>
            <span>
              {defaultAgentHint ?? "决定新任务由哪个 Agent 执行；评论中的 --agent 仍可逐任务覆盖。"}
            </span>
          </div>
          <div className="run-pref-field">
            <div className="run-pref-control-line">
              <select
                aria-label="默认 Agent"
                className="agent-select"
                data-testid="run-preference-default-agent"
                disabled={defaultAgentDisabled}
                onChange={(event) => onDraft({ ...draft, defaultAgent: event.currentTarget.value as AgentName | "" })}
                value={draft.defaultAgent}
              >
                <option value="">{inheritOptionLabel(defaultAgentSource, scopeKind)}</option>
                {agents.map((agent) => (
                  <option key={agent} value={agent}>{labelForAgent(agent)}</option>
                ))}
              </select>
              <FieldSourceChip scopeKind={scopeKind} source={defaultAgentSource} testId="run-preference-effective-defaultAgent" />
            </div>
          </div>
        </label>

        {agents.map((agent) => (
          <AgentPreferenceRow
            agent={agent}
            providerRouted={Boolean(routedAgents?.includes(agent))}
            disabled={disabled}
            draft={draft.perAgent[agent] ?? { model: "", effort: "" }}
            effortOptions={effortOptionsFor(agent, effortCatalog)}
            key={agent}
            layeredOff={layeredOff}
            modelRequired={agent === "opencode" && opencodeModelRequired}
            onChange={(next) => onDraft({ ...draft, perAgent: { ...draft.perAgent, [agent]: next } })}
            saved={{ model: view?.perAgent?.[agent]?.model ?? "", effort: view?.perAgent?.[agent]?.effort ?? "" }}
            scopeKind={scopeKind}
            scopeRef={view?.scopeRef}
            {...(view?.effectiveSource?.perAgent[agent] ? { valueSource: view.effectiveSource.perAgent[agent]! } : {})}
            {...(agent === "opencode" && opencodeCatalog ? { modelSuggestions: opencodeCatalog } : {})}
            {...(inherited?.perAgent[agent] ? { effective: inherited.perAgent[agent]! } : {})}
          />
        ))}

        <div className="run-pref-actions">
          <span className="run-pref-state">
            {loading ? LOADING_TEXT : untouched ? emptyScopeText(scopeKind) : `在 ${scopeLabel} 层设置`}
          </span>
          {failed && onRetry ? (
            <button className="btn" data-testid="run-preference-retry" onClick={onRetry} type="button">
              重试
            </button>
          ) : null}
          <button
            className="btn"
            data-testid="run-preference-clear"
            disabled={disabled || untouched}
            onClick={onClear}
            type="button"
          >
            {scopeKind === "system" ? "清除配置" : "清除本层"}
          </button>
          <button
            className="btn btn-primary"
            data-testid="run-preference-save"
            disabled={disabled || opencodeModelMissing}
            onClick={onSave}
            type="button"
          >
            保存偏好
          </button>
        </div>
        {/*
          Persistent live region, same reason as the auth-source cards: a region
          mounted together with its text is not reliably announced.
        */}
        <p
          aria-live={feedback?.tone === "err" ? undefined : "polite"}
          className={feedback
            ? (feedback.tone === "ok" ? "agent-auth-feedback ok" : feedback.tone === "warn" ? "agent-auth-feedback warn" : "agent-auth-feedback err")
            : "agent-auth-feedback visually-hidden"}
          role={feedback?.tone === "err" ? "alert" : "status"}
        >
          {feedback?.text ?? ""}
        </p>
      </div>
    </section>
  );
}

/**
 * `undefined` means "no catalog here": either this scope cannot know an
 * opencode model's variants, or the system page's catalog has not arrived yet.
 * Both get a free text field rather than an empty list, which the row would
 * render as the claim 「该模型无推理档位」.
 */
function effortOptionsFor(
  agent: AgentName,
  catalog: Partial<Record<AgentName, readonly string[]>> | undefined,
): readonly string[] | undefined {
  if (catalog) return catalog[agent] ?? WEB_AGENT_EFFORT_OPTIONS[agent];
  // codex / claude publish a fixed enum the server validates against, so a free
  // text field there would only invite a 400.
  const fixed = WEB_AGENT_EFFORT_OPTIONS[agent];
  return fixed?.length ? fixed : undefined;
}

function AgentPreferenceRow({
  agent,
  inlineField,
  providerRouted,
  disabled,
  draft,
  effective,
  effortOptions,
  layeredOff,
  modelRequired,
  modelSuggestions,
  onChange,
  saved,
  scopeKind,
  scopeRef,
  valueSource,
}: {
  agent: AgentName;
  inlineField?: "model" | "effort";
  providerRouted: boolean;
  disabled: boolean;
  draft: { model: string; effort: string };
  effective?: {
    model: { value: string | null; source: PreferenceSource };
    effort: { value: string | null; source: PreferenceSource };
  };
  effortOptions: readonly string[] | undefined;
  layeredOff: boolean;
  modelRequired: boolean;
  modelSuggestions?: readonly Pick<OpencodeCatalogModel, "id" | "variants">[];
  onChange: (next: { model: string; effort: string }) => void;
  saved: { model: string; effort: string };
  scopeKind: PreferenceScope["kind"];
  scopeRef?: string | null;
  valueSource?: "row" | "legacyFile" | "unset";
}) {
  const effortLabel = AGENT_EFFORT_LABEL[agent] ?? "推理强度";
  const listId = modelSuggestions && modelSuggestions.length > 0 ? `run-pref-models-${agent}` : undefined;
  const modelSource = fieldSource({
    draftValue: draft.model,
    layeredOff,
    savedValue: saved.model,
    scopeKind,
    scopeRef,
    ...(effective ? { effective: effective.model } : {}),
    ...(valueSource ? { valueSource } : {}),
  });
  // Variants belong to this model, not to the deployment's saved model.
  // A cleared/unknown inherited model or a custom route stays free-form.
  const model = draft.model.trim() || modelSource.value;
  const availableEfforts = agent === "opencode"
    ? providerRouted ? undefined : modelSuggestions?.find((entry) => entry.id === model)?.variants
    : effortOptions;
  // Preserve an existing choice even when the current catalog does not list it.
  const options = availableEfforts && draft.effort && !availableEfforts.includes(draft.effort)
    ? [...availableEfforts, draft.effort]
    : availableEfforts;
  const effortSource = fieldSource({
    draftValue: draft.effort,
    layeredOff,
    savedValue: saved.effort,
    scopeKind,
    scopeRef,
    ...(effective ? { effective: effective.effort } : {}),
    ...(valueSource ? { valueSource } : {}),
  });
  // opencode rejects a bare model id; the example is the only place that says so.
  const modelPlaceholder = agent === "opencode"
    ? OPENCODE_MODEL_PLACEHOLDER
    : inlineField ? (scopeKind === "project" ? "输入本项目的模型" : "输入本群组的模型") : inheritOptionLabel(modelSource, scopeKind);

  return (
    <div className={inlineField ? "group-agent-field" : "pref-row run-pref-row run-pref-agent"}>
      {!inlineField && <div className="pref-label">
        <strong>{labelForAgent(agent)}</strong>
        <span>模型 / {effortLabel}</span>
      </div>}
      <div className="run-pref-agent-fields">
        {inlineField !== "effort" && <div className="run-pref-field">
          <div className="run-pref-control-line">
            <input
              aria-label={`${labelForAgent(agent)} 模型`}
              aria-invalid={modelRequired && !draft.model.trim() ? true : undefined}
              className="agent-auth-input mono"
              data-testid={`run-preference-model-${agent}`}
              disabled={disabled || providerRouted}
              list={listId}
              onChange={(event) => onChange({ ...draft, model: event.currentTarget.value })}
              placeholder={providerRouted ? "由凭证路由的模型映射决定" : modelPlaceholder}
              required={modelRequired}
              value={inlineField && providerRouted ? "" : draft.model}
            />
            {!inlineField &&
              <FieldSourceChip scopeKind={scopeKind} source={modelSource} testId={`run-preference-effective-${agent}-model`} />}
          </div>
          {listId ? (
            <datalist id={listId}>
              {modelSuggestions!.map((model) => <option key={model.id} value={model.id} />)}
            </datalist>
          ) : null}
          {/* Provider-routed launches take their model from the binding mapping. */}
          {providerRouted ? <span className="run-pref-effective">{PROVIDER_ROUTED_MODEL_TEXT}</span> : null}
          {modelRequired && !draft.model.trim()
            ? <span className="run-pref-effective err">{OPENCODE_MODEL_REQUIRED_TEXT}</span>
            : null}
        </div>}
        {inlineField !== "model" && <div className="run-pref-field">
          <div className="run-pref-control-line">
            {options ? (
              <select
                aria-label={`${labelForAgent(agent)} ${effortLabel}`}
                className="agent-auth-input"
                data-testid={`run-preference-effort-${agent}`}
                disabled={disabled || options.length === 0}
                onChange={(event) => onChange({ ...draft, effort: event.currentTarget.value })}
                title={options.length === 0 ? NO_EFFORT_TIERS_TEXT : undefined}
                value={draft.effort}
              >
                <option value="">{inlineField ? "沿用上层" : inheritOptionLabel(effortSource, scopeKind)}</option>
                {options.map((option) => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
            ) : (
              <input
                aria-label={`${labelForAgent(agent)} ${effortLabel}`}
                className="agent-auth-input mono"
                data-testid={`run-preference-effort-${agent}`}
                disabled={disabled}
                onChange={(event) => onChange({ ...draft, effort: event.currentTarget.value })}
                placeholder={inlineField ? (scopeKind === "project" ? "输入本项目的 variant" : "输入本群组的 variant") : inheritOptionLabel(effortSource, scopeKind)}
                value={draft.effort}
              />
            )}
            {!inlineField && <FieldSourceChip scopeKind={scopeKind} source={effortSource} testId={`run-preference-effective-${agent}-effort`} />}
          </div>
          {options?.length === 0 ? <span className="run-pref-effective">{NO_EFFORT_TIERS_TEXT}</span> : null}
          {options === undefined
            ? <span className="run-pref-effective">当前模型的档位未知，可手动输入 variant；请确认上游支持该值</span>
            : null}
        </div>}
      </div>
    </div>
  );
}

/**
 * `undefined` value means the effective read is missing; the chip is hidden.
 *
 * A "suppressed" source renders nothing at all rather than a bare 「沿用上层」:
 * with the scoped layers off this block already says 「此配置暂不生效」, and
 * claiming to inherit from a layer that does not take part in the resolution
 * would contradict it on the same card.
 */
function FieldSourceChip({
  scopeKind,
  source,
  testId,
}: {
  scopeKind: PreferenceScope["kind"];
  source: FieldSource;
  testId: string;
}) {
  const text = fieldSourceText(source, scopeKind);
  if (!text) return null;
  const dim = source.kind === "inherit" && source.value === undefined;
  return (
    <span className={dim ? "run-pref-src-chip dim" : "run-pref-src-chip"} data-testid={testId}>
      {text}
    </span>
  );
}
