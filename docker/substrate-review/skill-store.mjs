import { chmod, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const version = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9a-f]{12})?)$/;

export async function installSkillPackages(packages, root = "/run/ci-agent/skill-store") {
  if (packages === undefined) return;
  if (!Array.isArray(packages) || packages.length > 4096 || !(await lstat(root)).isDirectory()
      || (await readdir(root)).length) throw new Error("Invalid skill store");
  // No other container writes here. Create every parent exclusively before publishing checkout readiness.
  await chmod(root, 0o700);
  const directories = new Set([root]);
  let bytes = 0;
  let count = 0;
  for (const { name, sha, files } of packages) {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(name)
        || ["system", "global", "ci-agent"].includes(name) || typeof sha !== "string" || !version.test(sha)
        || !Array.isArray(files) || !files.length || files.length > 2001) throw new Error("Invalid skill package");
    count += files.length;
    if (count > 4096) throw new Error("Too many skill files");
    let packageBytes = 0;
    for (const { path, content, executable } of files) {
      if (typeof path !== "string" || /[\\\0]/.test(path) || typeof executable !== "boolean"
          || typeof content !== "string" || content.length > 28_000_000) throw new Error("Invalid skill file");
      const segments = path.split("/");
      if (segments.some(part => !part || part === "." || part === "..")) throw new Error("Invalid skill path");
      const data = Buffer.from(content, "base64");
      packageBytes += data.length;
      bytes += data.length;
      if (bytes > 32 * 1024 * 1024 || packageBytes > 20 * 1024 * 1024 || data.toString("base64") !== content) {
        throw new Error("Invalid skill content");
      }
      const file = segments.pop();
      let parent = root;
      for (const segment of [name, sha, ...segments]) {
        parent = join(parent, segment);
        if (!directories.has(parent)) {
          await mkdir(parent, { mode: 0o700 });
          directories.add(parent);
        }
      }
      const target = join(parent, file);
      await writeFile(target, data, { flag: "wx", mode: 0o400 });
      await chmod(target, executable ? 0o555 : 0o444);
    }
  }
  for (const directory of [...directories].reverse()) await chmod(directory, 0o555);
}
