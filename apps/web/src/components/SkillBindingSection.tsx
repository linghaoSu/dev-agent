import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";

import {
  ApiError,
  fetchSkillBinding,
  fetchSkillPackages,
  fetchSkillRoles,
  isSlotText,
  saveSkillBinding,
  shortVersion,
  SLOT_TEXT_MAX_LENGTH,
  type SkillBindingScope,
  type SkillBindingView,
  type SkillPackage,
  type SkillBindingInput,
  type SkillRefView,
  type SkillRoleView,
  type SlotTextLintView,
  type SlotValueView,
} from "../api.ts";
import { skillPackagePath } from "../views/skills/model.ts";
import { SlotPromptPreview } from "./SlotPromptPreview.tsx";
import { SlotPromptRules } from "./SlotPromptRules.tsx";
import { GroupEditor } from "./GroupEditor.tsx";

/**
 * A slot's draft: "" inherits, "-" unbinds at this layer, "@text" uses the
 * slot's text methodology (kept in a separate draft), else `<package>:<skill>`.
 */
type SlotDraft = Record<string, string>;

const INHERIT = "";
const UNBIND = "-";
/** Not a valid `<package>:<skill>`, so it cannot collide with a candidate. */
const TEXT = "@text";
/** How much of an effective text the collapsed row shows. */
const TEXT_PREVIEW_LENGTH = 200;

function scopeLabelText(scope: SkillBindingScope, label: string): string {
  if (scope.kind === "system") return "系统层对所有项目生效，项目和 group 可以覆盖。";
  return scope.kind === "project"
    ? `项目 ${label} 的任务使用这里的技能；未设置的槽位沿用 group / 系统层。`
    : `group ${label} 及其子项目的任务使用这里的技能；未设置的槽位沿用上级 group / 系统层。`;
}

function layerLabel(scopeKind: string, scopeRef?: string): string {
  if (scopeKind === "system") return "系统";
  if (scopeKind === "group") return `group ${scopeRef ?? ""}`;
  return "本项目";
}

function refLabel(ref: SkillRefView): string {
  return ref.pinnedSha ? `${ref.skill} @ ${shortVersion(ref.pinnedSha)}` : ref.skill;
}

function slotValueLabel(value: SlotValueView): string {
  return isSlotText(value) ? "自定义文本" : refLabel(value);
}

/** A stored text cut to what a collapsed row shows. */
function textPreview(text: string): string {
  return text.length > TEXT_PREVIEW_LENGTH ? `${text.slice(0, TEXT_PREVIEW_LENGTH)}…` : text;
}

/**
 * A candidate's label carries the package's owner in front of
 * `<package>:<skill>`: the owning group (`sample-infra/gitlab-helper:gl-review-mr`),
 * the registrant of a personal package (`@bob/bob-tools:go-review`), or
 * nothing for a global package.
 */
function candidateLabel(item: SkillPackage, skill: string): string {
  const qualified = `${item.name}:${skill}`;
  if (item.scope === "group" && item.ownerGroupPath) return `${item.ownerGroupPath}/${qualified}`;
  if (item.scope === "personal") return `@${item.owner}/${qualified}`;
  return qualified;
}

/** This scope's own extra skills: an added ref (a bare name when newly chosen) or a `{ remove }` tombstone. */
type ExtraDraftEntry = string | SkillRefView | { remove: string };

function extraName(entry: ExtraDraftEntry): string {
  return typeof entry === "string" ? entry : "remove" in entry ? entry.remove : entry.skill;
}

function isRemoval(entry: ExtraDraftEntry): entry is { remove: string } {
  return typeof entry !== "string" && "remove" in entry;
}

function draftFromView(
  view: SkillBindingView,
  roles: readonly SkillRoleView[],
): { draft: SlotDraft; texts: Record<string, string>; supplements: Record<string, string> } {
  const draft: SlotDraft = {};
  const texts: Record<string, string> = {};
  const supplements: Record<string, string> = {};
  for (const slot of roles) {
    const own = view.own?.roles[slot.id];
    if (isSlotText(own)) {
      draft[slot.id] = TEXT;
      texts[slot.id] = own.text;
      continue;
    }
    draft[slot.id] = own === undefined ? INHERIT : own === null ? UNBIND : own.skill;
    if (own?.text) supplements[slot.id] = own.text;
  }
  return { draft, texts, supplements };
}

function packageOf(packages: readonly SkillPackage[] | null, skill: string): SkillPackage | undefined {
  const name = skill.slice(0, skill.indexOf(":"));
  return packages?.find((item) => item.name === name);
}

/** A skill's description from its package's manifest. */
function skillDescription(packages: readonly SkillPackage[] | null, skill: string): string | undefined {
  const item = packageOf(packages, skill);
  const entry = item?.skills.find((candidate) => `${item.name}:${candidate.name}` === skill);
  return entry?.description || undefined;
}

/**
 * The package is mounted whole and indexed whole (plan §5.4), so binding one
 * skill lists its siblings too.
 */
function siblingNote(packages: readonly SkillPackage[] | null, skill: string): string | undefined {
  const item = packageOf(packages, skill);
  const siblings = item?.skills.map((entry) => `${item.name}:${entry.name}`).filter((name) => name !== skill) ?? [];
  return siblings.length > 0 ? `同包技能也会出现在索引中：${siblings.join("、")}` : undefined;
}

/** A skill draft value, as opposed to inherit / unbind / text. */
function isSkillDraft(value: string): boolean {
  return value !== INHERIT && value !== UNBIND && value !== TEXT;
}

/** Why a slot's text cannot be saved, or undefined when it can. */
function textProblem(text: string | undefined): string | undefined {
  const value = text ?? "";
  if (value.trim() === "") return "自定义文本不能为空";
  if (value.length > SLOT_TEXT_MAX_LENGTH) return `自定义文本超出 ${value.length - SLOT_TEXT_MAX_LENGTH} 字`;
  return undefined;
}

/** Why a skill's supplementary text cannot be saved; blank is fine (no supplement). */
function supplementProblem(text: string | undefined): string | undefined {
  const value = text ?? "";
  if (value.length > SLOT_TEXT_MAX_LENGTH) return `补充说明超出 ${value.length - SLOT_TEXT_MAX_LENGTH} 字`;
  return undefined;
}

/** The form's editable state, as the binding builder reads it. */
interface BindingForm {
  draft: SlotDraft;
  textDraft: Record<string, string>;
  supplementDraft: Record<string, string>;
  rebind: Record<string, boolean>;
  extraDraft: ExtraDraftEntry[];
}

/**
 * The binding a form describes: what a save sends, and what a preview shows
 * in place of the saved binding.
 */
function formBindingInput(
  view: SkillBindingView,
  slotRoles: readonly SkillRoleView[],
  { draft, textDraft, supplementDraft, rebind, extraDraft }: BindingForm,
  override?: { role: string; pinnedSha: string },
  options: { dropStaleExtras?: boolean } = {},
): SkillBindingInput {
  const roles: Record<string, string | SlotValueView | null> = {};
  for (const { id: role } of slotRoles) {
    const value = draft[role] ?? INHERIT;
    if (value === INHERIT) continue;
    if (value === UNBIND) {
      roles[role] = null;
      continue;
    }
    if (value === TEXT) {
      roles[role] = { text: textDraft[role] ?? "" };
      continue;
    }
    // Keep an existing pin (and its incarnation) unless this save is the
    // upgrade of that slot; a newly chosen skill binds the current package.
    // An untouched slot sends its stored ref back verbatim (the server keeps
    // it, dependency locks included). An upgrade, a stale ref or a new
    // choice sends just the name, so the server binds the current package.
    // Every form carries the slot's supplementary text, upgrades included.
    const ownRef = view.own?.roles[role];
    const slotView = view.slots.find((entry) => entry.role === role);
    const supplement = (supplementDraft[role] ?? "").trim();
    const withText = supplement ? { text: supplement } : {};
    if (override?.role === role) {
      roles[role] = { skill: value, pinnedSha: override.pinnedSha, ...withText };
    } else if (ownRef && !isSlotText(ownRef) && ownRef.skill === value && !(slotView?.stale && rebind[role])) {
      const { text: _stored, ...reference } = ownRef;
      roles[role] = { ...reference, ...withText };
    } else {
      roles[role] = supplement ? { skill: value, ...withText } : value;
    }
  }
  // A dropped stale extra becomes a `{ remove }` tombstone, not just an
  // absence: otherwise an upper layer's same-named extra would be inherited again.
  const stale = new Set(options.dropStaleExtras ? view.staleExtraSkills ?? [] : []);
  const extraSkills = extraDraft.map((entry) =>
    !isRemoval(entry) && stale.has(extraName(entry)) ? { remove: extraName(entry) } : entry);
  return { roles, extraSkills };
}

/**
 * Role-slot skill bindings for one scope (prompt-skill-separation stage 4b).
 *
 * Candidates are every skill visible to the caller (global + the scope's
 * group chain + own + imported); skills declare nothing for ci-agent, so any of them may fill
 * any slot. Binding someone else's personal
 * package pins its current version on the server; the effective column then
 * offers an upgrade when that package has synced something newer.
 *
 * A slot may hold a text methodology instead of a skill (D17): it replaces the
 * generic methodology the same way, inherits the same way, and has no version
 * to pin, upgrade, or go stale. A skill may also carry supplementary text
 * (D19): it travels with the skill, so an upgrade or an untouched save keeps
 * it, and a nearer layer replaces both together.
 *
 * The slots, their descriptions and generic methodologies come from the
 * server (`GET /api/skills/v1/roles`); the console keeps no copy.
 */
/**
 * This scope's own on-demand skills with `skill` added, as a skill package
 * page's 去绑定… asks for: once, and in place of a removal of the same skill
 * (which would otherwise keep hiding it). Saving sends it like any addition.
 */
export function prefillExtraDraft(entries: readonly ExtraDraftEntry[], skill: string): ExtraDraftEntry[] {
  if (entries.some((entry) => !isRemoval(entry) && extraName(entry) === skill)) return [...entries];
  return [...entries.filter((entry) => !(isRemoval(entry) && entry.remove === skill)), skill];
}

/**
 * The slot to focus and the skill to pre-fill, from a settings URL a skill
 * package page built (`?slot=review&skill=pkg:skill#skill-binding`).
 */
export function skillBindingFocus(params: URLSearchParams): { focusSlot?: string; prefillSkill?: string } {
  const slot = params.get("slot")?.trim();
  const skill = params.get("skill")?.trim();
  return {
    ...(slot ? { focusSlot: slot } : {}),
    ...(skill && skill.includes(":") ? { prefillSkill: skill } : {}),
  };
}

export function SkillBindingSection({
  scope,
  scopeLabel,
  onUnauthorized,
  focusSlot,
  openBinding,
  prefillSkill,
}: {
  scope: SkillBindingScope;
  scopeLabel: string;
  onUnauthorized?: (error: unknown) => void;
  /** A slot id (or `extra` for on-demand skills) to scroll to and highlight, from a skill package's "where bound" link. */
  focusSlot?: string;
  openBinding?: boolean;
  /** `<package>:<skill>` to put in `focusSlot` as an unsaved draft; nothing is saved until the user saves. */
  prefillSkill?: string;
}) {
  const [view, setView] = useState<SkillBindingView | null>(null);
  const [slotRoles, setSlotRoles] = useState<SkillRoleView[]>([]);
  const [packages, setPackages] = useState<SkillPackage[] | null>(null);
  const [draft, setDraft] = useState<SlotDraft>({});
  /** Text drafts by slot; kept when the select moves away so switching back restores them. */
  const [textDraft, setTextDraft] = useState<Record<string, string>>({});
  /** Supplementary text drafts by slot, sent with the slot's skill. */
  const [supplementDraft, setSupplementDraft] = useState<Record<string, string>>({});
  /** Stale slots the user chose to rebind to the package as registered now. */
  const [rebind, setRebind] = useState<Record<string, boolean>>({});
  const [extraDraft, setExtraDraft] = useState<ExtraDraftEntry[]>([]);
  const [extraChoice, setExtraChoice] = useState("");
  /** The on-demand skill a package page pre-filled; marked until saved or removed. */
  const [prefilledExtra, setPrefilledExtra] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "error" | "ready" | "saving">("loading");
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  /** Contract-conflict hints the last save returned; they never block it. */
  const [lint, setLint] = useState<SlotTextLintView[]>([]);
  /** The slot whose prompt preview is open. */
  const [previewing, setPreviewing] = useState<{ role: string; trigger?: string; scrollTo?: string } | null>(null);

  const handleError = useCallback((caught: unknown) => {
    if (caught instanceof ApiError && caught.status === 401) {
      onUnauthorized?.(caught);
      return;
    }
    setMessage({ tone: "err", text: caught instanceof Error ? caught.message : String(caught) });
  }, [onUnauthorized]);

  // `scope` is a fresh object on every parent render; key reloads on its identity.
  const scopeKey = scope.kind === "system" ? "system" : `${scope.kind}:${scope.ref}`;
  // A superseded read must not restore the stored value over a prefilled draft.
  const reads = useRef(0);
  const load = useCallback(async () => {
    const request = ++reads.current;
    setState("loading");
    setMessage(null);
    try {
      const [nextView, nextPackages, nextRoles] = await Promise.all([
        fetchSkillBinding(scope),
        fetchSkillPackages(scope),
        fetchSkillRoles(),
      ]);
      if (request !== reads.current) return;
      setView(nextView);
      setPackages(nextPackages);
      setSlotRoles(nextRoles);
      const restored = draftFromView(nextView, nextRoles);
      setDraft(restored.draft);
      setTextDraft(restored.texts);
      setSupplementDraft(restored.supplements);
      setExtraDraft(nextView.own?.extraSkills ?? []);
      setState("ready");
    } catch (caught) {
      if (request !== reads.current) return;
      setState("error");
      handleError(caught);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on scopeKey, see above
  }, [scopeKey, handleError]);

  useEffect(() => {
    void load();
    return () => { reads.current++; };
  }, [load]);

  // Arriving from a skill package: scroll to the slot, and put the skill in
  // it as an unsaved draft once, when the binding has loaded and is writable.
  const focusedRef = useRef<string | null>(null);
  useEffect(() => {
    if (state !== "ready" || !view || !focusSlot) return;
    const key = `${scopeKey}|${focusSlot}|${prefillSkill ?? ""}`;
    if (focusedRef.current === key) return;
    focusedRef.current = key;
    document.querySelector(`[data-skill-slot="${focusSlot}"]`)?.scrollIntoView({ block: "center" });
    if (!prefillSkill || view.canWrite === false) return;
    if (focusSlot === "extra") {
      // Straight into the draft: a pre-selected dropdown would need an extra
      // 添加 click, and saving without it silently bound nothing.
      setExtraDraft((current) => prefillExtraDraft(current, prefillSkill));
      setPrefilledExtra(prefillSkill);
      setMessage({ tone: "ok", text: `已把 ${prefillSkill} 加入按需技能（未保存），确认无误后点「保存绑定」` });
      return;
    }
    if (!slotRoles.some((slot) => slot.id === focusSlot) || draft[focusSlot] === prefillSkill) return;
    setDraft((current) => ({ ...current, [focusSlot]: prefillSkill }));
    setMessage({ tone: "ok", text: `已预填 ${prefillSkill}，确认无误后点「保存绑定」` });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per arrival, keyed above
  }, [state, view, focusSlot, prefillSkill, scopeKey, slotRoles]);

  // Any visible skill may fill any slot: skills declare nothing for ci-agent,
  // and choosing the right one for a slot is the maintainer's call.
  const candidates = useMemo(() => {
    const all: Array<{ value: string; label: string }> = [];
    for (const item of packages ?? []) {
      if (item.status !== "active") continue;
      for (const skill of item.skills) all.push({ value: `${item.name}:${skill.name}`, label: candidateLabel(item, skill.name) });
    }
    return all;
  }, [packages]);

  const form: BindingForm = { draft, textDraft, supplementDraft, rebind, extraDraft };
  /**
   * What the preview shows in place of the saved binding: the form, when it
   * differs from what is saved and the viewer could save it.
   */
  const previewDraft = (): SkillBindingInput | undefined => {
    if (!view || view.canWrite === false) return undefined;
    const current = formBindingInput(view, slotRoles, form);
    const restored = draftFromView(view, slotRoles);
    const saved = formBindingInput(view, slotRoles, {
      draft: restored.draft,
      textDraft: restored.texts,
      supplementDraft: restored.supplements,
      rebind: {},
      extraDraft: view.own?.extraSkills ?? [],
    });
    return JSON.stringify(current) === JSON.stringify(saved) ? undefined : current;
  };

  const save = async (override?: { role: string; pinnedSha: string }, options: { dropStaleExtras?: boolean } = {}) => {
    if (!view) return;
    setState("saving");
    setMessage(null);
    const input = formBindingInput(view, slotRoles, form, override, options);
    try {
      const next = await saveSkillBinding(scope, input);
      setLint(next.lint ?? []);
      // PUT returns the view without the permission bit; keep the one GET gave.
      setView({ ...next, canWrite: view.canWrite });
      const restored = draftFromView(next, slotRoles);
      setDraft(restored.draft);
      setTextDraft(restored.texts);
      setSupplementDraft(restored.supplements);
      setExtraDraft(next.own?.extraSkills ?? []);
      setExtraChoice("");
      setPrefilledExtra(null);
      setRebind({});
      setState("ready");
      setMessage({ tone: "ok", text: override ? "已升级到新版本" : "已保存技能绑定" });
    } catch (caught) {
      setState("ready");
      handleError(caught);
    }
  };

  const readOnly = view?.canWrite === false;
  const disabled = state !== "ready" || readOnly;
  const textInvalid = slotRoles.some((slot) => draft[slot.id] === TEXT
    ? textProblem(textDraft[slot.id]) !== undefined
    : isSkillDraft(draft[slot.id] ?? INHERIT) && supplementProblem(supplementDraft[slot.id]) !== undefined);

  const editor = (
    <section className="settings-section skill-binding-section" data-testid="skill-binding" id="skill-binding">
      <div className="settings-label">
        <h3>槽位技能</h3>
        <p>{scopeLabelText(scope, scopeLabel)} 槽位也可以直接填一段方法论文本代替技能。既没有技能也没有文本的槽位使用内置的通用方法。</p>
      </div>
      <div className="settings-card run-pref-card">
        {message ? <p className={message.tone === "err" ? "run-pref-note err" : "run-pref-note"}>{message.text}</p> : null}
        {state === "loading" ? <p className="run-pref-note">正在读取技能绑定…</p> : null}
        {packages && candidates.length === 0 ? (
          <p className="run-pref-note" data-testid="skill-binding-empty">
            还没有可选的技能。先到「技能包」页<Link to="/skills/new">登记一个包</Link>，或在<Link to="/skills?tab=discover">发现</Link>里引入别人的包，再回到这里绑定。
          </p>
        ) : null}
        {readOnly ? (
          <p className="run-pref-note" data-testid="skill-binding-readonly">
            {scope.kind === "system" ? "只有技能管理员可以修改系统层技能绑定，这里仅供查看。" : "修改需要该范围的 Developer 及以上权限，这里仅供查看。"}
          </p>
        ) : null}
        {slotRoles.map((slot) => {
          const slotView = view?.slots.find((entry) => entry.role === slot.id);
          const options = candidates;
          const current = draft[slot.id] ?? INHERIT;
          const text = textDraft[slot.id] ?? "";
          const supplement = supplementDraft[slot.id] ?? "";
          const ownValue = view?.own?.roles[slot.id];
          const effective = slotView?.effective;
          return (
            <div className={focusSlot === slot.id ? "pref-row run-pref-row skill-slot-focus" : "pref-row run-pref-row"} data-skill-slot={slot.id} key={slot.id}>
              <div className="pref-label">
                <strong>{slot.label}</strong>
                <span>{slot.description}</span>
              </div>
              <div className="run-pref-field">
                <div className="run-pref-control-line">
                  <select
                    aria-label={`${slot.label}槽位技能`}
                    className="agent-select"
                    data-testid={`skill-binding-${slot.id}`}
                    disabled={disabled}
                    onChange={(event) => setDraft({ ...draft, [slot.id]: event.currentTarget.value })}
                    value={current}
                  >
                    <option value={INHERIT}>{scope.kind === "system" ? "不绑定（通用方法）" : "沿用上层"}</option>
                    {scope.kind !== "system" ? <option value={UNBIND}>本层不绑定（通用方法）</option> : null}
                    {current !== INHERIT && current !== UNBIND && current !== TEXT && !options.some((option) => option.value === current)
                      ? <option value={current}>{current}（不在可见列表中）</option>
                      : null}
                    {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    <option value={TEXT}>自定义文本…</option>
                  </select>
                  {isSkillDraft(current) ? (
                    <Link className="skill-package-link" data-testid={`skill-binding-${slot.id}-package`} to={skillPackagePath(current.slice(0, current.indexOf(":")))}>
                      查看包
                    </Link>
                  ) : null}
                </div>
                {current === TEXT ? (
                  <>
                    <textarea
                      aria-label={`${slot.label}槽位自定义文本`}
                      className="agent-auth-input"
                      data-testid={`skill-binding-${slot.id}-text`}
                      disabled={disabled}
                      onChange={(event) => setTextDraft({ ...textDraft, [slot.id]: event.currentTarget.value })}
                      placeholder="写给 CI Agent 的方法论：怎么做这类任务、重点看什么。输出格式、提交与推送规则由 CI Agent 规定，冲突时以它为准。"
                      rows={6}
                      value={text}
                    />
                    <span
                      className={textProblem(text) ? "run-pref-state err" : "run-pref-state"}
                      data-testid={`skill-binding-${slot.id}-text-remaining`}
                    >
                      {text.length > SLOT_TEXT_MAX_LENGTH
                        ? textProblem(text)
                        : `还可输入 ${SLOT_TEXT_MAX_LENGTH - text.length} 字`}
                    </span>
                    <span className="run-pref-state" data-testid={`skill-binding-${slot.id}-text-boundary`}>
                      这段文本只替换通用方法。它之前是权限与环境，之后是输出格式与结果契约，冲突时以契约为准。
                    </span>
                  </>
                ) : null}
                {isSkillDraft(current) ? (
                  <span className="run-pref-state" data-testid={`skill-binding-${slot.id}-siblings`}>
                    {siblingNote(packages, current)}
                  </span>
                ) : null}
                {isSkillDraft(current) ? (
                  <details
                    className="run-pref-state"
                    data-testid={`skill-binding-${slot.id}-supplement`}
                    open={Boolean(ownValue && !isSlotText(ownValue) && ownValue.text)}
                  >
                    <summary>补充说明（可选）</summary>
                    <textarea
                      aria-label={`${slot.label}槽位技能的补充说明`}
                      className="agent-auth-input"
                      data-testid={`skill-binding-${slot.id}-supplement-text`}
                      disabled={disabled}
                      onChange={(event) => setSupplementDraft({ ...supplementDraft, [slot.id]: event.currentTarget.value })}
                      placeholder="在技能之外补充的要求，例如本项目的约定、重点关注的模块。与技能冲突时以这里为准；输出格式、提交与推送规则仍由 CI Agent 规定。"
                      rows={4}
                      value={supplement}
                    />
                    <span
                      className={supplementProblem(supplement) ? "run-pref-state err" : "run-pref-state"}
                      data-testid={`skill-binding-${slot.id}-supplement-remaining`}
                    >
                      {supplementProblem(supplement) ?? `还可输入 ${SLOT_TEXT_MAX_LENGTH - supplement.length} 字`}
                    </span>
                  </details>
                ) : null}
                {effective && isSlotText(effective) ? (
                  <details className="run-pref-state" data-testid={`skill-binding-${slot.id}-effective`}>
                    <summary>{`生效：自定义文本（${layerLabel(effective.scopeKind, effective.scopeRef)}）`}</summary>
                    <pre className="skill-slot-text-preview">{textPreview(effective.text)}</pre>
                  </details>
                ) : effective?.text ? (
                  <details className="run-pref-state" data-testid={`skill-binding-${slot.id}-effective`}>
                    <summary>{`生效：${slotValueLabel(effective)}（${layerLabel(effective.scopeKind, effective.scopeRef)}）+ 补充说明`}</summary>
                    <pre className="skill-slot-text-preview">{textPreview(effective.text)}</pre>
                  </details>
                ) : (
                  <span className="run-pref-state" data-testid={`skill-binding-${slot.id}-effective`}>
                    {effective
                      ? `生效：${slotValueLabel(effective)}（${layerLabel(effective.scopeKind, effective.scopeRef)}）`
                      : "生效：通用方法"}
                  </span>
                )}
                {lint.some((item) => item.role === slot.id) ? (
                  <ul className="prompt-warning-list" data-testid={`skill-binding-${slot.id}-lint`}>
                    {lint.filter((item) => item.role === slot.id).map((item) => (
                      <li key={`${item.field}-${item.rule}`}>
                        {`${item.field === "supplement" ? "补充说明" : "自定义文本"}里的「${item.match}」：${item.message}（已保存，仅提示）`}
                      </li>
                    ))}
                  </ul>
                ) : null}
                <div className="run-pref-control-line">
                  <button
                    className="btn"
                    data-testid={`skill-binding-${slot.id}-preview-prompt`}
                    disabled={state === "loading"}
                    onClick={() => setPreviewing({ role: slot.id })}
                    type="button"
                  >
                    预览 prompt
                  </button>
                  <span className="run-pref-state">用占位符样例任务生成完整提示词；未保存的修改也会体现在预览里。</span>
                </div>
                <SlotPromptRules
                  onPreview={(trigger) => setPreviewing({ role: slot.id, trigger })}
                  replaced={Boolean(effective)}
                  slot={slot}
                />
                {slotView?.stale ? (
                  <span className="run-pref-state err" data-testid={`skill-binding-${slot.id}-stale`}>
                    该技能包已被删除或重新登记，原绑定不再生效。
                    <label>
                      <input
                        checked={Boolean(rebind[slot.id])}
                        disabled={disabled}
                        onChange={(event) => setRebind({ ...rebind, [slot.id]: event.currentTarget.checked })}
                        type="checkbox"
                      />
                      保存时绑定到当前登记的同名包
                    </label>
                  </span>
                ) : null}
                {slotView?.upgradeAvailable && slotView.own && !isSlotText(slotView.own) ? (
                  <button
                    className="btn"
                    data-testid={`skill-binding-${slot.id}-upgrade`}
                    disabled={disabled}
                    onClick={() => void save({ role: slot.id, pinnedSha: slotView.upgradeAvailable!.to })}
                    type="button"
                  >
                    有新版本 {shortVersion(slotView.upgradeAvailable.to)}，升级
                  </button>
                ) : slotView?.upgradeAvailable ? (
                  <span className="run-pref-state">
                    上层锁定的版本有更新（{shortVersion(slotView.upgradeAvailable.to)}），需在该层升级
                  </span>
                ) : null}
              </div>
            </div>
          );
        })}
        {view ? (
          <div className={focusSlot === "extra" ? "pref-row run-pref-row skill-slot-focus" : "pref-row run-pref-row"} data-skill-slot="extra" data-testid="skill-binding-extras">
            <div className="pref-label">
              <strong>按需技能</strong>
              <span data-testid="skill-binding-extras-help">
                不替换任何槽位的方法。添加后，该技能所在技能包里的全部技能会以「名称 + 说明 + 文件路径」的索引出现在每个任务（含 rebase 与会话）提示词的开头，agent 判断需要时自己读取全文——例如设计稿走查。加载任一技能包还会让提示词带上浏览器工具说明。各层取并集，本层可以移除上层添加的。
              </span>
            </div>
            <div className="run-pref-field">
              {view.extraSkills.length > 0 ? (
                <span className="run-pref-state" data-testid="skill-binding-extra">
                  生效：{view.extraSkills.map(refLabel).join("、")}
                </span>
              ) : (
                <span className="run-pref-state">生效：无</span>
              )}
              {view.extraSkills.map((ref) => (
                <span className="run-pref-state" data-testid={`skill-binding-extra-detail-${ref.skill}`} key={`detail-${ref.skill}`}>
                  {`${ref.skill}：${skillDescription(packages, ref.skill) ?? "（说明不可用）"}`}
                  {" "}<Link to={skillPackagePath(ref.skill.slice(0, ref.skill.indexOf(":")))}>查看包</Link>
                  {siblingNote(packages, ref.skill) ? <><br />{siblingNote(packages, ref.skill)}</> : null}
                </span>
              ))}
              {extraDraft.map((entry) => {
                const name = extraName(entry);
                return (
                  <span className="run-pref-state" data-testid={`skill-binding-extra-own-${name}`} key={`${isRemoval(entry) ? "-" : "+"}${name}`}>
                    {isRemoval(entry) ? `本层移除上层的 ${name}` : `本层添加 ${typeof entry === "string" ? entry : refLabel(entry)}`}
                    {!isRemoval(entry) && name === prefilledExtra ? (
                      <span className="skill-prefill-note" data-testid="skill-binding-extra-prefilled">来自包详情的预填，保存后生效</span>
                    ) : null}
                    <button
                      className="btn"
                      disabled={disabled}
                      onClick={() => setExtraDraft(extraDraft.filter((item) => item !== entry))}
                      type="button"
                    >
                      {isRemoval(entry) ? "恢复" : "移除"}
                    </button>
                  </span>
                );
              })}
              {view.extraSkills
                .filter((ref) => !extraDraft.some((entry) => extraName(entry) === ref.skill))
                .map((ref) => (
                  <span className="run-pref-state" data-testid={`skill-binding-extra-inherited-${ref.skill}`} key={`inherited-${ref.skill}`}>
                    上层添加 {refLabel(ref)}
                    <button
                      className="btn"
                      disabled={disabled}
                      onClick={() => setExtraDraft([...extraDraft, { remove: ref.skill }])}
                      type="button"
                    >
                      本层移除
                    </button>
                  </span>
                ))}
              {slotRoles[0] ? (
                <button
                  className="btn"
                  data-testid="skill-binding-extra-preview"
                  onClick={() => setPreviewing({ role: slotRoles[0]!.id, scrollTo: "skill-prompt" })}
                  type="button"
                >
                  在预览中查看位置
                </button>
              ) : null}
              <div className="run-pref-control-line">
                <select
                  aria-label="添加按需技能"
                  className="agent-select"
                  data-testid="skill-binding-extra-choice"
                  disabled={disabled}
                  onChange={(event) => setExtraChoice(event.currentTarget.value)}
                  value={extraChoice}
                >
                  <option value="">选择要添加的按需技能</option>
                  {candidates
                    .filter((option) => !extraDraft.some((entry) => extraName(entry) === option.value))
                    .map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
                <button
                  className="btn"
                  data-testid="skill-binding-extra-add"
                  disabled={disabled || extraChoice === ""}
                  onClick={() => {
                    setExtraDraft([...extraDraft, extraChoice]);
                    setExtraChoice("");
                  }}
                  type="button"
                >
                  添加
                </button>
              </div>
            </div>
          </div>
        ) : null}
        {view?.staleExtraSkills?.length ? (
          <p className="run-pref-note err" data-testid="skill-binding-extra-stale">
            以下按需技能的包已被删除或重新登记，不再生效：{view.staleExtraSkills.join("、")}
            <button className="btn" disabled={disabled} onClick={() => void save(undefined, { dropStaleExtras: true })} type="button">
              移除并保存
            </button>
          </p>
        ) : null}
        <div className="run-pref-actions">
          <span className="run-pref-state">候选技能来自你可见的包：全局包、当前范围所在 group（及其上级 group）的包、自己登记的、自己引入的，以及引入到当前范围（及其上级 group）的包。</span>
          {state === "error" ? (
            <button className="btn" onClick={() => void load()} type="button">重试</button>
          ) : null}
          <button
            className="btn btn-primary"
            data-testid="skill-binding-save"
            disabled={disabled || textInvalid}
            title={textInvalid ? "有槽位的自定义文本为空，或自定义文本 / 补充说明超出字数上限" : undefined}
            onClick={() => void save()}
            type="button"
          >
            {state === "saving" ? "保存中" : "保存绑定"}
          </button>
        </div>
      </div>
      {previewing && slotRoles.some((slot) => slot.id === previewing.role) ? (
        <SlotPromptPreview
          draft={previewDraft()}
          initialTrigger={previewing.trigger}
          onClose={() => setPreviewing(null)}
          scope={scope}
          scrollTo={previewing.scrollTo}
          slot={slotRoles.find((slot) => slot.id === previewing.role)!}
        />
      ) : null}
    </section>
  );
  if (scope.kind !== "group" || !view) return editor;
  const review = view.slots.find(slot => slot.role === "review")?.effective;
  return <GroupEditor expanded={Boolean(focusSlot || openBinding)} rows={[{
    label: "评审方法（评审槽位）", value: review ? slotValueLabel(review) : "通用方法",
    source: !review ? "查看全部槽位技能" : review.scopeKind === "group"
      ? (review.scopeRef === scope.ref ? "来源为本群组" : "来源为群组 " + (review.scopeRef ?? ""))
      : "来源为" + layerLabel(review.scopeKind, review.scopeRef),
  }]}>{editor}</GroupEditor>;
}
