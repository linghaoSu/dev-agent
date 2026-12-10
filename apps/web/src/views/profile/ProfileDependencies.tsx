/**
 * Project profile overview and dependency details include the ③
 * dependency and ④ breaking-change cards of the overview, the dependency page
 * and the change-notice page (drafts edited and published by Maintainers).
 */
import { Fragment, useCallback, useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";

import type { ChangeNoticeItem, ChangeNoticeRecord, ProjectDependencyOverview } from "@ci-agent/shared";
import {
  ApiError,
  fetchProfileDependencies,
  fetchProfileDownstream,
  fetchProfileNotices,
  generateProfileNotice,
  scanProfileDependencies,
  updateProfileNotice,
  type ProfileDownstreamDetail,
  type ProfileNoticesView,
} from "../../api.ts";
import { InlineNotice } from "../../components/ui/inline-notice.tsx";
import type { ProfileContext } from "./ProjectProfileView.tsx";

const CHANGE_LABEL: Record<string, string> = {
  removed: "删除",
  signature: "签名变化",
  endpoint: "接口地址",
  constraint: "校验收紧",
  props: "props 变化",
  default: "默认值变化",
};
const STATUS_LABEL: Record<ChangeNoticeRecord["status"], string> = { draft: "草稿 · 待确认", published: "已发布", withdrawn: "已撤回" };

const messageOf = (caught: unknown, fallback: string) => (caught instanceof ApiError || caught instanceof Error ? caught.message : fallback);
const shortTime = (iso: string | null | undefined) => (iso ? iso.slice(0, 16).replace("T", " ") : "—");

function useLoad<T>(load: () => Promise<T>): { data: T | null; error: string | null; reload: () => Promise<void> } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setData(await load());
      setError(null);
    } catch (caught) {
      setError(messageOf(caught, "读取失败"));
    }
  }, [load]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, reload };
}

function ChangeBadge({ change }: { change: string }) {
  return <span className={`pp-badge pp-chg pp-chg-${change}`}>{CHANGE_LABEL[change] ?? change}</span>;
}

function EffectBadge({ effect }: { effect: string }) {
  return effect === "deploy" ? <span className="pp-badge pp-chg pp-chg-removed">部署即生效</span> : <span className="pp-badge pp-chg pp-chg-default">升级依赖时</span>;
}

// ---------------------------------------------------------------------------
// Overview cards
// ---------------------------------------------------------------------------

export function DependencyCard({ context }: { context: ProfileContext }) {
  const { projectId, profile } = context;
  const load = useCallback(() => fetchProfileDependencies(projectId), [projectId]);
  const { data, error } = useLoad(load);
  return (
    <section className="pp-card">
      <div className="pp-card-head">
        <h2><span className="pp-num">③</span>依赖关系</h2>
        <span className="pp-when">{data?.scan.lastScannedAt ? `上次扫描 ${shortTime(data.scan.lastScannedAt)}` : "尚未扫描"}</span>
      </div>
      {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
      {data ? (
        <>
          <div className="pp-stats">
            <div className="pp-stat"><b>{data.published.length}</b><span>发布的包</span></div>
            <div className="pp-stat"><b>{data.upstream.length}</b><span>上游内部包</span></div>
            <div className="pp-stat"><b>{data.downstream.length + data.hiddenDownstream}</b><span>下游项目</span></div>
            <div className={data.scan.noAccess > 0 ? "pp-stat warn" : "pp-stat mut"}><b>{data.scan.noAccess}</b><span>bot 无权限未扫</span></div>
          </div>
          {data.downstream.length + data.hiddenDownstream > 0 ? (
            <div className="pp-mini">
              {data.downstream.slice(0, 3).map((row) => (
                <Link key={row.projectId} to={`/profile/${projectId}/dependencies`}>
                  <span className="pp-mini-title"><code>{row.path}</code></span>
                  <span className="pp-when">{row.packages.join(", ")}</span>
                </Link>
              ))}
              {data.hiddenDownstream > 0 ? <span className="pp-mini-hidden">另有 {data.hiddenDownstream} 个你无权查看的项目</span> : null}
            </div>
          ) : (
            <p className="pp-note">{data.scan.lastScannedAt ? "没有已集成项目依赖本项目发布的包。" : "首次扫描在每日巡扫时进行。"}</p>
          )}
        </>
      ) : null}
      <div className="pp-card-foot">
        <Link className="text-button" to={`/profile/${projectId}/dependencies`}>查看依赖</Link>
        {profile.role === "maintainer" && data?.scan.integrated ? <ScanButton projectId={projectId} /> : null}
      </div>
    </section>
  );
}

export function BreakingCard({ context }: { context: ProfileContext }) {
  const { projectId, profile } = context;
  const load = useCallback(() => fetchProfileNotices(projectId), [projectId]);
  const { data, error } = useLoad(load);
  const drafts = data?.own.filter((notice) => notice.status === "draft") ?? [];
  return (
    <section className="pp-card">
      <div className="pp-card-head"><h2><span className="pp-num">④</span>breaking change 影响</h2></div>
      {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
      {data ? (
        <>
          <div className="pp-stats">
            <div className="pp-stat"><b>{data.generatable.length}</b><span>有下游影响的 MR</span></div>
            <div className={drafts.length > 0 ? "pp-stat warn" : "pp-stat mut"}><b>{drafts.length}</b><span>草稿待确认</span></div>
            <div className="pp-stat ok"><b>{data.own.filter((notice) => notice.status === "published").length}</b><span>已发布须知</span></div>
            <div className="pp-stat"><b>{data.inbox.length}</b><span>上游发来</span></div>
          </div>
          {data.own.length > 0 ? (
            <div className="pp-mini">
              {data.own.slice(0, 3).map((notice) => (
                <Link key={notice.id} to={`/profile/${projectId}/notices`}>
                  <span className="pp-mini-title">!{notice.mergeRequestIid} {notice.summary}</span>
                  <span className={`pp-badge pp-notice-${notice.status}`}>{STATUS_LABEL[notice.status]}</span>
                </Link>
              ))}
            </div>
          ) : (
            <p className="pp-note">MR 修改了被下游使用的接口并合入后，这里会出现变更须知草稿。</p>
          )}
        </>
      ) : null}
      <div className="pp-card-foot">
        <Link className="text-button" to={`/profile/${projectId}/notices`}>变更须知</Link>
        {drafts.length > 0 && profile.role === "maintainer" ? <Link className="text-button" to={`/profile/${projectId}/notices`}>确认草稿 !{drafts[0]!.mergeRequestIid}</Link> : null}
      </div>
    </section>
  );
}

function ScanButton({ projectId, onDone }: { projectId: string; onDone?: () => void }) {
  const [state, setState] = useState<{ busy: boolean; message?: string; tone?: "success" | "error" }>({ busy: false });
  const scan = async () => {
    setState({ busy: true });
    try {
      const result = await scanProfileDependencies(projectId);
      setState({ busy: false, tone: "success", message: result.created ? "已入队扫描（本项目及其下游）" : "已有一个扫描在排队" });
      onDone?.();
    } catch (caught) {
      setState({ busy: false, tone: "error", message: messageOf(caught, "无法触发扫描") });
    }
  };
  return (
    <>
      <button className="text-button" disabled={state.busy} onClick={scan} type="button">{state.busy ? "提交中…" : "立即扫描"}</button>
      {state.message ? <span className={state.tone === "error" ? "pp-when pp-danger" : "pp-when"}>{state.message}</span> : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Dependency page
// ---------------------------------------------------------------------------

export function DependenciesPage({ context }: { context: ProfileContext }) {
  const { projectId, profile } = context;
  const load = useCallback(() => fetchProfileDependencies(projectId), [projectId]);
  const { data, error, reload } = useLoad(load);
  if (error) return <InlineNotice tone="error" title="读取失败">{error}</InlineNotice>;
  if (!data) return <p className="pp-note">读取中…</p>;
  const scanned = Boolean(data.scan.lastScannedAt);
  return (
    <div className="pp-deps">
      {profile.role !== "maintainer" ? <InlineNotice tone="info">扫描只有 Maintainer 能触发；下游列表只显示你能读代码的项目。</InlineNotice> : null}
      <section className="settings-card pp-deps-card">
        <div className="pp-scan-strip">
          <span>扫描范围 <b>{data.scan.projects}</b> 个项目（已集成项目及其直接上游）</span>
          <span>上次 <b>{shortTime(data.scan.lastScannedAt)}</b></span>
          <span className="pp-spacer" />
          {profile.role === "maintainer" && data.scan.integrated ? <ScanButton projectId={projectId} onDone={() => void reload()} /> : null}
          {!data.scan.integrated ? <span className="pp-when">未集成：只作为上游在每日巡扫时更新</span> : null}
        </div>
        {data.scan.noAccess > 0 ? (
          <InlineNotice tone="warning">
            扫描范围内有 {data.scan.noAccess} 个项目 bot 没有读权限，未能扫描。把 bot 以 Reporter 加到这些项目或它们的 group 即可。
          </InlineNotice>
        ) : null}
        {!scanned ? <p className="pp-empty">还没有扫描过依赖。每日巡扫会自动进行{profile.role === "maintainer" ? "，也可以现在就扫描本项目" : ""}。</p> : null}
        {data.apiRoots.length > 0 ? (
          <div className="pp-deps-block">
            <h3>接口根</h3>
            {data.apiRoots.map((root) => (
              <dl className="pp-kv" key={root.id}>
                <dt>proto 目录</dt><dd><code>{root.rootPath || "."}/</code></dd>
                <dt>生成</dt><dd>{root.goModule ? <><code>{root.goModule}</code>（Go）</> : null} {root.npmPackages.map((name) => <Fragment key={name}><code>{name}</code>（TS 客户端） </Fragment>)}</dd>
              </dl>
            ))}
          </div>
        ) : null}
        <div className="pp-deps-block">
          <h3>本项目发布的包 <span className="pp-count">{data.published.length}</span></h3>
          {data.published.length === 0 ? <p className="pp-empty">{scanned ? "本项目没有发布包（没有带 name 的 package.json、没有被他人 require 的 go.mod）。" : "—"}</p> : (
            <table className="pp-table">
              <thead><tr><th>包</th><th>清单</th><th>版本</th><th className="num">下游项目</th></tr></thead>
              <tbody>
                {data.published.map((pkg) => (
                  <tr key={pkg.id}>
                    <td><code>{pkg.packageName}</code> <span className="pp-badge">{pkg.ecosystem === "go" ? "Go" : "npm"}</span>{pkg.role === "mirror" ? <span className="pp-badge">镜像</span> : null}{!pkg.primary ? <span className="pp-badge pp-flag">同名包冲突</span> : null}</td>
                    <td><code className="pp-muted">{pkg.manifestPath}</code></td>
                    <td>{pkg.version ?? "—"}</td>
                    <td className="num">{pkg.consumers}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-label"><h3>上游 · 本项目依赖的内部包</h3><p>只列已扫描项目发布的包；外部包不入库。</p></div>
        <div className="settings-card">
          {data.upstream.length === 0 ? <p className="pp-empty">没有依赖已扫描项目发布的包。</p> : (
            <table className="pp-table">
              <thead><tr><th>包</th><th>版本约束</th><th>所在清单</th><th>提供方项目</th></tr></thead>
              <tbody>
                {data.upstream.map(({ dependency, providerPath, providerVisibility }) => (
                  <tr key={dependency.id}>
                    <td><code>{dependency.packageName}</code> <span className="pp-badge">{dependency.ecosystem === "go" ? "Go" : "npm"}</span></td>
                    <td><code>{dependency.versionSpec}</code><div className="pp-when">{dependency.depKind}</div></td>
                    <td><code className="pp-muted">{dependency.manifestPath}</code></td>
                    <td>{providerPath ? <><code>{providerPath}</code> <span className="pp-when">{providerVisibility}</span></> : <span className="pp-when">你无权查看</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="settings-section">
        <div className="settings-label"><h3>下游 · 依赖本项目的项目</h3><p>点击行展开到接口与字段；样例位置来自该项目默认分支的代码索引。</p></div>
        <div className="settings-card">
          {data.downstream.length === 0 && data.hiddenDownstream === 0 ? <p className="pp-empty">没有已集成项目依赖本项目发布的包（未集成的下游不在扫描范围内）。</p> : null}
          {data.downstream.length > 0 ? <DownstreamTable data={data} projectId={projectId} /> : null}
          {data.hiddenDownstream > 0 ? <p className="pp-hidden-row">另有 {data.hiddenDownstream} 个你无权查看的项目。项目名对你隐藏；要查看请向对应项目申请 Reporter 权限。</p> : null}
        </div>
      </section>
    </div>
  );
}

function DownstreamTable({ data, projectId }: { data: ProjectDependencyOverview; projectId: string }) {
  const [open, setOpen] = useState<Record<number, ProfileDownstreamDetail | "loading" | string>>({});
  const toggle = async (consumerId: number) => {
    if (open[consumerId]) {
      setOpen(({ [consumerId]: _drop, ...rest }) => rest);
      return;
    }
    setOpen((current) => ({ ...current, [consumerId]: "loading" }));
    // A row collapsed while loading stays collapsed: the answer only fills a row still waiting for it.
    const settle = (value: ProfileDownstreamDetail | string) =>
      setOpen((current) => (current[consumerId] === "loading" ? { ...current, [consumerId]: value } : current));
    try {
      settle(await fetchProfileDownstream(projectId, consumerId));
    } catch (caught) {
      settle(messageOf(caught, "无法读取引用明细"));
    }
  };
  return (
    <table className="pp-table pp-downstream">
      <thead><tr><th aria-label="展开" /><th>项目</th><th>依赖的包</th><th>版本约束</th><th>扫描于</th></tr></thead>
      <tbody>
        {data.downstream.map((row) => {
          const state = open[row.projectId];
          return (
            <Fragment key={row.projectId}>
              <tr className="pp-clickable" onClick={() => void toggle(row.projectId)}>
                <td><span className={state ? "pp-caret open" : "pp-caret"}>›</span></td>
                <td><code>{row.path}</code> <span className="pp-when">{row.visibility}</span></td>
                <td>{row.packages.map((name) => <code key={name}>{name} </code>)}</td>
                <td><code>{row.versionSpecs.join(", ")}</code></td>
                <td className="pp-when">{shortTime(row.scannedAt)}</td>
              </tr>
              {state ? (
                <tr className="pp-expand-row">
                  <td colSpan={5}>
                    {typeof state === "object" && state.symbols.length > 0 && state.symbolsCover === false ? <p className="pp-when">新加入的依赖还没有符号级扫描结果，下面只是已扫描部分的引用（下次巡扫后补全）。</p> : null}
                    {state === "loading" ? <p className="pp-when">读取中…</p> : typeof state === "string" ? <p className="pp-danger">{state}</p> : state.symbols.length === 0 ? (
                      <p className="pp-when">{state.symbolStatus === "ok" && state.symbolsCover !== false ? "默认分支没有引用本项目的导出。" : "还没有覆盖本项目包的符号级扫描结果（下次巡扫后补上）。"}</p>
                    ) : (
                      <div className="pp-sym-list">
                        {state.symbols.map((symbol) => (
                          <div className="pp-sym" key={`${symbol.packageName}|${symbol.entry}|${symbol.exportName}`}>
                            {/* Same-named exports of two entries (`./button`, `./modal`) told apart, in the name's own cell. */}
                            <span style={{ overflowWrap: "anywhere", minWidth: 0 }}><code>{symbol.exportName}</code> <span className="pp-when">{symbol.packageName}{symbol.entry !== "." ? symbol.entry.slice(1) : ""}</span></span>
                            <span className="pp-when">{symbol.precision === "field" ? "字段" : symbol.precision === "text" ? "URL 文本" : "接口 / 符号"} · {symbol.count} 处</span>
                            <div className="pp-samples">
                              {symbol.samples.slice(0, 3).map((sample) => <code key={`${sample.path}:${sample.line}`}>{sample.path}:{sample.line}</code>)}
                              {symbol.count > Math.min(3, symbol.samples.length) ? <span className="pp-when">… 另 {symbol.count - Math.min(3, symbol.samples.length)} 处</span> : null}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

// ---------------------------------------------------------------------------
// Change notices
// ---------------------------------------------------------------------------

export function NoticesPage({ context }: { context: ProfileContext }) {
  const { projectId } = context;
  const load = useCallback(() => fetchProfileNotices(projectId), [projectId]);
  const { data, error, reload } = useLoad(load);
  const [tab, setTab] = useState<"own" | "inbox">("own");
  if (error) return <InlineNotice tone="error" title="读取失败">{error}</InlineNotice>;
  if (!data) return <p className="pp-note">读取中…</p>;
  return (
    <div className="pp-notices">
      <p className="pp-lead">后端 MR 合入后，若改了被下游使用的接口，agent 自动生成迁移说明草稿（线上协议与客户端升级两段）；Maintainer 确认后发布，下游 review / fix 触及相关接口或升级依赖时作为上游上下文注入。</p>
      <div className="pp-chips" role="tablist">
        <button aria-selected={tab === "own"} className={tab === "own" ? "on" : ""} onClick={() => setTab("own")} role="tab" type="button">本项目发布的 <span className="pp-count">{data.own.length}</span></button>
        <button aria-selected={tab === "inbox"} className={tab === "inbox" ? "on" : ""} onClick={() => setTab("inbox")} role="tab" type="button">上游发来的 <span className="pp-count">{data.inbox.length}</span></button>
      </div>
      {tab === "own" ? <OwnNotices data={data} projectId={projectId} reload={reload} /> : <InboxNotices data={data} />}
    </div>
  );
}

function OwnNotices({ data, projectId, reload }: { data: ProfileNoticesView; projectId: string; reload: () => Promise<void> }) {
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const withNotice = new Set(data.own.map((notice) => notice.mergeRequestIid));
  // Downstream reads only the latest published-or-withdrawn revision per MR and package; older
  // published ones are marked replaced and offer no withdraw that would change nothing.
  const superseded = new Set<string>();
  const latest = new Map<string, ChangeNoticeRecord>();
  for (const notice of data.own) {
    if (notice.status === "draft") continue;
    const key = `${notice.mergeRequestIid}\t${notice.packageName}`;
    const seen = latest.get(key);
    if (!seen || (notice.publishedAt ?? notice.createdAt) > (seen.publishedAt ?? seen.createdAt)) latest.set(key, notice);
  }
  for (const notice of data.own) {
    if (notice.status === "published" && latest.get(`${notice.mergeRequestIid}\t${notice.packageName}`) !== notice) superseded.add(notice.id);
  }
  const generate = async (iid: number) => {
    try {
      const result = await generateProfileNotice(projectId, iid);
      setMessage({ tone: "success", text: result.created ? `已入队为 !${iid} 生成草稿，完成后刷新可见` : `!${iid} 的草稿已在生成中` });
    } catch (caught) {
      setMessage({ tone: "error", text: messageOf(caught, "无法生成草稿") });
    }
  };
  const groups: Array<[ChangeNoticeRecord["status"], string]> = [["draft", "草稿 · 待 Maintainer 确认"], ["published", "已发布"], ["withdrawn", "已撤回"]];
  return (
    <>
      {!data.canEdit ? <InlineNotice tone="info">只有 Maintainer 能编辑、发布或撤回变更须知；草稿对你只读。</InlineNotice> : null}
      {message ? <InlineNotice tone={message.tone === "error" ? "error" : "success"}>{message.text}</InlineNotice> : null}
      {data.canEdit && data.generatable.length > 0 ? (
        <section className="settings-card pp-generate">
          <span>有下游影响的 MR：</span>
          {data.generatable.map((entry) => (
            <button className="text-button" key={entry.mergeRequestIid} onClick={() => void generate(entry.mergeRequestIid)} type="button">
              {withNotice.has(entry.mergeRequestIid) ? "重新生成" : "生成草稿"} !{entry.mergeRequestIid}（{entry.changes} 个变化）
            </button>
          ))}
        </section>
      ) : null}
      {groups.map(([status, label]) => {
        const list = data.own.filter((notice) => notice.status === status);
        return (
          <section className="settings-section" key={status}>
            <div className="settings-label"><h3>{label}</h3><p>{list.length} 条</p></div>
            {list.length === 0 ? <div className="settings-card"><p className="pp-empty">暂无</p></div> : list.map((notice) => (
              <NoticeCard canEdit={data.canEdit} key={notice.id} notice={notice} onSaved={() => void reload()} projectId={projectId} superseded={superseded.has(notice.id)} />
            ))}
          </section>
        );
      })}
    </>
  );
}

function NoticeCard({ notice, canEdit, projectId, onSaved, superseded = false }: { notice: ChangeNoticeRecord; canEdit: boolean; projectId: string; onSaved: () => void; superseded?: boolean }) {
  const { hash } = useLocation();
  const anchor = `notice-${notice.id}`;
  useEffect(() => {
    if (hash === `#notice-${encodeURIComponent(notice.id)}`) document.getElementById(anchor)?.focus();
  }, [anchor, hash, notice.id]);
  const editable = canEdit && notice.status === "draft";
  const [summary, setSummary] = useState(notice.summary);
  const [version, setVersion] = useState(notice.version ?? "");
  const [items, setItems] = useState<ChangeNoticeItem[]>(notice.items);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Reset only when this notice changed on the server: saving another draft reloads the list,
  // and must not wipe this one's unsaved edits.
  useEffect(() => {
    setSummary(notice.summary);
    setVersion(notice.version ?? "");
    setItems(notice.items);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notice.id, notice.updatedAt]);
  const edits = () => ({
    summary,
    version: version.trim() || null,
    // By changeId when the item has one: one RPC changed twice is two items (server matches by it).
    items: items.map((item) => ({ ...(item.changeId ? { changeId: item.changeId } : {}), exportName: item.exportName, ...(item.wire ? { wire: item.wire } : {}), ...(item.upgrade ? { upgrade: item.upgrade } : {}), ...(item.examples ? { examples: item.examples } : {}) })),
  });
  const act = async (patch: Parameters<typeof updateProfileNotice>[2]) => {
    setBusy(true);
    setError(null);
    try {
      // The revision on screen: a draft regenerated meanwhile answers 409 instead of being published unseen.
      await updateProfileNotice(projectId, notice.id, { ...patch, expectedUpdatedAt: notice.updatedAt });
      onSaved();
    } catch (caught) {
      setError(messageOf(caught, "保存失败"));
    } finally {
      setBusy(false);
    }
  };
  const setItem = (index: number, patch: Partial<ChangeNoticeItem>) => setItems((current) => current.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  return (
    <article className="settings-card pp-notice" id={anchor} tabIndex={-1}>
      <div className="pp-notice-head">
        <span className={`pp-badge pp-notice-${notice.status}`}>{STATUS_LABEL[notice.status]}</span>
        {superseded ? <span className="pp-badge pp-notice-withdrawn">已被新修订替代</span> : null}
        <code>{notice.packageName}</code>
        {notice.goModule && notice.goModule !== notice.packageName ? <code>{notice.goModule}</code> : null}
        <span className="pp-when">!{notice.mergeRequestIid} · 影响 {notice.impact.projects} 个下游项目、{notice.impact.references} 处引用（生成时）</span>
        <span className="pp-spacer" />
        <span className="pp-when">{notice.status === "published" ? `发布于 ${shortTime(notice.publishedAt)}` : notice.status === "withdrawn" ? `撤回于 ${shortTime(notice.withdrawnAt)}` : `更新于 ${shortTime(notice.updatedAt)}`}</span>
      </div>
      {error ? <InlineNotice tone="error">{error}</InlineNotice> : null}
      <div className="pp-form-row">
        <label className="pp-field pp-grow">
          <span>摘要（下游 prompt 里作为标题）</span>
          <input disabled={!editable || busy} maxLength={200} onChange={(event) => setSummary(event.target.value)} value={summary} />
        </label>
        <label className="pp-field">
          <span>版本</span>
          <input disabled={!editable || busy} maxLength={64} onChange={(event) => setVersion(event.target.value)} placeholder="未标版本" value={version} />
        </label>
      </div>
      {items.map((item, index) => (
        <div className="pp-notice-item" key={item.changeId ?? `${item.exportName}:${index}`}>
          <div className="pp-notice-head">
            <code>{item.exportName}</code><ChangeBadge change={item.change} /><EffectBadge effect={item.effect} />
            <span className="pp-spacer" />
            {editable && items.length > 1 ? <button className="text-button" onClick={() => setItems((current) => current.filter((_, i) => i !== index))} type="button">移除</button> : null}
          </div>
          {item.before || item.after ? (
            <div className="pp-before-after"><pre className="del">{item.before ?? "—"}</pre><pre className="add">{item.after ?? "（已删除）"}</pre></div>
          ) : null}
          <div className="pp-form-row">
            <label className="pp-field pp-grow">
              <span>线上协议（部署后，调用方要做什么）</span>
              <textarea disabled={!editable || busy} maxLength={400} onChange={(event) => setItem(index, { wire: event.target.value })} value={item.wire ?? ""} />
            </label>
            <label className="pp-field pp-grow">
              <span>客户端升级（升级 TS 包 / Go 模块后）</span>
              <textarea disabled={!editable || busy} maxLength={400} onChange={(event) => setItem(index, { upgrade: event.target.value })} value={item.upgrade ?? ""} />
            </label>
          </div>
          {item.examples?.ts || item.examples?.go ? (
            <div className="pp-before-after">
              {item.examples.ts ? <pre>{`TS\n${item.examples.ts}`}</pre> : null}
              {item.examples.go ? <pre>{`Go\n${item.examples.go}`}</pre> : null}
              {/* A wrong example can be dropped on its own, keeping the notes. */}
              {editable ? <button className="text-button" onClick={() => setItem(index, { examples: undefined })} type="button">移除示例</button> : null}
            </div>
          ) : null}
        </div>
      ))}
      {canEdit && notice.status !== "withdrawn" && !superseded ? (
        <div className="pp-card-foot">
          {notice.status === "draft" ? (
            <>
              <button className="text-button" disabled={busy} onClick={() => void act(edits())} type="button">保存草稿</button>
              <button className="text-button primary-button" disabled={busy || !summary.trim()} onClick={() => void act({ ...edits(), status: "published" })} type="button">确认并发布</button>
            </>
          ) : (
            <button className="text-button pp-danger" disabled={busy} onClick={() => void act({ status: "withdrawn" })} type="button">撤回（停止注入下游）</button>
          )}
        </div>
      ) : null}
    </article>
  );
}

function InboxNotices({ data }: { data: ProfileNoticesView }) {
  if (data.inbox.length === 0) {
    return <div className="settings-card"><p className="pp-empty">本项目依赖的上游在 180 天内没有发布须知。</p></div>;
  }
  return (
    <>
      <InlineNotice tone="info">本项目的 review / fix 改动触及其中的接口，或把依赖升级跨过须知版本时，会自动注入 prompt（上限 800 token）。</InlineNotice>
      {data.inbox.map((notice) => (
        <article className="settings-card pp-notice" key={notice.id}>
          <div className="pp-notice-head">
            <span className="pp-badge pp-notice-published">已发布</span>
            <code>{notice.packageName}{notice.version ? `@${notice.version}` : ""}</code>
            <span>{notice.summary}</span>
            <span className="pp-spacer" />
            <span className="pp-when">{notice.providerPath ? <>来自 <code>{notice.providerPath}</code> · </> : null}发布于 {shortTime(notice.publishedAt)}</span>
          </div>
          {notice.items.map((item, index) => (
            <div className="pp-notice-item" key={`${item.exportName}:${item.change}:${index}`}>
              <div className="pp-notice-head"><code>{item.exportName}</code><ChangeBadge change={item.change} /><EffectBadge effect={item.effect} /></div>
              {item.wire ? <p><b>线上协议：</b>{item.wire}</p> : null}
              {item.upgrade ? <p><b>客户端升级：</b>{item.upgrade}</p> : null}
            </div>
          ))}
        </article>
      ))}
    </>
  );
}
