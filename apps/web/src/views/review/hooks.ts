import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type {
  DiffHunk,
  ReviewViewFileResponse,
  ReviewViewHoverFile,
  ReviewViewHoverSummary,
  ReviewViewCommentAnchor,
  ReviewViewDiscussion,
  ReviewViewDraft,
  ReviewViewResponse,
  ReviewViewUser,
} from "@ci-agent/shared";

import type { ReviewViewBackend } from "./backend.ts";
import { commentControls, draftRepliesByDiscussion, isReviewing, type CommentControls } from "./comments.ts";
import { EMPTY_HOVER_FILE, hoverActive } from "./hover.ts";
import { EMPTY_LAZY, filesToFetch, lazyReducer, type LazyFiles } from "./lazy.ts";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface CommentsState {
  status: "off" | "loading" | "ready" | "error";
  error: string | null;
  currentUser: ReviewViewUser | null;
  discussions: ReviewViewDiscussion[];
  drafts: ReviewViewDraft[];
  draftReplies: Map<string, ReviewViewDraft[]>;
  controls: CommentControls;
  reviewing: boolean;
  /** Bumped after every write so open composers / previews can refresh. */
  revision: number;
}

export interface CommentActions {
  reload(): void;
  startReview(): void;
  comment(anchor: ReviewViewCommentAnchor, body: string, draft: boolean): Promise<void>;
  reply(discussionId: string, body: string, draft: boolean): Promise<void>;
  resolve(discussionId: string, resolved: boolean): Promise<void>;
  editNote(noteId: string, body: string): Promise<void>;
  deleteNote(noteId: string): Promise<void>;
  editDraft(draftId: string, body: string): Promise<void>;
  deleteDraft(draftId: string): Promise<void>;
  award(noteId: string, name: string, add: boolean): Promise<void>;
  publish(summary: string): Promise<void>;
  /** Renders Markdown through GitLab; cached per text for drafts. */
  markdown(text: string): Promise<string>;
}

/**
 * The comment side of the page (§13.5): discussions and the user's drafts,
 * read live from GitLab (through our routes), refreshed after every write.
 * Nothing is kept here beyond what is on screen. Without a GitLab login the
 * routes would answer 401, so they are not called at all.
 */
export function useComments(response: ReviewViewResponse, backend: ReviewViewBackend): [CommentsState, CommentActions] {
  const enabled = response.currentUser !== null && Boolean(response.diff);
  const [status, setStatus] = useState<CommentsState["status"]>(enabled ? "loading" : "off");
  const [error, setError] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<ReviewViewUser | null>(response.currentUser);
  const [discussions, setDiscussions] = useState<ReviewViewDiscussion[]>([]);
  const [drafts, setDrafts] = useState<ReviewViewDraft[]>([]);
  const [started, setStarted] = useState(false);
  const [revision, setRevision] = useState(0);
  const [reloadToken, setReloadToken] = useState(0);
  // Keep pending refreshes across overlapping writes until the latest read succeeds.
  const dirty = useRef({ discussions: true, drafts: true });
  const markdownCache = useRef(new Map<string, Promise<string>>());
  // Polling (GENERATING, §17.1) hands in a new response object every few seconds; only a
  // different signed-in user should reload the discussions, not every refresh.
  const userKey = response.currentUser?.username ?? null;
  const fallbackUser = useRef(response.currentUser);
  useEffect(() => {
    fallbackUser.current = response.currentUser;
  }, [response.currentUser]);

  useEffect(() => {
    dirty.current = { discussions: true, drafts: true };
  }, [backend, enabled, userKey]);

  useEffect(() => {
    if (!enabled) {
      setStatus("off");
      return;
    }
    let cancelled = false;
    const requested = dirty.current;
    Promise.all([dirty.current.discussions ? backend.discussions() : null, dirty.current.drafts ? backend.drafts() : null])
      .then(([loaded, pending]) => {
        if (cancelled || requested !== dirty.current) return;
        if (loaded) {
          setCurrentUser(loaded.currentUser ?? fallbackUser.current);
          setDiscussions(loaded.discussions);
        }
        if (pending) setDrafts(pending);
        dirty.current = { discussions: false, drafts: false };
        setError(null);
        setStatus("ready");
      })
      .catch((failure: unknown) => {
        if (cancelled || requested !== dirty.current) return;
        setError(messageOf(failure));
        setStatus((previous) => (previous === "ready" ? "ready" : "error"));
      });
    return () => {
      cancelled = true;
    };
  }, [backend, enabled, reloadToken, userKey]);

  const reload = useCallback((draft?: boolean) => {
    dirty.current = {
      discussions: dirty.current.discussions || draft !== true,
      drafts: dirty.current.drafts || draft !== false,
    };
    setReloadToken((token) => token + 1);
  }, []);
  const afterWrite = useCallback((draft?: boolean) => {
    setRevision((value) => value + 1);
    reload(draft);
  }, [reload]);

  const actions = useMemo<CommentActions>(() => {
    const write = async (operation: () => Promise<unknown>, draft?: boolean) => {
      try {
        await operation();
      } finally {
        afterWrite(draft);
      }
    };
    return {
      reload: () => reload(),
      startReview: () => setStarted(true),
      comment: async (anchor, body, draft) => {
        if (!response.diff) return;
        await write(() => backend.comment({ headSha: response.view.headSha, anchor, body, draft }), draft);
        if (draft) setStarted(true);
      },
      reply: async (discussionId, body, draft) => {
        await write(() => backend.reply(discussionId, body, draft), draft);
        if (draft) setStarted(true);
      },
      resolve: (discussionId, resolved) => write(() => backend.resolve(discussionId, resolved)),
      editNote: (noteId, body) => write(() => backend.editNote(noteId, body)),
      deleteNote: (noteId) => write(() => backend.deleteNote(noteId)),
      editDraft: (draftId, body) => write(() => backend.editDraft(draftId, body)),
      deleteDraft: (draftId) => write(() => backend.deleteDraft(draftId)),
      award: (noteId, name, add) => write(() => backend.award(noteId, name, add)),
      publish: async (summary) => {
        await write(() => backend.publish(summary));
        setStarted(false);
      },
      markdown: (text) => {
        const cached = markdownCache.current.get(text);
        if (cached) return cached;
        const pending = backend.markdown(text);
        markdownCache.current.set(text, pending);
        pending.catch(() => markdownCache.current.delete(text));
        return pending;
      },
    };
  }, [afterWrite, backend, reload, response.diff, response.view.headSha]);

  const state: CommentsState = {
    status,
    error,
    currentUser,
    discussions,
    drafts,
    draftReplies: useMemo(() => draftRepliesByDiscussion(drafts), [drafts]),
    controls: commentControls({ ...response, currentUser }, drafts.length),
    reviewing: isReviewing(started, drafts),
    revision,
  };
  return [state, actions];
}

export interface LazyLines {
  state: LazyFiles;
  need(fileId: string): void;
  retry(fileId: string): void;
  /** The file's hunks with lines, fetching them first when they are not here yet. */
  ensure(fileId: string): Promise<DiffHunk[]>;
}

/**
 * `GET …/files/:fileId`, one request per file however many parts of the page
 * need it: the §13.4 lines of an omitted file and its §18.8 hover slice come
 * from the same response. A failed request is forgotten so a retry fetches
 * again; `invalidate` drops everything (the hover index was refreshed).
 */
export interface FileFetcher {
  file(fileId: string): Promise<ReviewViewFileResponse>;
  /** §18.8.4 read the file again (a pending index may have written its slice since), replacing the cached answer. */
  refresh(fileId: string): Promise<ReviewViewFileResponse>;
  invalidate(): void;
}

export function fileFetcher(backend: Pick<ReviewViewBackend, "file">): FileFetcher {
  const cache = new Map<string, Promise<ReviewViewFileResponse>>();
  const file = (fileId: string): Promise<ReviewViewFileResponse> => {
    const cached = cache.get(fileId);
    if (cached) return cached;
    const pending = backend.file(fileId);
    cache.set(fileId, pending);
    pending.catch(() => {
      if (cache.get(fileId) === pending) cache.delete(fileId);
    });
    return pending;
  };
  return {
    file,
    refresh(fileId) {
      cache.delete(fileId);
      return file(fileId);
    },
    invalidate() {
      cache.clear();
    },
  };
}

export interface HoverFiles {
  /** The summary the page draws from (see `reconcileHover`). */
  summary: ReviewViewHoverSummary | undefined;
  active: boolean;
  /** Fetched slices by fileId; absent while not fetched (or not indexed). */
  files: Readonly<Record<string, ReviewViewHoverFile>>;
  /**
   * What tokens and cards read: `files` once the index is final; while it is pending (§18.8.4), the
   * slices a per-file server has already written for files hovered so far. Diagnostics come from `files` only.
   */
  slices: Readonly<Record<string, ReviewViewHoverFile>>;
  /** §18.8.4 files whose pending-time slice is not final yet (`hoverPending`): more may still come. */
  partial: ReadonlySet<string>;
  /** §18.8.17 of `partial`, the files whose diff lines are final (`hoverPendingUnchanged`): only unchanged lines may grow. */
  unchangedPending: ReadonlySet<string>;
  /** §18.8.4 why a file's slice could not be read, for its loading card; absent while loading or loaded. */
  errors: Readonly<Record<string, string>>;
  /** The file is on screen: fetch its slice once, if the index has anything for it. */
  need(fileId: string): void;
  /** §18.8.4 the loading card's「重试」: forget the failure and fetch again. */
  retry(fileId: string): void;
  /**
   * §18.8.4 a loading card is open on this file while the index is pending: read it again, past the
   * cache, and keep whatever slice the server has written for it so far.
   */
  look(fileId: string): Promise<void>;
}

interface EarlySlice {
  slice: ReviewViewHoverFile;
  pending: boolean;
  /** §18.8.17 pending for the unchanged lines only. */
  unchangedOnly: boolean;
}

/**
 * §18.8.3: each indexed file's tokens and diagnostics, read with its lines
 * from `GET …/files/:fileId` once its diff section renders. Starts over when
 * the applied summary changes (「刷新」after a pending index turned final).
 * §18.8.4: while the index is pending, slices read for loading cards (`look`)
 * are kept apart, across the pending summary's updates, and seed `files`
 * when the index turns final (the fetch that follows replaces them).
 */
export function useHoverFiles(fetcher: FileFetcher, summary: ReviewViewHoverSummary | undefined): HoverFiles {
  const active = hoverActive(summary);
  const pendingIndex = summary?.status === "pending";
  const generation = `${summary?.status ?? "none"}|${summary?.updatedAt ?? ""}`;
  const indexed = useMemo(() => new Set(summary?.indexedFileIds ?? []), [summary]);
  const [state, setState] = useState<{ generation: string; files: Record<string, ReviewViewHoverFile>; errors: Record<string, string> }>({ generation, files: {}, errors: {} });
  const [early, setEarly] = useState<Record<string, EarlySlice>>({});
  const requested = useRef({ generation, ids: new Set<string>() });
  if (requested.current.generation !== generation) requested.current = { generation, ids: new Set() };
  const need = useCallback(
    (fileId: string) => {
      if (!active || !indexed.has(fileId)) return;
      const current = requested.current;
      if (current.ids.has(fileId)) return;
      current.ids.add(fileId);
      fetcher
        .file(fileId)
        .then((response) =>
          setState((previous) => {
            const same = previous.generation === generation;
            const { [fileId]: _cleared, ...errors } = same ? previous.errors : {};
            return { generation, files: { ...(same ? previous.files : {}), [fileId]: response.hover ?? EMPTY_HOVER_FILE }, errors };
          }),
        )
        .catch((failure: unknown) => {
          current.ids.delete(fileId);
          setState((previous) => {
            const same = previous.generation === generation;
            return { generation, files: same ? previous.files : {}, errors: { ...(same ? previous.errors : {}), [fileId]: messageOf(failure) } };
          });
        });
    },
    [active, fetcher, generation, indexed],
  );
  const retry = useCallback(
    (fileId: string) => {
      setState((previous) => {
        if (previous.generation !== generation || !(fileId in previous.errors)) return previous;
        const { [fileId]: _cleared, ...errors } = previous.errors;
        return { ...previous, errors };
      });
      need(fileId);
    },
    [generation, need],
  );
  const look = useCallback(
    (fileId: string) => {
      if (!pendingIndex) return Promise.resolve();
      return fetcher.refresh(fileId).then(
        (response) => {
          if (!response.hover) return;
          const next: EarlySlice = {
            slice: response.hover,
            pending: response.hoverPending === true,
            unchangedOnly: response.hoverPending === true && response.hoverPendingUnchanged === true,
          };
          setEarly((previous) => (previous[fileId]?.slice === next.slice ? previous : { ...previous, [fileId]: next }));
        },
        // A failed look leaves the card at「生成中」; the next one tries again.
        () => undefined,
      );
    },
    [fetcher, pendingIndex],
  );
  const same = state.generation === generation;
  const own = same ? state.files : EMPTY_FILES;
  const errors = same ? state.errors : EMPTY_ERRORS;
  const files = useMemo(() => {
    if (!active) return EMPTY_FILES;
    const seeded = Object.entries(early).filter(([fileId]) => indexed.has(fileId) && !(fileId in own));
    return seeded.length === 0 ? own : { ...Object.fromEntries(seeded.map(([fileId, entry]) => [fileId, entry.slice])), ...own };
  }, [active, early, indexed, own]);
  const pendingSlices = useMemo(() => (pendingIndex ? Object.fromEntries(Object.entries(early).map(([fileId, entry]) => [fileId, entry.slice])) : EMPTY_FILES), [early, pendingIndex]);
  const partial = useMemo(() => new Set(pendingIndex ? Object.entries(early).filter(([, entry]) => entry.pending).map(([fileId]) => fileId) : []), [early, pendingIndex]);
  const unchangedPending = useMemo(
    () => new Set(pendingIndex ? Object.entries(early).filter(([, entry]) => entry.pending && entry.unchangedOnly).map(([fileId]) => fileId) : []),
    [early, pendingIndex],
  );
  return { summary, active, files, slices: active ? files : pendingSlices, partial, unchangedPending, errors, need, retry, look };
}

const EMPTY_FILES: Readonly<Record<string, ReviewViewHoverFile>> = {};
const EMPTY_ERRORS: Readonly<Record<string, string>> = {};

/** §13.4: per-file lines on demand, through the `lazyReducer` state machine. */
export function useLazyLines(backend: Pick<ReviewViewBackend, "file">): LazyLines {
  const [state, dispatch] = useReducer(lazyReducer, EMPTY_LAZY);
  const inFlight = useRef(new Set<string>());
  const waiting = useRef(new Map<string, Array<{ resolve: (hunks: DiffHunk[]) => void; reject: (error: Error) => void }>>());

  useEffect(() => {
    for (const fileId of filesToFetch(state, inFlight.current)) {
      inFlight.current.add(fileId);
      backend
        .file(fileId)
        .then(({ hunks }) => {
          dispatch({ type: "loaded", fileId, hunks });
          for (const waiter of waiting.current.get(fileId) ?? []) waiter.resolve(hunks);
        })
        .catch((failure: unknown) => {
          const message = messageOf(failure);
          dispatch({ type: "failed", fileId, message });
          for (const waiter of waiting.current.get(fileId) ?? []) waiter.reject(new Error(message));
        })
        .finally(() => {
          inFlight.current.delete(fileId);
          waiting.current.delete(fileId);
        });
    }
  }, [backend, state]);

  const need = useCallback((fileId: string) => dispatch({ type: "need", fileId }), []);
  const retry = useCallback((fileId: string) => dispatch({ type: "retry", fileId }), []);
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);
  const ensure = useCallback((fileId: string) => {
    const loaded = stateRef.current.hunks[fileId];
    if (loaded) return Promise.resolve(loaded);
    return new Promise<DiffHunk[]>((resolve, reject) => {
      waiting.current.set(fileId, [...(waiting.current.get(fileId) ?? []), { resolve, reject }]);
      dispatch({ type: stateRef.current.status[fileId] === "error" ? "retry" : "need", fileId });
    });
  }, []);
  return { state, need, retry, ensure };
}
