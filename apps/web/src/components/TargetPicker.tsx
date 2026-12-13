import { FolderGit2, Layers, Search } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { ProjectStarButton } from "./ProjectStarButton.tsx";
import { InlineNotice } from "./ui/inline-notice.tsx";

import {
  bindingErrorMessage,
  fetchBoundCredentialTargets,
  fetchCredentialTargets,
  type BindingTarget,
  type CredentialTargetItem,
} from "../api.ts";

type PickerKind = "project" | "group";

const ACCESS_LEVEL_NAMES: Record<number, string> = {
  30: "Developer",
  40: "Maintainer",
  50: "Owner",
};

/** Groups carry no level (see `credential-targets.ts`), so state the enforced floor. */
export function permissionText(item: CredentialTargetItem | null): string {
  if (!item) return "—";
  if (item.accessLevel === undefined) return "Developer 及以上";
  return ACCESS_LEVEL_NAMES[item.accessLevel] ?? `级别 ${item.accessLevel}`;
}

interface KindState {
  items: CredentialTargetItem[];
  truncated: boolean;
  nextPage?: number;
}

interface SearchState extends KindState {
  kind: PickerKind;
  query: string;
}

/** How close to the bottom (in px) before the next page is requested. */
const LOAD_MORE_THRESHOLD_PX = 80;
const SEARCH_DELAY_MS = 250;

/** One bind/unbind event; `seq` makes consecutive identical changes distinct. */
export interface BindingCountChange {
  target: BindingTarget;
  delta: 1 | -1;
  seq: number;
}

/** Applies a bind/unbind to the cached counts; scopes not in the cache are untouched. */
export function applyBindingCountChange(
  cache: Partial<Record<PickerKind, KindState>>,
  change: BindingCountChange,
): Partial<Record<PickerKind, KindState>> {
  const changed = change.target;
  if (changed.kind === "system") return cache;
  const kind = changed.kind;
  const state = cache[kind];
  if (!state) return cache;
  return {
    ...cache,
    [kind]: {
      ...state,
      items: state.items.map((item) =>
        item.ref === changed.ref
          ? { ...item, bindingCount: Math.max(0, item.bindingCount + change.delta) }
          : item),
    },
  };
}

/** The bound-scopes list, as `/api/credential-targets/bound` reports it. */
export interface BoundState {
  targets: CredentialTargetItem[];
  degraded: boolean;
}

/**
 * Same event applied to the bound-scopes list, which unlike the picker cache
 * changes *shape*: the first binding on a scope adds a row, the last one
 * removes it. Without this the fold would contradict the bindings panel right
 * above it until the next reload.
 */
export function applyBindingCountChangeToBound(
  bound: BoundState | null,
  change: BindingCountChange,
  item?: CredentialTargetItem,
): BoundState | null {
  const changed = change.target;
  if (!bound || changed.kind === "system") return bound;
  const existing = bound.targets.find(
    (target) => target.kind === changed.kind && target.ref === changed.ref,
  );
  if (!existing) {
    // An unbind of a scope we never listed is a no-op; a bind needs the label,
    // which only the caller (who just picked the scope) has.
    if (change.delta < 0 || !item) return bound;
    return { ...bound, targets: [...bound.targets, { ...item, bindingCount: 1 }] };
  }
  const bindingCount = Math.max(0, existing.bindingCount + change.delta);
  return {
    ...bound,
    targets: bindingCount === 0
      ? bound.targets.filter((target) => target !== existing)
      : bound.targets.map((target) => (target === existing ? { ...target, bindingCount } : target)),
  };
}

/**
 * Paths that start with the needle first, then the rest by first match
 * position: typing `demo/fe` should surface `demo/sample-infra` above
 * `tools/demo/fe-mirror`.
 */
export function rankTargets(items: CredentialTargetItem[], query: string): CredentialTargetItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  return items
    .map((item) => ({ item, at: item.label.toLowerCase().indexOf(needle) }))
    .filter((entry) => entry.at >= 0)
    .sort((a, b) => a.at - b.at || a.item.label.localeCompare(b.item.label))
    .map((entry) => entry.item);
}

function appendPage(
  existing: KindState,
  data: { targets: CredentialTargetItem[]; truncated: boolean; nextPage?: number },
): KindState {
  const seen = new Set(existing.items.map((item) => item.ref));
  return {
    items: [...existing.items, ...data.targets.filter((item) => !seen.has(item.ref))],
    truncated: data.truncated,
    ...(data.nextPage !== undefined ? { nextPage: data.nextPage } : {}),
  };
}

/**
 * Scope selector for credential binding: 项目 | group segmented control plus a
 * filtered dropdown of the scopes GitLab says the caller belongs to.
 *
 * Each kind is fetched one GitLab page at a time. The first page loads on first
 * use; later pages append when the suggestion list is scrolled near the bottom.
 */
export function TargetPicker({
  value,
  onChange,
  bindingCountChange = null,
  projectsOnly = false,
  directory = false,
}: {
  value: BindingTarget | null;
  onChange: (target: BindingTarget, item: CredentialTargetItem) => void;
  bindingCountChange?: BindingCountChange | null;
  /** Project search alone: no group switch and no 已绑定凭证 fold (the project profile page). */
  projectsOnly?: boolean;
  /** Persistent results in project management. Dialogs keep the combobox. */
  directory?: boolean;
}) {
  const linkedKind = value?.kind === "group" && !projectsOnly ? "group" : "project";
  const [kind, setKind] = useState<PickerKind>(linkedKind);
  useEffect(() => { setKind(linkedKind); }, [linkedKind]);
  const [cache, setCache] = useState<Partial<Record<PickerKind, KindState>>>({});
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [retries, setRetries] = useState({ bound: 0, list: 0, search: 0 });
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [searchState, setSearchState] = useState<SearchState | null>(null);
  const [searching, setSearching] = useState(false);
  const [selectedItem, setSelectedItem] = useState<CredentialTargetItem | null>(null);
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const requestSeq = useRef(0);
  const searchRequestSeq = useRef(0);
  const loadMoreInFlight = useRef(false);
  const listId = useId();

  // The bound-scopes fold is served by its own endpoint, driven by the
  // bindings table rather than by how far this picker's paging has walked: a
  // scope bound on a later page used to read as "nothing bound here".
  const [boundOpen, setBoundOpen] = useState(true);
  const [boundOnly, setBoundOnly] = useState(false);
  const [bound, setBound] = useState<BoundState | null>(null);
  const [boundError, setBoundError] = useState<string | null>(null);
  const missing = boundOnly || cache[kind] ? undefined : kind;

  useEffect(() => {
    if (projectsOnly) return;
    let cancelled = false;
    setBoundError(null);
    void fetchBoundCredentialTargets()
      .then((data) => {
        if (!cancelled) setBound(data);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setBoundError(bindingErrorMessage(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [projectsOnly, retries.bound]);

  useEffect(() => {
    const seq = ++requestSeq.current;
    setListError(null);
    if (!missing) { setLoading(false); return; }
    const fetching = missing;
    setLoading(true);
    void fetchCredentialTargets(fetching, 1)
      .then((data) => {
        // A slow response for the kind the user has already toggled away from
        // must not repopulate the list they are looking at now.
        if (seq !== requestSeq.current) return;
        setCache((current) => ({
          ...current,
          [fetching]: {
            items: data.targets,
            truncated: data.truncated,
            ...(data.nextPage !== undefined ? { nextPage: data.nextPage } : {}),
          },
        }));
      })
      .catch((caught: unknown) => {
        if (seq === requestSeq.current) setListError(bindingErrorMessage(caught));
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false);
      });
  }, [missing, kind, retries.list]);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query.trim()), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const seq = ++searchRequestSeq.current;
    setSearchError(null);
    if (!search || boundOnly) {
      setSearchState(null);
      setSearching(false);
      return;
    }
    const fetching = kind;
    setSearching(true);
    void fetchCredentialTargets(fetching, 1, search)
      .then((data) => {
        if (seq !== searchRequestSeq.current) return;
        setSearchState({
          kind: fetching,
          query: search,
          items: data.targets,
          truncated: data.truncated,
          ...(data.nextPage !== undefined ? { nextPage: data.nextPage } : {}),
        });
      })
      .catch((caught: unknown) => {
        if (seq === searchRequestSeq.current) setSearchError(bindingErrorMessage(caught));
      })
      .finally(() => {
        if (seq === searchRequestSeq.current) setSearching(false);
      });
  }, [kind, search, boundOnly, retries.search]);

  const appliedChange = useRef(0);
  // Read inside the effect rather than listed as a dependency: the effect must
  // run once per `seq`, not again when the selection happens to change.
  const selectedItemRef = useRef(selectedItem);
  selectedItemRef.current = selectedItem;
  useEffect(() => {
    if (!bindingCountChange || bindingCountChange.seq === appliedChange.current) return;
    appliedChange.current = bindingCountChange.seq;
    setCache((current) => applyBindingCountChange(current, bindingCountChange));
    const changed = bindingCountChange.target;
    const item = selectedItemRef.current;
    const label = item && changed.kind !== "system" && item.kind === changed.kind && item.ref === changed.ref
      ? item
      : undefined;
    setBound((current) => applyBindingCountChangeToBound(current, bindingCountChange, label));
  }, [bindingCountChange]);

  const normalizedQuery = query.trim();
  const error = normalizedQuery ? search === normalizedQuery ? searchError : null : listError;
  const searchedState = searchState?.kind === kind && searchState.query === normalizedQuery ? searchState : null;
  const state = normalizedQuery ? searchedState : cache[kind];
  const items = state?.items ?? [];
  const selected = value && value.kind === kind && "ref" in value
    ? items.find((item) => item.ref === value.ref)
      ?? cache[kind]?.items.find((item) => item.ref === value.ref)
      ?? (selectedItem?.kind === kind && selectedItem.ref === value.ref ? selectedItem : null)
    : null;
  const ranked = directory ? items : rankTargets(items, query);
  const suggestions = ranked;
  const hasMore = Boolean(state?.truncated && state.nextPage);
  const searchPending = Boolean(normalizedQuery && (search !== normalizedQuery || searching));
  const showList = open && !loading && (searchPending || suggestions.length > 0 || hasMore || loadingMore || Boolean(normalizedQuery));

  const loadMore = () => {
    const nextPage = state?.nextPage;
    if (!nextPage || loadMoreInFlight.current) return;
    loadMoreInFlight.current = true;
    setLoadingMore(true);
    const fetching = kind;
    const fetchingSearch = normalizedQuery;
    const generation = fetchingSearch ? searchRequestSeq : requestSeq;
    const seq = generation.current;
    const setPageError = fetchingSearch ? setSearchError : setListError;
    setPageError(null);
    void fetchCredentialTargets(fetching, nextPage, fetchingSearch)
      .then((data) => {
        if (fetchingSearch) {
          setSearchState((current) => current?.kind === fetching && current.query === fetchingSearch
            ? { ...current, ...appendPage(current, data) }
            : current);
          return;
        }
        setCache((current) => {
          const existing = current[fetching];
          if (!existing) return current;
          return {
            ...current,
            [fetching]: appendPage(existing, data),
          };
        });
      })
      .catch((caught: unknown) => {
        if (generation.current === seq) setPageError(bindingErrorMessage(caught));
      })
      .finally(() => {
        loadMoreInFlight.current = false;
        setLoadingMore(false);
      });
  };

  const onSuggestionsScroll = (event: { currentTarget: HTMLUListElement }) => {
    const node = event.currentTarget;
    if (!hasMore || loadMoreInFlight.current) return;
    if (node.scrollHeight - node.scrollTop - node.clientHeight <= LOAD_MORE_THRESHOLD_PX) {
      loadMore();
    }
  };

  const choose = (item: CredentialTargetItem) => {
    onChange({ kind: item.kind, ref: item.ref }, item);
    setSelectedItem(item);
    setQuery("");
    setSearch("");
    setOpen(false);
  };

  const switchKind = (option: PickerKind) => {
    setKind(option);
    setQuery("");
    setSearch("");
    setSearchState(null);
    setOpen(false);
  };

  if (directory) {
    const project = kind === "project";
    const kindName = project ? "项目" : "群组";
    const rows = boundOnly
      ? (bound?.targets ?? []).filter(item => item.kind === kind &&
          ((item.label || "").toLowerCase().includes(normalizedQuery.toLowerCase()) || item.ref === normalizedQuery))
      : [...items];
    // GitLab searches names and paths. Keep exact IDs from previously loaded
    // authorized rows discoverable, including projects with no path.
    if (!boundOnly && project && /^\d+$/.test(normalizedQuery)) {
      const known = cache.project?.items.find(item => item.ref === normalizedQuery)
        ?? bound?.targets.find(item => item.kind === kind && item.ref === normalizedQuery);
      if (known && !rows.some(item => item.ref === known.ref)) rows.unshift(known);
    }
    const problem = boundOnly ? boundError : error;
    const pending = boundOnly ? !bound && !boundError : !problem && (searchPending || !state);
    const retry = () => {
      if (!boundOnly && hasMore) return loadMore();
      const source = boundOnly ? "bound" : normalizedQuery ? "search" : "list";
      setRetries(current => ({ ...current, [source]: current[source] + 1 }));
    };
    return <div className="target-picker scope-directory" data-testid="target-picker">
      <div className="scope-tools">
        <div className="segmented" role="group" aria-label="绑定范围类型">
          {(["project", "group"] as const).map(option =>
            <button key={option} aria-pressed={option === kind} className={option === kind ? "selected" : undefined}
              onClick={() => switchKind(option)} type="button">{option === "project" ? "项目" : "群组"}</button>)}
        </div>
        <label className="target-combobox">
          <Search aria-hidden="true" className="target-search-icon" />
          <input type="search" className="target-filter" aria-label={`查找${kindName}`} value={query}
            placeholder={project ? "项目名称、路径或已加载的编号" : "群组名称或路径"}
            onKeyDown={e => { if (e.key === "Enter") setSearch(normalizedQuery); }}
            onChange={e => setQuery(e.currentTarget.value)} />
        </label>
        <label><input type="checkbox" checked={boundOnly} onChange={e => setBoundOnly(e.currentTarget.checked)} />仅显示已有绑定</label>
      </div>
      {problem && <InlineNotice tone="error" title={boundOnly ? "无法读取已绑定范围" : "无法读取范围"}
        action={<button className="scope-action" type="button" onClick={retry}>重试</button>}>{problem}</InlineNotice>}
      {boundOnly && bound?.degraded && <InlineNotice tone="warning">部分范围的权限暂时无法向 GitLab 确认，列表可能不完整。</InlineNotice>}
      {pending ? <p className="scope-empty" role="status">正在查找{kindName}…</p>
        : !rows.length && !problem ? <p className="scope-empty" role="status">
          {normalizedQuery || boundOnly ? <>没有符合条件的{kindName}。
            <button type="button" className="text-button" onClick={() => { setQuery(""); setBoundOnly(false); }}>重置筛选</button></>
            : <>没有你拥有 Developer 及以上权限的{kindName}。</>}
        </p> : null}
      {rows.length > 0 && <ul key={`${kind}:${normalizedQuery}:${boundOnly}`} className="scope-results"
        aria-label={`${kindName}列表`} onScroll={boundOnly ? undefined : onSuggestionsScroll}>
        {rows.map(item => {
          const name = item.label?.split("/").at(-1) || `${kindName} #${item.ref}`;
          const ScopeIcon = project ? FolderGit2 : Layers;
          return <li key={item.ref}>
            <ScopeIcon aria-hidden="true" size={17} />
            <div><strong>{name}</strong>
              <small>{item.label ? <HighlightedLabel label={item.label} query={query} /> : "名称和路径暂不可用"}</small></div>
            {item.bindingCount > 0 && <span>{item.bindingCount} 个凭证绑定</span>}
            {project && <ProjectStarButton projectId={Number(item.ref)} name={item.label || name} />}
            <button type="button" className="scope-action" aria-label={`${kindName}设置 ${item.label || name}`}
              onClick={() => choose(item)}>{kindName}设置</button>
          </li>;
        })}
      </ul>}
      {!boundOnly && hasMore && !problem && <button type="button" className="text-button" disabled={loadingMore}
        onClick={loadMore}>{loadingMore ? "加载中…" : "加载更多"}</button>}
    </div>;
  }

  return (
    <div className="target-picker" data-testid="target-picker">
      {projectsOnly ? null : <div className="segmented" role="group" aria-label="绑定范围类型">
        {(["project", "group"] as const).map((option) => (
          <button
            aria-pressed={kind === option}
            className={kind === option ? "selected" : undefined}
            key={option}
            onClick={() => switchKind(option)}
            type="button"
          >
            {option === "project" ? "项目" : "group"}
          </button>
        ))}
      </div>}

      <div className="target-combobox">
        {/* Decorative: the input already carries `aria-label`, and announcing
            a magnifier to a screen reader adds nothing. */}
        <svg aria-hidden="true" className="target-search-icon" viewBox="0 0 16 16">
          <circle cx="7" cy="7" fill="none" r="4.25" stroke="currentColor" strokeWidth="1.5" />
          <path d="M10.2 10.2 14 14" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" />
        </svg>
        {/* The placeholder stays the search hint even when a scope is selected:
            echoing the selection here made the field read as a filled-in value
            rather than a box you can type in, and 已选 below already states it. */}
        <input
          aria-activedescendant={showList && suggestions.length > 0 ? `${listId}-${highlight}` : undefined}
          aria-autocomplete="list"
          aria-controls={listId}
          aria-expanded={showList}
          aria-label="选择绑定范围"
          autoComplete="off"
          className="target-filter"
          disabled={loading}
          onBlur={() => setOpen(false)}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setHighlight(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setOpen(true);
              setHighlight((current) => Math.min(current + 1, Math.max(suggestions.length - 1, 0)));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setHighlight((current) => Math.max(current - 1, 0));
            } else if (event.key === "Enter" && showList) {
              event.preventDefault();
              const item = suggestions[highlight];
              if (item) choose(item);
            } else if (event.key === "Escape") {
              setOpen(false);
            }
          }}
          placeholder={loading ? "加载中…" : `搜索${kind === "project" ? "项目" : " group "}路径，如 demo/sample-bench`}
          role="combobox"
          type="text"
          value={query}
        />
        {showList ? (
          <ul className="target-suggestions" id={listId} onScroll={onSuggestionsScroll} role="listbox">
            {searchPending ? <li className="target-more">搜索中…</li> : suggestions.map((item, index) => (
              <li
                aria-selected={index === highlight}
                className={index === highlight ? "active" : undefined}
                id={`${listId}-${index}`}
                key={item.ref}
                // mousedown rather than click: the input blurs first and would
                // close the list before a click could land.
                onMouseDown={(event) => {
                  event.preventDefault();
                  choose(item);
                }}
                onMouseEnter={() => setHighlight(index)}
                role="option"
              >
                <HighlightedLabel label={item.label} query={query} />
                {item.ref === selected?.ref ? <span className="target-current">当前</span> : null}
              </li>
            ))}
            {!searchPending && suggestions.length === 0 && !hasMore ? (
              <li className="target-more">没有匹配结果。</li>
            ) : null}
            {loadingMore ? (
              <li className="target-more">加载更多…</li>
            ) : hasMore ? (
              <li className="target-more">
                <button
                  className="text-button"
                  data-testid="target-load-more"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    loadMore();
                  }}
                  type="button"
                >
                  加载更多
                </button>
              </li>
            ) : null}
          </ul>
        ) : null}
      </div>

      <div className="target-permission" data-testid="target-permission">
        <span>已选</span>
        <strong data-testid="target-selected">{selected ? selected.label : "—"}</strong>
        <span>你的权限</span>
        <strong>{permissionText(selected)}</strong>
      </div>

      {error ? <InlineNotice title="无法读取可绑定范围" tone="error">{error}</InlineNotice> : null}
      {state?.truncated ? (
        <InlineNotice tone="info">已加载部分结果，向下滚动加载更多。</InlineNotice>
      ) : null}
      {!loading && !error && !normalizedQuery && (cache[kind]?.items.length ?? 0) === 0 ? (
        <InlineNotice tone="info">没有你拥有 Developer 及以上权限的{kind === "project" ? "项目" : " group"}。</InlineNotice>
      ) : null}

      {projectsOnly ? null : <details
        className="sc-fold target-bound"
        data-testid="target-bound"
        onToggle={(event) => setBoundOpen(event.currentTarget.open)}
        open={boundOpen}
      >
        <summary>
          已绑定凭证的范围
          <span className="sc-fold-sum">{boundSummary(bound, boundError)}</span>
        </summary>
        <div className="sc-fold-body">
          {boundError ? (
            <InlineNotice title="无法读取已绑定范围" tone="error">{boundError}</InlineNotice>
          ) : null}
          {bound?.degraded ? (
            <InlineNotice tone="warning">部分范围的权限暂时无法向 GitLab 确认，列表可能不完整。</InlineNotice>
          ) : null}
          {(["project", "group"] as const).map((option) => {
            const rows = (bound?.targets ?? []).filter((item) => item.kind === option);
            return (
              <div className="target-bound-group" key={option}>
                <h5>{option === "project" ? "项目" : "group"}</h5>
                {!bound ? (
                  <p className="target-bound-empty">{boundError ? "—" : "加载中…"}</p>
                ) : rows.length === 0 ? (
                  <p className="target-bound-empty">你加入的{option === "project" ? "项目" : " group "}中还没有绑定凭证的。</p>
                ) : (
                  <ul className="target-bound-list">
                    {rows.map((item) => (
                      <li key={item.ref}>
                        <button
                          className={item.ref === selected?.ref && option === kind ? "active" : undefined}
                          onClick={() => {
                            setKind(option);
                            choose(item);
                          }}
                          type="button"
                        >
                          {item.label}
                        </button>
                        <span className="target-bound-count">{item.bindingCount} 个凭证</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      </details>}
    </div>
  );
}

/** Summary line for the fold. */
export function boundSummary(bound: BoundState | null, error?: string | null): string {
  if (error) return "读取失败";
  if (!bound) return "加载中…";
  const partial = bound.degraded ? "（可能不完整）" : "";
  return bound.targets.length > 0 ? `${bound.targets.length} 个范围已绑定${partial}` : `暂无${partial}`;
}

function HighlightedLabel({ label, query }: { label: string; query: string }) {
  const needle = query.trim().toLowerCase();
  const at = needle ? label.toLowerCase().indexOf(needle) : -1;
  if (at < 0) return <span>{label}</span>;
  return (
    <span>
      {label.slice(0, at)}
      <mark>{label.slice(at, at + needle.length)}</mark>
      {label.slice(at + needle.length)}
    </span>
  );
}
