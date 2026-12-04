/**
 * Allow-list sanitizer for the HTML GitLab renders for notes and previews
 * (§13.5 rendering safety). GitLab already sanitizes, but the HTML still
 * comes from another system: everything is rebuilt from an allow-list of
 * tags and attributes, and every link and image goes through
 * `rewriteGitLabUrl` (attachments via our proxy, nothing but http(s) /
 * mailto / in-page anchors).
 *
 * The walk works on a minimal node shape so it can be tested without a DOM;
 * `sanitizeGitLabHtml` parses with the browser's inert `DOMParser` (no script
 * runs, no resource loads) and serializes the result itself.
 */

import { rewriteGitLabUrl, type GitLabUrlContext } from "./comments.ts";

export interface HtmlNodeLike {
  /** 1 element, 3 text, anything else is dropped. */
  nodeType: number;
  nodeName: string;
  nodeValue?: string | null;
  attributes?: ArrayLike<{ name: string; value: string }>;
  childNodes: ArrayLike<HtmlNodeLike>;
}

const ALLOWED = new Set([
  "a", "abbr", "b", "blockquote", "br", "code", "dd", "del", "details", "div", "dl", "dt", "em",
  "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "input", "ins", "kbd", "li", "mark", "ol", "p",
  "pre", "q", "s", "samp", "small", "span", "strike", "strong", "sub", "summary", "sup", "table",
  "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul",
]);

/** Removed with everything inside them. */
const DROPPED = new Set([
  "script", "style", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "textarea",
  "select", "option", "button", "template", "noscript", "svg", "math", "link", "meta", "base", "title",
  "audio", "video", "source", "track", "canvas", "dialog", "head",
]);

const VOID = new Set(["br", "hr", "img", "input"]);

const GLOBAL_ATTRIBUTES = new Set(["title", "lang", "dir"]);
const TAG_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
  a: new Set(["href"]),
  img: new Set(["src", "alt", "width", "height"]),
  td: new Set(["align", "colspan", "rowspan"]),
  th: new Set(["align", "colspan", "rowspan"]),
  ol: new Set(["start"]),
  details: new Set(["open"]),
  input: new Set(["checked"]),
  code: new Set(["class"]),
  pre: new Set(["class"]),
  span: new Set(["class"]),
  div: new Set(["class"]),
};

/** Only syntax-highlighting and suggestion classes survive, never anything shaped like ours (`rv-…`). */
const SAFE_CLASS = /^(?:language-[\w-]+|hljs[\w-]*|highlight|code|line|suggestion[\w-]*|idiff|addition|deletion|gl-[\w-]+)$/;

const MAX_DEPTH = 64;

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

function attributesOf(node: HtmlNodeLike): Map<string, string> {
  const map = new Map<string, string>();
  const list = node.attributes;
  if (!list) return map;
  for (let i = 0; i < list.length; i += 1) {
    const attribute = list[i]!;
    map.set(attribute.name.toLowerCase(), attribute.value);
  }
  return map;
}

function serializeAttributes(tag: string, source: Map<string, string>, ctx: GitLabUrlContext): string | null {
  const out: Array<[string, string]> = [];
  const allowed = TAG_ATTRIBUTES[tag];
  for (const [name, value] of source) {
    if (!(GLOBAL_ATTRIBUTES.has(name) || allowed?.has(name))) continue;
    if (name === "href" || name === "src") continue;
    if (name === "class") {
      const classes = value.split(/\s+/).filter((entry) => SAFE_CLASS.test(entry));
      if (classes.length) out.push(["class", classes.join(" ")]);
      continue;
    }
    if ((name === "width" || name === "height" || name === "colspan" || name === "rowspan" || name === "start") && !/^\d{1,5}$/.test(value)) continue;
    if (name === "align" && !/^(left|right|center)$/i.test(value)) continue;
    out.push([name, name === "open" || name === "checked" ? "" : value]);
  }
  if (tag === "a") {
    const href = source.has("href") ? rewriteGitLabUrl(source.get("href")!, "href", ctx) : null;
    if (href) {
      out.unshift(["href", href]);
      if (!href.startsWith("#")) out.push(["target", "_blank"], ["rel", "noopener noreferrer nofollow"]);
    }
  }
  if (tag === "img") {
    // GitLab lazy-loads: the real address is in data-src, src is a placeholder.
    const raw = source.get("data-src") ?? source.get("src");
    const src = raw ? rewriteGitLabUrl(raw, "src", ctx) : null;
    if (!src) return null;
    out.unshift(["src", src]);
    out.push(["loading", "lazy"], ["referrerpolicy", "no-referrer"]);
  }
  if (tag === "input") {
    if ((source.get("type") ?? "").toLowerCase() !== "checkbox") return null;
    out.unshift(["type", "checkbox"]);
    out.push(["disabled", ""]);
  }
  return out.map(([name, value]) => (value === "" && (name === "open" || name === "checked" || name === "disabled") ? ` ${name}` : ` ${name}="${escapeHtml(value)}"`)).join("");
}

function serialize(node: HtmlNodeLike, ctx: GitLabUrlContext, depth: number): string {
  if (node.nodeType === 3) return escapeHtml(node.nodeValue ?? "");
  if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return "";
  const tag = node.nodeName.toLowerCase();
  if (DROPPED.has(tag)) return "";
  const children = (): string => {
    if (depth >= MAX_DEPTH) return "";
    let html = "";
    for (let i = 0; i < node.childNodes.length; i += 1) html += serialize(node.childNodes[i]!, ctx, depth + 1);
    return html;
  };
  // Documents, fragments, <body>, GitLab's <gl-emoji> and unknown tags keep only their content.
  if (node.nodeType !== 1 || !ALLOWED.has(tag)) return children();
  const attributes = serializeAttributes(tag, attributesOf(node), ctx);
  if (attributes === null) {
    // An image with no usable address keeps its alt text; a non-checkbox input disappears.
    return tag === "img" ? escapeHtml(attributesOf(node).get("alt") ?? "") : "";
  }
  if (VOID.has(tag)) return `<${tag}${attributes}>`;
  return `<${tag}${attributes}>${children()}</${tag}>`;
}

/** The sanitized HTML of `root`'s content (the root's own tag is not emitted unless allowed). */
export function sanitizeTree(root: HtmlNodeLike, ctx: GitLabUrlContext): string {
  return serialize(root, ctx, 0);
}

/** Browser entry point. `DOMParser` documents are inert: nothing executes or loads while parsing. */
export function sanitizeGitLabHtml(html: string, ctx: GitLabUrlContext): string {
  if (!html) return "";
  const parsed = new DOMParser().parseFromString(`<!doctype html><body>${html}`, "text/html");
  return sanitizeTree(parsed.body as unknown as HtmlNodeLike, ctx);
}
