import type { SkillSnapshot } from "@ci-agent/shared";

/**
 * Renders the prompt's skill block. Skill discovery and snapshotting live in
 * the server's skill package resolver (prompt-skill-separation stage 4); this
 * module only turns snapshots into prompt text.
 */

export interface RenderSkillPromptOptions {
  /** Remote private trees need a location for relative resources of inline skills too. */
  inlineFilePaths?: boolean;
  /**
   * Snapshot IDs whose FULL body is injected. Every other snapshot is rendered
   * as a one-line index entry instead. Absent → every skill is inlined, i.e.
   * the pre-#65 behaviour, so a caller that forgets to pass this stays verbose
   * rather than silently losing instructions (the A2 failure direction).
   *
   * Keyed on `id`, NOT on `name` (a previous review review, finding 2). Both this module
   * and the probe deliberately tolerate several snapshots sharing one name —
   * `toSnapshot` carries an `ordinal` precisely so a global and a project
   * `gl-fetch` can coexist. A name-keyed set cannot tell them apart, so a
   * global copy naming `gl-fetch` also inlined the project copy: the prompt
   * regrew AND carried two different contracts for the same command. `id` is
   * the Prisma primary key, so it is unique by construction.
   */
  inlineIds?: ReadonlySet<string>;
}

/**
 * Renders the "Additional skills" prompt block.
 *
 * Include a short index entry for each skill and only inline the bodies
 * required by the caller. The agent can read the other bodies from the
 * mounted package when a task needs them.
 *
 * ## Why the index still names every skill
 *
 * Dropping non-target skills outright would be cheaper still and is wrong:
 * `/gl-review-mr` delegates to `/gl-fetch`, and a review that needs GitLab
 * access it was never told exists degrades silently — the expensive failure
 * mode, not the cheap one. Naming everything keeps discovery intact and moves
 * only the BODY behind a `Read`.
 */
export function renderSkillPrompt(
  skills: SkillSnapshot[],
  options: RenderSkillPromptOptions = {},
): string {
  if (skills.length === 0) {
    return "";
  }

  const { inlineIds } = options;
  const inlined = skills.filter((skill) => !inlineIds || inlineIds.has(skill.id));
  const indexed = skills.filter((skill) => inlineIds && !inlineIds.has(skill.id));

  const sections: string[] = [];
  if (inlined.length > 0) {
    sections.push(
      "Additional skills available for this task:",
      ...inlined.map((skill) => `\n## ${skill.name}\nSource: ${skill.source}${options.inlineFilePaths && skill.filePath ? `\nFile: \`${skill.filePath}\` (resolve relative resources from its directory)` : ""}\n\n${skill.content}`),
    );
  }
  if (indexed.length > 0) {
    sections.push(
      // Lead with the read instruction: an agent that stops at the first line
      // must still come away knowing these are usable, not merely listed.
      `${sections.length > 0 ? "\n" : ""}These skills are also installed. Their full instructions are NOT in this prompt — read the file before invoking one.`,
      ...indexed.map((skill) => `- \`/${skill.name}\`${indexEntrySuffix(skill)}`),
    );
  }
  return sections.join("\n");
}

function indexEntrySuffix(skill: SkillSnapshot): string {
  const description = skillDescription(skill.content);
  const summary = description ? ` — ${description}` : "";
  // The EXACT file the scanner read, when known. Never a pattern or a search:
  // on a marketplace tree several revisions of one skill can coexist, the
  // probe hashed exactly one of them, and nothing at read time tells the agent
  // which. A wrong revision is an OLD execution contract, silently.
  const location = skill.filePath
    ? ` (read \`${skill.filePath}\`)`
    : " (locate its `SKILL.md` before use)";
  // A package skill's shared references live under its package root; each
  // package (and version) has its own, so it is spelled per entry. Mirrors
  // RUNNER_SKILL_ROOT in apps/server/src/skills/resolver.ts.
  // An AX remote sandbox receives a private copy of the package, so the root
  // is taken from the recorded file path when it sits under `<name>/<sha>/`.
  const packageMarker = skill.packageName && skill.packageSha ? `/${skill.packageName}/${skill.packageSha}/` : undefined;
  const markerAt = packageMarker && skill.filePath ? skill.filePath.indexOf(packageMarker) : -1;
  const packageRoot = markerAt >= 0
    ? skill.filePath!.slice(0, markerAt + packageMarker!.length - 1)
    : `/run/ci-agent/skill-store/${skill.packageName}/${skill.packageSha}`;
  const root = skill.packageName && skill.packageSha
    ? `; package root \`${packageRoot}\``
    : "";
  return `${summary}${location}${root}`;
}

/**
 * The `description:` line from a SKILL.md YAML frontmatter block.
 *
 * Deliberately a line scan rather than a YAML parse: the value is prose that
 * routinely contains `:` and commas, every legacy-skill-pack SKILL.md writes it as one
 * unquoted line, and pulling in a parser to be defeated by the same prose
 * would trade a missing summary for a thrown error. No frontmatter, no
 * `description`, or a multi-line value → no summary, and the entry still
 * carries the name and the path.
 */
function skillDescription(content: string): string | undefined {
  if (!content.startsWith("---")) {
    return undefined;
  }
  const lines = content.split("\n");
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trimEnd() === "---") {
      return undefined;
    }
    const match = /^description:\s*(.+)$/.exec(line);
    if (match) {
      return collapseSummary(match[1]!.trim().replace(/^["']|["']$/g, ""));
    }
  }
  return undefined;
}

/**
 * Caps one summary so the index cannot regrow into the thing it replaced.
 *
 * Retain enough of the description to identify the skill without
 * including its full instructions.
 */
const MAX_SUMMARY_CHARS = 160;

function collapseSummary(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_SUMMARY_CHARS) {
    return flat;
  }
  const head = flat.slice(0, MAX_SUMMARY_CHARS);
  const boundary = Math.max(head.lastIndexOf(". "), head.lastIndexOf("; "), head.lastIndexOf(", "));
  return `${(boundary > MAX_SUMMARY_CHARS / 2 ? head.slice(0, boundary) : head).trimEnd()}…`;
}
