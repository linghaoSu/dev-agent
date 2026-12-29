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
  preferGroup: (filter: Filter, key: string) => void;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void> | undefined;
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
  autoSelectHead,
  filter,
  projectId,
  starred = false,
  starRevision = 0,
  onEmptyHead,
  selectedId,
  selectTask,
  onUnauthorized,
}: {
  enabled: boolean;
  autoSelectHead: boolean;
  filter: Filter;
  projectId?: number;
  starred?: boolean;
  starRevision?: number;
  onEmptyHead?: () => void;
  selectedId: string | null;
  selectTask: (taskId: string, options?: { replace?: boolean }) => void;
  /** Returns true when it handled the error (a 401). */
  onUnauthorized: (error: unknown) => boolean;
}): TaskGroupQueue {
  const queryKey = `${projectId ?? "all"}:${filter}:${starred ? starRevision : "all"}`;
  // Scope the page, located groups, and expanded rows to the same queue.
  const [pageState, setPageState] = useState<{ filter: string; groups: TaskGroup[] }>({ filter: queryKey, groups: [] });
  const [locatedState, setLocatedState] = useState<{ filter: string; groups: TaskGroup[] }>({ filter: queryKey, groups: [] });
  const [rowState, setRowState] = useState<{ filter: string; byKey: Map<string, TaskGroupChildRow[]> }>(() => ({ filter: queryKey, byKey: new Map() }));
  const currentPage = pageState.filter === queryKey;
  const pages = useMemo(() => currentPage ? pageState.groups : [], [currentPage, pageState.groups]);
  const rowsByKey = useMemo(() => rowState.filter === queryKey ? rowState.byKey : new Map<string, TaskGroupChildRow[]>(),
    [queryKey, rowState]);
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
  const queryKeyRef = useRef(queryKey);
  const preferredGroup = useRef<{ filter: Filter; key: string } | undefined>(undefined);
  const preferGroup = useCallback((filter: Filter, key: string) => { preferredGroup.current = { filter, key }; }, []);
  const selectedIdRef = useRef(selectedId);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    queryKeyRef.current = queryKey;
    setError(null);
    // A position in one filter's sequence means nothing in another's, and a
    // located group's summary was computed under the old filter.
    nextCursorRef.current = null;
    setHasMore(false);
    setLoadMoreFailed(false);
    setLocatedState({ filter: queryKey, groups: [] });
    setRowState({ filter: queryKey, byKey: new Map() });
  }, [queryKey]);

  // A located group the pages now contain is the pages' to show: their copy
  // is refreshed every poll, the located one never is.
  const located = useMemo(() => {
    if (locatedState.filter !== queryKey) return [];
    const pageKeys = new Set(pages.map((group) => group.key));
    return locatedState.groups.filter((group) => !pageKeys.has(group.key));
  }, [locatedState, pages, queryKey]);
  const groups = useMemo(() => mergeTaskGroups(pages, located), [pages, located]);

  const handleError = useCallback((loadError: unknown) => {
    if (onUnauthorized(loadError)) return;
    setLoaded(true);
    setError(loadError instanceof Error ? loadError.message : String(loadError));
  }, [onUnauthorized]);

  const applyHead = useCallback(({ key, page }: { key: string; page: TaskGroupPage }) => {
    if (key !== queryKeyRef.current) return;
    if (onEmptyHead && page.groups.length === 0 && !page.nextCursor) {
      onEmptyHead();
      return;
    }
    setPageState({ filter: key, groups: page.groups });
    setStatusCounts(page.statusCounts);
    nextCursorRef.current = page.nextCursor ?? null;
    setHasMore(Boolean(page.nextCursor));
    setLoaded(true);
    setError(null);
    // Other views need recent projects, but selecting a task replaces their URL.
    if (!autoSelectHead) return;
    const preferred = preferredGroup.current;
    const first = (preferred?.filter === filter ? page.groups.find((group) => group.key === preferred.key) : undefined) ?? page.groups[0];
    if (preferred?.filter === filter) preferredGroup.current = undefined;
    // Same as clicking the first parent row: open it on its newest task.
    if (!selectedIdRef.current && first) {
      if (isExpandableGroup(first)) setExpanded((current) => new Set(current).add(first.key));
      selectTask(first.latestTask.id, { replace: true });
    }
    // A direct task link can remain open even when the queue filter has no matches.
  }, [autoSelectHead, filter, onEmptyHead, selectTask]);

  const loadHead = useCallback(async () => ({ key: queryKey, page: await fetchTaskGroupPage({ filter, projectId, starred }) }), [filter, projectId, queryKey, starred]);
  const refresh = usePolling({ enabled, intervalMs: 60_000, load: loadHead, onData: applyHead, onError: handleError });

  const loadMore = useCallback(async () => {
    const cursor = nextCursorRef.current;
    if (!cursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await fetchTaskGroupPage({ filter, projectId, cursor, starred });
      // A page from the previous filter would mix sequences; the new filter
      // has already loaded its own head.
      if (queryKeyRef.current !== queryKey) return;
      nextCursorRef.current = page.nextCursor ?? null;
      setHasMore(Boolean(page.nextCursor));
      // The page just read is the freshest copy of its groups, so it goes first.
      setPageState((current) => ({ filter: queryKey, groups: mergeTaskGroups(page.groups, current.groups) }));
      setLoadMoreFailed(false);
    } catch (loadError) {
      // The loaded groups stay usable; the row turns into a retry rather than
      // a page-wide error. A 401 still signs the operator out.
      if (queryKeyRef.current === queryKey && !onUnauthorized(loadError)) setLoadMoreFailed(true);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [filter, onUnauthorized, projectId, queryKey, starred]);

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
        return [key, nestReviewViewRows((await fetchTaskGroupTasks(key, filter, projectId, starred)).tasks)];
      } catch (loadError) {
        // A group that vanished (retention) or became unreadable shows as
        // empty rather than failing every other open group's refresh.
        if (loadError instanceof ApiError && loadError.status === 404) return [key, []];
        throw loadError;
      }
    }));
    return { key: queryKey, entries };
  }, [expandedSignature, filter, projectId, queryKey, starred]);
  const applyChildren = useCallback((result: { key: string; entries: Array<[string, TaskGroupChildRow[]]> }) => {
    if (result.key !== queryKeyRef.current) return;
    setRowState({ filter: result.key, byKey: new Map(result.entries.map(([key, rows]) => [key, rows])) });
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
    if (next.select && next.select !== selectedIdRef.current) selectTask(next.select);
  }, [expanded, selectTask]);

  // Bring the selection into view once per selection (and filter): expand the
  // group it is in, or ask the server where it is. Once, so collapsing the
  // group by hand afterwards is not undone by the next render.
  const placedRef = useRef<symbol | null>(null);
  useEffect(() => {
    // Even A → B → A needs a fresh placement when B hasn't loaded yet.
    // The first A's outstanding lookup must not populate the new queue.
    placedRef.current = null;
  }, [enabled, queryKey, selectedId]);
  useEffect(() => {
    if (!enabled || !selectedId || !loaded || placedRef.current) return;
    const expand = (key: string) => setExpanded((current) => current.has(key) ? current : new Set(current).add(key));
    const placement = placeSelection({ selectedId, filter: queryKey, pages: pageState, located: locatedState, rows: rowState, aliases });
    // Not marked as placed: the current filter's data is not in yet.
    if (placement.kind === "wait") return;
    const marker = Symbol(selectedId);
    placedRef.current = marker;
    if (placement.kind === "row") {
      expand(placement.groupKey);
      return;
    }
    if (placement.kind === "group") {
      if (isExpandableGroup(placement.group)) expand(placement.group.key);
      return;
    }
    // Not cancelled when the effect re-runs: its inputs change on every poll,
    // and the selection is already marked as placed. Stale only if the
    // operator moved on.
    const stale = () => placedRef.current !== marker;
    locateTaskGroup(selectedId, filter, projectId, starred)
      .then((location) => {
        if (stale()) return;
        setAliases((current) => new Map(current).set(selectedId, location.rowTaskId));
        if (!location.group) return;
        const found = location.group;
        setLocatedState((current) => ({
          filter: queryKey,
          groups: mergeTaskGroups([found], current.filter === queryKey ? current.groups : []),
        }));
        if (isExpandableGroup(found)) expand(found.key);
      })
      .catch((locateError) => {
        // A missing task is the detail pane's to report (it falls back to the
        // head); anything else is a queue error.
        if (stale() || (locateError instanceof ApiError && locateError.status === 404)) return;
        handleError(locateError);
      });
  }, [aliases, enabled, filter, handleError, loaded, locatedState, pageState, projectId, queryKey, rowState, selectedId, starred]);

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
    setPageState({ filter: queryKeyRef.current, groups: [] });
    setLocatedState({ filter: queryKeyRef.current, groups: [] });
    setRowState({ filter: queryKeyRef.current, byKey: new Map() });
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
    statusCounts: currentPage ? statusCounts : null,
    hasMore: currentPage && hasMore,
    loadingMore,
    loadMoreFailed,
    unloadedKeys,
    locatedNotice,
    dismissLocatedNotice,
    loaded: (currentPage && loaded) || Boolean(error),
    error,
    clickGroup,
    preferGroup,
    loadMore,
    refresh,
    reset,
    setError,
  };
}
