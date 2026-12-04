/**
 * Path globs shared by the review view's ignore rules (§18.2) and the project
 * profile's rule scopes (docs/design/project-profile-design.md §2.1.3), so the
 * console's previews and the server agree on every match.
 */

/**
 * gitignore-style matching, enough for `.gitattributes` and the generated
 * globs: a pattern without `/` matches the basename at any depth; one with a
 * `/` is anchored at the repository root. `**` crosses directories, `*` and
 * `?` do not. A trailing `/` names a directory, which never matches a file.
 */
export function matchesPathGlob(pattern: string, path: string): boolean {
  if (pattern === "" || pattern.endsWith("/")) {
    return false;
  }
  const anchored = pattern.includes("/");
  const tokens = globTokensOrNull(pattern.startsWith("/") ? pattern.slice(1) : pattern);
  // A pattern with a class no regex accepts (`[z-a]`) matches nothing rather than failing the snapshot.
  if (!tokens) return false;
  return globMatches(tokens, anchored ? path : basename(path));
}

/** Whether `pattern` is usable; a rule that is not is refused when saved (§18.2.1). */
export function isValidPathGlob(pattern: string): boolean {
  return globTokensOrNull(pattern.startsWith("/") ? pattern.slice(1) : pattern) !== null;
}

/**
 * `*` = any run of non-`/` characters, `**` = anything, `**` + `/` = zero or
 * more whole directories, `?` = one non-`/` character, `[…]` = one character
 * of the class (`!` negates). Matched by `globMatches` without a regex over the
 * whole pattern: a pattern of many stars must not backtrack exponentially on
 * the event loop (rules are user input since §18.2).
 */
type GlobToken =
  | { kind: "char"; char: string }
  | { kind: "one" }
  | { kind: "class"; test: RegExp }
  | { kind: "star" }
  | { kind: "any" }
  | { kind: "dirs" };

function globTokensOrNull(glob: string): GlobToken[] | null {
  const tokens: GlobToken[] = [];
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*") {
      if (glob[index + 1] === "*") {
        const followedBySlash = glob[index + 2] === "/";
        tokens.push({ kind: followedBySlash ? "dirs" : "any" });
        index += followedBySlash ? 2 : 1;
      } else if (tokens.at(-1)?.kind !== "star") {
        // `***` without a `/` between is one star: repeating it matches nothing more.
        tokens.push({ kind: "star" });
      }
    } else if (char === "?") {
      tokens.push({ kind: "one" });
    } else if (char === "[") {
      const close = glob.indexOf("]", index + 1);
      if (close < 0) {
        tokens.push({ kind: "char", char });
      } else {
        const inner = glob.slice(index + 1, close).replace(/^!/, "^").replace(/\\/g, "\\\\");
        try {
          // One character class on one character: no backtracking to speak of.
          tokens.push({ kind: "class", test: new RegExp(`^[${inner}]$`) });
        } catch {
          return null;
        }
        index = close;
      }
    } else {
      tokens.push({ kind: "char", char });
    }
  }
  return tokens;
}

/** Whether `path` matches the tokens: one pass over the path per token, so time is linear in both. */
function globMatches(tokens: readonly GlobToken[], path: string): boolean {
  // reachable[j]: the tokens so far can consume exactly path[0, j).
  let reachable = new Array<boolean>(path.length + 1).fill(false);
  reachable[0] = true;
  for (const token of tokens) {
    const next = new Array<boolean>(path.length + 1).fill(false);
    // For the repeating tokens: whether a reachable start lies behind position j
    // with nothing in between that the token cannot cross.
    let open = false;
    for (let j = 0; j <= path.length; j += 1) {
      switch (token.kind) {
        case "char":
          if (reachable[j] && path[j] === token.char) next[j + 1] = true;
          break;
        case "one":
          if (reachable[j] && j < path.length && path[j] !== "/") next[j + 1] = true;
          break;
        case "class":
          if (reachable[j] && j < path.length && token.test.test(path[j]!)) next[j + 1] = true;
          break;
        case "star":
          // Zero or more non-`/` characters: a `/` closes every open run.
          if (j > 0 && path[j - 1] === "/") open = false;
          open ||= reachable[j]!;
          next[j] = open;
          break;
        case "any":
          open ||= reachable[j]!;
          next[j] = open;
          break;
        case "dirs":
          // Zero directories, or any run ending right after a `/`.
          open ||= reachable[j]!;
          next[j] = reachable[j]! || (open && j > 0 && path[j - 1] === "/");
          break;
      }
    }
    reachable = next;
  }
  return reachable[path.length]!;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
