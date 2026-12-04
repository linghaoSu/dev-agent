/**
 * Route and permission coverage includes an overview
 * section, the table page (`?view=routes`), the permission-key drawer
 * (`&key=…`) and the Fastify / Express tab (`&tab=http`). The data comes
 * from `GET /api/review-views/:id/routes`, computed from the head's code index.
 */
import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { ReviewViewCodeRef, ReviewViewHttpRoute, ReviewViewPermissionKey, ReviewViewRouteChange, ReviewViewRouteTable, ReviewViewVueRoute } from "@ci-agent/shared";
import type { ReviewViewBackend } from "./backend.ts";
import { blobUrl } from "./model.ts";
import { routesSearch, unitSearch } from "./navigation.ts";

/** The table once per view; undefined while it loads. A failed read reads as unavailable. */
export function useRouteTable(backend: ReviewViewBackend, viewId: string, enabled: boolean): ReviewViewRouteTable | undefined {
  const [table, setTable] = useState<{ viewId: string; table: ReviewViewRouteTable }>();
  useEffect(() => {
    if (!enabled || table?.viewId === viewId) return;
    let cancelled = false;
    backend.routes().then(
      (loaded) => !cancelled && setTable({ viewId, table: loaded }),
      () => !cancelled && setTable({ viewId, table: { status: "unavailable", reason: "路由表读取失败，刷新页面重试", headSha: "", vue: [], permissionKeys: [], http: [] } }),
    );
    return () => {
      cancelled = true;
    };
  }, [backend, viewId, enabled, table?.viewId]);
  return table?.viewId === viewId ? table.table : undefined;
}

/** Whether the overview shows the section: the head has an index and some route. */
export function hasRoutes(table: ReviewViewRouteTable | undefined): table is ReviewViewRouteTable {
  return table?.status === "ready" && (table.vue.length > 0 || table.http.length > 0);
}

interface LinkEnv {
  projectUrl: string;
  headSha: string;
  depth: string;
  numbers: Map<string, number>;
}

function CodeLink({ at, env, children }: { at: ReviewViewCodeRef; env: LinkEnv; children?: ReactNode }) {
  return (
    <a className="rv-route-code" href={blobUrl(env.projectUrl, env.headSha, at.path, at.line)} rel="noopener noreferrer" target="_blank">
      {children ?? `${at.path}:${at.line}`}
    </a>
  );
}

/** A path with its `:params` set apart; never cut in the middle of a param. */
function RoutePath({ path }: { path: string }) {
  const parts = path.split(/(:[A-Za-z_]\w*(?:\([^)]*\))?[*?+]?|\$\{[^}]+\})/);
  return (
    <code className="rv-route-path">
      {parts.map((part, at) => (part.startsWith(":") || part.startsWith("${") ? <span className="rv-route-param" key={at}>{part}</span> : part))}
    </code>
  );
}

function ChangeTag({ change, env }: { change: ReviewViewRouteChange | undefined; env: LinkEnv }) {
  if (!change) return <span className="rv-faint">—</span>;
  const number = change.unitId ? env.numbers.get(change.unitId) : undefined;
  return (
    <span className="rv-route-change">
      <span className={`rv-route-chip ${change.kind === "added" ? "rv-route-chip-added" : "rv-route-chip-changed"}`}>{change.kind === "added" ? "新增" : "已修改"}</span>
      {change.unitId ? (
        <Link className="rv-route-unit" to={unitSearch(change.unitId, env.depth, change.hunkId)}>
          {number !== undefined ? `${number} ` : ""}
          {change.unitTitle ?? change.unitId}
        </Link>
      ) : null}
    </span>
  );
}

function PermissionChips({ route, onKey }: { route: ReviewViewVueRoute; onKey: (key: string) => void }) {
  if (route.permissions.length === 0) return <span className="rv-faint">未声明</span>;
  return (
    <div className="rv-route-perms">
      {route.permissions.map((permission, at) => (
        <div className={permission.inherited ? "rv-route-perm rv-route-perm-inherited" : "rv-route-perm"} key={at}>
          <button className="rv-route-chip rv-route-chip-key" onClick={() => onKey(permission.key)} type="button">{permission.key}</button>
          <code>{permission.value}</code>
          {permission.inherited ? <span className="rv-small rv-faint">继承自上级路由</span> : null}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Overview section
// ---------------------------------------------------------------------------

export function RoutesOverviewSection({ table, env }: { table: ReviewViewRouteTable; env: LinkEnv }) {
  const [, setParams] = useSearchParams();
  const changed = table.vue.filter((route) => route.change);
  const changedWithPermissions = changed.filter((route) => route.permissions.some((permission) => !permission.inherited));
  // The routes worth a look first: their own permission changed, then any other change.
  const top = [...changedWithPermissions, ...changed.filter((route) => !changedWithPermissions.includes(route))].slice(0, 5);
  const changedHttp = table.http.filter((route) => route.change);
  const openKey = (key: string) => setParams(new URLSearchParams(routesSearch({ key, depth: env.depth }).slice(1)));
  return (
    <section className="rv-overview-section rv-routes-overview">
      <div className="rv-section-heading">
        <div>
          <h2>路由与权限</h2>
          <span className="rv-small rv-faint">把分散的路由声明与读取它的守卫串起来 · 来自代码索引 {table.headSha.slice(0, 8)}</span>
        </div>
        <Link className="rv-btn rv-primary" to={routesSearch({ depth: env.depth })}>查看路由与权限表 →</Link>
      </div>
      <dl className="rv-route-stats">
        {table.vue.length ? (
          <>
            <div><dt>本次改动涉及路由</dt><dd>{changed.length}<span> / {table.vue.length} 条</span></dd></div>
            <div><dt>其中带权限要求</dt><dd>{changedWithPermissions.length}<span> 条</span></dd></div>
            <div><dt>权限键</dt><dd>{table.permissionKeys.length}<span> 个</span></dd></div>
          </>
        ) : null}
        {table.http.length ? <div><dt>接口路由</dt><dd>{changedHttp.length}<span> / {table.http.length} 条改动</span></dd></div> : null}
      </dl>
      {top.length ? (
        <div className="rv-route-top" role="list">
          {top.map((route) => (
            <div className="rv-route-top-row" key={route.id} role="listitem">
              <div>
                <RoutePath path={route.fullPath} />
                {route.name ? <span className="rv-small rv-faint">{route.name}</span> : null}
              </div>
              <PermissionChips onKey={openKey} route={route} />
              <ChangeTag change={route.change} env={env} />
            </div>
          ))}
        </div>
      ) : null}
      {table.permissionKeys.map((key) => (
        <p className="rv-route-key-line" key={key.key}>
          <button className="rv-route-chip rv-route-chip-key" onClick={() => openKey(key.key)} type="button">{key.key}</button>
          在 {key.routes} 条路由里声明{key.readers.length ? <>，由 {joined(key.readers.map((reader) => reader.symbol))} 读取</> : "，没有找到读取它的代码"}
          {guardComponents(key).length ? <>，用在 {joined(guardComponents(key))}</> : null}
        </p>
      ))}
    </section>
  );
}

/** `a`、`b`、`c` as code, joined the Chinese way. */
function joined(names: string[]): ReactNode {
  return [...new Set(names)].map((name, at) => (
    <span key={name}>{at > 0 ? "、" : ""}<code>{name}</code></span>
  ));
}

/** Components that reach a key's readers (the guards a reader ends up in). */
function guardComponents(key: ReviewViewPermissionKey): string[] {
  return [...new Set(key.readers.flatMap((reader) => reader.usedBy.filter((user) => user.at.path.endsWith(".vue")).map((user) => user.symbol)))].slice(0, 3);
}

// ---------------------------------------------------------------------------
// Table page
// ---------------------------------------------------------------------------

/** `/ws/:wsId/servings` → `/ws/:wsId`, `/admin/models` → `/admin`; a one-segment path is `/`. */
function prefixOf(path: string): string {
  const segments = path.split("/").filter(Boolean);
  if (segments.length <= 1) return "/";
  return segments[1]!.startsWith(":") ? `/${segments[0]}/${segments[1]}` : `/${segments[0]}`;
}

export function RouteTablePage({ table, env }: { table: ReviewViewRouteTable | undefined; env: LinkEnv }) {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") === "http" || (table?.vue.length === 0 && (table?.http.length ?? 0) > 0) ? "http" : "vue";
  const keyName = params.get("key");
  const update = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(patch)) {
      if (value === null) next.delete(name);
      else next.set(name, value);
    }
    setParams(next);
  };
  if (!table) return <div className="rv-card rv-route-state">路由表加载中…</div>;
  if (table.status !== "ready") {
    return (
      <div className="rv-card rv-route-state" role="status">
        <h1>路由与权限表</h1>
        <p>{table.reason ?? "这个版本没有代码索引"}</p>
        <p className="rv-small rv-faint">代码索引在类型信息任务里生成（TS / Vue 项目）。生成后刷新页面即可。</p>
      </div>
    );
  }
  const key = keyName ? table.permissionKeys.find((candidate) => candidate.key === keyName) : undefined;
  return (
    <div className="rv-routes-page">
      <nav aria-label="位置" className="rv-small rv-faint rv-route-crumbs">
        <Link to={`?depth=${env.depth}`}>总览</Link> › 路由与权限
      </nav>
      <div className="rv-route-head">
        <h1>路由与权限表</h1>
        <span className="rv-small rv-faint">代码索引 {table.headSha.slice(0, 8)} · 只读 · 沿父链汇总权限与守卫，展开一行看声明位置</span>
      </div>
      {table.vue.length && table.http.length ? (
        <div aria-label="路由类型" className="rv-segmented" role="group">
          <button aria-pressed={tab === "vue"} onClick={() => update({ tab: null })} type="button">页面路由 {table.vue.length}</button>
          <button aria-pressed={tab === "http"} onClick={() => update({ tab: "http" })} type="button">接口路由 {table.http.length}</button>
        </div>
      ) : null}
      {tab === "vue" ? (
        <VueRouteTable env={env} onKey={(name) => update({ key: name })} table={table} />
      ) : (
        <HttpRouteTable env={env} routes={table.http} />
      )}
      {key ? <PermissionKeyDrawer env={env} keyInfo={key} onClose={() => update({ key: null })} routes={table.vue} /> : null}
    </div>
  );
}

function VueRouteTable({ table, env, onKey }: { table: ReviewViewRouteTable; env: LinkEnv; onKey: (key: string) => void }) {
  const changedCount = table.vue.filter((route) => route.change).length;
  const [changedOnly, setChangedOnly] = useState(changedCount > 0);
  const [query, setQuery] = useState("");
  const [prefix, setPrefix] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const base = useMemo(() => table.vue.filter((route) => (!changedOnly || route.change) && route.fullPath.toLowerCase().includes(query.trim().toLowerCase())), [table.vue, changedOnly, query]);
  const prefixes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const route of base) counts.set(prefixOf(route.fullPath), (counts.get(prefixOf(route.fullPath)) ?? 0) + 1);
    return [...counts.entries()].sort((left, right) => right[1] - left[1]);
  }, [base]);
  const rows = prefix ? base.filter((route) => prefixOf(route.fullPath) === prefix) : base;
  const toggle = (id: string) => setOpen((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const onRowKey = (event: KeyboardEvent, id: string) => {
    if (event.key === "Enter" && event.target === event.currentTarget) toggle(id);
  };
  return (
    <>
      <div className="rv-route-filters">
        <div className="rv-segmented" role="group">
          <button aria-pressed={changedOnly} disabled={changedCount === 0} onClick={() => setChangedOnly(true)} type="button">只看本次改动 {changedCount}</button>
          <button aria-pressed={!changedOnly} onClick={() => setChangedOnly(false)} type="button">全部 {table.vue.length} 条</button>
        </div>
        <input aria-label="按路径搜索" className="rv-route-search" onChange={(event) => setQuery(event.target.value)} placeholder="按路径搜索，如 /datasets" type="search" value={query} />
      </div>
      <div aria-label="按前缀筛选" className="rv-route-prefixes" role="group">
        <button aria-pressed={prefix === null} onClick={() => setPrefix(null)} type="button">全部前缀 <span>{base.length}</span></button>
        {prefixes.map(([name, count]) => (
          <button aria-pressed={prefix === name} key={name} onClick={() => setPrefix(name)} type="button"><code>{name}</code> <span>{count}</span></button>
        ))}
      </div>
      <div className="rv-route-table" role="table">
        <div className="rv-route-row rv-route-row-head" role="row">
          <span role="columnheader">路径 / 名称</span>
          <span role="columnheader">组件</span>
          <span role="columnheader">权限要求</span>
          <span role="columnheader">守卫</span>
          <span role="columnheader">改动 / 所在单元</span>
        </div>
        {rows.length === 0 ? <p className="rv-route-empty rv-faint">没有符合条件的路由</p> : null}
        {rows.map((route) => (
          <div aria-expanded={open.has(route.id)} className="rv-route-row" key={route.id} onClick={(event) => (event.target as HTMLElement).closest("a,button") ? undefined : toggle(route.id)} onKeyDown={(event) => onRowKey(event, route.id)} role="row" tabIndex={0}>
            <span role="cell">
              <span className="rv-route-caret" aria-hidden="true">{open.has(route.id) ? "▾" : "▸"}</span>
              <RoutePath path={route.fullPath} />
              {route.name ? <span className="rv-small rv-faint rv-route-name">{route.name}</span> : null}
            </span>
            <span role="cell">
              {route.component ? ("path" in route.component ? <CodeLink at={{ path: route.component.path, line: 1 }} env={env}>{route.component.name}</CodeLink> : <code className="rv-faint">{route.component.text}</code>) : <span className="rv-faint">—</span>}
            </span>
            <span role="cell"><PermissionChips onKey={onKey} route={route} /></span>
            <span role="cell">
              {route.beforeEnter.length ? route.beforeEnter.map((guard, at) => (
                <div className={guard.inherited ? "rv-route-perm-inherited" : undefined} key={at}><code>{guard.name}</code>{guard.inherited ? <span className="rv-small rv-faint"> 继承</span> : null}</div>
              )) : <span className="rv-faint">未声明</span>}
            </span>
            <span role="cell"><ChangeTag change={route.change} env={env} /></span>
            {open.has(route.id) ? (
              <dl className="rv-route-detail">
                <div><dt>声明位置</dt><dd><CodeLink at={route.definedAt} env={env} /></dd></div>
                {route.permissions.map((permission, at) => (
                  <div key={at}><dt>{permission.inherited ? "继承的权限" : "权限"}</dt><dd><code>{permission.key}: {permission.value}</code> · <CodeLink at={permission.at} env={env} /></dd></div>
                ))}
                {route.beforeEnter.filter((guard) => guard.at).map((guard, at) => (
                  <div key={`g${at}`}><dt>守卫</dt><dd><code>{guard.name}</code> · <CodeLink at={guard.at!} env={env} /></dd></div>
                ))}
                {route.redirect ? <div><dt>重定向</dt><dd><code>{route.redirect}</code></dd></div> : null}
              </dl>
            ) : null}
          </div>
        ))}
      </div>
    </>
  );
}

function PermissionKeyDrawer({ keyInfo, routes, env, onClose }: { keyInfo: ReviewViewPermissionKey; routes: ReviewViewVueRoute[]; env: LinkEnv; onClose: () => void }) {
  const [changedOnly, setChangedOnly] = useState(false);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const declaring = routes.filter((route) => route.permissions.some((permission) => permission.key === keyInfo.key && !permission.inherited) && (!changedOnly || route.change));
  const readerChanges = keyInfo.readers.filter((reader) => reader.change);
  return (
    <div className="rv-route-drawer-scrim" onClick={onClose}>
      <aside aria-label={`权限键 ${keyInfo.key}`} aria-modal="true" className="rv-route-drawer" onClick={(event) => event.stopPropagation()} role="dialog">
        <header>
          <div>
            <div className="rv-small rv-faint">路由与权限 / 权限键</div>
            <h2><code>{keyInfo.key}</code></h2>
          </div>
          <button aria-label="关闭" className="rv-icon-btn" onClick={onClose} type="button">×</button>
        </header>
        <dl className="rv-route-stats">
          <div><dt>声明它的路由</dt><dd>{keyInfo.routes}<span> 条</span></dd></div>
          <div><dt>其中本次改动</dt><dd>{keyInfo.changedRoutes}<span> 条</span></dd></div>
        </dl>
        <h3>读取位置与调用链</h3>
        {keyInfo.readers.length === 0 ? <p className="rv-faint">代码索引没有找到读取这个键的代码（例如经变量拼出的键名）。</p> : null}
        {keyInfo.readers.map((reader) => (
          <div className="rv-route-reader" key={`${reader.at.path}:${reader.at.line}`}>
            <div><code>{reader.symbol}</code> <CodeLink at={reader.at} env={env} /></div>
            {reader.change ? <ChangeTag change={reader.change} env={env} /> : null}
            {reader.usedBy.length ? (
              <ol className="rv-route-chain">
                {reader.usedBy.map((user) => (
                  <li key={`${user.at.path}:${user.at.line}`}>
                    <span className="rv-small rv-faint">{user.distance} 跳</span> <code>{user.symbol}</code> <CodeLink at={user.at} env={env} />
                  </li>
                ))}
              </ol>
            ) : <p className="rv-small rv-faint">没有找到调用它的代码</p>}
          </div>
        ))}
        <h3>本次是否改了读取逻辑</h3>
        <p className="rv-small">{readerChanges.length ? `改了 ${readerChanges.length} 处读取函数，见上方标注的单元。` : "读取这个键的函数这次没有改动。"}</p>
        <h3>声明它的路由</h3>
        <label className="rv-small"><input checked={changedOnly} onChange={(event) => setChangedOnly(event.target.checked)} type="checkbox" /> 只看本次改动</label>
        <ul className="rv-route-declaring">
          {declaring.map((route) => (
            <li key={route.id}><RoutePath path={route.fullPath} /> <ChangeTag change={route.change} env={env} /></li>
          ))}
        </ul>
      </aside>
    </div>
  );
}

function HttpRouteTable({ routes, env }: { routes: ReviewViewHttpRoute[]; env: LinkEnv }) {
  const changedCount = routes.filter((route) => route.change).length;
  const [changedOnly, setChangedOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const rows = routes.filter((route) => (!changedOnly || route.change) && `${route.method} ${route.path}`.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <>
      <div className="rv-route-note" role="note">
        <strong>疑似鉴权是静态推断，不是结论。</strong>依据是 handler 调用了守卫命名的函数，或两跳内会直接回 401 / 403 的函数，准确率约八成；没有命中不代表没有鉴权。hook 里按路径的判断要运行时求值，这里只列 hook 本身。
      </div>
      <div className="rv-route-filters">
        <div className="rv-segmented" role="group">
          <button aria-pressed={!changedOnly} onClick={() => setChangedOnly(false)} type="button">全部 {routes.length} 条</button>
          <button aria-pressed={changedOnly} disabled={changedCount === 0} onClick={() => setChangedOnly(true)} type="button">只看本次改动 {changedCount}</button>
        </div>
        <input aria-label="按接口路径搜索" className="rv-route-search" onChange={(event) => setQuery(event.target.value)} placeholder="按接口路径搜索，如 /api/credentials" type="search" value={query} />
      </div>
      <div className="rv-route-table rv-route-table-http" role="table">
        <div className="rv-route-row rv-route-row-head" role="row">
          <span role="columnheader">方法</span>
          <span role="columnheader">路径</span>
          <span role="columnheader">注册位置</span>
          <span role="columnheader">生效的 hook</span>
          <span role="columnheader">疑似鉴权调用</span>
        </div>
        {rows.map((route) => (
          <div className="rv-route-row" key={route.id} role="row">
            <span role="cell"><span className="rv-route-method">{route.method}</span></span>
            <span role="cell"><RoutePath path={route.path} />{route.change ? <ChangeTag change={route.change} env={env} /> : null}</span>
            <span role="cell"><CodeLink at={route.at} env={env} /></span>
            <span role="cell">
              {route.hooks.length ? route.hooks.map((hook, at) => (
                <div key={at}>
                  <span className={`rv-route-chip ${hook.scope === "global" ? "rv-route-chip-global" : "rv-route-chip-own"}`}>{hook.scope === "global" ? "全局" : "本路由"}</span> {hook.hook === "middleware" ? "中间件" : <code>{hook.hook}</code>}
                  {hook.name ? <code> {hook.name}</code> : null}
                  {hook.at ? <> · <CodeLink at={hook.at} env={env} /></> : null}
                </div>
              )) : <span className="rv-faint">没有</span>}
            </span>
            <span role="cell">
              {route.guards.length ? route.guards.map((guard, at) => {
                const id = `${route.id}:${at}`;
                return (
                  <div key={at}>
                    <button aria-expanded={open.has(id)} className="rv-text-button" onClick={() => setOpen((current) => new Set(current.has(id) ? [...current].filter((item) => item !== id) : [...current, id]))} type="button">
                      <span className="rv-route-chip rv-route-chip-inferred">推断</span> <code>{guard.name}</code>
                    </button>
                    {open.has(id) ? (
                      <p className="rv-small rv-faint">
                        {guard.via ? <>它调用了 <code>{guard.via}</code>（{guard.reason === "denies" ? "直接回 401 / 403" : "守卫命名"}）</> : guard.reason === "denies" ? "它会直接回 401 / 403" : "名字像守卫"}
                        {guard.at ? <> · <CodeLink at={guard.at} env={env} /></> : null}
                      </p>
                    ) : null}
                  </div>
                );
              }) : <span className="rv-faint">没有识别到（不代表没有鉴权）</span>}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}
