import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";

import {
  CodedApiError,
  fetchIgnoreRulePreviewTargets,
  fetchReviewViewIgnoreRules,
  previewReviewViewIgnoreRules,
  saveReviewViewIgnoreRules,
  type EffectiveReviewViewIgnoreRule,
  type ReviewViewFileType,
  type ReviewViewIgnoreRule,
  type ReviewViewIgnoreRulePreview,
  type ReviewViewIgnoreRulePreviewTarget,
  type ReviewViewIgnoreRuleSettings,
  type ReviewViewIgnoreRuleSource,
  type ReviewViewSettingsScope,
} from "../api.ts";
import { reviewViewErrorMessage } from "./ReviewViewSettingSection.tsx";
import { GroupEditor, GroupRows, useActiveField, useGroupField } from "./GroupEditor.tsx";
import { InlineNotice } from "./ui/inline-notice.tsx";

/**
 * review-view-design §18.2.7: the ignore rules of one layer. A file a rule
 * matches is treated as generated — not organized by the agent, filed into
 * 「生成文件」 and folded — which is meant for large generated code. The
 * layer's own rules are edited as a draft; inherited ones can be cancelled
 * here (an `off` entry). The preview runs the draft against a recent view.
 */

export const IGNORE_RULES_HINT =
  "命中的文件当作生成文件，不交给 agent 整理，在审查视图里归入「生成文件」并默认收起；文件视图里仍可展开查看。";
export const IGNORE_RULES_MERGE_HINT = "命中任一条即忽略，顺序不影响结果；下层可以取消上层的同一条规则。";

export const FILE_TYPE_OPTIONS: ReadonlyArray<{ value: ReviewViewFileType; label: string }> = [
  { value: "added", label: "新增文件" },
  { value: "deleted", label: "删除文件" },
  { value: "renamed", label: "重命名文件" },
  { value: "binary", label: "二进制文件" },
  { value: "lockfile", label: "锁文件" },
];

const NOTE_LIMIT = 80;
const PATTERN_LIMIT = 200;
const RULES_PER_LAYER = 50;

/** A rule's identity, as the server merges them: `glob:<pattern>` / `type:<type>`. */
export function ignoreRuleIdOf(match: ReviewViewIgnoreRule["match"]): string {
  return match.kind === "glob" ? `glob:${match.pattern}` : `type:${match.type}`;
}

/** The pattern, or the file type in words. */
export function ignoreRuleMatchText(match: ReviewViewIgnoreRule["match"]): string {
  return match.kind === "glob" ? match.pattern : FILE_TYPE_OPTIONS.find((option) => option.value === match.type)?.label ?? match.type;
}

/** 「系统」「群组 org」「本项目」…: where an inherited (or matched) rule comes from. */
export function ignoreRuleSourceText(source: ReviewViewIgnoreRuleSource, scope?: ReviewViewSettingsScope): string {
  switch (source.layer) {
    case "system":
      return scope?.kind === "system" ? "本层" : "系统";
    case "group":
      return scope?.kind === "group" && scope.groupPath === source.groupPath ? "本群组" : `群组 ${source.groupPath}`;
    case "project":
      return scope?.kind === "project" ? "本项目" : `项目 ${source.projectId}`;
  }
}

/** The client-side checks of §18.2.1 for a rule about to be added; null when it may be added. */
export function newIgnoreRuleError(match: ReviewViewIgnoreRule["match"], note: string, rules: readonly ReviewViewIgnoreRule[]): string | null {
  if (match.kind === "glob") {
    const pattern = match.pattern.trim();
    if (pattern === "") return "请输入路径模式";
    if (pattern.length > PATTERN_LIMIT) return `路径模式不能超过 ${PATTERN_LIMIT} 个字符`;
    if (pattern.endsWith("/")) return `以 / 结尾的模式只匹配目录，命不中文件；目录下的文件请写成 ${pattern}**`;
  }
  if ([...note.trim()].length > NOTE_LIMIT) return `说明不能超过 ${NOTE_LIMIT} 个字`;
  const id = ignoreRuleIdOf(match.kind === "glob" ? { kind: "glob", pattern: match.pattern.trim() } : match);
  if (rules.some((rule) => ignoreRuleIdOf(rule.match) === id)) return "与本层已有规则重复";
  if (rules.length >= RULES_PER_LAYER) return `每层至多 ${RULES_PER_LAYER} 条规则`;
  return null;
}

/** Cancels an inherited rule here: an `off` entry with its identity (or none if already there). */
export function cancelInheritedRule(rules: readonly ReviewViewIgnoreRule[], rule: EffectiveReviewViewIgnoreRule): ReviewViewIgnoreRule[] {
  if (rules.some((own) => ignoreRuleIdOf(own.match) === rule.id)) return [...rules];
  return [...rules, { match: rule.match, action: "off" }];
}

export function sameIgnoreRules(left: readonly ReviewViewIgnoreRule[], right: readonly ReviewViewIgnoreRule[]): boolean {
  return JSON.stringify(left.map(normalized)) === JSON.stringify(right.map(normalized));
}

function normalized(rule: ReviewViewIgnoreRule): ReviewViewIgnoreRule {
  const note = rule.note?.trim();
  return { match: rule.match, action: rule.action, ...(note ? { note } : {}) };
}

/** The inherited rules grouped by layer, nearest first, as the card lists them. */
export function inheritedGroups(inherited: readonly EffectiveReviewViewIgnoreRule[]): Array<{ key: string; source: ReviewViewIgnoreRuleSource; rules: EffectiveReviewViewIgnoreRule[] }> {
  const groups: Array<{ key: string; source: ReviewViewIgnoreRuleSource; rules: EffectiveReviewViewIgnoreRule[] }> = [];
  for (const rule of inherited) {
    const key = rule.source.layer === "group" ? `group:${rule.source.groupPath}` : rule.source.layer;
    const group = groups.find((candidate) => candidate.key === key);
    if (group) group.rules.push(rule);
    else groups.push({ key, source: rule.source, rules: [rule] });
  }
  return groups;
}

export function previewCountsText(preview: Pick<ReviewViewIgnoreRulePreview, "counts" | "files">): string {
  const { ignored, generatedByV3, reviewed } = preview.counts;
  return `忽略 ${ignored} · V3 生成 ${generatedByV3} · 照常整理 ${reviewed} · 共 ${preview.files.length} 个文件`;
}

export function previewTargetLabel(target: ReviewViewIgnoreRulePreviewTarget, scope: ReviewViewSettingsScope): string {
  const project = scope.kind === "project" ? "" : `${target.projectPath ?? `项目 ${target.projectId}`} `;
  return `${project}!${target.mergeRequestIid}${target.title ? ` · ${target.title}` : ""}`;
}

type Feedback = { tone: "ok" | "err"; text: string } | null;

export function ReviewViewIgnoreRulesSection({
  scope,
  onUnauthorized,
}: {
  scope: ReviewViewSettingsScope;
  onUnauthorized?: (error: unknown) => void;
}) {
  const scopeKey = JSON.stringify(scope);
  const localField = useGroupField();
  const field = useActiveField() ?? localField;
  const { hash, key } = useLocation();
  const opened = useRef<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [settings, setSettings] = useState<ReviewViewIgnoreRuleSettings | null>(null);
  const [draft, setDraft] = useState<ReviewViewIgnoreRule[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [retryToken, setRetryToken] = useState(0);

  const fail = (caught: unknown) => {
    if (caught instanceof CodedApiError && caught.status === 401) onUnauthorized?.(caught);
    return reviewViewErrorMessage(caught);
  };

  useEffect(() => {
    let cancelled = false;
    setSettings(null);
    setLoadError(null);
    setFeedback(null);
    void fetchReviewViewIgnoreRules(scope)
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        setDraft(next.rules);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setLoadError(fail(caught));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, retryToken]);

  const dirty = settings !== null && !sameIgnoreRules(settings.rules, draft);
  const reset = () => {
    setDraft(settings?.rules ?? []);
    setAdding(false);
    setFeedback(null);
  };
  useEffect(() => {
    if (!settings || scope.kind === "system" || hash !== "#ignore-rules" || opened.current === key) return;
    opened.current = key;
    // A delayed read must not steal focus from a row the user has already opened.
    if (!field[0]) field[1]("ignore-rules", reset);
  }, [settings, scope.kind, hash, key, field, reset]);

  const save = () => {
    if (!settings || settings.readOnly || !dirty || adding || saving) return;
    setSaving(true);
    setFeedback(null);
    void saveReviewViewIgnoreRules(scope, draft.map(normalized))
      .then((next) => {
        setSettings(next);
        setDraft(next.rules);
        setFeedback({ tone: "ok", text: "已保存 · 从下一次 bot review 起生效，已生成的审查视图不变" });
      })
      .catch((caught: unknown) => setFeedback({ tone: "err", text: fail(caught) }))
      .finally(() => setSaving(false));
  };

  const name = scope.kind === "system" ? "系统" : scope.kind === "group" ? "本群组" : "本项目";
  const scopeLabel = scope.kind === "system" ? "部署级" : settings?.groupPathMissing ? "群组路径缺失，仅继承系统规则"
    : `上层 ${settings?.inherited.length ?? 0} 条`;
  return (
    <section className="settings-section group-settings ignore-rules-section" data-testid="review-view-ignore-rules">
      <div className="settings-label">
        <h3>忽略规则</h3>
        <p>{IGNORE_RULES_HINT}</p>
      </div>
      <div className="group-setting-list">
        {loadError ? (
          <div className="pref-row">
            <InlineNotice
              action={<button className="btn" onClick={() => setRetryToken((token) => token + 1)} type="button">重试</button>}
              title="加载失败"
              tone="error"
            >
              {loadError}
            </InlineNotice>
          </div>
        ) : settings === null ? (
          <p className="ignore-rules-muted" role="status">正在读取…</p>
        ) : (
          <GroupRows value={field}>
            <GroupEditor field="ignore-rules" dirty={dirty || adding} busy={saving} onSelect={reset}
              rows={[{ label: "文件匹配", value: `${name} ${settings.rules.length} 条 · 生效 ${settings.effective.length} 条`,
                source: settings.readOnly ? scopeLabel + " · 只读" : scopeLabel }]}>
              <div className="ignore-rules-card">
                <IgnoreRulesEditor
                  adding={adding}
                  setAdding={setAdding}
                  disabled={saving}
                  draft={draft}
                  onChange={(next) => {
                    setDraft(next);
                    setFeedback(null);
                  }}
                  scope={scope}
                  settings={settings}
                />
                {settings.actingAsSystemManager ? (
                  <div className="pref-row">
                    <InlineNotice tone="info">以系统管理员身份修改：不校验你在这个群组或项目的 GitLab 权限，修改会记入审计。</InlineNotice>
                  </div>
                ) : null}
                {settings.groupPathMissing ? (
                  <div className="pref-row">
                    <InlineNotice tone="warning">没有项目路径，无法读取所属群组的规则，继承的规则只显示系统层。</InlineNotice>
                  </div>
                ) : null}
                {/* System previews read every project's diffs: system managers only (§18.2.5). */}
                {settings.readOnly ? null : <IgnoreRulesPreview draft={draft} dirty={dirty} onError={fail} scope={scope} />}
                {feedback?.tone === "err" && <div className="pref-row"><InlineNotice tone="error">{feedback.text}</InlineNotice></div>}
                {dirty ? (
                  <div className="pref-row ignore-rules-savebar" data-testid="ignore-rules-savebar">
                    <div className="pref-label">
                      <strong>有未保存的修改</strong>
                      <span>{adding ? "请先添加或取消正在填写的规则。" : "保存后从下一次 bot review 起生效。预览不会保存规则。"}</span>
                    </div>
                    <div className="ignore-rules-actions">
                      <button className="btn" disabled={saving || adding} onClick={reset} type="button">放弃</button>
                      <button className="btn btn-primary" disabled={saving || adding} onClick={save} type="button">{saving ? "保存中…" : "保存"}</button>
                    </div>
                  </div>
                ) : null}
              </div>
            </GroupEditor>
          </GroupRows>
        )}
        {feedback?.tone === "ok" && <p className="agent-auth-feedback ok" role="status">{feedback.text}</p>}
      </div>
    </section>
  );
}

/** Stateless so each state can be rendered in a test: the layer's rules, the inherited ones, the add form. */
export function IgnoreRulesEditor({
  adding,
  setAdding,
  settings,
  scope,
  draft,
  disabled,
  onChange,
}: {
  settings: ReviewViewIgnoreRuleSettings;
  adding: boolean;
  setAdding: (next: boolean) => void;
  scope: ReviewViewSettingsScope;
  draft: ReviewViewIgnoreRule[];
  disabled: boolean;
  onChange: (next: ReviewViewIgnoreRule[]) => void;
}) {
  const readOnly = settings.readOnly;
  const own = draft.filter((rule) => rule.action === "ignore");
  const cancelled = draft.filter((rule) => rule.action === "off");
  const inherited = inheritedGroups(settings.inherited);
  const ownAction = new Map(draft.map((rule) => [ignoreRuleIdOf(rule.match), rule.action]));
  const layerName = scope.kind === "system" ? "系统" : scope.kind === "group" ? "本群组" : "本项目";
  const update = (index: number, patch: Partial<ReviewViewIgnoreRule>) =>
    onChange(draft.map((rule, at) => (at === index ? { ...rule, ...patch } : rule)));
  const remove = (index: number) => onChange(draft.filter((_, at) => at !== index));

  return (
    <>
      <div className="pref-row ignore-rules-head">
        <div className="pref-label">
          <strong>已保存的有效规则 {settings.effective.length} 条</strong>
          <span>{IGNORE_RULES_MERGE_HINT}</span>
        </div>
        {readOnly ? null : (
          <button className="btn" disabled={disabled || adding} onClick={() => setAdding(true)} type="button">＋ 新增规则</button>
        )}
      </div>
      <div className="ignore-rules-layer" data-testid="ignore-rules-own">
        <div className="ignore-rules-layer-head">
          <strong>{layerName}</strong>
          <span>{draft.length ? `${own.length} 条` : "还没有规则"}
            {cancelled.length > 0 && ` · 本层取消 ${cancelled.length} 条`}{readOnly && " · 只读"}
          </span>
        </div>
        {draft.map((rule, index) => rule.action === "off" ? (
          <div className="ignore-rules-row is-cancel" data-testid="ignore-rules-cancel" key={`off:${ignoreRuleIdOf(rule.match)}`}>
            <span>取消：<s className="mono">{ignoreRuleMatchText(rule.match)}</s>{cancelSourceText(rule, settings.inherited, scope)}</span>
            <span className="ignore-rules-muted">只取消上层同一条规则。</span>
            {readOnly ? null : <button className="btn btn-link" disabled={disabled} onClick={() => remove(index)} type="button">撤销取消</button>}
          </div>
        ) : (
          <div className="ignore-rules-row" data-testid="ignore-rules-row" key={`rule:${index}`}>
            <span className="ignore-rules-kind">{rule.match.kind === "glob" ? "路径 glob" : "文件类型"}</span>
            {readOnly ? (
              <>
                <span className="mono">{ignoreRuleMatchText(rule.match)}</span>
                <span className="ignore-rules-muted">{rule.note ?? "—"}</span>
              </>
            ) : (
              <>
                {rule.match.kind === "glob" ? (
                  <input
                    aria-label="路径模式"
                    className="agent-auth-input mono"
                    disabled={disabled}
                    onChange={(event) => update(index, { match: { kind: "glob", pattern: event.currentTarget.value } })}
                    value={rule.match.pattern}
                  />
                ) : (
                  <select
                    aria-label="文件类型"
                    className="agent-auth-input"
                    disabled={disabled}
                    onChange={(event) => update(index, { match: { kind: "type", type: event.currentTarget.value as ReviewViewFileType } })}
                    value={rule.match.type}
                  >
                    {FILE_TYPE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                )}
                <input
                  aria-label="说明"
                  className="agent-auth-input"
                  disabled={disabled}
                  maxLength={NOTE_LIMIT}
                  onChange={(event) => update(index, { note: event.currentTarget.value })}
                  placeholder="说明（可选）"
                  value={rule.note ?? ""}
                />
                <button aria-label="删除规则" className="btn btn-danger" disabled={disabled} onClick={() => remove(index)} type="button">删除</button>
              </>
            )}
          </div>
        ))}
        {adding ? (
          <AddIgnoreRuleForm
            onAdd={(rule) => {
              onChange([...draft, rule]);
              setAdding(false);
            }}
            onCancel={() => setAdding(false)}
            rules={draft}
          />
        ) : null}
      </div>
      {inherited.map((group) => (
        <div className="ignore-rules-layer is-inherited" data-testid="ignore-rules-inherited" key={group.key}>
          <div className="ignore-rules-layer-head">
            <strong>{ignoreRuleSourceText(group.source, scope)}</strong>
            <span>继承 · 只读</span>
          </div>
          {group.rules.map((rule) => (
            <div className="ignore-rules-row" key={rule.id}>
              <span className="ignore-rules-kind">{rule.match.kind === "glob" ? "路径 glob" : "文件类型"}</span>
              <span className="mono">{ignoreRuleMatchText(rule.match)}</span>
              <span className="ignore-rules-muted">{rule.note ?? "—"}</span>
              {readOnly ? null : ownAction.has(rule.id) ? (
                <span className="ignore-rules-muted">{ownAction.get(rule.id) === "off" ? "已在本层取消" : "本层有同一条规则"}</span>
              ) : (
                <button className="btn btn-link" disabled={disabled} onClick={() => onChange(cancelInheritedRule(draft, rule))} type="button">在本层取消</button>
              )}
            </div>
          ))}
        </div>
      ))}
    </>
  );
}

function cancelSourceText(rule: ReviewViewIgnoreRule, inherited: readonly EffectiveReviewViewIgnoreRule[], scope: ReviewViewSettingsScope): string {
  const source = inherited.find((candidate) => candidate.id === ignoreRuleIdOf(rule.match))?.source;
  return source ? `（来自 ${ignoreRuleSourceText(source, scope)}）` : "（上层已没有这条规则）";
}

export function AddIgnoreRuleForm({
  rules,
  onAdd,
  onCancel,
}: {
  rules: readonly ReviewViewIgnoreRule[];
  onAdd: (rule: ReviewViewIgnoreRule) => void;
  onCancel: () => void;
}) {
  const [kind, setKind] = useState<"glob" | "type">("glob");
  const [pattern, setPattern] = useState("");
  const [type, setType] = useState<ReviewViewFileType>("binary");
  const [note, setNote] = useState("");
  const [touched, setTouched] = useState(false);
  const match: ReviewViewIgnoreRule["match"] = kind === "glob" ? { kind: "glob", pattern } : { kind: "type", type };
  const error = newIgnoreRuleError(match, note, rules);
  const submit = () => {
    setTouched(true);
    if (error) return;
    const trimmed = note.trim();
    onAdd({ match: kind === "glob" ? { kind: "glob", pattern: pattern.trim() } : match, action: "ignore", ...(trimmed ? { note: trimmed } : {}) });
  };
  return (
    <form
      className="ignore-rules-add"
      data-testid="ignore-rules-add"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <strong>新增忽略规则</strong>
      <div aria-label="匹配方式" className="segmented" role="radiogroup">
        {(["glob", "type"] as const).map((value) => (
          <button aria-checked={kind === value} className={kind === value ? "selected" : ""} key={value} onClick={() => setKind(value)} role="radio" type="button">
            {value === "glob" ? "路径 glob" : "文件类型"}
          </button>
        ))}
      </div>
      {kind === "glob" ? (
        <input
          autoFocus
          aria-invalid={touched && error !== null}
          aria-label="路径模式"
          className="agent-auth-input mono"
          onChange={(event) => setPattern(event.currentTarget.value)}
          placeholder="例如 src/api/generated/** 或 *.generated.ts"
          value={pattern}
        />
      ) : (
        <select aria-label="文件类型" className="agent-auth-input" onChange={(event) => setType(event.currentTarget.value as ReviewViewFileType)} value={type}>
          {FILE_TYPE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      )}
      <span className="ignore-rules-muted">匹配文件路径；删除的文件用旧路径，重命名时新旧路径任一命中即可。不带 / 的模式匹配任意目录下的文件名。</span>
      <input
        aria-label="说明"
        className="agent-auth-input"
        maxLength={NOTE_LIMIT}
        onChange={(event) => setNote(event.currentTarget.value)}
        placeholder={`说明这些文件为什么可以忽略（可选，最多 ${NOTE_LIMIT} 字）`}
        value={note}
      />
      {touched && error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
      <div className="ignore-rules-actions">
        <button className="btn" onClick={onCancel} type="button">取消</button>
        <button className="btn btn-primary" type="submit">添加规则</button>
      </div>
    </form>
  );
}

/** Which files a recent MR would have ignored under the draft; never saves. */
function IgnoreRulesPreview({
  scope,
  draft,
  dirty,
  onError,
}: {
  scope: ReviewViewSettingsScope;
  draft: ReviewViewIgnoreRule[];
  dirty: boolean;
  onError: (caught: unknown) => string;
}) {
  const scopeKey = JSON.stringify(scope);
  const [targets, setTargets] = useState<ReviewViewIgnoreRulePreviewTarget[] | null>(null);
  const [viewId, setViewId] = useState<string | null>(null);
  const [preview, setPreview] = useState<ReviewViewIgnoreRulePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [readRetry, setReadRetry] = useState(0);
  const [previewRetry, setPreviewRetry] = useState(0);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setTargets(null);
    setError(null);
    void fetchIgnoreRulePreviewTargets(scope)
      .then((next) => {
        if (cancelled) return;
        setTargets(next);
        setViewId(next[0]?.viewId ?? null);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(onError(caught));
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, readRetry]);

  // Only complete rules are sent: a half-typed pattern would fail the whole preview.
  const sendable = useMemo(() => draft.filter((rule) => rule.match.kind === "type" || (rule.match.pattern.trim() !== "" && !rule.match.pattern.trim().endsWith("/"))), [draft]);
  const draftKey = JSON.stringify(sendable);
  useEffect(() => {
    if (!viewId) return;
    let cancelled = false;
    setPreview(null);
    setError(null);
    const timer = setTimeout(() => {
      void previewReviewViewIgnoreRules(scope, viewId, sendable.map(normalized))
        .then((next) => {
          if (!cancelled) setPreview(next);
        })
        .catch((caught: unknown) => {
          if (!cancelled) setError(onError(caught));
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, viewId, draftKey, previewRetry]);

  return (
    <div className="ignore-rules-preview" data-testid="ignore-rules-preview">
      <div className="ignore-rules-layer-head">
        <strong>预览 MR</strong>
        <span className={dirty ? "ignore-rules-draft" : ""}>{dirty ? "按未保存的规则预览" : "按当前规则预览"}</span>
      </div>
      {error && <InlineNotice tone="error" action={
        <button className="btn" type="button" onClick={() => targets ? setPreviewRetry(i => i + 1) : setReadRetry(i => i + 1)}>重试</button>
      }>{error}</InlineNotice>}
      {sendable.length < draft.length && <p className="ignore-rules-muted">本次预览跳过了未填完整的路径模式。</p>}
      {targets === null && !error ? <span className="ignore-rules-muted">正在读取…</span> : null}
      {targets && targets.length === 0 ? (
        <span className="ignore-rules-muted">这个范围内还没有生成过审查视图的 MR，生成后可以在这里预览。</span>
      ) : null}
      {targets && targets.length > 0 ? (
        <div className="ignore-rules-target">
          <select aria-label="预览的 MR" className="agent-auth-input" onChange={(event) => setViewId(event.currentTarget.value)} value={viewId ?? ""}>
            {targets.map((target) => (
              <option key={target.viewId} value={target.viewId}>{previewTargetLabel(target, scope)}</option>
            ))}
          </select>
          <span className="ignore-rules-muted" role="status">{!preview && !error ? "正在预览…" : "预览不会保存规则，也不会修改已有审查视图。"}</span>
        </div>
      ) : null}
      {preview && targets && targets.length > 0 ? (
        <IgnoreRulesPreviewResult preview={preview} scope={scope} expanded={expanded} onToggle={setExpanded} />
      ) : null}
    </div>
  );
}

export function IgnoreRulesPreviewResult({ preview, scope, expanded, onToggle }: {
  preview: ReviewViewIgnoreRulePreview; scope: ReviewViewSettingsScope; expanded?: boolean; onToggle?: (next: boolean) => void;
}) {
  const ignored = preview.files.filter((file) => file.ignoredBy);
  const generated = preview.files.filter((file) => file.generatedByV3);
  const reviewed = preview.files.filter((file) => !file.ignoredBy && !file.generatedByV3);
  return (
    <details className="ignore-rules-result" open={expanded} onToggle={event => onToggle?.(event.currentTarget.open)}>
      <summary className="ignore-rules-counts" data-testid="ignore-rules-counts">{previewCountsText(preview)}</summary>
      <div className="ignore-rules-block">
        <strong>会被忽略 {ignored.length}</strong>
        {ignored.length === 0 ? <span className="ignore-rules-muted">没有文件命中忽略规则。</span> : ignored.map((file) => (
          <div className="ignore-rules-file" key={file.fileId}>
            <span className="mono">{file.path}</span>
            <span className="ignore-rules-muted">
              命中 <span className="mono">{file.ignoredBy!.rule.replace(/^(glob|type):/, "")}</span>（来自 {ignoreRuleSourceText(file.ignoredBy!.source, scope)}）
              {file.ignoredBy!.note ? ` · ${file.ignoredBy!.note}` : ""}
            </span>
            <span className="ignore-rules-lines">+{file.additions} −{file.deletions}</span>
          </div>
        ))}
      </div>
      <div className="ignore-rules-block">
        <strong>V3 本来就判定的生成文件 {generated.length}</strong>
        {generated.length === 0 ? <span className="ignore-rules-muted">这个 MR 没有锁文件、linguist-generated 等生成文件。</span> : generated.map((file) => (
          <div className="ignore-rules-file" key={file.fileId}>
            <span className="mono">{file.path}</span>
            <span className="ignore-rules-muted">V3 · 生成文件</span>
            <span className="ignore-rules-lines">+{file.additions} −{file.deletions}</span>
          </div>
        ))}
      </div>
      <details className="ignore-rules-block">
        <summary>其余 {reviewed.length} 个文件照常交给 agent 整理</summary>
        {reviewed.map((file) => (
          <div className="ignore-rules-file" key={file.fileId}>
            <span className="mono">{file.path}</span>
            <span />
            <span className="ignore-rules-lines">+{file.additions} −{file.deletions}</span>
          </div>
        ))}
      </details>
    </details>
  );
}
