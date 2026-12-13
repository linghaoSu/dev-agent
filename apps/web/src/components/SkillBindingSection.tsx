import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
import { focusSettingsSection } from "./ScopeSections.tsx";
import { SlotPromptPreview } from "./SlotPromptPreview.tsx";
import { SlotPromptRules } from "./SlotPromptRules.tsx";

/**
 * A slot's draft: "" inherits, "-" unbinds at this layer, "@text" uses the
 * slot's text methodology (kept in a separate draft), else `<package>:<skill>`.
 */
type SlotDraft = Record<string, string>;

const INHERIT = "";
const UNBIND = "-";
/** Not a valid `<package>:<skill>`, so it cannot collide with a candidate. */
const TEXT = "@text";
const PICK = "@choose";
/** How much of an effective text the collapsed row shows. */
const TEXT_PREVIEW_LENGTH = 200;

function scopeLabelText(scope: SkillBindingScope, label: string): string {
  if (scope.kind === "system") return "系统层对所有项目生效，项目和 group 可以覆盖。";
  return scope.kind === "project"
    ? `项目 ${label} 未单独设置时，沿用群组或系统配置。`
    : `群组 ${label} 的配置也适用于下级项目。未单独设置时，沿用上级群组或系统配置。`;
}

function layerLabel(scopeKind: string, scopeRef?: string): string {
  if (scopeKind === "system") return "系统";
  if (scopeKind === "group") return `群组 ${scopeRef ?? ""}`;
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

function packageLabel(item: SkillPackage): string {
  if (item.scope === "group" && item.ownerGroupPath) return `${item.ownerGroupPath}/${item.name}`;
  if (item.scope === "personal") return `@${item.owner}/${item.name}`;
  return item.name;
}

function SkillPicker({ id, label, packages, partial, value, disabled, inactive, onPick }: {
  id: string; label: string; packages: readonly SkillPackage[]; partial: string; value: string;
  disabled: boolean; inactive?: boolean; onPick: (name: string, skill: string) => void;
}) {
  // A complete binding (including a link prefill) always wins over a partial
  // package selection. The second field still holds the API's qualified name.
  const selected = value ? value.slice(0, value.indexOf(":")) : partial;
  const item = packages.find(pkg => pkg.name === selected);
  const entry = item?.skills.find(skill => `${selected}:${skill.name}` === value);
  const description = !inactive && (entry?.description || item?.description);
  const prefix = `skill-binding-${id}`;
  return <div className="slot-skill-picker">
    <label>技能包
      <select aria-label={`${label}技能包`} className="agent-select" data-testid={`${prefix}-package-choice`}
        disabled={disabled || !packages.length} value={selected} onChange={event => onPick(event.currentTarget.value, "")}>
        <option value="">{packages.length ? "选择可见的技能包" : "暂无可选的技能包"}</option>
        {selected && !item && <option disabled value={selected}>{selected}（不可用）</option>}
        {packages.map(pkg => <option value={pkg.name} key={pkg.name}>
          {inactive && item === pkg ? `${selected}（原登记已失效）` : packageLabel(pkg)}
        </option>)}
      </select>
    </label>
    <label>技能
      <select aria-label={`${label}技能`} className="agent-select" data-testid={id === "extra" ? "skill-binding-extra-choice" : prefix}
        disabled={disabled || !item} value={value || PICK}
        onChange={event => onPick(selected, event.currentTarget.value === PICK ? "" : event.currentTarget.value)}>
        <option value={PICK}>{item ? "选择技能" : "请先选包"}</option>
        {value && !entry && <option disabled value={value}>{value}（不在可见列表中）</option>}
        {item?.skills.map(skill => <option key={skill.name} value={`${selected}:${skill.name}`}>{skill.name}</option>)}
      </select>
    </label>
    {item && !inactive && <Link className="skill-package-link" data-testid={`${prefix}-package`} to={skillPackagePath(item.name)}
      target="_blank" rel="noopener noreferrer" title="在新标签页查看包，保留当前草稿">查看包</Link>}
    {description && <small>{description}</small>}
  </div>;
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
  return value !== INHERIT && value !== UNBIND && value !== TEXT && value !== PICK;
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

function SlotHeader({ id, label, value, source, expanded, toggle }: {
  id: string; label: string; value: ReactNode; source: string; expanded: boolean; toggle: () => void;
}) {
  return <button className="slot-summary" id={`slot-heading-${id}`} type="button" aria-expanded={expanded}
    aria-controls={`slot-body-${id}`} onClick={toggle}>
    <span>{label}</span>
    <strong>{value}</strong>
    <small>{source}</small>
    <ChevronDown size={15} aria-hidden="true" />
  </button>;
}

type BindingProps = {
  scope: SkillBindingScope;
  scopeLabel: string;
  onUnauthorized?: (error: unknown) => void;
  /** A slot id (or `extra` for on-demand skills) to scroll to and highlight, from a skill package's "where bound" link. */
  focusSlot?: string;
  openBinding?: boolean;
  /** `<package>:<skill>` to put in `focusSlot` as an unsaved draft; nothing is saved until the user saves. */
  prefillSkill?: string;
};

export function SkillBindingSection(props: BindingProps) {
  const { scope } = props;
  // Treat drafts and late PUTs from the previous scope as part of the old editor.
  return <BindingEditor key={scope.kind === "system" ? "system" : `${scope.kind}:${scope.ref}`} {...props} />;
}

function BindingEditor({ scope, scopeLabel, onUnauthorized, focusSlot, openBinding, prefillSkill }: BindingProps) {
  const [expanded, setExpanded] = useState("");
  const [upgrade, setUpgrade] = useState("");
  const toggle = (id: string) => { setUpgrade(""); setExpanded(expanded === id ? "" : id); };
  const [view, setView] = useState<SkillBindingView | null>(null);
  const [slotRoles, setSlotRoles] = useState<SkillRoleView[]>([]);
  const [packages, setPackages] = useState<SkillPackage[] | null>(null);
  const [draft, setDraft] = useState<SlotDraft>({});
  // Leaving skill mode must preserve even an unfinished choice. Same scope
  // only: restore() starts a new draft on load, discard and successful PUT.
  const lastSkills = useRef(new Map<string, string>());
  const [partialPackages, setPartialPackages] = useState<SlotDraft>({});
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

  const restore = useCallback((saved: SkillBindingView, roles: readonly SkillRoleView[]) => {
    const restored = draftFromView(saved, roles);
    lastSkills.current.clear();
    setPartialPackages({});
    setDraft(restored.draft);
    setTextDraft(restored.texts);
    setSupplementDraft(restored.supplements);
    setExtraDraft(saved.own?.extraSkills ?? []);
    setExtraChoice("");
    setPrefilledExtra(null);
    setRebind({});
    setUpgrade("");
    setMessage(null);
  }, []);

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
      restore(nextView, nextRoles);
      setState("ready");
    } catch (caught) {
      if (request !== reads.current) return;
      setState("error");
      handleError(caught);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on scopeKey, see above
  }, [scopeKey, handleError, restore]);

  useEffect(() => {
    void load();
    return () => { reads.current++; };
  }, [load]);

  // Any visible skill may fill any slot: skills declare nothing for ci-agent,
  // and choosing the right one for a slot is the maintainer's call.
  const candidates = useMemo(() => (packages ?? []).filter(item => item.status === "active" && item.skills.length), [packages]);
  const extraCandidates = useMemo(() => {
    const used = new Set(extraDraft.map(extraName));
    return candidates.map(pkg => ({
      ...pkg, skills: pkg.skills.filter(skill => !used.has(`${pkg.name}:${skill.name}`)),
    })).filter(pkg => pkg.skills.length);
  }, [candidates, extraDraft]);
  const pick = (id: string, name: string, skill: string) => {
    setUpgrade("");
    setMessage(null);
    setPartialPackages(current => ({ ...current, [id]: name }));
    if (id === "extra") return setExtraChoice(skill);
    setRebind(current => ({ ...current, [id]: false }));
    setDraft(current => ({ ...current, [id]: skill || PICK }));
  };

  const changeExtras = (next: ExtraDraftEntry[]) => {
    setExtraDraft(next);
    pick("extra", "", "");
    if (!next.some(entry => extraName(entry) === prefilledExtra && !isRemoval(entry))) setPrefilledExtra(null);
  };

  // Arriving from a skill package: scroll to the slot, and put the skill in
  // it as an unsaved draft once, when the binding has loaded and is writable.
  const focusedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusSlot && !openBinding) { focusedRef.current = null; return; }
    if (state !== "ready" || !view) return;
    const key = JSON.stringify([scopeKey, focusSlot, prefillSkill]);
    if (focusedRef.current === key) return;
    focusedRef.current = key;
    if (!focusSlot || (focusSlot !== "extra" && !slotRoles.some(slot => slot.id === focusSlot))) {
      focusSettingsSection("skill-binding");
      if (focusSlot) setMessage({ tone: "err", text: "找不到指定的任务槽位，请重新选择。" });
      return;
    }
    setExpanded(focusSlot);
    focusSettingsSection(`slot-heading-${focusSlot}`, "center");
    if (!prefillSkill || view.canWrite !== true) return;
    const pkg = packageOf(candidates, prefillSkill);
    if (!pkg?.skills.some(skill => `${pkg.name}:${skill.name}` === prefillSkill)) {
      setMessage({ tone: "err", text: "当前范围没有可用的对应技能，请重新选择。" });
      return;
    }
    if (focusSlot === "extra") {
      // Straight into the draft: a pre-selected dropdown would need an extra
      // 添加 click, and saving without it silently bound nothing.
      setExtraDraft((current) => prefillExtraDraft(current, prefillSkill));
      setExtraChoice("");
      setPartialPackages(current => ({ ...current, extra: "" }));
      setPrefilledExtra(prefillSkill);
      setMessage({ tone: "ok", text: `已把 ${prefillSkill} 加入按需技能（未保存），确认无误后点「保存绑定」` });
      return;
    }
    if (draft[focusSlot] === prefillSkill) return;
    setDraft((current) => ({ ...current, [focusSlot]: prefillSkill }));
    setMessage({ tone: "ok", text: `已预填 ${prefillSkill}，确认无误后点「保存绑定」` });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per arrival, keyed above
  }, [state, view, focusSlot, openBinding, prefillSkill, scopeKey, slotRoles, candidates]);

  const readOnly = Boolean(view && view.canWrite !== true);
  const disabled = state !== "ready" || readOnly;
  const incomplete = slotRoles.find(slot => draft[slot.id] === PICK);
  const textInvalid = slotRoles.find((slot) => draft[slot.id] === TEXT
    ? textProblem(textDraft[slot.id]) !== undefined
    : isSkillDraft(draft[slot.id] ?? INHERIT) && supplementProblem(supplementDraft[slot.id]) !== undefined);

  const invalid = Boolean(incomplete || textInvalid);
  const form: BindingForm = { draft, textDraft, supplementDraft, rebind, extraDraft };
  /**
   * What the preview shows in place of the saved binding: the form, when it
   * differs from what is saved and the viewer could save it.
   */
  const previewDraft = (): SkillBindingInput | undefined => {
    if (!view || view.canWrite !== true || incomplete) return undefined;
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
    if (!view || disabled || invalid) return;
    setUpgrade("");
    setState("saving");
    setMessage(null);
    const input = formBindingInput(view, slotRoles, form, override, options);
    try {
      const next = await saveSkillBinding(scope, input);
      setLint(next.lint ?? []);
      // PUT returns the view without the permission bit; keep the one GET gave.
      setView({ ...next, canWrite: view.canWrite });
      restore(next, slotRoles);
      setState("ready");
      setMessage({ tone: "ok", text: override ? "已升级到新版本" : "已保存技能绑定" });
    } catch (caught) {
      setState("ready");
      handleError(caught);
    }
  };

  const generic = scope.kind === "system" ? INHERIT : UNBIND;
  const modes = [
    ...(scope.kind === "system" ? [] : [{ label: "沿用上层", value: INHERIT }]),
    { label: "技能包", value: PICK }, { label: "自定义文本", value: TEXT }, { label: "通用方法", value: generic },
  ];
  const pending = Boolean(incomplete || previewDraft());
  // The open editor hosts the scope-wide controls. Keep them in the footer if all rows are closed.
  const actions = !readOnly && (expanded || pending) ? (
    <div className="run-pref-actions">
      <span className="run-pref-state" role="status">
        {incomplete ? `请先为${incomplete.label}选择技能。` : textInvalid ? `请检查${textInvalid.label}的自定义文本或补充说明。` : null}
        {pending ? "保存或撤销会应用到本层所有任务槽位和按需技能的未提交更改。" : !invalid && "没有未保存的更改"}
      </span>
      {pending && <button type="button" className="btn" disabled={disabled} onClick={() => view && restore(view, slotRoles)}>撤销全部更改</button>}
      <button
        className="btn btn-primary"
        data-testid="skill-binding-save"
        disabled={disabled || invalid || !pending}
        title={textInvalid ? "有槽位的自定义文本为空，或自定义文本 / 补充说明超出字数上限" : undefined}
        onClick={() => void save()}
        type="button"
      >
        {state === "saving" ? "保存中" : "保存绑定"}
      </button>
    </div>
  ) : null;
  // The API merges by name before flagging obsolete registrations. A new
  // registration with the same name must not supply the old one's metadata.
  const staleExtras = new Set(view?.staleExtraSkills);
  const effectiveExtras = view?.extraSkills.filter(ref => !staleExtras.has(ref.skill)) ?? [];
  return (
    <section className="settings-section skill-binding-section" data-testid="skill-binding" id="skill-binding">
      <div className="settings-label">
        <h3>槽位技能</h3>
        <p>{scopeLabelText(scope, scopeLabel)}</p>
      </div>
      <div className="settings-card run-pref-card">
        {message ? <p role="status" className={message.tone === "err" ? "run-pref-note err" : "run-pref-note"}>{message.text}</p> : null}
        {state === "error" && <div className="run-pref-actions"><button className="btn" onClick={() => void load()} type="button">重试</button></div>}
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
        {view && <div className="slot-summary slot-heading" aria-hidden="true">
          <span>任务槽位</span><span>当前生效的方法</span><span>来源</span>
        </div>}
        {slotRoles.map((slot) => {
          const slotView = view?.slots.find((entry) => entry.role === slot.id);
          const current = draft[slot.id] ?? INHERIT;
          const text = textDraft[slot.id] ?? "";
          const supplement = supplementDraft[slot.id] ?? "";
          const ownValue = view?.own?.roles[slot.id];
          const effective = slotView?.stale ? undefined : slotView?.effective;
          const staleChoice = Boolean(slotView?.stale && ownValue && !isSlotText(ownValue) && current === ownValue.skill);
          const inactive = staleChoice && !rebind[slot.id];
          const mode = isSkillDraft(current) ? PICK : current === UNBIND ? generic : current;
          const open = expanded === slot.id;
          const source = slotView?.effective ? layerLabel(slotView.effective.scopeKind, slotView.effective.scopeRef)
            : ownValue === null ? (scope.kind === "project" ? "本项目不绑定" : scope.kind === "group" ? "本群组不绑定" : "系统") : "内置";
          return (
            <div className={focusSlot === slot.id && open ? "skill-slot-focus" : ""} data-skill-slot={slot.id} key={slot.id}>
              <SlotHeader id={slot.id} label={slot.label} expanded={open} toggle={() => toggle(slot.id)} source={source}
                value={<>{slotView?.stale ? <small className="slot-warn">原绑定失效 {ownValue && slotValueLabel(ownValue)}</small>
                  : effective ? slotValueLabel(effective) : "通用方法"}
                  {!slotView?.stale && slotView?.upgradeAvailable && <small>有更新</small>}
                  {current === PICK && <small className="slot-warn">待选择技能</small>}
                  {textInvalid?.id === slot.id && <small className="slot-warn">请检查文本</small>}
                  {lint.some(item => item.role === slot.id) && <small className="slot-warn">有提示</small>}
                </>} />
              <div id={`slot-body-${slot.id}`} className="slot-editor run-pref-field" hidden={!open}>
                <span>{slot.description}</span>
                <div role="group" className="segmented segmented-wrap" aria-label={`${slot.label}本层配置`}>
                  {modes.map(({ value, label }) => <button key={label} disabled={disabled} type="button"
                    aria-pressed={mode === value} className={mode === value ? "selected" : ""} onClick={() => {
                      if (value === mode) return;
                      setMessage(null);
                      setUpgrade("");
                      if (mode === PICK) lastSkills.current.set(slot.id, current);
                      const saved = ownValue && !isSlotText(ownValue) ? ownValue.skill : PICK;
                      const choice = value === PICK ? lastSkills.current.get(slot.id) ?? saved : value;
                      setDraft({ ...draft, [slot.id]: choice });
                    }}>{label}</button>)}
                </div>
                {mode === PICK ? <SkillPicker id={slot.id} label={`${slot.label}槽位`} packages={candidates} inactive={inactive}
                  partial={partialPackages[slot.id] ?? ""} value={current === PICK ? "" : current} disabled={disabled}
                  onPick={(name, skill) => pick(slot.id, name, skill)} /> : mode === TEXT ? null : <span className="run-pref-state">
                  {mode === generic ? scope.kind === "system" ? "清除系统层指定，使用内置通用方法。"
                    : "本层明确不绑定，使用通用方法，不继承上层技能或文本。"
                    : "跟随上层变更。保存后清除本层设置。"}
                </span>}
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
                        : text.trim() ? `还可输入 ${SLOT_TEXT_MAX_LENGTH - text.length} 字` : "自定义文本不能为空"}
                    </span>
                    <span className="run-pref-state" data-testid={`skill-binding-${slot.id}-text-boundary`}>
                      这段文本只替换通用方法。它之前是权限与环境，之后是输出格式与结果契约，冲突时以契约为准。
                    </span>
                  </>
                ) : null}
                {isSkillDraft(current) && !inactive ? (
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
                {open && actions}
                {effective && !isSlotText(effective) && effective.skill !== current && packageOf(packages, effective.skill) ? (
                  <Link className="skill-package-link" to={skillPackagePath(effective.skill.split(":")[0]!)}
                    target="_blank" rel="noopener noreferrer">查看生效技能包</Link>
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
                ) : null}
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
                    disabled={state !== "ready" || Boolean(incomplete)}
                    onClick={() => setPreviewing({ role: slot.id })}
                    type="button"
                  >
                    预览 Prompt
                  </button>
                  <span className="run-pref-state">用占位符样例任务生成完整提示词；未保存的修改也会体现在预览里。</span>
                </div>
                <SlotPromptRules
                  {...(!incomplete && { onPreview: (trigger: string) => setPreviewing({ role: slot.id, trigger }) })}
                  replaced={Boolean(effective)}
                  slot={slot}
                />
                {staleChoice ? (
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
                {!slotView?.stale && slotView?.upgradeAvailable && slotView.own && !isSlotText(slotView.own) ? (
                  current === slotView.own.skill && <div className="run-pref-control-line">
                    {upgrade === slot.id && <span>将保留补充说明，并保存本层全部草稿。</span>}
                    <button
                      className="btn"
                      data-testid={`skill-binding-${slot.id}-upgrade`}
                      disabled={disabled || invalid}
                      onClick={() => upgrade === slot.id ? void save({ role: slot.id, pinnedSha: slotView.upgradeAvailable!.to }) : setUpgrade(slot.id)}
                      type="button"
                    >
                      {upgrade === slot.id ? "确认升级至" : "升级至"} {shortVersion(slotView.upgradeAvailable.to)}
                    </button>
                    {upgrade === slot.id && <button className="btn" type="button" onClick={() => setUpgrade("")}>取消</button>}
                  </div>
                ) : !slotView?.stale && slotView?.upgradeAvailable ? (
                  <span className="run-pref-state">
                    上层锁定的版本有更新（{shortVersion(slotView.upgradeAvailable.to)}），需在该层升级
                  </span>
                ) : null}
              </div>
            </div>
          );
        })}
        {view ? (
          <div className={focusSlot === "extra" && expanded === "extra" ? "skill-slot-focus" : ""} data-skill-slot="extra" data-testid="skill-binding-extras">
            <SlotHeader id="extra" label="按需技能" expanded={expanded === "extra"} toggle={() => toggle("extra")}
              value={<>{effectiveExtras.length} 项生效{staleExtras.size > 0 && <small className="slot-warn">{staleExtras.size} 项失效</small>}</>}
              source={scope.kind === "system" ? "系统" : "各层合并"} />
            <div id="slot-body-extra" className="slot-editor run-pref-field" hidden={expanded !== "extra"}>
              <span data-testid="skill-binding-extras-help">
                不替换任何槽位的方法。添加后，该技能所在技能包里的全部技能会以「名称 + 说明 + 文件路径」的索引出现在每个任务（含 rebase 与会话）提示词的开头，agent 判断需要时自己读取全文——例如设计稿走查。加载任一技能包还会让提示词带上浏览器工具说明。各层取并集，本层可以移除上层添加的。
              </span>
              <div className="slot-extras-current" data-testid="skill-binding-extra">
                <strong>当前生效</strong>
                {!effectiveExtras.length && <span className="run-pref-state">暂无生效的按需技能</span>}
                {effectiveExtras.map(ref => {
                  const pkg = packageOf(packages, ref.skill);
                  return <div className="slot-extra-item" data-testid={`skill-binding-extra-detail-${ref.skill}`} key={ref.skill}>
                    <div><strong>{refLabel(ref)}</strong>
                      <small>{skillDescription(packages, ref.skill) ?? "说明不可用"}</small>
                      {siblingNote(packages, ref.skill) && <small>{siblingNote(packages, ref.skill)}</small>}
                    </div>
                    {pkg && <Link className="skill-package-link" to={skillPackagePath(pkg.name)}
                      target="_blank" rel="noopener noreferrer">查看包</Link>}
                  </div>;
                })}
              </div>
              <SkillPicker id="extra" label="按需" packages={extraCandidates} partial={partialPackages.extra ?? ""}
                value={extraChoice} disabled={disabled} onPick={(name, skill) => pick("extra", name, skill)} />
              {extraChoice && siblingNote(packages, extraChoice) && <span className="run-pref-state">{siblingNote(packages, extraChoice)}</span>}
              <button className="btn" data-testid="skill-binding-extra-add" type="button"
                disabled={disabled || !extraChoice} onClick={() => changeExtras([...extraDraft, extraChoice])}>添加到本层</button>
              <div className="slot-extras-draft">
                {extraDraft.map((entry) => {
                  const name = extraName(entry);
                  return (
                    <span className="slot-extra-item" data-testid={`skill-binding-extra-own-${name}`} key={`${isRemoval(entry) ? "-" : "+"}${name}`}>
                      {isRemoval(entry) ? `本层移除上层的 ${name}` : `本层添加 ${typeof entry === "string" ? entry : refLabel(entry)}`}
                      {!isRemoval(entry) && name === prefilledExtra ? (
                        <span className="skill-prefill-note" data-testid="skill-binding-extra-prefilled">来自包详情的预填，保存后生效</span>
                      ) : null}
                      <button
                        className="btn"
                        disabled={disabled}
                        onClick={() => changeExtras(extraDraft.filter((item) => item !== entry))}
                        type="button"
                      >
                        {isRemoval(entry) ? "恢复" : "移除"}
                      </button>
                    </span>
                  );
                })}
                {effectiveExtras
                  // Removing a local override does not prove a parent has the same skill.
                  .filter(ref => !view.own?.extraSkills.some(entry => extraName(entry) === ref.skill)
                    && !extraDraft.some(entry => extraName(entry) === ref.skill))
                  .map((ref) => (
                    <span className="slot-extra-item" data-testid={`skill-binding-extra-inherited-${ref.skill}`} key={`inherited-${ref.skill}`}>
                      上层添加 {refLabel(ref)}
                      <button
                        className="btn"
                        disabled={disabled}
                        onClick={() => changeExtras([...extraDraft, { remove: ref.skill }])}
                        type="button"
                      >
                        本层移除
                      </button>
                    </span>
                  ))}
              </div>
              {expanded === "extra" && actions}
              {slotRoles[0] ? (
                <button
                  className="btn"
                  data-testid="skill-binding-extra-preview"
                  disabled={Boolean(incomplete)}
                  onClick={() => setPreviewing({ role: slotRoles[0]!.id, scrollTo: "skill-prompt" })}
                  type="button"
                >
                  在预览中查看位置
                </button>
              ) : null}
              {view.staleExtraSkills?.length ? (
                <p className="run-pref-note err run-pref-control-line" data-testid="skill-binding-extra-stale">
                  <span>以下按需技能的包已被删除或重新登记，不再生效：{view.staleExtraSkills.join("、")}</span>
                  <button className="btn" disabled={disabled || invalid} onClick={() => void save(undefined, { dropStaleExtras: true })} type="button">
                    移除并保存
                  </button>
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
        {!expanded && actions}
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
}
