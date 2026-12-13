import { AlertTriangle, ArrowLeft, Boxes, Check, ChevronDown, Copy, Download, Eye, GitBranch, Link2, Lock, Package, RefreshCw, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";

import {
  ApiError,
  fetchSkillBinding,
  fetchSkillPackage,
  fetchSkillPackageFile,
  fetchSkillPackageReferences,
  fetchSkillPackages,
  shortVersion,
  syncSkillPackage,
  updateSkillPackage,
  type SkillBindingInput,
  type SkillBindingScope,
  type SkillPackage,
  type SkillPackageReferences,
  type SkillRoleView,
} from "../../api.ts";
import { LoadingPanel } from "../../components/LoadingPanel.tsx";
import { copyText } from "../../lib/clipboard.ts";
import { SlotPromptPreview } from "../../components/SlotPromptPreview.tsx";
import { BranchDialog } from "./BranchDialog.tsx";
import { ImportDialog } from "./ImportDialog.tsx";
import { marketplaceSyncNotice, type PageNotice } from "./PackageListPage.tsx";
import {
  bindingScopeOf,
  dateTimeFormatter,
  packageState,
  scopeLabel,
  settingsLink,
  skillOwnerLabel,
  sourceFieldValue,
  sourcePatch,
  versionRule,
  type SourceEdits,
} from "./model.ts";
import { PackageActionDialog, type PackageActionTarget } from "./PackageActionDialog.tsx";
import { useSkillRoles } from "./roles.ts";
import { RowMenu } from "./RowMenu.tsx";
import { SlotTargetDialog, type KnownScope } from "./SlotTargetDialog.tsx";

type DetailTab = "skills" | "bindings" | "settings";

/** A binding of one skill of this package, as a chip on its skill row. */
interface SkillBinding {
  scopeText: string;
  scope: SkillBindingScope;
  label: string;
  slot?: string;
  pinnedSha?: string;
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const title = state === "copied" ? "已复制" : state === "failed" ? "复制失败" : label;
  return (
    <button
      aria-label={title}
      className={state === "copied" ? "skill-copy-button done" : state === "failed" ? "skill-copy-button failed" : "skill-copy-button"}
      onClick={() => {
        void copyText(value).then((ok) => {
          setState(ok ? "copied" : "failed");
          window.setTimeout(() => setState("idle"), 1200);
        });
      }}
      title={title}
      type="button"
    >
      {state === "copied" ? <Check aria-hidden="true" size={12} /> : state === "failed" ? <X aria-hidden="true" size={12} /> : <Copy aria-hidden="true" size={12} />}
    </button>
  );
}

function SkillFilePreview({
  packageName, skillName, version, onUnauthorized,
}: {
  packageName: string;
  skillName: string;
  version: string;
  onUnauthorized: () => void;
}) {
  const [result, setResult] = useState<{ content: string } | { error: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    void fetchSkillPackageFile(packageName, skillName, version, request.signal).then((data) => {
      if (!request.signal.aborted) setResult(data);
    }).catch((error: unknown) => {
      if (request.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onUnauthorized();
      else setResult({ error: error instanceof Error ? error.message : "技能正文加载失败" });
    });
    return () => request.abort();
  }, [attempt, onUnauthorized, packageName, skillName, version]);

  if (result === null) return <LoadingPanel label="读取技能正文" />;
  if ("error" in result) {
    return (
      <div className="notice warning" role="status">
        {result.error}{" "}
        <button className="text-link" onClick={() => { setResult(null); setAttempt((value) => value + 1); }} type="button">
          重试
        </button>
      </div>
    );
  }
  return <pre className="skill-file-content" aria-label="SKILL.md 正文" tabIndex={0}>{result.content}</pre>;
}

/**
 * One package (redesign brief §6), at `/skills/:name` so slot settings and
 * task provenance can link here: its skills and where each is bound, where
 * the package is bound per scope, with its source, version, and sync status.
 */
export function PackageDetailPage({
  userId,
  canAdmin,
  onUnauthorized,
}: {
  userId: number;
  canAdmin: boolean;
  onUnauthorized: () => void;
}) {
  const { name = "" } = useParams();
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  const bindingState = { settingsReturn: { pathname, search, hash } };
  const [searchParams, setSearchParams] = useSearchParams();
  const tab: DetailTab = searchParams.get("tab") === "bindings" ? "bindings" : searchParams.get("tab") === "settings" ? "settings" : "skills";
  const roles = useSkillRoles();
  const roleLabels = useMemo(() => Object.fromEntries(roles.map((role) => [role.id, role.label])), [roles]);
  const [item, setItem] = useState<SkillPackage | null>(null);
  const [siblings, setSiblings] = useState<SkillPackage[]>([]);
  const [references, setReferences] = useState<SkillPackageReferences | null>(null);
  const [referencesError, setReferencesError] = useState(false);
  const loadEpoch = useRef(0);
  const bindingHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (tab === "bindings" && item && bindingHeading.current) {
      bindingHeading.current.focus({ preventScroll: true });
      bindingHeading.current.scrollIntoView({ block: "start" });
    }
  }, [item, tab]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<PageNotice | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [action, setAction] = useState<PackageActionTarget | null>(null);
  const [importing, setImporting] = useState(false);
  const [branching, setBranching] = useState(false);
  const [slotTarget, setSlotTarget] = useState<{ skill: string; mode: "bind" | "preview" } | null>(null);
  const [preview, setPreview] = useState<{ scope: SkillBindingScope; role: SkillRoleView; draft: SkillBindingInput } | null>(null);

  const handleError = useCallback((caught: unknown) => {
    if (caught instanceof ApiError && caught.status === 401) {
      onUnauthorized();
      return;
    }
    setError(caught instanceof Error ? caught.message : String(caught));
  }, [onUnauthorized]);

  // Menu items close the menu, so a failed copy is told on the page.
  const copyWithNotice = (text: string) => {
    void copyText(text).then((ok) => {
      if (!ok) setNotice({ tone: "warning", message: `复制失败，请手动复制：${text}` });
    });
  };

  const load = useCallback(async () => {
    const epoch = ++loadEpoch.current;
    setReferencesError(false);
    try {
      const loaded = await fetchSkillPackage(name);
      if (epoch !== loadEpoch.current) return;
      setItem(loaded);
      setError(null);
      const [refs, all] = await Promise.all([
        fetchSkillPackageReferences(name).catch((caught: unknown) => {
          if (epoch !== loadEpoch.current) return null;
          if (caught instanceof ApiError && caught.status === 401) onUnauthorized();
          setReferencesError(true);
          return null;
        }),
        loaded.marketplace ? fetchSkillPackages().catch(() => []) : Promise.resolve([]),
      ]);
      if (epoch !== loadEpoch.current) return;
      setReferences(refs);
      setSiblings(all.filter((other) => other.marketplace?.groupId === loaded.marketplace?.groupId));
    } catch (caught) {
      if (epoch === loadEpoch.current) handleError(caught);
    }
  }, [name, handleError, onUnauthorized]);

  useEffect(() => {
    setItem(null);
    setReferences(null);
    setExpanded(new Set());
    void load();
    return () => { ++loadEpoch.current; };
  }, [load]);

  const setTab = (next: DetailTab) => {
    const params = new URLSearchParams(searchParams);
    if (next === "skills") params.delete("tab");
    else params.set("tab", next);
    setSearchParams(params, { replace: true });
  };

  const sync = async () => {
    if (!item) return;
    setSyncing(true);
    setNotice(null);
    try {
      const synced = await syncSkillPackage(item.name);
      setNotice(synced.marketplaceSync
        ? marketplaceSyncNotice(synced.marketplaceSync)
        : { tone: "success", message: `已同步到 ${synced.currentSha ? shortVersion(synced.currentSha) : "—"}` });
    } catch (caught) {
      handleError(caught);
    } finally {
      setSyncing(false);
      await load();
    }
  };

  /** Each skill's bindings, from the readable references. */
  const bindingsBySkill = useMemo(() => {
    const map = new Map<string, SkillBinding[]>();
    for (const reference of references?.references ?? []) {
      const scope = bindingScopeOf(reference);
      const label = reference.scopeKind === "project" ? reference.projectPath ?? reference.scopeRef ?? "" : reference.scopeRef ?? "";
      const add = (skill: string, entry: SkillBinding) => {
        const skillName = skill.slice(skill.indexOf(":") + 1);
        map.set(skillName, [...(map.get(skillName) ?? []), entry]);
      };
      for (const entry of reference.slots) {
        add(entry.skill, { scopeText: scopeLabel(reference), scope, label, ...(entry.role ? { slot: entry.role } : {}), ...(entry.pinnedSha ? { pinnedSha: entry.pinnedSha } : {}) });
      }
      for (const entry of reference.extraSkills) {
        add(entry.skill, { scopeText: scopeLabel(reference), scope, label, ...(entry.pinnedSha ? { pinnedSha: entry.pinnedSha } : {}) });
      }
    }
    return map;
  }, [references]);

  const knownScopes: KnownScope[] = useMemo(() => (references?.references ?? []).map((reference) => ({
    scope: bindingScopeOf(reference),
    label: scopeLabel(reference),
  })), [references]);

  const openPreview = async (choice: { scope: SkillBindingScope; role: SkillRoleView | undefined }, skill: string) => {
    if (!choice.role) return;
    try {
      // The scope's own binding with just this slot swapped, so the preview
      // matches what saving that one change would produce.
      const view = await fetchSkillBinding(choice.scope);
      const roles: SkillBindingInput["roles"] = { ...(view.own?.roles ?? {}) };
      roles[choice.role.id] = skill;
      setPreview({ scope: choice.scope, role: choice.role, draft: { roles, extraSkills: view.own?.extraSkills ?? [] } });
    } catch (caught) {
      handleError(caught);
    }
  };

  if (error && !item) {
    return (
      <div className="skill-packages-view">
        <Link className="skill-crumbs" to="/skills"><ArrowLeft aria-hidden="true" size={12} /> 技能包</Link>
        <div className="notice error" role="alert">{error}</div>
      </div>
    );
  }
  if (!item) return <div className="skill-packages-view"><LoadingPanel label="加载技能包" /></div>;

  const state = packageState(item, { syncing });
  const delisted = item.status === "delisted";
  const groupMembers = siblings.length > 0 ? siblings.map((other) => other.name) : [item.name];
  const groupTarget = item.marketplace ? { marketplaceName: item.marketplace.name, members: groupMembers } : undefined;
  const visibleBindings = references?.references.length ?? 0;
  const bindingRows = references?.references.reduce((sum, scope) => sum + scope.slots.length + scope.extraSkills.length, 0) ?? 0;
  const boundCount = visibleBindings + (references?.hiddenCount ?? 0);
  const canReadFile = item.canManage || item.kind === "npm";
  const pinsOnBind = item.scope === "personal" && !item.canManage;

  return (
    <div className="skill-packages-view skill-package-detail">
      <nav aria-label="位置" className="skill-crumbs">
        <ArrowLeft aria-hidden="true" size={12} />
        <Link to="/skills">技能包</Link>
        {item.marketplace ? <><span>/</span><span>{item.marketplace.name}</span></> : null}
        <span>/</span>
        <span className="current">{item.name}</span>
      </nav>

      <div className="skill-detail-head">
        <div className="skill-detail-title">
          <h2>
            <Package aria-hidden="true" size={16} />
            {item.name}
            <span className={`skill-owner ${item.scope}`}>{skillOwnerLabel(item)}</span>
            <span className={`status-chip ${state.tone}`}>{state.label}</span>
          </h2>
          {item.description ? <p>{item.description}</p> : null}
          {item.marketplace ? (
            <div className="skill-detail-mkt">
              <Boxes aria-hidden="true" size={12} />
              marketplace <Link to="/skills">{item.marketplace.name}</Link>
              <span>·</span>插件 <code>{item.marketplace.plugin ?? "—"}</code>
              {siblings.length > 1 ? <><span>·</span>同组还有 {siblings.length - 1} 个包</> : null}
            </div>
          ) : null}
        </div>
        <div className="skill-detail-actions">
          {item.canManage ? (
            <button className="btn btn-primary" disabled={syncing || delisted} onClick={() => void sync()} type="button">
              <RefreshCw aria-hidden="true" size={13} />
              {syncing ? "同步中" : item.marketplace ? "同步整组" : "同步"}
            </button>
          ) : null}
          <button className="btn" disabled={delisted} onClick={() => setImporting(true)} type="button">
            <Download aria-hidden="true" size={13} />
            引入到…
          </button>
          <RowMenu
            items={[
              ...(item.canManage ? [{ label: "改分支…", icon: <GitBranch aria-hidden="true" size={13} />, onSelect: () => setBranching(true) }] : []),
              { label: "复制包名", icon: <Copy aria-hidden="true" size={13} />, onSelect: () => copyWithNotice(item.name) },
              ...(item.canManage ? [{ label: "危险操作…", icon: <Trash2 aria-hidden="true" size={13} />, danger: true, onSelect: () => setTab("settings") }] : []),
            ]}
            label="更多操作"
          />
        </div>
      </div>

      <div className="artifact-feedback" aria-live="polite">
        {error ? <div className="notice error" role="alert">{error}</div> : null}
        {notice ? <div className={`notice ${notice.tone}`}>{notice.message}</div> : null}
        {delisted ? (
          <div className="notice warning" role="status">
            <AlertTriangle aria-hidden="true" size={15} />
            已被管理员下架：技能不再加载，不能被引入；绑定它的槽位现在使用通用方法。
          </div>
        ) : null}
      </div>

      <dl className="skill-detail-facts">
        <div><dt>来源</dt><dd><code>{item.location}</code><CopyButton label="复制地址" value={item.location} /></dd></div>
        <div><dt>同步状态</dt><dd>{item.lastSyncedAt ? dateTimeFormatter.format(new Date(item.lastSyncedAt)) : state.label}</dd></div>
        <div><dt>当前版本</dt><dd>{item.currentSha ? <><code>{shortVersion(item.currentSha)}</code><CopyButton label="复制完整版本号" value={item.currentSha} /></> : "还没有版本"}</dd></div>
        <div><dt>绑定</dt><dd>
          <button aria-controls="skill-detail-bindings" aria-expanded={tab === "bindings"} className="text-link"
            onClick={() => setTab(tab === "bindings" ? "skills" : "bindings")} type="button">
            绑定去向{references ? ` · ${visibleBindings} 处` : ""}
          </button>
        </dd></div>
      </dl>

      {tab !== "settings" ? (
        <>
        <section aria-labelledby="skills-in-package" className="skill-detail-content">
          <h3 className="skill-section-title" id="skills-in-package">包含技能</h3>
          {(
            item.skills.length === 0 ? (
              <div className="empty-state">
                <div className="empty-title">还没有版本</div>
                <div className="empty-hint">同步成功后这里列出包内的技能，绑定页也才能选到它们。</div>
              </div>
            ) : (
              <ul className="skill-item-list">
                {item.skills.map((skill) => {
                  const bound = bindingsBySkill.get(skill.name) ?? [];
                  const open = expanded.has(skill.name);
                  const qualified = `${item.name}:${skill.name}`;
                  return (
                    <li className="skill-item" data-testid="skill-item" key={skill.name}>
                      <button
                        aria-controls={`skill-detail-${skill.name}`}
                        aria-expanded={open}
                        className="skill-item-name"
                        onClick={() => setExpanded((current) => {
                          const next = new Set(current);
                          if (next.has(skill.name)) next.delete(skill.name);
                          else next.add(skill.name);
                          return next;
                        })}
                        type="button"
                      >
                        {skill.name}
                        <ChevronDown aria-hidden="true" size={14} />
                      </button>
                      <RowMenu
                        items={[
                          { label: `复制 ${qualified}`, icon: <Copy aria-hidden="true" size={13} />, onSelect: () => copyWithNotice(qualified) },
                          ...(delisted ? [] : [
                            { label: "在槽位里预览…", icon: <Eye aria-hidden="true" size={13} />, onSelect: () => setSlotTarget({ skill: qualified, mode: "preview" }) },
                          ]),
                        ]}
                        label={`${skill.name} 更多操作`}
                      />
                      <p className={open ? "skill-item-desc open" : "skill-item-desc"} id={`skill-desc-${skill.name}`}>
                        {skill.description ?? <span className="muted">（没有描述）</span>}
                      </p>
                      <div className="skill-item-details" hidden={!open} id={`skill-detail-${skill.name}`}>
                        {open ? (
                          <>
                            <div className="skill-item-path">来源路径 <code>{skill.path}</code></div>
                            <h3>SKILL.md 正文</h3>
                            {canReadFile && item.currentSha ? (
                              <SkillFilePreview
                                key={`${qualified}:${item.currentSha}`}
                                onUnauthorized={onUnauthorized}
                                packageName={item.name}
                                skillName={skill.name}
                                version={item.currentSha}
                              />
                            ) : (
                              <p className="muted">{canReadFile ? "同步技能包后可查看正文。" : "只有技能包管理者可以查看已同步的正文。"}</p>
                            )}
                          </>
                        ) : null}
                      </div>
                      <div className="skill-item-binds" hidden={!open}>
                        {bound.length > 0 ? (
                          <>
                            <span className="label">绑定于</span>
                            {bound.map((entry) => (
                              <Link
                                className="skill-binding-chip"
                                key={`${entry.scopeText}:${entry.slot ?? "extra"}`}
                                state={bindingState}
                                to={settingsLink(entry.scope, { label: entry.label, slot: entry.slot ?? "extra" })}
                              >
                                <b>{entry.slot ? roleLabels[entry.slot] ?? entry.slot : "按需技能"}</b>
                                {entry.scopeText}
                                {entry.pinnedSha ? <Lock aria-label={`锁定在 ${shortVersion(entry.pinnedSha)}`} size={11} /> : null}
                                <Link2 aria-hidden="true" size={11} />
                              </Link>
                            ))}
                          </>
                        ) : <span className="none">未绑定</span>}
                        {!delisted ? (
                          <button className="text-link" onClick={() => setSlotTarget({ skill: qualified, mode: "bind" })} type="button">
                            {bound.length > 0 ? "再绑定到…" : "去绑定…"}
                          </button>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )
          )}
        </section>
        <section className="skill-detail-content" hidden={tab !== "bindings"} id="skill-detail-bindings">
          <h3 className="skill-section-title" ref={bindingHeading} tabIndex={-1}>绑定清单{references ? ` · ${visibleBindings} 处` : ""}</h3>
          {tab === "bindings" && (referencesError ? (
              <div className="notice warning" role="status">
                绑定去向加载失败。 <button className="text-link" onClick={() => void load()} type="button">重试</button>
              </div>
            ) : references === null ? <LoadingPanel label="读取绑定去向" /> : (
              <>
                {bindingRows > visibleBindings && (
                  <p className="skill-bind-foot">共 {visibleBindings} 个可见范围，按槽位和按需技能分为 {bindingRows} 条绑定。</p>
                )}
                {references.references.length === 0 ? (
                  <div className="empty-state">
                    <div className="empty-title">{references.hiddenCount > 0 ? "你能查看的范围里没有绑定" : "还没有任何范围绑定这个包"}</div>
                    <div className="empty-hint">展开技能后点击「去绑定…」，或在「项目 → 管理项目与群组」选择范围后绑定。系统级绑定请前往「系统管理」。</div>
                  </div>
                ) : (
                  <ul className="skill-bind-list" aria-label="可见绑定">
                    {references.references.flatMap((reference) => {
                      const scope = bindingScopeOf(reference);
                      const label = reference.projectPath ?? reference.scopeRef ?? "";
                      const entries = [...reference.slots, ...reference.extraSkills];
                      return entries.map((entry) => {
                        const slotLabel = entry.role ? roleLabels[entry.role] ?? entry.role : "按需技能";
                        const link = settingsLink(scope, { label, slot: entry.role ?? "extra" });
                        return (
                          <li className="skill-bind-entry" key={`${reference.scopeKind}:${reference.scopeRef ?? ""}:${entry.role ?? entry.skill}`}>
                            <div className="skill-bind-scope"><span>范围</span><Link state={bindingState} to={link}>{scopeLabel(reference)}</Link></div>
                            <div><span>槽位</span>{slotLabel}</div>
                            <div><span>技能</span><code>{entry.skill.slice(entry.skill.indexOf(":") + 1)}</code></div>
                            <div>
                              <span>版本策略</span>
                              {entry.pinnedSha ? (
                                <>
                                  固定 <code>{shortVersion(entry.pinnedSha)}</code>
                                  {item.currentSha && entry.pinnedSha !== item.currentSha ? (
                                    <> · <Link state={bindingState} to={link}>可升级到 {shortVersion(item.currentSha)}</Link></>
                                  ) : null}
                                </>
                              ) : "跟随最新同步"}
                            </div>
                          </li>
                        );
                      });
                    })}
                  </ul>
                )}
                {references.hiddenCount > 0 ? (
                  <p className="skill-bind-foot">另有 {references.hiddenCount} 处在你无权查看的项目或群组中。</p>
                ) : null}
              </>
            ))}
        </section>
        </>
      ) : (
        <section className="panel">
          <button className="text-link skill-section-title" onClick={() => setTab("skills")} type="button">返回技能</button>
          <SourceSettings
              item={item}
              onChanged={(message) => {
                setNotice({ tone: "success", message });
                void load();
              }}
              onDanger={(next) => setAction(next)}
              onError={handleError}
              boundCount={boundCount}
              canAdmin={canAdmin}
              groupTarget={groupTarget}
            />
        </section>
      )}

      <details className="skill-detail-secondary">
        <summary>查看来源设置与同步详情</summary>
        <div className="skill-detail-secondary-body">
          <section className="panel" aria-labelledby="skill-source-heading">
            <div className="panel-head">
              <h2 id="skill-source-heading">来源与版本</h2>
              {tab !== "settings" && <button className="text-link" onClick={() => setTab("settings")} type="button">来源设置</button>}
            </div>
            <dl className="skill-kv">
              <dt>归属</dt>
              <dd><span className="val">{skillOwnerLabel(item)}<small>{item.scope === "group" ? `@${item.owner} 登记 · 该 group 的 Maintainer 可管理` : item.scope === "global" ? "系统管理员管理" : item.canManage ? "你的个人包" : `@${item.owner} 的个人包`}</small></span></dd>
              <dt>类型</dt>
              <dd><span className={`skill-kind ${item.kind}`}>{item.kind}</span></dd>
              <dt>{item.kind === "npm" ? "npm 包" : "地址"}</dt>
              <dd><code className="val">{item.location}</code><CopyButton label="复制地址" value={item.location} /></dd>
              <dt>{item.kind === "npm" ? "版本" : "分支"}</dt>
              <dd><code className="val">{item.ref ?? "默认"}</code></dd>
              {item.subdir ? <><dt>子目录</dt><dd><code className="val">{item.subdir}</code></dd></> : null}
              <dt>当前版本</dt>
              <dd>
                {item.currentSha ? <><code className="val">{shortVersion(item.currentSha)}</code><CopyButton label="复制完整版本号" value={item.currentSha} /></> : <span className="val muted">还没有版本</span>}
              </dd>
              <dt>版本规则</dt>
              <dd><span className="val">{versionRule(item)}<small>{pinsOnBind ? "绑定时锁定当时的版本，需在锁定层升级" : "同步出的新版本对所有绑定立即生效"}</small></span></dd>
              <dt>登记时间</dt>
              <dd><span className="val">{dateTimeFormatter.format(new Date(item.createdAt))}</span></dd>
            </dl>
          </section>
          <section className="panel" aria-labelledby="skill-sync-heading">
            <div className="panel-head"><h2 id="skill-sync-heading">同步状态</h2></div>
            <div className="skill-sync-body">
              <div className="line">
                <span className={`status-chip ${state.tone}`}>{state.label}</span>
                <span>{item.lastSyncedAt ? dateTimeFormatter.format(new Date(item.lastSyncedAt)) : "还没有同步过"}</span>
              </div>
              {item.lastError ? (
                <>
                  <div className="skill-error-wrap">
                    <pre className="skill-error-block" data-testid="skill-sync-error">{item.lastError}</pre>
                    <CopyButton label="复制错误" value={item.lastError} />
                  </div>
                  <div className="line">
                    {item.currentSha ? <>仍在使用上一次成功的版本 <code>{shortVersion(item.currentSha)}</code>，绑定不受影响。</> : "还没有成功过的版本，绑定页选不到这个包的技能。"}
                  </div>
                </>
              ) : (
                <div className="line">{item.currentSha ? `${item.skills.length} 个技能已发布到技能库` : "同步后才能绑定"}</div>
              )}
              {item.warnings.length > 0 ? (
                <ul className="skill-warn-list">
                  {item.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                </ul>
              ) : null}
              {item.canManage && !delisted ? (
                <div className="line">
                  {item.lastError && !item.marketplace ? (
                    <button className="btn btn-sm" onClick={() => setBranching(true)} type="button"><GitBranch aria-hidden="true" size={12} />改分支…</button>
                  ) : null}
                  <button className="btn btn-sm" disabled={syncing} onClick={() => void sync()} type="button">
                    <RefreshCw aria-hidden="true" size={12} />
                    {syncing ? "同步中" : "重新同步"}
                  </button>
                </div>
              ) : null}
            </div>
          </section>
        </div>
      </details>

      {action ? (
        <PackageActionDialog
          onClose={() => setAction(null)}
          onDone={(message) => {
            setAction(null);
            if (action.action === "delete" || action.action === "purge") {
              navigate("/skills", { state: { notice: message } });
              return;
            }
            setNotice({ tone: "success", message });
            void load();
          }}
          onUnauthorized={onUnauthorized}
          target={action}
        />
      ) : null}
      {importing ? (
        <ImportDialog
          name={item.name}
          onClose={() => setImporting(false)}
          onDone={(message) => {
            setImporting(false);
            setNotice({ tone: "success", message });
          }}
          onUnauthorized={onUnauthorized}
          pinsOnBind={pinsOnBind}
          userId={userId}
        />
      ) : null}
      {branching ? (
        <BranchDialog
          item={item}
          onClose={() => setBranching(false)}
          onDone={(message) => {
            setBranching(false);
            setNotice({ tone: "success", message });
            void load();
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
      {slotTarget ? (
        <SlotTargetDialog
          known={knownScopes}
          mode={slotTarget.mode}
          onClose={() => setSlotTarget(null)}
          onPick={(choice) => {
            const { skill, mode } = slotTarget;
            setSlotTarget(null);
            if (mode === "bind") {
              navigate(settingsLink(choice.scope, { label: choice.label, slot: choice.slot ?? "extra", skill }), { state: bindingState });
            } else {
              void openPreview(choice, skill);
            }
          }}
          roles={roles}
          skill={slotTarget.skill}
        />
      ) : null}
      {preview ? (
        <SlotPromptPreview
          draft={preview.draft}
          onClose={() => setPreview(null)}
          scope={preview.scope}
          scrollTo="skill-prompt"
          slot={preview.role}
        />
      ) : null}
    </div>
  );
}

/**
 * Source fields and the danger zone. A marketplace package's address and
 * branch belong to its whole registration (D18) and its directory to
 * marketplace.json, so only its description is edited here.
 */
function SourceSettings({
  item,
  onChanged,
  onDanger,
  onError,
  boundCount,
  canAdmin,
  groupTarget,
}: {
  item: SkillPackage;
  onChanged: (message: string) => void;
  onDanger: (target: PackageActionTarget) => void;
  onError: (caught: unknown) => void;
  boundCount: number;
  canAdmin: boolean;
  groupTarget: PackageActionTarget["group"];
}) {
  // Only the fields the user typed in are held here; the rest always show the
  // package as last loaded, so a change made elsewhere (改分支) shows up and
  // is not written back by a later save.
  const [edits, setEdits] = useState<SourceEdits>({});
  const [busy, setBusy] = useState(false);
  const member = Boolean(item.marketplace);
  const editable = item.canManage;
  const value = (field: keyof SourceEdits) => sourceFieldValue(item, edits, field);
  const edit = (field: keyof SourceEdits) => (event: { target: { value: string } }) =>
    setEdits((current) => ({ ...current, [field]: event.target.value }));
  const patch = sourcePatch(item, edits);
  const sourceChanged = "location" in patch || "ref" in patch || "subdir" in patch;
  const description = value("description");

  const save = async (event: FormEvent, andSync: boolean) => {
    event.preventDefault();
    setBusy(true);
    try {
      if (Object.keys(patch).length > 0) await updateSkillPackage(item.name, patch);
      setEdits({});
      if (andSync) await syncSkillPackage(item.name);
      onChanged(andSync ? "来源已保存并同步" : sourceChanged ? "来源已保存，同步后生效" : "已保存");
    } catch (caught) {
      onError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="skill-settings-tab">
      {member ? (
        <p className="skill-settings-note">
          这个包来自 marketplace <code>{item.marketplace!.name}</code>：仓库地址和分支由整组统一管理（在列表的组头点「改分支」），子目录由 marketplace.json 决定。这里只能改本包的描述。
        </p>
      ) : null}
      <form className="skill-source-form" onSubmit={(event) => void save(event, false)}>
        <label className="source-field skill-wide">
          <span>{item.kind === "npm" ? "npm 包" : "仓库地址（https）"}</span>
          <input className="input" disabled={!editable || member} onChange={edit("location")} value={value("location")} />
        </label>
        <label className="source-field">
          <span>{item.kind === "npm" ? "dist-tag 或版本" : "分支或标签"}</span>
          <input className="input" disabled={!editable || member} onChange={edit("ref")} placeholder={item.kind === "npm" ? "latest" : "main"} value={value("ref")} />
        </label>
        <label className="source-field">
          <span>子目录</span>
          <input className="input" disabled={!editable || member} onChange={edit("subdir")} placeholder="留空：仓库根目录" value={value("subdir")} />
          {member ? <small>由 marketplace.json 决定</small> : null}
        </label>
        <label className="source-field skill-wide">
          <span>描述</span>
          <textarea className="input" disabled={!editable} maxLength={500} onChange={edit("description")} rows={3} value={description} />
          <small>还可输入 {500 - description.length} 字</small>
        </label>
        {editable ? (
          <div className="skill-source-foot skill-wide">
            {sourceChanged ? <span className="skill-settings-note">保存后需要同步才会生效</span> : null}
            <button className="btn" disabled={busy || Object.keys(patch).length === 0} type="submit">保存</button>
            {sourceChanged ? (
              <button className="btn btn-primary" disabled={busy} onClick={(event) => void save(event, true)} type="button">保存并同步</button>
            ) : null}
          </div>
        ) : <p className="skill-settings-note skill-wide">需要管理权限才能修改。</p>}
      </form>

      {editable || canAdmin ? (
        <section aria-labelledby="skill-danger-heading" className="skill-danger-zone">
          <h3 className="sec-title" id="skill-danger-heading">危险操作</h3>
          <div className="panel">
            {canAdmin ? (
              <div className="skill-danger-row">
                <div>
                  <strong>{item.status === "active" ? "下架" : "恢复上架"}</strong>
                  <span>{item.status === "active" ? "技能不再加载，绑定它的槽位改用通用方法；可恢复。" : "恢复后技能重新加载。"}</span>
                </div>
                <button className="btn btn-sm" onClick={() => onDanger({ action: item.status === "active" ? "delist" : "relist", name: item.name })} type="button">
                  {item.status === "active" ? "下架…" : "恢复上架…"}
                </button>
              </div>
            ) : null}
            {editable ? (
              <>
                <div className="skill-danger-row">
                  <div>
                    <strong>删除{groupTarget ? "整组" : ""}</strong>
                    <span>
                      {groupTarget ? `marketplace 的包整组删除（${groupTarget.members.length} 个），` : ""}从列表移除，包名保留 30 天。
                      {boundCount > 0 ? `当前有 ${boundCount} 处绑定，删除后这些槽位改用通用方法。` : ""}
                    </span>
                  </div>
                  <button className="btn btn-sm btn-danger" onClick={() => onDanger({ action: "delete", name: item.name, ...(groupTarget ? { group: groupTarget } : {}) })} type="button">删除…</button>
                </div>
                <div className="skill-danger-row">
                  <div>
                    <strong>永久删除{groupTarget ? "整组" : ""}</strong>
                    <span>立即删除全部已发布版本并释放包名，无法恢复。</span>
                  </div>
                  <button className="btn btn-sm btn-danger" onClick={() => onDanger({ action: "purge", name: item.name, ...(groupTarget ? { group: groupTarget } : {}) })} type="button">永久删除…</button>
                </div>
              </>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}
