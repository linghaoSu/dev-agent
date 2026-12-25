/**
 * §13.3「判定原则」for YAML: indentation is syntax there, so a hunk is only
 * marked layout when both versions of the whole file load to the same
 * documents. Kept free of Node built-ins: the shared package also reaches
 * the browser bundle.
 */

import { load, loadAll } from "js-yaml";

/** Safely parses a single YAML document; returns undefined on syntax error. */
export function parseYamlDocument(text: string): unknown {
  try {
    return load(text);
  } catch {
    return undefined;
  }
}

/**
 * Both texts load (all documents, aliases resolved) to deeply equal values;
 * false when either fails to load or the comparison cannot finish.
 */
export function yamlDocumentsEqual(before: string, after: string): boolean {
  try {
    return deepEqual(loadAll(before), loadAll(after), new Map());
  } catch {
    return false;
  }
}

/**
 * Structural equality, key order aside. An alias can make a value contain
 * itself (`a: &a [*a]`): a pair of objects already being compared is taken
 * as equal on the way back in, so cycles end.
 */
function deepEqual(a: unknown, b: unknown, seen: Map<object, Set<object>>): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const pairs = seen.get(a) ?? new Set<object>();
  if (pairs.has(b)) return true;
  pairs.add(b);
  seen.set(a, pairs);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index], seen));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  return (
    keysA.length === keysB.length &&
    keysA.every(
      (key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], seen),
    )
  );
}
