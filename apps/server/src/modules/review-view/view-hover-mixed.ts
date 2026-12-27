import type { Task } from "@ci-agent/shared";
import { parseBundledHoverSnapshotResult, supportsBundledTypescriptHover } from "./hover-bundled.ts";
import { mergeExtractorResults, type ExtractorResult } from "./hover-index.ts";
import { supportsGoHover, supportsNativeVueWorkspace } from "./hover-workload-contract.ts";
import type { NativeHoverTarget, NativeViewHoverPort } from "../../ports/review-view-hover.ts";

type Lane = "go" | "vue" | "ts";
type Lanes = Readonly<Record<Lane, Pick<NativeViewHoverPort, "supports" | "run" | "runPrewarm">>>;
type Partition = { lane: Lane; targets: readonly NativeHoverTarget[] };

function partitionTargets(targets: readonly NativeHoverTarget[]): Partition[] | undefined {
  if (!targets.length) return [];
  const go = targets.filter(target => target.path.endsWith(".go"));
  const web = targets.filter(target => !target.path.endsWith(".go"));
  if (go.length && !supportsGoHover(go)) return undefined;
  if (!web.length) return [{ lane: "go", targets: go }];
  if (web.some(target => target.oldPath?.endsWith(".go"))) return undefined;
  const webLane = supportsNativeVueWorkspace(web) ? "vue" : supportsBundledTypescriptHover(web) ? "ts" : undefined;
  if (!webLane) return undefined;
  return [...(go.length ? [{ lane: "go" as const, targets: go }] : []), { lane: webLane, targets: web }];
}

export class SubstrateMixedViewHover implements NativeViewHoverPort {
  readonly language = "mixed";

  constructor(private readonly lanes: Lanes) {}

  supports(task: Task): boolean {
    return this.lanes.go.supports(task) && this.lanes.vue.supports(task) && this.lanes.ts.supports(task);
  }

  supportsTargets(targets: readonly NativeHoverTarget[]): boolean {
    return Boolean(partitionTargets(targets));
  }

  async runPrewarm(...[context, input]: Parameters<NonNullable<NativeViewHoverPort["runPrewarm"]>>) {
    const go = this.lanes.go.runPrewarm?.bind(this.lanes.go);
    const vue = this.lanes.vue.runPrewarm?.bind(this.lanes.vue);
    if (!go || !vue || !this.supports(context.task)) throw new Error("Mixed hover requires both native dependency preparers");
    const outcomes = await Promise.allSettled([go(context, input), vue(context, input)]);
    context.signal.throwIfAborted();
    const results = outcomes.flatMap(outcome => outcome.status === "fulfilled" ? [outcome.value] : []);
    // A rejected dispatch has no Actor receipt. Never report two lost
    // dispatches as a successful empty warmup or forward raw backend errors.
    if (!results.length) throw new Error("Go 和 Vue 依赖预热均未返回结果");
    const status = results.every(result => result.status === "prewarmed") && results.length === outcomes.length ? "prewarmed"
      : results.some(result => result.status !== "failed") ? "partial" : "failed";
    const vueFailure = results.find(result => result.vueFailure)?.vueFailure;
    return { status, ...(vueFailure && { vueFailure }), preparedRoots: results.reduce((total, result) => total + result.preparedRoots, 0),
      ...(results.some(result => result.cachePublished) && { cachePublished: true as const }) } as const;
  }

  async run(...[context, input]: Parameters<NativeViewHoverPort["run"]>): ReturnType<NativeViewHoverPort["run"]> {
    const partitions = partitionTargets(input.targets);
    if (!partitions || !this.supports(context.task)) return { status: "failed" };
    if (partitions.length === 0) return { status: "ready", result: mergeExtractorResults([]) };
    const settled = await Promise.all(partitions.map(async ({ lane, targets }) => {
      try {
        const result = await this.lanes[lane].run(context, { ...input, targets });
        if (result.status !== "ready") return { targets, result };
        const typed = lane === "ts"
          ? parseBundledHoverSnapshotResult(Buffer.from(JSON.stringify(result.result)), targets.some(target => target.oldPath !== null))
          : result.result as ExtractorResult;
        return { targets, result, typed };
      } catch {
        context.signal.throwIfAborted();
        return { targets, result: { status: "failed" as const } };
      }
    }));
    context.signal.throwIfAborted();
    const successes = settled.flatMap(item => item.typed ? [item.typed] : []);
    if (!successes.length) {
      const missing = settled.find(item => item.result.status === "workspace-dependencies-required")?.result;
      return missing ?? { status: "failed" };
    }
    const merged = mergeExtractorResults(successes);
    for (const item of settled) {
      if (item.typed) continue;
      const reason = item.result.status === "workspace-dependencies-required" ? "原生类型信息需要项目依赖" : "原生类型信息提取失败";
      merged.head.unindexed.push(...item.targets.map(target => ({ path: target.path, reason })));
      const oldPaths = item.targets.filter(target => target.oldPath !== null);
      if (oldPaths.length) {
        (merged.base ??= { diagnostics: [], failed: [] }).failed.push(...oldPaths.map(target => ({ path: target.path, reason })));
      }
    }
    return { status: "ready", result: merged };
  }
}
