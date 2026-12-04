/**
 * Grammar fixes applied before a TextMate grammar is registered on the shared
 * Shiki core (`loadGrammar` in `code-block.tsx`).
 *
 * Go: `struct_variables_types_fields` has a pattern for the fields of a
 * one-line struct, `{a int; b string}`:
 *
 *   (?<=\{)((?:\s*(?:(?:\w+,\s*)+)?\w+\s+)?(?:…chan…)?[^"/`\s]+;?)+)\s*(?=})
 *
 * The run `[^"/`\s]+` sits inside the repeated group, so a run of n
 * characters can be split across iterations in 2^n ways. A struct tag (`"`)
 * makes the pattern fail, and before failing the regex tries every split:
 * `type T struct{state protoimpl.MessageState "x"}` (47 characters) took 76 s
 * in Shiki's JavaScript regex engine (Oniguruma WASM gives up after its
 * retry limit, ~150 ms, and leaves the line uncoloured). gopls-era hover
 * signatures and table-driven tests are full of such lines.
 *
 * The fix keeps what the pattern matches and removes the ambiguity: each
 * iteration is atomic, and the run stops at `;` and `}` (which the original
 * only reached by giving them back). A one-line struct without tags is
 * coloured exactly as before; one with tags fails at once and falls through
 * to the grammar's other patterns, which colour the tag as a string.
 */

type GrammarRule = { match?: string; include?: string; patterns?: GrammarRule[] };
type Grammar = { name?: string; repository?: Record<string, GrammarRule> };

const GO_STRUCT_FIELDS_FROM = ["((?:\\s*(?:(?:", "[^\"/`\\s]+;?)+)"] as const;
const GO_STRUCT_FIELDS_TO = ["((?>\\s*(?:(?:", "[^\"/`\\s;}]+;?)+)"] as const;

/** True when `match` is the backtracking one-line-struct pattern (and not already patched). */
function isGoStructFieldsPattern(match: string | undefined): match is string {
  return !!match && match.startsWith("(?<=\\{)") && GO_STRUCT_FIELDS_FROM.every((part) => match.includes(part));
}

/**
 * The grammar module's grammars with the fixes above applied, as copies (the
 * module object itself is cached by the bundler and shared). A grammar that
 * no longer has the pattern is returned as it is.
 */
export function patchGrammar(lang: string, grammars: unknown): unknown {
  if (lang !== "go" || !Array.isArray(grammars)) return grammars;
  return grammars.map((grammar: Grammar) => {
    const rule = grammar.repository?.struct_variables_types_fields;
    if (!rule?.patterns?.some((pattern) => isGoStructFieldsPattern(pattern.match))) return grammar;
    return {
      ...grammar,
      repository: {
        ...grammar.repository,
        struct_variables_types_fields: {
          ...rule,
          patterns: rule.patterns.map((pattern) =>
            isGoStructFieldsPattern(pattern.match)
              ? { ...pattern, match: pattern.match.replace(GO_STRUCT_FIELDS_FROM[0], GO_STRUCT_FIELDS_TO[0]).replace(GO_STRUCT_FIELDS_FROM[1], GO_STRUCT_FIELDS_TO[1]) }
              : pattern,
          ),
        },
      },
    };
  });
}
