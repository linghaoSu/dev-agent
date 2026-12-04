import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, fetchTaskGroupPage, fetchTaskGroupTasks, locateTaskGroup, type TaskGroupPage, type TaskStatusCounts } from "./api.ts";
import { usePolling } from "./hooks.ts";
import {
  activeTaskIdInRow,
  clickParentRow,
  findSelectedRow,
  groupOfSelection,
  placeSelection,
  isExpandableGroup,
  mergeTaskGroups,
  nestReviewViewRows,
  type TaskGroup,
  type TaskGroupChildRow,
} from "./task-groups.ts";
import type { Filter } from "./task-status.ts";

/** Expanded groups' rows change without the group summary changing, so they poll on their own. */
const CHILD_POLL_INTERVAL_MS = 30_000;

export interface TaskGroupQueue {
  groups: TaskGroup[];
  rowsByKey: ReadonlyMap<string, TaskGroupChildRow[]>;
  expanded: ReadonlySet<string>;
  /**
   * The row `?task=` resolves to, the group it is in, and the task to
   * highlight: the row itself, or a view task nested under it.
   */
  selectedRow: { groupKey: string; row: TaskGroupChildRow; activeTaskId: string } | undefined;
  statusCounts: TaskStatusCounts | null;
  hasMore: boolean;
  loadingMore: boolean;
  /** The last "load more" failed; the row offers a retry instead. */
  loadMoreFailed: boolean;
  /** Groups placed by a deep link that the loaded pages have not reached yet. */
  unloadedKeys: ReadonlySet<string>;
  /** The deep-linked group to announce above the list, until dismissed. */
  locatedNotice: TaskGroup | undefined;
  dismissLocatedNotice: () => void;
  loaded: boolean;
  error: string | null;
  clickGroup: (group: TaskGroup) => void;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
  reset: () => void;
  setError: (message: string | null) => void;
}

/**
 * The grouped task queue's state (docs/design/task-list-grouping.md): the
 * head page polled every 60s as before, pages appended on scroll, groups
 * located for deep links, and the rows of expanded groups.
 */
export function useTaskGroupQueue({
  enabled,
  filter,
  selectedId,
  selectTask,
  clearSelection,
  onUnauthorized,
}: {
  enabled: boolean;
  filter: Filter;
  selectedId: string | null;
  selectTask: (taskId: string, options?: { replace?: boolean }) => void;
  clearSelection: () => void;
  /** Returns true when it handled the error (a 401). */
  onUnauthorized: (error: unknown) => boolean;
}): TaskGroupQueue {
  // Each tagged with the filter it was loaded under: a filter switch leaves the
  // previous filter's data in state until the new data lands, and nothing may
  // treat it as the current filter's (placeSelection).
  const [pageState, setPageState] = useState<{ filter: Filter; groups: TaskGroup[] }>({ filter, groups: [] });
  const [locatedState, setLocatedState] = useState<{ filter: Filter; groups: TaskGroup[] }>({ filter, groups: [] });
  const [rowState, setRowState] = useState<{ filter: Filter; byKey: Map<string, TaskGroupChildRow[]> }>(() => ({ filter, byKey: new Map() }));
  const pages = pageState.groups;
  const rowsByKey = rowState.byKey;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [aliases, setAliases] = useState<Map<string, string>>(() => new Map());
  const [statusCounts, setStatusCounts] = useState<TaskStatusCounts | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [dismissedNoticeKey, setDismissedNoticeKey] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nextCursorRef = useRef<string | null>(null);
  const loadingMoreRef = useRef(false);
  const filterRef = useRef<Filter>(filter);
  const selectedIdRef = useRef(selectedId);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    filterRef.current = filter;
    // A position in one filter's sequence means nothing in another's, and a
    // located group's summary was computed under the old filter.
    nextCursorRef.current = null;
    setHasMore(false);
    setLoadMoreFailed(false);
    setLocatedState({ filter, groups: [] });
    setRowState({ filter, byKey: new Map() });
  }, [filter]);

  // A located group the pages now contain is the pages' to show: their copy
  // is refreshed every poll, the located one never is.
  const located = useMemo(() => {
    if (locatedState.filter !== pageState.filter) return [];
    const pageKeys = new Set(pages.map((group) => group.key));
    return locatedState.groups.filter((group) => !pageKeys.has(group.key));
  }, [locatedState, pageState.filter, pages]);
  const groups = useMemo(() => mergeTaskGroups(pages, located), [pages, located]);

  const handleError = useCallback((loadError: unknown) => {
    if (onUnauthorized(loadError)) return;
    setLoaded(true);
    setError(loadError instanceof Error ? loadError.message : String(loadError));
  }, [onUnauthorized]);

  const applyHead = useCallback(({ filter: pageFilter, page }: { filter: Filter; page: TaskGroupPage }) => {
    if (pageFilter !== filterRef.current) return;
    setPageState({ filter: pageFilter, groups: page.groups });
    setStatusCounts(page.statusCounts);
    nextCursorRef.current = page.nextCursor ?? null;
    setHasMore(Boolean(page.nextCursor));
    setLoaded(true);
    setError(null);
    const first = page.groups[0];
    // Same as clicking the first parent row: open it on its newest task.
    if (!selectedIdRef.current && first) {
      setExpanded((current) => clickParentRow(first, current).expanded);
      selectTask(first.latestTask.id, { replace: true });
    } else if (!page.groups.length && selectedIdRef.current) {
      clearSelection();
    }
  }, [clearSelection, selectTask]);

  const loadHead = useCallback(async () => ({ filter, page: await fetchTaskGroupPage({ filter }) }), [filter]);
  usePolling({ enabled, intervalMs: 60_000, load: loadHead, onData: applyHead, onError: handleError });

  const refresh = useCallback(async () => {
    try {
      applyHead(await loadHead());
    } catch (loadError) {
      handleError(loadError);
    }
  }, [applyHead, handleError, loadHead]);

  const loadMore = useCallback(async () => {
    const cursor = nextCursorRef.current;
    if (!cursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await fetchTaskGroupPage({ filter, cursor });
      // A page from the previous filter would mix sequences; the new filter
      // has already loaded its own head.
      if (filterRef.current !== filter) return;
      nextCursorRef.current = page.nextCursor ?? null;
      setHasMore(Boolean(page.nextCursor));
      // The page just read is the freshest copy of its groups, so it goes first.
      setPageState((current) => ({ filter, groups: mergeTaskGroups(page.groups, current.groups) }));
      setLoadMoreFailed(false);
    } catch (loadError) {
      // The loaded groups stay usable; the row turns into a retry rather than
      // a page-wide error. A 401 still signs the operator out.
      if (filterRef.current === filter && !onUnauthorized(loadError)) setLoadMoreFailed(true);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [filter, onUnauthorized]);

  // Rows of the expanded groups: fetched as soon as a group opens (the poller
  // ticks immediately when its inputs change) and refreshed while open.
  // Keyed on the sorted key list, not the Set's identity, so re-adding an
  // already-open group does not restart the poller. Only groups still in the
  // list: one that dropped out (filter, retention) stops being fetched.
  const listedKeys = new Set(groups.map((group) => group.key));
  const expandedSignature = [...expanded].filter((key) => listedKeys.has(key)).sort().join("\n");
  const loadChildren = useCallback(async () => {
    const keys = expandedSignature ? expandedSignature.split("\n") : [];
    const entries = await Promise.all(keys.map(async (key): Promise<[string, TaskGroupChildRow[]]> => {
      try {
        return [key, nestReviewViewRows((await fetchTaskGroupTasks(key, filter)).tasks)];
      } catch (loadError) {
        // A group that vanished (retention) or became unreadable shows as
        // empty rather than failing every other open group's refresh.
        if (loadError instanceof ApiError && loadError.status === 404) return [key, []];
        throw loadError;
      }
    }));
    return { filter, entries };
  }, [expandedSignature, filter]);
  const applyChildren = useCallback((result: { filter: Filter; entries: Array<[string, TaskGroupChildRow[]]> }) => {
    if (result.filter !== filterRef.current) return;
    setRowState({ filter: result.filter, byKey: new Map(result.entries.map(([key, rows]) => [key, rows])) });
  }, []);
  usePolling({
    enabled: enabled && expandedSignature !== "",
    intervalMs: CHILD_POLL_INTERVAL_MS,
    load: loadChildren,
    onData: applyChildren,
    onError: handleError,
  });

  const clickGroup = useCallback((group: TaskGroup) => {
    const next = clickParentRow(group, expanded);
    setExpanded(next.expanded);
    if (next.select) selectTask(next.select);
  }, [expanded, selectTask]);

  // Bring the selection into view once per selection (and filter): expand the
  // group it is in, or ask the server where it is. Once, so collapsing the
  // group by hand afterwards is not undone by the next render.
  const placedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedId || !loaded) return;
    const marker = `${filter}|${selectedId}`;
    if (placedRef.current === marker) return;
    const expand = (key: string) => setExpanded((current) => current.has(key) ? current : new Set(current).add(key));
    const placement = placeSelection({ selectedId, filter, pages: pageState, located: locatedState, rows: rowState, aliases });
    // Not marked as placed: the current filter's data is not in yet.
    if (placement.kind === "wait") return;
    if (placement.kind === "row") {
      placedRef.current = marker;
      expand(placement.groupKey);
      return;
    }
    if (placement.kind === "group") {
      placedRef.current = marker;
      if (isExpandableGroup(placement.group)) expand(placement.group.key);
      return;
    }
    placedRef.current = marker;
    // Not cancelled when the effect re-runs: its inputs change on every poll,
    // and the selection is already marked as placed. Stale only if the
    // operator moved on.
    const stale = () => selectedIdRef.current !== selectedId || filterRef.current !== filter;
    locateTaskGroup(selectedId, filter)
      .then((location) => {
        if (stale()) return;
        setAliases((current) => new Map(current).set(selectedId, location.rowTaskId));
        if (!location.group) return;
        const found = location.group;
        setLocatedState((current) => ({
          filter,
          groups: mergeTaskGroups([found], current.filter === filter ? current.groups : []),
        }));
        if (isExpandableGroup(found)) expand(found.key);
      })
      .catch((locateError) => {
        // A missing task is the detail pane's to report (it falls back to the
        // head); anything else is a queue error.
        if (stale() || (locateError instanceof ApiError && locateError.status === 404)) return;
        handleError(locateError);
      });
  }, [aliases, filter, handleError, loaded, locatedState, pageState, rowState, selectedId]);

  const selectedRow = useMemo(() => {
    const found = findSelectedRow(selectedId, rowsByKey, aliases);
    if (!found) return undefined;
    const row = rowsByKey.get(found.groupKey)?.find((candidate) => candidate.task.id === found.rowTaskId);
    return row ? { groupKey: found.groupKey, row, activeTaskId: activeTaskIdInRow(selectedId, row) } : undefined;
  }, [aliases, rowsByKey, selectedId]);

  // `located` already excludes groups the pages contain.
  const unloadedKeys = useMemo(() => new Set(located.map((group) => group.key)), [located]);

  const selectedGroupKey = selectedRow?.groupKey ?? groupOfSelection(selectedId, groups)?.key;
  const locatedNotice = selectedGroupKey && unloadedKeys.has(selectedGroupKey) && dismissedNoticeKey !== selectedGroupKey
    ? groups.find((group) => group.key === selectedGroupKey)
    : undefined;
  const dismissLocatedNotice = useCallback(() => setDismissedNoticeKey(selectedGroupKey ?? null), [selectedGroupKey]);

  const reset = useCallback(() => {
    setPageState({ filter: filterRef.current, groups: [] });
    setLocatedState({ filter: filterRef.current, groups: [] });
    setRowState({ filter: filterRef.current, byKey: new Map() });
    setExpanded(new Set());
    setAliases(new Map());
    setStatusCounts(null);
    setHasMore(false);
    setLoadMoreFailed(false);
    nextCursorRef.current = null;
    setLoaded(false);
    setError(null);
  }, []);

  return {
    groups,
    rowsByKey,
    expanded,
    selectedRow,
    statusCounts,
    hasMore,
    loadingMore,
    loadMoreFailed,
    unloadedKeys,
    locatedNotice,
    dismissLocatedNotice,
    loaded,
    error,
    clickGroup,
    loadMore,
    refresh,
    reset,
    setError,
  };
}
