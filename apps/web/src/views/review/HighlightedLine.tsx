/**
 * One line of code in the review view's syntax colours: text and its spans
 * in, coloured DOM out. It knows nothing of hunks, hover tokens or
 * diagnostics; the diff layers those on top (DiffSection's `LayeredLine`
 * draws a slice at a time through `start` / `end`), and §18.9's expanded
 * context lines use it as is.
 *
 * Spans come from `syntax.ts`: `highlightFile` (a whole file, per row via
 * `rowSyntax`), `highlightSnippet` (loose text), or `plainSyntax` (no grammar).
 * Colours are the `.rv-syn-*` classes in styles.css, scoped by where the line
 * sits (`.rv-code-cell` diff colours, `.rv-hover-signature` card colours).
 */

import { Fragment } from "react";

import { syntaxSegments, type SyntaxKind, type SyntaxSpan } from "./syntax.ts";

export const SYNTAX_CLASS: Record<SyntaxKind, string> = {
  keyword: "rv-syn-keyword",
  type: "rv-syn-type",
  function: "rv-syn-function",
  string: "rv-syn-string",
  comment: "rv-syn-comment",
  constant: "rv-syn-constant",
  punctuation: "rv-syn-punctuation",
  tag: "rv-syn-tag",
  attribute: "rv-syn-attribute",
  "plain-keyword": "rv-syntax-keyword",
  "plain-comment": "rv-syntax-comment",
};

export interface HighlightedLineProps {
  /** The whole line; `start` / `end` pick the part to draw (default all of it). */
  text: string;
  /** `[start, end)` coloured runs of `text`; an empty list draws plain text. */
  spans: readonly SyntaxSpan[];
  start?: number;
  end?: number;
}

export function HighlightedLine({ text, spans, start = 0, end = text.length }: HighlightedLineProps) {
  return (
    <>
      {syntaxSegments(text, spans, start, end).map((part, position) =>
        part.kind ? (
          <span className={SYNTAX_CLASS[part.kind]} key={position}>
            {part.text}
          </span>
        ) : (
          <Fragment key={position}>{part.text}</Fragment>
        ),
      )}
    </>
  );
}
