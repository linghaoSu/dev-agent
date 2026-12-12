import { join } from "node:path";
import { MissingVueDependencies } from "./prepare.ts";
import { bundledHoverSnapshotRequest } from "../../apps/server/src/modules/review-view/hover-bundled.ts";
import { isVuePath } from "../../apps/server/src/modules/review-view/hover-index.ts";
import type { SubstrateViewHoverInput } from "../../apps/server/src/ports/review-view-hover.ts";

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
