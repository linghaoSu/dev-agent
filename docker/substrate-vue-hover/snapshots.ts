import { rm } from "node:fs/promises";
import { join } from "node:path";
import { combinedDigest, inspectVueWorkspace, MissingVueDependencies, prepareVueWorkspace } from "./prepare.ts";
import { bundledHoverSnapshotRequest } from "../../apps/server/src/modules/review-view/hover-bundled.ts";
import { isVuePath, type ExtractorResult } from "../../apps/server/src/modules/review-view/hover-index.ts";
import type { SubstrateViewHoverInput, VueWarmReason } from "../../apps/server/src/ports/review-view-hover.ts";

export function vueHoverSnapshots(input: SubstrateViewHoverInput, workspace: string) {
  const { head, base } = bundledHoverSnapshotRequest(input, "vue");
  // These cold Vue-only requests previously ran with just the head workspace.
  const optionalVueBase = !input.preparedCache && base !== undefined
    && head.files.every(file => isVuePath(file.path)) && base.files.every(file => isVuePath(file.path));
  return {
    optionalVueBase,
    head: { dir: join(workspace, "head"), files: head.files },
    ...(base && { base: { dir: join(workspace, "base"), files: base.files } }),
    nativeVueWorkspace: true,
  };
}

export function omitUnavailableVueBase(snapshots: ReturnType<typeof vueHoverSnapshots>, root: string, error: unknown) {
  if (!snapshots.optionalVueBase || snapshots.base?.dir !== root || !(error instanceof MissingVueDependencies)) return false;
  delete snapshots.base;
  return true;
}

type Snapshots = ReturnType<typeof vueHoverSnapshots>;

export async function extractVueSnapshots(snapshots: Snapshots, options: {
  dependencies: Parameters<typeof prepareVueWorkspace>[0][];
  restoredDigest?: string;
  signal: AbortSignal;
  extract: (request: Snapshots) => Promise<ExtractorResult>;
}, install?: Parameters<typeof prepareVueWorkspace>[1]) {
  const { dependencies, restoredDigest, signal, extract } = options;
  // Verify the complete receipt before either checkout can be changed or discarded.
  const expected = restoredDigest ? await Promise.all(dependencies.map(inspectVueWorkspace)) : undefined;
  if (restoredDigest && (!expected?.length || combinedDigest(expected.map(item => item.dependencyDigest!)) !== restoredDigest)) {
    throw new Error("Restored Vue dependency digest differs from the pinned snapshot");
  }
  const prepare = async (root: string) => {
    const index = dependencies.findIndex(item => item.root === root);
    const dependency = dependencies[index];
    if (!dependency) return;
    let reason: VueWarmReason = "inspect";
    try {
      await prepareVueWorkspace({ ...dependency, stage: value => { reason = value; }, ...(expected && { verifyDigest: digest => {
        if (digest !== expected[index]?.dependencyDigest) throw new Error("Restored Vue workspace descriptors changed");
      } }) }, install);
    } catch (error) {
      signal.throwIfAborted();
      if (omitUnavailableVueBase(snapshots, root, error)) return;
      const side = root === snapshots.head.dir ? "head" : "base";
      return { status: "workspace-dependencies-required", vueFailure: `${side}-${reason}` } as const;
    }
  };

  const headFailure = await prepare(snapshots.head.dir);
  if (headFailure) return headFailure;
  const result = await extract({ ...snapshots, base: undefined });
  if (snapshots.base) {
    // Even identical stores need checkout-local workspace links. Keep only one installed tree at a time.
    await rm(snapshots.head.dir, { recursive: true, force: true });
    const baseFailure = await prepare(snapshots.base.dir);
    if (baseFailure) return baseFailure;
  }
  if (snapshots.base) {
    // The extractor requires a head directory. An empty file list runs only its native base passes,
    // preserving deleted lines, renamed paths, base diagnostics and the separate base symbol table.
    const previous = await extract({ ...snapshots, head: { dir: snapshots.base.dir, files: [] } });
    result.base = previous.base;
    result.vue ??= previous.vue;
    if (previous.timing) {
      result.timing ??= {};
      for (const [name, elapsed] of Object.entries(previous.timing)) {
        result.timing[name] = (result.timing[name] ?? 0) + elapsed;
      }
    }
  }
  return { status: "ready", result } as const;
}
