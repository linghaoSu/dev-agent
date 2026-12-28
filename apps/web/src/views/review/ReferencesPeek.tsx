/**
 * §18.8.18 the definition peek's「引用」tab (VS Code's Peek References):
 * who uses the definition shown, as the server lists it (`GET …/references`).
 *
 *   - right: the list — a summary line (「15 处 · 本次改动 3 处 · 4 个文件」,
 *     the tool), 「只看本次改动」, then one group per file (its places, a
 *     「本次改动 k」 chip; collapsible), each place a row: line number, a
 *     「写」 slot, the line's code with the name marked, 「本次改动」/「diff 中」;
 *   - left: the selected place's source (the definition peek's code view),
 *     with 「在 diff 中打开」/「展开到此处」/「在 GitLab 打开 ↗」 and 「复制路径」;
 *   - nothing to list: one message block instead of the two panes.
 *
 * The layer (HoverViews) knows the diff and does the actions; this draws,
 * fetches the preview and handles the keyboard.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ReviewViewDefinitionSource, ReviewViewLookupAnchor, ReviewViewReferencePlace, ReviewViewReferences } from "@ci-agent/shared";

import { ApiError, ReferencesUnavailableError, type ReviewViewDefinitionRequest } from "../../api.ts";
import { copyText } from "../../lib/clipboard.ts";
import { PeekBody, usePeekSyntax, type Loaded } from "./DefinitionPeek.tsx";
import type { DefinitionTarget } from "./hover.ts";
import { usePeekLookup, type LookupCaller, type PeekLookupParams } from "./PeekLookup.tsx";
import {
  initialReference,
  initiallyCollapsed,
  mergeSource,
  moreRange,
  nameLineScroll,
  referencePollDelay,
  referenceTextParts,
  referencesNoneText,
  referencesSummary,
  splitPath,
  visibleReferences,
  type PeekAction,
} from "./peek.ts";

const SKELETON_DELAY_MS = 300;

/** What the layer hands the tab. */
export interface ReferencesProps {
  rebuildTypes?: () => Promise<void>;
  /** The level's references (cached by the layer); `ReferencesUnavailableError` when the token has none to list. */
  load: (request: ReviewViewDefinitionRequest, fresh?: boolean, retry?: boolean) => Promise<ReviewViewReferences>;
  /** The source around a place, named by path and line (cached by the layer). */
  loadSource: (place: { path: string; line: number }, range?: { start: number; end: number }) => Promise<ReviewViewDefinitionSource>;
  /** Where the reader came from, so the list does not open on that very line. */
  here?: { path: string; line: number } | undefined;
  /** Where a place goes: in the diff (`diff`), folded in a diff file (`gap`), or GitLab. */
  placeTarget: (path: string, place: ReviewViewReferencePlace) => DefinitionTarget | null;
  /** The primary action on a place (the layer navigates; a GitLab link opens by itself). */
  onAction: (action: PeekAction, path: string, place: ReviewViewReferencePlace) => void;
  /** Dependency name for the empty block's wording, when the definition is external. */
  external?: string | undefined;
  /**
   * §18.8.19 the preview's code hovers like the definition tab's: a lookup card per word (drill-down,
   * 「查看定义」/「查看引用」), asked in the place's file at the head. Absent (lookups off): not hoverable.
   */
  lookup?: ReferencesLookup | undefined;
}

export interface ReferencesLookup {
  viewId: string;
  call: LookupCaller;
  /** The anchor an on-demand list issued for a file (its `fileAt`); a precise list's preview brings its own (`source.at`). */
  anchorOf?: (path: string) => string | undefined;
  onOpen: PeekLookupParams["onOpen"];
  /** §18.8.21 why a component has no documentation (the hover index's summary). */
  docSummary?: PeekLookupParams["docSummary"];
  components: PeekLookupParams["components"];
}

/**
 * §18.8.19 where a preview's words are looked up: the file the source was
 * read from (`at`, issued with it), else the anchor the on-demand list gave
 * its path. Only the head's lines (references are new-side only); none
 * without an anchor — the preview then is plain text, never an error.
 */
export function previewLookupAnchor(source: Pick<ReviewViewDefinitionSource, "side" | "at"> | null, path: string, anchorOf?: (path: string) => string | undefined): ReviewViewLookupAnchor | null {
  if (!source || source.side !== "new") return null;
  const at = source.at ?? anchorOf?.(path);
  return at ? { lookup: at } : null;
}

type ReferencesValue =
  | { state: "ready"; answer: ReviewViewReferences }
  | { state: "unavailable"; reason: ReferencesUnavailableError["reason"] }
  | { state: "error"; message: string };

export type ReferencesState =
  | { state: "loading"; skeleton: boolean; retry: () => void }
  | { state: "ready"; answer: ReviewViewReferences; retry: () => void }
  | { state: "unavailable"; reason: ReferencesUnavailableError["reason"]; retry: () => void }
  | { state: "error"; message: string; retry: () => void };

/**
 * The level's references: asked once `request` is set; while the answer is
 * `pending` and `polling`, asked again (fresh) after 5 s, 7.5 s, then every
 * 10 s. A new level drops the old answer.
 */
export function useReferences(
  request: ReviewViewDefinitionRequest | null,
  load: ReferencesProps["load"] | undefined,
  polling: boolean,
): ReferencesState {
  const key = request ? `${request.fileId}|${request.side}|${request.token}|${request.symbol ?? ""}` : "";
  const [answer, setAnswer] = useState<{ key: string; value: ReferencesValue } | null>(null);
  const [skeleton, setSkeleton] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [poll, setPoll] = useState(0);
  const requestRef = useRef(request);
  requestRef.current = request;

  useEffect(() => {
    const current = requestRef.current;
    if (!current || !load) return;
    let live = true;
    if (poll === 0) {
      setAnswer(null);
      setSkeleton(false);
    }
    const timer = window.setTimeout(() => {
      if (live) setSkeleton(true);
    }, SKELETON_DELAY_MS);
    // A reader's retry (not a poll) also re-runs an on-demand fallback that failed (§18.8.18).
    load({ fileId: current.fileId, side: current.side, token: current.token, ...(current.symbol !== undefined ? { symbol: current.symbol } : {}) }, poll > 0 || attempt > 0, attempt > 0 && poll === 0).then(
      (value) => {
        if (live) setAnswer({ key, value: { state: "ready", answer: value } });
      },
      (error: unknown) => {
        if (!live) return;
        if (error instanceof ReferencesUnavailableError) setAnswer({ key, value: { state: "unavailable", reason: error.reason } });
        // A failed re-ask while pending keeps what is shown.
        else if (poll === 0) setAnswer({ key, value: { state: "error", message: errorText(error) } });
      },
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [key, load, attempt, poll]);

  const shown = answer?.key === key ? answer.value : null;
  const pending = shown?.state === "ready" && shown.answer.status === "pending";
  useEffect(() => {
    if (!pending || !polling) return;
    const timer = window.setTimeout(() => setPoll((count) => count + 1), referencePollDelay(poll));
    return () => window.clearTimeout(timer);
  }, [pending, polling, poll]);
  // A new level starts its back-off over.
  useEffect(() => setPoll(0), [key]);

  const retry = useCallback(() => {
    setPoll(0);
    setAttempt((count) => count + 1);
  }, []);
  if (!shown) return { state: "loading", skeleton, retry };
  return { ...shown, retry };
}

export function ReferencesPane(props: ReferencesProps & { state: ReferencesState; height: number; onRetry: () => void; fileReferences?: boolean }) {
  const { state, height, onRetry } = props;
  if (state.state === "loading") {
    return (
      <div aria-busy="true" className="rv-refs" style={{ height }}>
        <span className="rv-sr-only" role="status">
          正在读取引用
        </span>
        {state.skeleton ? (
          <div aria-hidden="true" className="rv-def-peek-skeleton rv-refs-skeleton">
            {[64, 82, 48, 70].map((width, position) => (
              <span key={position} style={{ width: `${width}%` }} />
            ))}
          </div>
        ) : null}
      </div>
    );
  }
  if (state.state === "error") {
    return (
      <div className="rv-def-peek-message rv-def-peek-error rv-refs-message-row" role="alert">
        <span>{state.message}</span>
        <button className="rv-def-peek-button" onClick={onRetry} type="button">
          重试
        </button>
      </div>
    );
  }
  if (state.state === "unavailable") {
    const text = state.reason === "old_side" || state.reason === "missing_index"
      ? { title: state.reason === "old_side" ? "旧版本引用不可用" : "此提交的引用不可用", detail: "没有找到与该提交和定义匹配的代码索引。" }
      : state.reason === "not_current"
        ? { title: "历史版本不提供类型信息", detail: "只有当前版本的视图有类型信息与引用。" }
        : { title: "没有定义位置", detail: "这个标识符没有可查的定义。" };
    return <ReferencesMessage detail={text.detail} height={height} title={text.title} />;
  }
  const { answer } = state;
  if (answer.files.length === 0) {
    if (answer.status === "pending") {
      return (
        <div className="rv-refs rv-refs-only-message" style={{ height }}>
          <div className="rv-refs-message">
            <p className="rv-refs-pending" role="status">
              <span aria-hidden="true" className="rv-loading-ring" />
              {answer.computing === "ondemand" ? "按需计算中…" : "引用生成中…"}
            </p>
            <p className="rv-muted">{answer.computing === "ondemand" ? "算完后自动换成精确结果" : "类型信息算完后自动换成精确结果"}</p>
          </div>
        </div>
      );
    }
    const complete = answer.status === "ready" && !answer.partial && answer.total === 0;
    const text = props.fileReferences
      ? complete
        ? { title: "未找到引用此文件的位置", detail: answer.scope || "仅搜索当前工程中的仓库源码。" }
        : { title: "此文件的引用暂不可用", detail: answer.indexError || answer.partial || "当前提交缺少完整的文件引用信息。" }
      : referencesNoneText(complete ? undefined : answer.reason ?? "unavailable", answer.scope);
    const note = <>
      {answer.ondemand && <OndemandNote note={answer.ondemand} onRetry={onRetry} />}
      {props.fileReferences && !complete && props.rebuildTypes && <RebuildTypes rebuild={props.rebuildTypes} onRetry={onRetry} />}
    </>;
    return <ReferencesMessage detail={text.detail} height={height} note={note} title={text.title} />;
  }
  return <ReferencesLists {...props} answer={answer} onRetry={onRetry} />;
}

function RebuildTypes({ rebuild, onRetry }: { rebuild: () => Promise<void>; onRetry: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run() {
    setBusy(true);
    setError("");
    try {
      await rebuild();
      onRetry();
    } catch (err) {
      setError(err instanceof Error ? err.message : "重建类型信息失败");
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="rv-def-peek-button" disabled={busy} onClick={run}>{busy ? "正在提交…" : "重建类型信息"}</button>
    {error && <p role="alert">{error}</p>}
  </>;
}

/** §18.8.18 the on-demand fallback could not run this time: why, and「稍后重试」. */
export function OndemandNote({ note, onRetry }: { note: NonNullable<ReviewViewReferences["ondemand"]>; onRetry: () => void }) {
  return (
    <p className="rv-refs-note rv-refs-ondemand" role="status">
      按需计算未能进行：{note.reason}
      {/* Busy or unavailable alike (a session that exited may be back): the server keeps the failure until this. */}
      <button className="rv-def-peek-button" onClick={onRetry} type="button">
        稍后重试
      </button>
    </p>
  );
}

function ReferencesMessage({ title, detail, height, note }: { title: string; detail: string; height: number; note?: ReactNode }) {
  return (
    <div className="rv-refs rv-refs-only-message" style={{ height }}>
      <div className="rv-refs-message">
        <p className="rv-refs-message-title">{title}</p>
        <p className="rv-muted">{detail}</p>
        {note}
      </div>
    </div>
  );
}

function ReferencesLists(props: ReferencesProps & { answer: ReviewViewReferences; height: number; onRetry?: () => void }) {
  const { answer, height, here, placeTarget, onAction, loadSource, lookup, onRetry } = props;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => initiallyCollapsed(answer));
  const [changedOnly, setChangedOnly] = useState(false);
  // The selection is a place (path + line + column), not an id: a refreshed list renumbers its ids.
  const entries = useMemo(() => answer.files.flatMap((file) => file.refs.map((place) => ({ path: file.path, place }))), [answer]);
  const initial = () => {
    const id = initialReference(answer, here);
    const entry = entries.find((each) => each.place.id === id);
    return entry ? placeKey(entry) : undefined;
  };
  const [selected, setSelected] = useState<string | undefined>(initial);
  // A refreshed answer (pending → precise) keeps the selected place when it is still listed, else starts over.
  const previous = useRef(answer);
  useEffect(() => {
    if (previous.current === answer) return;
    previous.current = answer;
    if (!entries.some((entry) => placeKey(entry) === selected)) setSelected(initial());
    setCollapsed(initiallyCollapsed(answer));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answer]);

  const rows = useMemo(() => visibleReferences(answer, collapsed, changedOnly), [answer, collapsed, changedOnly]);
  const current = useMemo(() => entries.find((entry) => placeKey(entry) === selected), [entries, selected]);
  const listRef = useRef<HTMLDivElement>(null);

  // Keep the selected reference row in view.
  useLayoutEffect(() => {
    const row = selected === undefined ? null : listRef.current?.querySelector<HTMLElement>(`[data-ref="${CSS.escape(selected)}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);

  const primary = (entry: { path: string; place: ReviewViewReferencePlace }) => {
    const target = placeTarget(entry.path, entry.place);
    if (target?.kind === "diff") onAction({ kind: "open-diff", target }, entry.path, entry.place);
    else if (target?.kind === "gap") onAction({ kind: "reveal", target }, entry.path, entry.place);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (rows.length === 0) return;
    const at = rows.findIndex((row) => placeKey(row) === selected);
    const move = (index: number) => {
      event.preventDefault();
      const next = rows[Math.max(0, Math.min(rows.length - 1, index))]!;
      setSelected(placeKey(next));
      listRef.current?.querySelector<HTMLElement>(`[data-ref="${CSS.escape(placeKey(next))}"]`)?.focus({ preventScroll: true });
    };
    if (event.key === "ArrowDown") move(at + 1);
    else if (event.key === "ArrowUp") move(at - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(rows.length - 1);
    else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && current) {
      event.preventDefault();
      const next = new Set(collapsed);
      if (event.key === "ArrowLeft") next.add(current.path);
      else next.delete(current.path);
      setCollapsed(next);
    } else if (event.key === "Enter" && current) {
      event.preventDefault();
      primary(current);
    }
  };

  return (
    <div className="rv-refs" style={{ height }}>
      <ReferencePreview entry={current} loadSource={loadSource} lookup={lookup} onAction={onAction} placeTarget={placeTarget} />
      <div className="rv-refs-list" onKeyDown={onKeyDown} ref={listRef}>
        <div className="rv-refs-head">
          {answer.status === "pending" ? (
            <p className="rv-refs-pending" role="status">
              <span aria-hidden="true" className="rv-loading-ring" />
              {answer.computing === "ondemand" ? "按需计算中…" : "引用生成中…"}
              <span className="rv-muted">{answer.computing === "ondemand" ? "算完后自动换成精确结果" : "类型信息算完后自动换成精确结果"}</span>
            </p>
          ) : null}
          <p className="rv-refs-summary">{referencesSummary(answer)}
            {answer.sha && <span title={answer.sha}> · {answer.side === "old" ? "原提交" : "当前提交"} {answer.sha.slice(0, 8)}</span>}
          </p>
          <div className="rv-refs-tools">
            <label className="rv-refs-toggle">
              <input checked={changedOnly} onChange={(event) => setChangedOnly(event.target.checked)} type="checkbox" />
              只看本次改动
            </label>
            {answer.tool ? <span className="rv-refs-tool">{answer.source === "ondemand" && answer.tool !== "按需计算" ? `按需计算 · ${answer.tool}` : answer.tool}</span> : null}
          </div>
          {answer.source === "index" ? (
            <p className="rv-refs-note">
              {answer.status === "pending" ? "先显示代码索引的结果（按行，可能不全）" : "来自代码索引：按行列出，不含列号；只覆盖 TS / Vue 的函数、方法、类、类型和顶层常量"}
            </p>
          ) : null}
          {answer.partial ? <p className="rv-refs-note">{answer.partial}</p> : null}
          {answer.ondemand && onRetry ? <OndemandNote note={answer.ondemand} onRetry={onRetry} /> : null}
        </div>
        {answer.files.map((file) => {
          const open = !collapsed.has(file.path);
          const changed = file.refs.filter((place) => place.where === "changed").length;
          const places = changedOnly ? file.refs.filter((place) => place.where === "changed") : file.refs;
          if (changedOnly && places.length === 0) return null;
          const { dir, base } = splitPath(file.path);
          return (
            <section aria-label={file.path} className="rv-refs-group" key={file.path}>
              <button
                aria-expanded={open}
                className="rv-refs-group-head"
                onClick={() => {
                  const next = new Set(collapsed);
                  if (open) next.add(file.path);
                  else next.delete(file.path);
                  setCollapsed(next);
                }}
                title={file.path}
                type="button"
              >
                <span aria-hidden="true" className="rv-refs-caret">
                  {open ? "⌄" : "›"}
                </span>
                <span className="rv-refs-file">
                  <strong>{base}</strong>
                  <span className="rv-refs-dir">{dir}</span>
                </span>
                <span className="rv-refs-count">{file.refs.length} 处</span>
                {changed > 0 ? <span className="rv-refs-chip">本次改动 {changed}</span> : null}
              </button>
              {open ? (
                <div role="listbox" aria-label={`${base} 里的引用`}>
                  {places.map((place) => (
                    <ReferenceRow
                      key={place.id}
                      onOpen={() => primary({ path: file.path, place })}
                      onSelect={() => setSelected(placeKey({ path: file.path, place }))}
                      path={file.path}
                      place={place}
                      selected={placeKey({ path: file.path, place }) === selected}
                    />
                  ))}
                </div>
              ) : null}
            </section>
          );
        })}
        {answer.total > answer.listed ? (
          <p className="rv-refs-more">
            还有 {answer.total - answer.listed} 处未列出（每个符号最多{answer.source === "index" ? "列出" : "保存"} {answer.listed} 处）
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** A place as the list keys it: path, line and column. */
function placeKey(entry: { path: string; place: Pick<ReviewViewReferencePlace, "line" | "col"> }): string {
  return `${entry.path}:${entry.place.line}:${entry.place.col ?? ""}`;
}

function ReferenceRow({ path, place, selected, onSelect, onOpen }: { path: string; place: ReviewViewReferencePlace; selected: boolean; onSelect: () => void; onOpen: () => void }) {
  const parts = referenceTextParts(place);
  return (
    <div
      aria-selected={selected}
      className={`rv-refs-row${selected ? " rv-selected" : ""}`}
      data-ref={placeKey({ path, place })}
      onClick={onSelect}
      onDoubleClick={onOpen}
      onFocus={onSelect}
      role="option"
      tabIndex={selected ? 0 : -1}
    >
      <span className="rv-refs-line">{place.line}</span>
      <span className="rv-refs-write" title={place.write ? "写入" : undefined}>
        {place.write ? "写" : ""}
      </span>
      <code className="rv-refs-text" translate="no">
        {parts ? (
          <>
            {parts.before}
            {parts.name ? <mark>{parts.name}</mark> : null}
            {parts.after}
          </>
        ) : (
          <span className="rv-refs-in">{place.in ? `在 ${place.in} 中` : "（模块顶层）"}</span>
        )}
      </code>
      {place.where === "changed" ? <span className="rv-refs-where rv-changed">本次改动</span> : place.where === "diff" ? <span className="rv-refs-where">diff 中</span> : null}
    </div>
  );
}

function ReferencePreview({
  entry,
  loadSource,
  placeTarget,
  onAction,
  lookup,
}: {
  entry: { path: string; place: ReviewViewReferencePlace } | undefined;
  loadSource: ReferencesProps["loadSource"];
  placeTarget: ReferencesProps["placeTarget"];
  onAction: ReferencesProps["onAction"];
  lookup: ReferencesLookup | undefined;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [skeleton, setSkeleton] = useState(false);
  const [more, setMore] = useState<"up" | "down" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const codeRef = useRef<HTMLDivElement>(null);
  const scrolledFor = useRef<string | null>(null);
  // Keyed by the place, not its id: a refreshed list renumbers.
  const id = entry ? `${entry.path}:${entry.place.line}` : undefined;
  const placeRef = useRef(entry);
  placeRef.current = entry;

  useEffect(() => {
    if (id === undefined) return;
    let live = true;
    setLoaded({ state: "loading" });
    setSkeleton(false);
    scrolledFor.current = null;
    const timer = window.setTimeout(() => {
      if (live) setSkeleton(true);
    }, SKELETON_DELAY_MS);
    loadSource({ path: placeRef.current!.path, line: placeRef.current!.place.line }).then(
      (source) => {
        if (live) setLoaded({ state: "ready", source });
      },
      (error: unknown) => {
        if (live) setLoaded({ state: "error", message: errorText(error) });
      },
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [id, loadSource, attempt]);

  const source = loaded.state === "ready" ? loaded.source : null;
  const spans = usePeekSyntax(source);
  useLayoutEffect(() => {
    const pane = codeRef.current;
    if (!source || !pane || id === undefined || scrolledFor.current === id) return;
    scrolledFor.current = id;
    pane.scrollTop = nameLineScroll(source, pane.clientHeight);
  }, [source, id]);

  const loadMore = async (direction: "up" | "down") => {
    if (!source || more || id === undefined) return;
    const range = moreRange(source, direction);
    if (!range) return;
    setMore(direction);
    const pane = codeRef.current;
    const before = pane ? pane.scrollHeight - pane.scrollTop : 0;
    try {
      const read = await loadSource({ path: entry!.path, line: entry!.place.line }, range);
      setLoaded((current) => (current.state === "ready" ? { state: "ready", source: mergeSource(current.source, read) } : current));
      if (direction === "up") {
        window.requestAnimationFrame(() => {
          if (pane) pane.scrollTop = pane.scrollHeight - before;
        });
      }
    } catch {
      // The lines stay; the buttons stay for another try.
    } finally {
      setMore(null);
    }
  };

  // §18.8.19 the preview's words open lookup cards in the place's file.
  const at = lookup && entry ? previewLookupAnchor(source, entry.path, lookup.anchorOf) : null;
  const previewLookup = usePeekLookup(
    lookup && entry && at ? { viewId: lookup.viewId, at, call: lookup.call, path: entry.path, onOpen: lookup.onOpen, docSummary: lookup.docSummary, components: lookup.components } : null,
  );

  if (!entry) return <div className="rv-refs-preview" />;
  const target = placeTarget(entry.path, entry.place);
  const { dir, base } = splitPath(entry.path);
  const copy = () => {
    void copyText(`${entry.path}:${entry.place.line}`).then((ok) => {
      setCopied(ok ? "copied" : "failed");
      window.setTimeout(() => setCopied("idle"), 1500);
    });
  };
  return (
    <div
      className="rv-refs-preview"
      onKeyDown={(event) => {
        // Esc closes the preview's card first (then, from the panel, the peek).
        if (event.key === "Escape" && previewLookup.escape()) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <div className="rv-refs-preview-head">
        <span className="rv-refs-preview-where" title={`${entry.path}:${entry.place.line}`}>
          <strong>
            {base}:{entry.place.line}
          </strong>
          <span className="rv-refs-dir">{dir}</span>
        </span>
        {target?.kind === "diff" ? (
          <button className="rv-def-peek-button rv-primary" onClick={() => onAction({ kind: "open-diff", target }, entry.path, entry.place)} type="button">
            在 diff 中打开
          </button>
        ) : target?.kind === "gap" ? (
          <button className="rv-def-peek-button rv-primary" onClick={() => onAction({ kind: "reveal", target }, entry.path, entry.place)} type="button">
            展开到此处
          </button>
        ) : target?.kind === "gitlab" ? (
          <a className="rv-def-peek-button rv-primary" href={target.url} onClick={() => onAction({ kind: "gitlab", url: target.url }, entry.path, entry.place)} rel="noopener noreferrer" target="_blank">
            在 GitLab 打开 ↗
          </a>
        ) : null}
        <button className="rv-def-peek-button" onClick={copy} type="button">
          {copied === "copied" ? "已复制" : copied === "failed" ? "复制失败" : "复制路径"}
        </button>
      </div>
      <PeekBody
        codeRef={codeRef}
        height={0}
        loaded={loaded}
        loadMore={(direction) => void loadMore(direction)}
        more={more}
        onRetry={() => setAttempt((count) => count + 1)}
        skeleton={skeleton}
        spans={spans}
        symbols={NO_SYMBOLS}
        {...(previewLookup.handlers ? { codeHover: previewLookup.handlers } : {})}
      />
      {previewLookup.card}
    </div>
  );
}

/** The preview's code links no type names (§18.8.16's drill is the definition tab's). */
const NO_SYMBOLS = {};

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 413) return "文件超过 5 MB，无法预览";
    if (error.status === 401) return "读取失败：需要用 GitLab 登录";
    if (error.status === 404 || error.status === 403) return `读取失败：GitLab 返回 ${error.status}（文件已不存在或没有权限）`;
    return `读取失败：${error.message}`;
  }
  return "读取失败：网络错误";
}
