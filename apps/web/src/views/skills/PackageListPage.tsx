import { AlertTriangle, Boxes, ChevronDown, Download, GitBranch, Package, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";

import {
  ApiError,
  fetchDeletedSkillPackages,
  fetchSkillPackages,
  shortVersion,
  syncSkillPackage,
  type SkillMarketplaceSync,
  type SkillPackage,
} from "../../api.ts";
import { EmptyPanel } from "../../components/EmptyPanel.tsx";
import { LoadingPanel } from "../../components/LoadingPanel.tsx";
import { BranchDialog } from "./BranchDialog.tsx";
import { DiscoverTab } from "./DiscoverTab.tsx";
import { ImportDialog } from "./ImportDialog.tsx";
import {
  compactLocation,
  firstLine,
  listRows,
  matchesOwner,
  matchesText,
  needsAttention,
  OWNER_FILTERS,
  packageState,
  reservationProgress,
  reservedUntil,
  skillOwnerLabel,
  skillPackagePath,
  versionRule,
  dateTimeFormatter,
  type OwnerFilter,
} from "./model.ts";
import { PackageActionDialog, type PackageActionTarget } from "./PackageActionDialog.tsx";
import { RowMenu, type RowMenuItem } from "./RowMenu.tsx";

export interface PageNotice {
  tone: "success" | "warning";
  message: string;
}

export function marketplaceSyncNotice(summary: SkillMarketplaceSync): PageNotice {
  const parts = [`marketplace ${summary.marketplaceName} 已同步 ${summary.synced.length} 个包`];
  if (summary.added.length > 0) parts.push(`新登记 ${summary.added.join("、")}`);
  if (summary.removed.length > 0) parts.push(`已移除 ${summary.removed.join("、")}（包名保留 30 天）`);
  if (summary.failed.length > 0) parts.push(`失败 ${summary.failed.map((entry) => `${entry.name}：${entry.error}`).join("；")}`);
  if (summary.warnings.length > 0) parts.push(`提示：${summary.warnings.join("；")}`);
  return { tone: summary.failed.length > 0 || summary.warnings.length > 0 ? "warning" : "success", message: parts.join("；") };
}

type Tab = "packages" | "discover" | "deleted";

export interface CatalogReturn {
  owner: OwnerFilter;
  text: string;
  attentionOnly: boolean;
  target: "register" | `${"package" | "bindings" | "attention"}:${string}`;
}

const COLLAPSED_KEY = "ci-agent.skill-marketplaces-collapsed";

function readCollapsed(): Set<string> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(COLLAPSED_KEY) ?? "[]") as unknown;
    return new Set(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * The packages list (redesign brief §5): one aligned row per package, the
 * packages of one marketplace registration folded under a group head, an
 * ownership filter, a local text filter, and a "needs attention" banner. The
 * discover and deleted tabs sit beside it.
 */
export function PackageListPage({
  userId,
  canAdmin,
  onUnauthorized,
  catalog,
  remember,
}: {
  userId: number;
  canAdmin: boolean;
  onUnauthorized: () => void;
  catalog?: CatalogReturn;
  remember: (next: CatalogReturn) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const tab: Tab = searchParams.get("tab") === "discover" ? "discover" : searchParams.get("tab") === "deleted" ? "deleted" : "packages";
  const [packages, setPackages] = useState<SkillPackage[] | null>(null);
  const [deleted, setDeleted] = useState<SkillPackage[]>([]);
  const [error, setError] = useState<string | null>(null);
  // A delete or a registration elsewhere comes back here with what it did.
  const [notice, setNotice] = useState<PageNotice | null>(() => {
    const message = (location.state as { notice?: unknown } | null)?.notice;
    return typeof message === "string" ? { tone: "success", message } : null;
  });
  const [syncing, setSyncing] = useState<ReadonlySet<string>>(new Set());
  const [owner, setOwner] = useState<OwnerFilter>(catalog?.owner ?? "all");
  const [text, setText] = useState(catalog?.text ?? "");
  const [attentionOnly, setAttentionOnly] = useState(catalog?.attentionOnly ?? false);
  const [target] = useState(catalog?.target);
  const pendingFocus = useRef(Boolean(target));
  const returnLink = useRef<HTMLAnchorElement>(null);
  const register = useRef<HTMLButtonElement>(null);
  const filter = useRef<HTMLInputElement>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);
  const [action, setAction] = useState<PackageActionTarget | null>(null);
  const [importing, setImporting] = useState<{ name: string; pinsOnBind: boolean } | null>(null);
  const [branching, setBranching] = useState<SkillPackage | null>(null);

  useLayoutEffect(() => {
    if (tab !== "packages" || error) pendingFocus.current = false;
    if (!pendingFocus.current || !packages) return;
    pendingFocus.current = false;
    // A slow response must not move focus away from a control the user has reached.
    if (document.activeElement !== document.body) return;
    const control = target === "register" ? register.current : returnLink.current ?? filter.current;
    control?.focus();
  }, [packages, error, tab, target]);

  const catalogLink = (id: CatalogReturn["target"]) => ({
    ref: target === id ? returnLink : undefined,
    onClick(event: MouseEvent<HTMLAnchorElement>) {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      // Chromium can still send a click after dragging across a link's text.
      const selection = event.detail ? window.getSelection() : null;
      if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) {
        event.preventDefault();
        return;
      }
      remember({ owner, text, attentionOnly, target: id });
    },
  });

  const handleError = useCallback((caught: unknown) => {
    if (caught instanceof ApiError && caught.status === 401) {
      onUnauthorized();
      return;
    }
    setError(caught instanceof Error ? caught.message : String(caught));
  }, [onUnauthorized]);

  const load = useCallback(async () => {
    try {
      const [live, gone] = await Promise.all([fetchSkillPackages(), fetchDeletedSkillPackages()]);
      setPackages(live);
      setDeleted(gone);
      setError(null);
    } catch (caught) {
      handleError(caught);
    }
  }, [handleError]);

  useEffect(() => {
    void load();
  }, [load]);

  const setTab = (next: Tab) => {
    const params = new URLSearchParams(searchParams);
    if (next === "packages") params.delete("tab");
    else params.set("tab", next);
    setSearchParams(params, { replace: true });
  };

  const sync = async (item: SkillPackage, members: readonly SkillPackage[] = [item]) => {
    setSyncing((current) => new Set([...current, ...members.map((member) => member.name)]));
    setNotice(null);
    try {
      const synced = await syncSkillPackage(item.name);
      setNotice(synced.marketplaceSync
        ? marketplaceSyncNotice(synced.marketplaceSync)
        : { tone: "success", message: `${item.name} 已同步到 ${synced.currentSha ? shortVersion(synced.currentSha) : "—"}` });
    } catch (caught) {
      handleError(caught);
    } finally {
      setSyncing((current) => new Set([...current].filter((name) => !members.some((member) => member.name === name))));
      await load();
    }
  };

  const toggleGroup = (groupId: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
      return next;
    });
  };

  const counts = useMemo(() => Object.fromEntries(OWNER_FILTERS.map((filter) =>
    [filter.id, packages?.filter((item) => matchesOwner(item, filter.id)).length ?? 0])) as Record<OwnerFilter, number>, [packages]);
  const attention = useMemo(() => packages?.filter(needsAttention) ?? [], [packages]);
  const visible = useMemo(() => (packages ?? []).filter((item) =>
    matchesOwner(item, owner) && matchesText(item, text) && (!attentionOnly || needsAttention(item))), [packages, owner, text, attentionOnly]);
  const rows = useMemo(() => listRows(visible), [visible]);
  const totals = useMemo(() => ({
    packages: packages?.length ?? 0,
    skills: packages?.reduce((sum, item) => sum + item.skills.length, 0) ?? 0,
  }), [packages]);

  const menuFor = (item: SkillPackage): RowMenuItem[] => [
    ...(item.status === "active" ? [{
      label: "引入到…",
      icon: <Download aria-hidden="true" size={13} />,
      onSelect: () => setImporting({ name: item.name, pinsOnBind: item.scope === "personal" && !item.canManage }),
    }] : []),
    ...(item.canManage && !item.marketplace ? [{ label: "改分支…", icon: <GitBranch aria-hidden="true" size={13} />, onSelect: () => setBranching(item) }] : []),
    ...(canAdmin ? [{
      label: item.status === "active" ? "下架…" : "恢复上架…",
      onSelect: () => setAction({ action: item.status === "active" ? "delist" : "relist", name: item.name }),
    }] : []),
    // A marketplace package is deleted with its group, from the group head (D18).
    ...(item.canManage && !item.marketplace ? [
      { label: "删除…", icon: <Trash2 aria-hidden="true" size={13} />, danger: true, onSelect: () => setAction({ action: "delete", name: item.name }) },
      { label: "永久删除…", danger: true, onSelect: () => setAction({ action: "purge", name: item.name }) },
    ] : []),
  ];

  const packageRow = (item: SkillPackage, inGroup: boolean) => {
    const state = packageState(item, { syncing: syncing.has(item.name) });
    const preview = item.skills.slice(0, 2);
    const failed = Boolean(item.lastError) && !syncing.has(item.name);
    return (
      <li className={item.status === "delisted" ? "skill-pkg-row is-delisted" : "skill-pkg-row"} data-testid="skill-package-row" key={item.name}>
        <Link className="skill-pkg-name" to={skillPackagePath(item.name)}
          aria-labelledby={`skill-title-${item.name}`} draggable={false}
          {...catalogLink(`package:${item.name}`)}>
          <div className="skill-pkg-main">
            <div className="skill-pkg-title">
              <span className="skill-pkg-label" id={`skill-title-${item.name}`}>
                {failed ? <AlertTriangle aria-label="同步失败" className="skill-pkg-alert" size={13} /> : <Package aria-hidden="true" size={13} />}
                {item.name}
              </span>
              {inGroup ? null : <span className={`skill-owner ${item.scope}`} title={item.scope === "group" ? `@${item.owner} 登记` : undefined}>{skillOwnerLabel(item)}</span>}
              {item.scope === "personal" && !item.canManage ? <span className="skill-owner imported">已引入</span> : null}
            </div>
            <div className={item.description ? "skill-pkg-desc" : "skill-pkg-desc muted"} title={item.description ?? undefined}>
              {item.description ?? "（没有描述）"}
            </div>
            <div className="skill-pkg-source">
              {inGroup ? (
                <span className="path">插件 {item.marketplace?.plugin ?? "—"}{item.subdir ? ` · /${item.subdir}` : ""}</span>
              ) : (
                <>
                  <span className={`skill-kind ${item.kind}`}>{item.kind}</span>
                  <span className="path" title={item.location}>{compactLocation(item)}</span>
                  {item.ref ? <span className="ref">@{item.ref}</span> : null}
                  {item.subdir ? <span className="path">/{item.subdir}</span> : null}
                </>
              )}
            </div>
          </div>
          <div className="skill-pkg-skills">
            {item.skills.length > 0 ? (
              <>
                <span className="count">{item.skills.length} 个技能</span>
                <span className="chips">
                  {preview.map((skill) => <span className="as-alias" key={skill.name} title={skill.description ?? skill.name}>{skill.name}</span>)}
                </span>
                {item.skills.length > preview.length ? <span className="more">+{item.skills.length - preview.length}</span> : null}
              </>
            ) : <span className="count muted">同步后显示</span>}
          </div>
          <div className="skill-pkg-version">
            {item.currentSha ? <code>{shortVersion(item.currentSha)}</code> : <span className="muted">—</span>}
            <span>{versionRule(item)}</span>
          </div>
          <div className="skill-pkg-status">
            <span className={`status-chip ${state.tone}`}>{state.label}</span>
            <span className={state.tone === "sync_failed" ? "err-line" : undefined} title={item.lastError ?? undefined}>
              {state.tone === "sync_failed" && item.lastError ? firstLine(item.lastError) : state.detail}
            </span>
            {item.warnings.length > 0 ? <span className="warn-line">{item.warnings.length} 条警告</span> : null}
          </div>
        </Link>
        <div className="skill-pkg-bindings">
          {(item.referenceCount ?? 0) > 0
            ? <Link {...catalogLink(`bindings:${item.name}`)} to={`${skillPackagePath(item.name)}?tab=bindings`}>{item.referenceCount} 处</Link>
            : <span className="muted">—</span>}
        </div>
        <div className="skill-pkg-actions">
          {item.canManage && item.status === "active" && !inGroup ? (
            <button className="btn btn-sm" disabled={syncing.has(item.name)} onClick={() => void sync(item)} type="button">
              {syncing.has(item.name) ? "同步中" : failed ? "重试" : "同步"}
            </button>
          ) : null}
          <RowMenu
            hint={item.canManage ? undefined : item.scope === "global" ? "由系统管理员管理" : "需要管理权限"}
            items={menuFor(item)}
            label={`${item.name} 更多操作`}
          />
        </div>
      </li>
    );
  };

  const groupBlock = (groupId: string, members: SkillPackage[]) => {
    const first = members[0]!;
    const marketplace = first.marketplace!;
    const open = !collapsed.has(groupId);
    // Group actions act on the whole registration on the server (D18), so
    // they are built from every member, not just those the filters left visible.
    const wholeGroup = (packages ?? []).filter((item) => item.marketplace?.groupId === groupId);
    const groupTarget = { marketplaceName: marketplace.name, members: wholeGroup.map((item) => item.name) };
    const canManage = wholeGroup.every((item) => item.canManage);
    const busy = wholeGroup.some((item) => syncing.has(item.name));
    const failed = members.filter((item) => item.lastError && !syncing.has(item.name)).length;
    const skills = members.reduce((sum, item) => sum + item.skills.length, 0);
    const total = wholeGroup.length;
    const bodyId = `skill-mkt-${groupId}`;
    const menu: RowMenuItem[] = [
      ...(canManage ? [
        { label: `删除全部 ${total} 个包…`, icon: <Trash2 aria-hidden="true" size={13} />, danger: true,
          onSelect: () => setAction({ action: "delete", name: first.name, group: groupTarget }) },
        { label: "永久删除整组…", danger: true,
          onSelect: () => setAction({ action: "purge", name: first.name, group: groupTarget }) },
      ] : []),
    ];
    return (
      <li className="skill-mkt-group" data-testid="skill-marketplace-group" key={groupId}>
        <div className="skill-mkt-head">
          <button aria-controls={bodyId} aria-expanded={open} className="skill-mkt-toggle" onClick={() => toggleGroup(groupId)} type="button">
            <ChevronDown aria-hidden="true" className="chev" size={14} />
            <Boxes aria-hidden="true" size={14} />
            <strong>{marketplace.name}</strong>
            <span className="skill-mkt-tag">marketplace</span>
          </button>
          <span className={`skill-owner ${first.scope}`}>{skillOwnerLabel(first)}</span>
          <div className="skill-mkt-meta">
            <span className={`skill-kind ${first.kind}`}>{first.kind}</span>
            <span className="src" title={first.location}>{compactLocation(first)}</span>
            {first.ref ? <span className="src">@{first.ref}</span> : null}
            <span className="sep">·</span>
            <span>{members.length === total ? `${total} 个包` : `${members.length} / ${total} 个包`} · {skills} 个技能</span>
            {failed > 0 ? <><span className="sep">·</span><span className="bad">{failed} 个同步失败</span></> : null}
            {busy ? <><span className="sep">·</span><span className="busy">同步中</span></> : null}
          </div>
          <div className="skill-mkt-actions">
            {canManage ? (
              <>
                <button className="btn btn-sm" disabled={busy} onClick={() => void sync(first, wholeGroup)} type="button">
                  <RefreshCw aria-hidden="true" size={12} />
                  {busy ? "同步中" : "同步全部"}
                </button>
                <button className="btn btn-sm" disabled={busy} onClick={() => setBranching(first)} type="button">
                  <GitBranch aria-hidden="true" size={12} />
                  改分支
                </button>
              </>
            ) : null}
            <RowMenu items={menu} label={`marketplace ${marketplace.name} 更多操作`} />
          </div>
        </div>
        {open ? (
          <ul className="skill-mkt-body" id={bodyId}>
            {members.map((item) => packageRow(item, true))}
          </ul>
        ) : (
          <div className="skill-mkt-collapsed" id={bodyId}>
            {members.map((item) => <Link className="as-alias" key={item.name} {...catalogLink(`package:${item.name}`)}
              to={skillPackagePath(item.name)}>{item.name}</Link>)}
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="skill-packages-view" onFocusCapture={() => { pendingFocus.current = false; }}>
      <div aria-label="技能包页签" className="skill-page-tabs" role="tablist">
        <button aria-selected={tab === "packages"} className="detail-tab" onClick={() => setTab("packages")} role="tab" type="button">
          技能包 <span className="tab-count">{totals.packages}</span>
        </button>
        <button aria-selected={tab === "discover"} className="detail-tab" onClick={() => setTab("discover")} role="tab" type="button">
          发现
        </button>
        {deleted.length > 0 || tab === "deleted" ? (
          <button aria-selected={tab === "deleted"} className="detail-tab" onClick={() => setTab("deleted")} role="tab" type="button">
            已删除 <span className="tab-count">{deleted.length}</span>
          </button>
        ) : null}
      </div>

      <div className="artifact-feedback" aria-live="polite">
        {error ? (
          <div className="notice error" role="alert">
            <span>{error}</span>
            <button className="text-button" onClick={() => void load()} type="button">刷新列表</button>
          </div>
        ) : null}
        {notice ? <div className={`notice ${notice.tone}`}>{notice.message}</div> : null}
      </div>

      {tab === "discover" ? (
        <DiscoverTab
          listed={new Set(packages?.map((item) => item.name) ?? [])}
          onImport={(name, pinsOnBind) => setImporting({ name, pinsOnBind })}
          onUnauthorized={onUnauthorized}
        />
      ) : tab === "deleted" ? (
        <section className="panel" aria-labelledby="skill-deleted-heading">
          <div className="panel-head">
            <div>
              <h2 id="skill-deleted-heading">已删除的包</h2>
              <p>删除后包名保留 30 天，期间任何人都不能用这个名字重新登记。只列出你能管理的包；需要立刻释放包名时可以永久删除。</p>
            </div>
            <span className="cnt">{deleted.length} 个</span>
          </div>
          {deleted.length === 0 ? <EmptyPanel label="没有已删除的包" /> : (
            <ul className="skill-deleted-list">
              {deleted.map((item) => (
                <li className="skill-deleted-row" key={item.name}>
                  <div className="skill-pkg-main">
                    <code className="skill-pkg-name-static">{item.name}</code>
                    <div className="skill-pkg-source">
                      <span className={`skill-kind ${item.kind}`}>{item.kind}</span>
                      <span className="path" title={item.location}>{compactLocation(item)}{item.ref ? `@${item.ref}` : ""}</span>
                    </div>
                  </div>
                  <span className={`skill-owner ${item.scope}`}>{skillOwnerLabel(item)}</span>
                  <span className="status-chip deleted">已删除</span>
                  <div className="skill-retention">
                    <div aria-hidden="true" className="skill-retention-bar"><i style={{ width: `${Math.round(reservationProgress(item.deletedAt!) * 100)}%` }} /></div>
                    <span>
                      {item.deletedAt ? `${dateTimeFormatter.format(new Date(item.deletedAt))} 删除 · 包名保留到 ${reservedUntil(item.deletedAt).toLocaleDateString("zh-CN")}` : "—"}
                    </span>
                  </div>
                  <div className="skill-deleted-actions">
                    <button
                      aria-label={`永久删除 ${item.name}`}
                      className="btn btn-sm btn-danger"
                      onClick={() => setAction({ action: "purge", name: item.name, alreadyDeleted: true })}
                      type="button"
                    >
                      永久删除…
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : (
        <>
          <div className="skill-toolbar">
            <button className="btn btn-primary" ref={register} onClick={() => {
              remember({ owner, text, attentionOnly, target: "register" });
              navigate("/skills/new");
            }} type="button">
              <Plus aria-hidden="true" size={13} />
              登记技能包
            </button>
            <label className="skill-filter">
              <Search aria-hidden="true" size={13} />
              <input
                aria-label="过滤技能包"
                className="input"
                ref={filter}
                onChange={(event) => setText(event.target.value)}
                placeholder="过滤包名、技能名、描述"
                type="search"
                value={text}
              />
            </label>
            <span className="skill-toolbar-spacer" />
            <button
              aria-pressed={attentionOnly}
              className="skill-attention-toggle"
              disabled={attention.length === 0 && !attentionOnly}
              onClick={() => setAttentionOnly((current) => !current)}
              type="button"
            >
              <AlertTriangle aria-hidden="true" size={13} />
              只看需要处理
              <span className="seg-count">{attention.length}</span>
            </button>
          </div>

          {attention.length > 0 ? (
            <div className="notice warning skill-attention" data-testid="skill-attention" role="status">
              <AlertTriangle aria-hidden="true" size={15} />
              <div>
                <strong>{attention.length} 项需要处理</strong>
                <ul>
                  {attention.map((item) => (
                    <li key={item.name}>
                      <code>{item.name}</code>
                      {item.lastError
                        ? ` 同步失败：${firstLine(item.lastError)}${item.currentSha ? `，仍在使用 ${shortVersion(item.currentSha)}` : ""}`
                        : item.status === "delisted"
                          ? ` 已被管理员下架，仍被 ${item.referenceCount ?? 0} 处绑定，那些槽位现在使用通用方法`
                          : ` 有新版本 ${item.currentSha ? shortVersion(item.currentSha) : ""}，${item.outdatedPinCount} 处还锁定在旧版本`}
                      <Link {...catalogLink(`attention:${item.name}`)} to={`${skillPackagePath(item.name)}${item.lastError ? "" : "?tab=bindings"}`}>
                        {item.lastError ? "查看错误" : item.status === "delisted" ? "去换绑" : "去升级"}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}

          {packages && packages.length > 0 && packages.every((item) => (item.referenceCount ?? 0) === 0) ? (
            <div className="notice info-notice" role="note">
              这些技能还没有在任何槽位生效。在「项目 → 管理项目与群组」选择范围，或打开「系统管理」，将技能绑定到槽位或添加为按需技能。
              <Link state={{ settingsReturn: { pathname: location.pathname, search: location.search, hash: location.hash } }}
                to="/projects/manage#skill-binding">去绑定</Link>
            </div>
          ) : null}

          <section className="panel skill-list-panel" aria-labelledby="skill-list-heading">
            <div className="panel-head">
              <h2 id="skill-list-heading">技能包</h2>
              <span className="cnt">{packages ? `${totals.packages} 个包 · ${totals.skills} 个技能` : "—"}</span>
              <div aria-label="按归属筛选" className="segmented" role="group">
                {OWNER_FILTERS.map((filter) => (
                  <button
                    aria-pressed={owner === filter.id}
                    className={owner === filter.id ? "selected" : undefined}
                    key={filter.id}
                    onClick={() => setOwner(filter.id)}
                    type="button"
                  >
                    {filter.label}
                    <span className="seg-count">{counts[filter.id]}</span>
                  </button>
                ))}
              </div>
              <button aria-label="刷新技能包" className="icon-button" onClick={() => void load()} type="button">
                <RefreshCw aria-hidden="true" size={15} />
              </button>
            </div>
            {packages === null ? <LoadingPanel label="加载技能包" /> : packages.length === 0 ? (
              <div className="empty-state">
                <Package aria-hidden="true" size={26} />
                <div className="empty-title">还没有技能包</div>
                <div className="empty-hint">技能包是包含 <code>skills/&lt;名&gt;/SKILL.md</code> 的 git 仓库或 npm 包。登记并同步后，到项目或 group 的「槽位技能」里绑定才会生效。</div>
                <div className="skill-empty-actions">
                  <button className="btn btn-primary" onClick={() => navigate("/skills/new")} type="button"><Plus aria-hidden="true" size={13} />登记技能包</button>
                  <button className="btn" onClick={() => setTab("discover")} type="button"><Search aria-hidden="true" size={13} />发现公开的包</button>
                </div>
              </div>
            ) : rows.length === 0 ? (
              <EmptyPanel label="没有符合筛选的包" hint="换个关键字或归属，或到「发现」页签搜索所有公开技能。" />
            ) : (
              <>
                <div aria-hidden="true" className="skill-pkg-cols"><span>包</span><span>技能</span><span>版本</span><span>状态</span><span>绑定</span><span /></div>
                <ul className="skill-pkg-list">
                  {rows.map((row) => row.kind === "group" ? groupBlock(row.groupId, row.members) : packageRow(row.item, false))}
                </ul>
              </>
            )}
          </section>
        </>
      )}

      {action ? (
        <PackageActionDialog
          onClose={() => setAction(null)}
          onDone={(message) => {
            setAction(null);
            setNotice({ tone: "success", message });
            void load();
          }}
          onUnauthorized={onUnauthorized}
          target={action}
        />
      ) : null}
      {importing ? (
        <ImportDialog
          name={importing.name}
          onClose={() => setImporting(null)}
          onDone={(message) => {
            setImporting(null);
            setNotice({ tone: "success", message });
            void load();
          }}
          onUnauthorized={onUnauthorized}
          pinsOnBind={importing.pinsOnBind}
          userId={userId}
        />
      ) : null}
      {branching ? (
        <BranchDialog
          item={branching}
          onClose={() => setBranching(null)}
          onDone={(message) => {
            setBranching(null);
            setNotice({ tone: "success", message });
            void load();
          }}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
    </div>
  );
}
