import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readReviewSkillPackages } from "../apps/server/src/runtime/substrate/review-skills.ts";

it("delivers only the pinned package, including sibling references and executable helpers", async () => {
  const store = await mkdtemp(join(tmpdir(), "substrate-skill-"));
  try {
    const name = "test-kit";
    const sha = "a".repeat(64);
    const hostPath = join(store, name, sha);
    const pkg = { name, sha, hostPath, containerPath: "/run/ci-agent/skill-store/" + name + "/" + sha };
    await mkdir(join(hostPath, "review"), { recursive: true });
    await writeFile(join(store, "foreign"), "not bound");
    await writeFile(join(hostPath, "review", "SKILL.md"), "abc");
    await writeFile(join(hostPath, "helper"), "xyz");
    await chmod(join(hostPath, "helper"), 0o755);
    expect(await readReviewSkillPackages([pkg])).toEqual([{ name, sha, files: [
      { path: "helper", content: "eHl6", executable: true },
      { path: "review/SKILL.md", content: "YWJj", executable: false },
    ] }]);
    await symlink(join(store, "foreign"), join(hostPath, "link"));
    await expect(readReviewSkillPackages([pkg])).rejects.toThrow("Unsupported Substrate skill package entry");
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});
