import { chmod, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error The checkout image uses plain ESM.
import { installSkillPackages } from "../docker/substrate-review/skill-store.mjs";

const file = { path: "review/SKILL.md", executable: false, content: Buffer.from("review").toString("base64") };
const pkg = { name: "vue-check", sha: "a".repeat(64), files: [file] };

describe("Substrate project skill checkout", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "review-skill-")); });
  afterEach(async () => {
    await chmod(root, 0o700);
    await rm(root, { recursive: true, force: true });
  });

  it.each([pkg.sha, "a".repeat(40), "1.2.3-beta.1+0123456789ab"])("preserves exact file paths and modes at %s", async sha => {
    const installed = join(root, pkg.name, sha);
    await installSkillPackages([{ ...pkg, sha, files: [file, { ...file, path: "run", executable: true }] }], root);
    try {
      expect(await readFile(join(installed, file.path), "utf8")).toBe("review");
      expect((await stat(join(installed, file.path))).mode & 0o777).toBe(0o444);
      expect((await stat(join(installed, "run"))).mode & 0o777).toBe(0o555);
      expect((await stat(root)).mode & 0o777).toBe(0o555);
      await expect(installSkillPackages([pkg], root)).rejects.toThrow();
    } finally {
      for (const directory of [join(root, pkg.name), installed, join(installed, "review")]) {
        await chmod(directory, 0o700);
      }
    }
  });

  it.each(["../outside", "/absolute", "review/../x", "a//b", "a\\b", "./x", ""])("rejects unsafe path %s", async path => {
    await expect(installSkillPackages([{ ...pkg, files: [{ ...file, path }] }], root)).rejects.toThrow();
  });

  it("refuses a pre-existing symlink and malformed payloads", async () => {
    await expect(installSkillPackages([{ ...pkg, files: [{ ...file, content: "%%" }] }], root)).rejects.toThrow();
    await symlink(tmpdir(), join(root, pkg.name));
    await expect(installSkillPackages([pkg], root)).rejects.toThrow();
  });
});
