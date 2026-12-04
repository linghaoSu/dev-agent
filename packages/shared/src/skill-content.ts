/**
 * Splits a skill's `SKILL.md` into its YAML frontmatter and body.
 *
 * The console rendered the raw file into a `<code>` block, so every card
 * opened with a literal `---` and a wall of `key: value` lines, and the
 * 240-character preview usually cut off partway through the frontmatter —
 * before any of the prose that says what the skill does.
 *
 * Frontmatter is real YAML, so it is parsed with a real YAML parser. A
 * hand-rolled line splitter got the common `key: value` case right and then
 * quietly mangled everything else: `description: >` folded scalars came out
 * with the `>` still attached, `|` literals lost their newlines, and anchors
 * or nested maps had no meaning at all.
 *
 * `load` (not `loadAll`) with the default core schema: no custom tags, no
 * `!!js/function`, nothing that executes. The input is a project file that is
 * already being fed to the agent verbatim, so parsing it is not a new trust
 * boundary — but it is still third-party text, hence the safe-schema default
 * and the try/catch below.
 */

import { load } from "js-yaml";

export interface SkillFrontmatter {
  name?: string;
  description?: string;
  /** `allowed-tools`, given as a YAML list or a comma-separated scalar. */
  allowedTools?: string[];
  /** `argument-hint`, shown as the skill's usage line. */
  argumentHint?: string;
  /** `disable-model-invocation: true` — the skill only runs when asked for by name. */
  disableModelInvocation?: boolean;
  /** Recognised-but-unmodelled keys, in file order, so nothing is hidden. */
  extra: Array<{ key: string; value: string }>;
}

export interface ParsedSkillContent {
  /** Undefined when the file has no frontmatter block at all. */
  frontmatter?: SkillFrontmatter;
  /** Everything after the closing `---`, or the whole file when there is none. */
  body: string;
}

/** Keys mapped onto typed fields; everything else lands in `extra`. */
const NAME_KEYS = new Set(["name"]);
const DESCRIPTION_KEYS = new Set(["description"]);
const ALLOWED_TOOLS_KEYS = new Set(["allowed-tools", "allowed_tools", "allowedTools"]);
const ARGUMENT_HINT_KEYS = new Set(["argument-hint", "argument_hint", "argumentHint"]);
const DISABLE_INVOCATION_KEYS = new Set([
  "disable-model-invocation",
  "disable_model_invocation",
  "disableModelInvocation",
]);

export function parseSkillContent(content: string): ParsedSkillContent {
  const block = frontmatterBlock(content);
  if (!block) {
    return { body: content.trim() };
  }

  // Real YAML first — it is the only thing that gets block scalars, quoting
  // and nested values right. But frontmatter in the wild is not always valid
  // YAML: `argument-hint: [SYMBOL] (optional - ...)` opens a flow sequence and
  // then trails text, which is a syntax error. 4 of 23 skills on this machine
  // fail that way. Rejecting the whole block would lose their name AND
  // description — strictly worse than reading them leniently, and this is a
  // display path, not a trust boundary. So a parse failure falls back to a
  // line reader rather than discarding the file.
  const parsed = parseYaml(block.yaml) ?? lenientEntries(block.yaml);

  const frontmatter: SkillFrontmatter = { extra: [] };
  for (const [key, value] of Object.entries(parsed)) {
    if (NAME_KEYS.has(key)) {
      frontmatter.name = scalarText(value);
    } else if (DESCRIPTION_KEYS.has(key)) {
      frontmatter.description = scalarText(value);
    } else if (ALLOWED_TOOLS_KEYS.has(key)) {
      const tools = toolList(value);
      if (tools.length) {
        frontmatter.allowedTools = tools;
      }
    } else if (ARGUMENT_HINT_KEYS.has(key)) {
      frontmatter.argumentHint = scalarText(value);
    } else if (DISABLE_INVOCATION_KEYS.has(key)) {
      // YAML gives a real boolean for `true`; a quoted "true" arrives as text.
      frontmatter.disableModelInvocation = value === true ||
        scalarText(value)?.toLowerCase() === "true";
    } else {
      const text = scalarText(value);
      if (text) {
        frontmatter.extra.push({ key, value: text });
      }
    }
  }

  return { frontmatter, body: block.body };
}

/**
 * The frontmatter block as a plain object, or undefined if it is not one.
 *
 * A YAML document can legitimately be a scalar or a list; neither is
 * frontmatter, and neither has fields to read.
 */
function parseYaml(yaml: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = load(yaml);
  } catch {
    return undefined;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined;
}

/**
 * Renders a parsed YAML value as display text.
 *
 * Only scalars have a sensible flat rendering. A nested map or list under an
 * unmodelled key is shown as compact JSON rather than "[object Object]", so
 * an unusual frontmatter shape is still legible instead of silently useless.
 */
function scalarText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.trim() || undefined;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null || value === undefined) {
    return undefined;
  }
  if (Array.isArray(value)) {
    const parts = value.map((entry) => scalarText(entry)).filter(Boolean);
    return parts.length ? parts.join(", ") : undefined;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/** `allowed-tools` is written either as a YAML list or one comma-separated scalar. */
function toolList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((entry) => scalarText(entry)).filter((entry): entry is string => Boolean(entry));
  }
  const text = scalarText(value);
  return text
    ? text.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "")
    : [];
}

/**
 * Last-resort `key: value` reader for frontmatter that YAML rejects.
 *
 * Deliberately dumb: it splits on the first colon of each unindented line and
 * folds continuation lines into the previous value. It gets the common case
 * right and makes no attempt at block scalars or nesting — anything that
 * structured is valid YAML and never reaches here.
 */
function lenientEntries(yaml: string): Record<string, unknown> {
  const entries: Record<string, string> = {};
  let currentKey: string | undefined;

  for (const line of yaml.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      continue;
    }
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    // A top-level key starts at column 0; an indented one belongs to the value
    // above it.
    if (match && !/^\s/.test(line)) {
      currentKey = match[1]!;
      entries[currentKey] = unquote(match[2] ?? "");
      continue;
    }
    if (currentKey) {
      entries[currentKey] = `${entries[currentKey] ?? ""} ${line.trim()}`.trim();
    }
  }
  return entries;
}

function unquote(value: string): string {
  const match = /^(['"])([\s\S]*)\1$/.exec(value.trim());
  return match ? match[2]! : value.trim();
}

/**
 * The leading `---` … `---` block, if the file opens with one.
 *
 * Anchored at the start: a `---` used as a horizontal rule partway down the
 * body is Markdown, not frontmatter, and treating it as a delimiter would
 * swallow the beginning of the document.
 */
function frontmatterBlock(content: string): { yaml: string; body: string } | undefined {
  // Tolerates a BOM and CRLF, both of which show up in files authored on
  // Windows and would otherwise defeat the opening match.
  const normalized = content.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return undefined;
  }
  const end = normalized.indexOf("\n---", 3);
  if (end === -1) {
    // An unterminated block is a malformed file, not frontmatter. Returning
    // the whole thing as body shows it verbatim rather than guessing.
    return undefined;
  }
  const afterClose = normalized.indexOf("\n", end + 1);
  return {
    yaml: normalized.slice(4, end),
    body: afterClose === -1 ? "" : normalized.slice(afterClose + 1).trim(),
  };
}
