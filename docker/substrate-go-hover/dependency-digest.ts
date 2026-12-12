import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

export interface GoSnapshotModule {
  side: "head" | "base";
  path: string;
}

/** Hash the checked-out dependency descriptors before running any Go tooling. */
export async function goDependencyDigest(workspace: string, modules: readonly GoSnapshotModule[]): Promise<string> {
  if (modules.length === 0 || modules.length > 64) throw new Error("Invalid Go cache scope");
  const descriptors = new Set<string>();
  for (const { side, path } of modules) {
    const root = resolve(workspace, side);
    const dir = resolve(root, path);
    if (dir !== root && !dir.startsWith(root + sep)) throw new Error("Go cache module is outside the pinned snapshot");
    for (const file of ["go.mod", "go.sum", "vendor/modules.txt"]) descriptors.add(join(side, path, file));
    for (const file of ["go.work", "go.work.sum"]) {
      let parent = dir;
      while (true) {
        descriptors.add(join(side, parent === root ? "" : parent.slice(root.length + 1), file));
        if (parent === root) break;
        parent = resolve(parent, "..");
      }
    }
  }
  if (descriptors.size > 4096) throw new Error("Too many Go dependency descriptors");
  const hash = createHash("sha256");
  let bytes = 0;
  for (const file of [...descriptors].sort()) {
    const absolute = join(workspace, file);
    const stat = await lstat(absolute).catch(error => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (stat && (!stat.isFile() || stat.size > 4 * 1024 * 1024)) throw new Error("Invalid Go dependency descriptor");
    bytes += stat?.size ?? 0;
    if (bytes > 16 * 1024 * 1024) throw new Error("Go dependency descriptors exceed cache digest budget");
    const digest = stat ? createHash("sha256").update(await readFile(absolute)).digest("hex") : null;
    hash.update(JSON.stringify([file, digest]) + "\n");
  }
  return hash.digest("hex");
}
