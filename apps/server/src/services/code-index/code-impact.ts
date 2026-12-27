/**
 * 代码影响：评审上下文端口 CodeImpactProvider 的代码索引实现（consolidation-plan-2026-11 §2.3，阶段一 1.2 M4b）。
 * affectedCallers 与 AFFECTED_EDGE_KINDS 从 review-incremental.ts 原样搬来；核心流程（增量评审）只拿到
 * CodeImpactSnapshot 这个窄接口，不再认识 CodeIndex。
 */
import type { ChangedLineRanges, CodeImpactProvider, CodeImpactSnapshotResult } from "../../ports/review-context.ts";
import type { CodeIndex, CodeIndexEdgeKind, CodeIndexStore } from "./code-index.ts";

/**
 * Every kind of reference counts as a use: a changed type reaches its users
 * through `type` edges, a changed constant through `value` ones (!254 review).
 */
const AFFECTED_EDGE_KINDS: readonly CodeIndexEdgeKind[] = ["call", "render", "lazy", "ref", "member", "value", "type", "impl"];

/**
 * Direct users (one step back) of the symbols declared on the changed lines,
 * in files outside the changed ones. Each side reads its own index: the head's
 * with the new-side ranges (code added or changed), the previous head's with
 * the old-side ranges (code removed or changed) — so an insertion and a
 * deletion each find the symbol they are in (!254 review).
 */
export function affectedCallers(
  sides: ReadonlyArray<{ index: CodeIndex; ranges: ChangedLineRanges }>,
  changedPaths: ReadonlySet<string>,
  maxFiles: number,
): Array<{ path: string; symbol: string; calls: string }> {
  const out: Array<{ path: string; symbol: string; calls: string }> = [];
  const files = new Set<string>();
  for (const { index, ranges } of sides) {
    const changedSymbols = new Set<string>();
    for (const [path, list] of ranges) {
      for (const [start, end] of list) {
        for (let line = start; line <= end; line += 1) {
          const symbol = index.symbolAt(path, line);
          if (symbol) changedSymbols.add(symbol.id);
        }
      }
    }
    for (const id of changedSymbols) {
      for (const [caller] of index.callersOf(id, { depth: 1, kinds: AFFECTED_EDGE_KINDS })) {
        const symbol = index.symbol(caller);
        if (!symbol || changedPaths.has(symbol.path)) continue;
        if (!files.has(symbol.path) && files.size >= maxFiles) continue;
        files.add(symbol.path);
        if (!out.some((entry) => entry.symbol === caller && entry.calls === id)) out.push({ path: symbol.path, symbol: caller, calls: id });
      }
    }
  }
  return out;
}

/** 两侧索引组成的快照；缺哪侧报哪侧，两侧都缺时报 head（与原来「当前 head 没有代码索引」的判定顺序一致）。 */
export function codeImpactSnapshotOf(head: CodeIndex | undefined, previous: CodeIndex | undefined): CodeImpactSnapshotResult {
  if (!head) return { ok: false, missing: "head" };
  if (!previous) return { ok: false, missing: "previous" };
  return {
    ok: true,
    snapshot: {
      incomplete: head.incomplete ? "head" : previous.incomplete ? "previous" : undefined,
      covers: (side, path) => (side === "head" ? head : previous).hasFile(path),
      affectedCallers: (ranges, changedPaths, maxFiles) =>
        affectedCallers([{ index: head, ranges: ranges.head }, { index: previous, ranges: ranges.previous }], changedPaths, maxFiles),
    },
  };
}

/** 从审查视图的索引存储读两侧索引；读不到（未建、已回收、出错）按缺失处理。 */
const MAX_TRANSFERRED_INDEX_BYTES = 128 * 1024 * 1024;

export function codeImpactProvider(store: CodeIndexStore | undefined): CodeImpactProvider {
  return {
    async snapshot(projectId, headSha, previousHeadSha, buildMissing) {
      if (!store) return codeImpactSnapshotOf(undefined, undefined);
      const load = (sha: string) => store.load(projectId, sha).catch(() => undefined);
      let head = await load(headSha);
      let previous = await load(previousHeadSha);
      if (buildMissing && (!head || !previous)) {
        const missing = [...new Set([...(head ? [] : [headSha]), ...(previous ? [] : [previousHeadSha])])];
        const built = await buildMissing(missing).catch(() => undefined);
        const transferred = new Map<string, CodeIndex>();
        for (const sha of missing) {
          const index = built?.get(sha);
          const validated = index && await store.publishNewTransferred(projectId, sha, index, MAX_TRANSFERRED_INDEX_BYTES).catch(() => undefined);
          if (validated) transferred.set(sha, validated);
        }
        head ??= (await load(headSha)) ?? transferred.get(headSha);
        previous ??= (await load(previousHeadSha)) ?? transferred.get(previousHeadSha);
      }
      return codeImpactSnapshotOf(head, previous);
    },
  };
}
