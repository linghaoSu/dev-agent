import { describe, expect, it } from "vitest";

import { renderSkillPrompt } from "../packages/runner/src/skill-resolver.ts";
import type { SkillSnapshot } from "../packages/shared/src/index.ts";

/** Checks discovery, selective inlining and bounded prompt size. */

function snapshot(
  name: string,
  source: SkillSnapshot["source"],
  content: string,
  filePath?: string,
): SkillSnapshot {
  return {
    id: `task:${source}:${name}:0:abc`,
    taskId: "task",
    name,
    source,
    contentHash: "f".repeat(64),
    content,
    ...(filePath === undefined ? {} : { filePath }),
    createdAt: new Date(0).toISOString(),
  };
}

const withFrontmatter = (name: string, description: string, body = "BODY-".repeat(50)) =>
  snapshot(name, "project", `---\nname: ${name}\ndescription: ${description}\nallowed-tools: [Read]\n---\n\n# ${name}\n\n${body}\n`);

describe("renderSkillPrompt index", () => {
  it("inlines nothing and indexes nothing for an empty skill list", () => {
    expect(renderSkillPrompt([])).toBe("");
  });

  it("inlines every skill when no inlineIds set is given", () => {
    // The back-compat / fail-verbose direction: a caller that forgets the
    // option keeps the pre-#65 prompt rather than silently losing bodies.
    const skills = [withFrontmatter("a", "does a"), withFrontmatter("b", "does b")];

    const rendered = renderSkillPrompt(skills);

    expect(rendered).toContain(skills[0]!.content);
    expect(rendered).toContain(skills[1]!.content);
    expect(rendered).not.toContain("read the file before invoking one");
  });

  it("inlines only the routed skill and indexes the rest", () => {
    const target = withFrontmatter("gl-review-mr", "Read-only review of a GitLab merge request.");
    const other = withFrontmatter("gl-fetch", "Fetch content from a private GitLab instance.");

    const rendered = renderSkillPrompt([target, other], {
      inlineIds: new Set([target.id]),
    });

    expect(rendered).toContain(target.content);
    expect(rendered).not.toContain(other.content);
    expect(rendered).toContain("- `/gl-fetch` — Fetch content from a private GitLab instance.");
  });

  it("points at the exact file the scanner read, at any tree depth", () => {
    // a previous review review finding 1: the index used to spell
    // `<root>/*/skills/<name>/SKILL.md`, which cannot match the marketplace
    // revision layout `findSkillMarkdownFiles`/the probe both support. With
    // the body no longer inlined, a path that 404s leaves the skill
    // unreachable.
    const deep = snapshot(
      "gl-fetch",
      "project",
      "---\nname: gl-fetch\ndescription: fetches things\n---\n",
      "/app/legacy-skill-pack/gitlab-helper/fff999c/skills/gl-fetch/SKILL.md",
    );

    const rendered = renderSkillPrompt([deep], {
      inlineIds: new Set(),
    });

    expect(rendered).toContain(
      "- `/gl-fetch` — fetches things (read `/app/legacy-skill-pack/gitlab-helper/fff999c/skills/gl-fetch/SKILL.md`)",
    );
    // Neither the old depth-bound guess nor a search the agent must resolve.
    expect(rendered).not.toContain("/*/skills/");
    expect(rendered).not.toContain("-name SKILL.md");
  });

  it("never points at a stale revision the scanner skipped", () => {
    // a previous review review round 2: `staleRevisionDirNames()` picks ONE active
    // revision by revision-DIRECTORY mtime, so only that one is ever
    // snapshotted. A recursive search under the root would also surface the
    // stale siblings, and reading one means following an OLD execution
    // contract silently. Verified in-container: a `find` over a two-revision
    // tree returns both files, and sorting them by FILE mtime picks the wrong
    // one whenever an unpack preserved archive timestamps.
    const active = snapshot(
      "gl-fetch",
      "project",
      "---\nname: gl-fetch\ndescription: fetches\n---\nACTIVE",
      "/app/legacy-skill-pack/gitlab-helper/fff999c/skills/gl-fetch/SKILL.md",
    );

    const rendered = renderSkillPrompt([active], {
      inlineIds: new Set(),
    });

    expect(rendered).toContain("fff999c");
    // No instruction that could resolve to a different revision.
    expect(rendered).not.toContain("find /app/legacy-skill-pack");
    expect(rendered).not.toContain("*/<name>/*");
  });

  it("asks the agent to locate a row that recorded no path", () => {
    const legacy = withFrontmatter("gl-plan-issue", "plans things");

    const rendered = renderSkillPrompt([legacy], {
      inlineIds: new Set(),
    });

    expect(rendered).toContain("- `/gl-plan-issue` — plans things (locate its `SKILL.md` before use)");
  });

  it("indexes a project skill that shares its name with a global one", () => {
    // a previous review review finding 2: selection was keyed on NAME, so a global
    // `gl-fetch` pulled the project `gl-fetch` body back into the prompt —
    // re-inflating it and shipping two different contracts for one command.
    const project = snapshot("gl-fetch", "project", "---\nname: gl-fetch\ndescription: project copy\n---\nPROJECT-BODY");
    const global = snapshot("gl-fetch", "global", "---\nname: gl-fetch\ndescription: global copy\n---\nGLOBAL-BODY");

    const rendered = renderSkillPrompt([project, global], {
      inlineIds: new Set([global.id]),
    });

    expect(rendered).toContain("GLOBAL-BODY");
    expect(rendered).not.toContain("PROJECT-BODY");
    expect(rendered).toContain("- `/gl-fetch` — project copy");
  });

  it("indexes every skill by name so discovery survives (the expensive failure mode)", () => {
    // Dropping non-target skills outright would be cheaper and wrong: a review
    // that needs `/gl-fetch` but was never told it exists fails silently.
    const names = ["gl-fetch", "gl-ci-diagnosis", "i18n-translate", "scan-hardcode"];
    const skills = names.map((name) => withFrontmatter(name, `does ${name}`));

    const rendered = renderSkillPrompt(skills, { inlineIds: new Set() });

    for (const name of names) {
      expect(rendered).toContain(`- \`/${name}\``);
    }
  });

  it("cuts the block by an order of magnitude on a realistic legacy-skill-pack tree", () => {
    // The actual regression guard. 18 skills, ~9K chars each, one routed.
    const skills = Array.from({ length: 18 }, (_, index) =>
      withFrontmatter(`skill-${index}`, `summary for skill ${index}`, "X".repeat(9000)));

    const before = renderSkillPrompt(skills);
    const after = renderSkillPrompt(skills, {
      inlineIds: new Set([skills[0]!.id]),
    });

    expect(before.length).toBeGreaterThan(160_000);
    expect(after.length).toBeLessThan(before.length / 10);
    // The routed skill is still verbatim — the saving must not come from
    // truncating the one body the prompt's output contract defers to.
    expect(after).toContain(skills[0]!.content);
  });

  it("caps a long description so the index cannot regrow into what it replaced", () => {
    const long = `${"First sentence that runs on and on. ".repeat(10)}`;
    const skill = withFrontmatter("gl-plan-issue", long);

    const rendered = renderSkillPrompt([skill], { inlineIds: new Set() });

    const entry = rendered.split("\n").find((line) => line.startsWith("- `/gl-plan-issue`"))!;
    expect(entry.length).toBeLessThan(260);
    expect(entry).toContain("…");
  });

  it("still names a skill whose SKILL.md has no frontmatter", () => {
    const skill = snapshot("bare", "project", "# bare\n\nno frontmatter here\n");

    const rendered = renderSkillPrompt([skill], { inlineIds: new Set() });

    expect(rendered).toContain("- `/bare`");
  });

  it("does not mistake a body line for frontmatter after the closing fence", () => {
    const skill = snapshot(
      "tricky",
      "project",
      "---\nname: tricky\n---\n\ndescription: this is prose, not metadata\n",
    );

    const rendered = renderSkillPrompt([skill], { inlineIds: new Set() });

    expect(rendered).toContain("- `/tricky`");
    expect(rendered).not.toContain("this is prose");
  });

  it("keeps the read instruction ahead of the list", () => {
    // An agent that stops reading at the first line must still learn these are
    // usable, not merely present.
    const rendered = renderSkillPrompt([withFrontmatter("a", "does a")], {
      inlineIds: new Set(),
    });

    const instruction = rendered.indexOf("read the file before invoking one");
    expect(instruction).toBeGreaterThanOrEqual(0);
    expect(instruction).toBeLessThan(rendered.indexOf("- `/a`"));
  });
});
