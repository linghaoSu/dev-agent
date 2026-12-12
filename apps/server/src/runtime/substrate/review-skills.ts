import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { SKILL_PACKAGE_NAME_PATTERN } from "../../skills/package.ts";
import type { ResolvedSkillPackage } from "../../skills/resolver.ts";
import { isSkillVersionId } from "../../skills/store.ts";

export const reviewSkillPackages = z.array(z.object({
  name: z.string().regex(SKILL_PACKAGE_NAME_PATTERN),
  sha: z.string().refine(isSkillVersionId),
  files: z.array(z.object({
    path: z.string().min(1), content: z.string(), executable: z.boolean(),
  }).strict()).min(1).max(2001),
}).strict()).min(1);

export type ReviewSkillPackages = z.infer<typeof reviewSkillPackages>;

/** Freeze the selected immutable package trees alongside this run's prompt. */
export async function readReviewSkillPackages(packages: ResolvedSkillPackage[]): Promise<ReviewSkillPackages> {
  const result: ReviewSkillPackages = [];
  let remainingFiles = 4096;
  let remainingBytes = 32 * 1024 * 1024;
  for (const { name, sha, hostPath } of packages) {
    if (!SKILL_PACKAGE_NAME_PATTERN.test(name) || !isSkillVersionId(sha) || !(await lstat(hostPath)).isDirectory()) {
      throw new Error("Invalid Substrate skill package root");
    }
    let packageBytes = 20 * 1024 * 1024;
    const files: ReviewSkillPackages[number]["files"] = [];
    async function visit(directory: string) {
      const entries = await readdir(join(hostPath, directory), { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const path = join(directory, entry.name);
        if (entry.name.includes("\\") || entry.name === ".git") throw new Error("Invalid Substrate skill path");
        if (entry.isDirectory()) {
          await visit(path);
          continue;
        }
        if (!entry.isFile() || --remainingFiles < 0 || files.length >= 2001) throw new Error("Unsupported Substrate skill package entry");
        const file = await open(join(hostPath, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await file.stat();
          if (!info.isFile() || info.size > Math.min(packageBytes, remainingBytes)) throw new Error("Substrate skill packages exceed the transfer limit");
          const bytes = await file.readFile();
          if (bytes.length !== info.size) throw new Error("Substrate skill file changed during staging");
          packageBytes -= bytes.length;
          remainingBytes -= bytes.length;
          files.push({ path, content: bytes.toString("base64"), executable: (info.mode & 0o111) !== 0 });
        } finally {
          await file.close();
        }
      }
    }
    await visit("");
    result.push({ name, sha, files });
  }
  return result;
}
