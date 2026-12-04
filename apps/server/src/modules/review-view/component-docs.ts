import { createHash } from "node:crypto";
import dns, { type LookupAddress } from "node:dns";
import net from "node:net";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { Agent } from "undici";

import type {
  ReviewViewComponentDoc,
  ReviewViewComponentDocCard,
  ReviewViewComponentDocMember,
  ReviewViewComponentDocPackage,
  ReviewViewComponentDocSourceKind,
  ReviewViewDocBlock,
  ReviewViewHoverIndex,
  ReviewViewHoverToken,
} from "@ci-agent/shared";

import { readDependencySource } from "./dependency-source.ts";
// 组件文档来源的配置形状、默认值与 env 解析已下沉到内核 review-view-config.ts（阶段一零散退出项第 1 项），这里按原名再导出。
export { COMPONENT_DOCS_DEFAULTS, parseComponentDocsSources, type ComponentDocsOptions, type ComponentDocsSource } from "../../review-view-config.ts";
import type { ComponentDocsOptions, ComponentDocsSource } from "../../review-view-config.ts";

/**
 * §18.8.21 component documentation from a component library's llms.txt.
 *
 * Run by the hover task once the extractors are done: the components the
 * view's tokens name are looked up per package, in order — an llms.txt inside
 * the package (read from the hover dependency cache), a documentation site
 * the deployment configured (`REVIEW_VIEW_COMPONENT_DOCS_SOURCES`), then the
 * package's `homepage`. Both go through `componentDocsFetch`: internal
 * addresses are fine, only this machine's own (loopback, unspecified) is
 * refused — by the name and by what it resolves to.
 * Each component's page is cut into a few kinds of blocks (no HTML) and its
 * props / events / slots tables are read off it. Nothing here goes through
 * an agent.
 */

// ---------------------------------------------------------------------------
// llms.txt
// ---------------------------------------------------------------------------

export interface LlmsEntry {
  title: string;
  href: string;
  summary?: string;
  /** The `##` section it is under, e.g. `Components`. */
  section?: string;
}

/** The link items of an llms.txt (llmstxt.org): `- [Title](href): summary`. Nested items (demo links) are skipped. */
export function parseLlmsTxt(text: string): LlmsEntry[] {
  const entries: LlmsEntry[] = [];
  let section: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      section = heading[1];
      continue;
    }
    const item = /^[-*]\s+\[([^\]]+)\]\(([^)\s]+)\)(?::\s*(.*))?$/.exec(line);
    if (!item) continue;
    const summary = item[3]?.trim();
    entries.push({ title: item[1]!.trim(), href: item[2]!, ...(summary ? { summary } : {}), ...(section ? { section } : {}) });
  }
  return entries;
}

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/** `DemoDialog` → `["demodialog", "dialog"]`: the name, then without its first word (the library's prefix). */
export function componentKeys(component: string): string[] {
  const keys = [normalize(component)];
  const words = component.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+/g) ?? [];
  if (words.length > 1) keys.push(normalize(words.slice(1).join("")));
  return keys.filter((key, position) => key && keys.indexOf(key) === position);
}

function rankedPages(entries: readonly LlmsEntry[]): LlmsEntry[] {
  const pages = entries.filter((entry) => /\.md$/i.test(entry.href.split(/[?#]/)[0] ?? ""));
  return [...pages.filter((entry) => /component/i.test(entry.section ?? "")), ...pages.filter((entry) => !/component/i.test(entry.section ?? ""))];
}

/** The names an entry goes by: its title, each part of a `Checkbox / CheckboxGroup` title, its file name. */
function entryNames(entry: LlmsEntry): string[] {
  const file = (entry.href.split(/[?#]/)[0] ?? "").split("/").pop()?.replace(/\.md$/i, "") ?? "";
  return [entry.title, ...entry.title.split(/\s*[/／,，、]\s*/), file].map(normalize).filter(Boolean);
}

/** The entry documenting `component`: by title (or a part of it) or file name, the full name first, entries under「Components」preferred. */
export function matchComponent(entries: readonly LlmsEntry[], component: string): LlmsEntry | undefined {
  const ranked = rankedPages(entries);
  for (const key of componentKeys(component)) {
    const found = ranked.find((entry) => entryNames(entry).includes(key));
    if (found) return found;
  }
  return undefined;
}

/**
 * Pages that may document `component` among others, for one with no page of
 * its own: those whose name starts its name (`Breadcrumb` → `DemoBreadcrumbItem`,
 * `Tabs` → `DemoTabItem`), longest first. Only a page naming the component in
 * a table heading is taken (`membersFor` with `own` false).
 */
export function prefixPages(entries: readonly LlmsEntry[], component: string, limit = 2): LlmsEntry[] {
  const keys = componentKeys(component);
  const scored: { entry: LlmsEntry; length: number }[] = [];
  for (const entry of rankedPages(entries)) {
    const length = Math.max(
      0,
      ...entryNames(entry).flatMap((name) => [name, name.replace(/s$/, "")]).filter((name) => name.length >= 3 && keys.some((key) => key !== name && key.startsWith(name))).map((name) => name.length),
    );
    if (length > 0 && !scored.some((known) => known.entry.href === entry.href)) scored.push({ entry, length });
  }
  return scored.sort((a, b) => b.length - a.length).slice(0, limit).map((each) => each.entry);
}

// ---------------------------------------------------------------------------
// A page
// ---------------------------------------------------------------------------

export const MAX_CODE_LINES = 40;
/** Code blocks outside the member tables' sections kept per page (demos often take half of it). */
export const MAX_FREE_CODE_BLOCKS = 2;
/** A component's whole documentation, as JSON. */
export const MAX_DOC_BYTES = 16 * 1024;

type MemberKind = "props" | "events" | "slots";

const KIND_WORDS: Record<MemberKind, { exact: RegExp; suffix: RegExp }> = {
  props: { exact: /^(spec|specs|api|apis|props?|attributes?|属性|参数|props 属性)$/i, suffix: /^(.+?)(?:[\s_:：-]+(?:props?|attributes?)|\s*(?:属性|参数))$/i },
  events: { exact: /^(events?|emits?|事件)$/i, suffix: /^(.+?)(?:[\s_:：-]+(?:events?|emits?)|\s*事件)$/i },
  slots: { exact: /^(slots?|插槽)$/i, suffix: /^(.+?)(?:[\s_:：-]+slots?|\s*插槽)$/i },
};

/**
 * What a heading says about the tables under it: a member kind, on its own
 * (`Spec`, `Props`, `Emits`) or after the component it is for
 * (`Button Props`, `Breadcrumb-Item Prop`, `DemoFormItemValidate Event`).
 */
export function headingKind(heading: string): { kind: MemberKind; name?: string } | undefined {
  const text = heading.trim();
  for (const kind of ["props", "events", "slots"] as const) {
    if (KIND_WORDS[kind].exact.test(text)) return { kind };
    const named = KIND_WORDS[kind].suffix.exec(text);
    if (named) return { kind, name: named[1]!.trim() };
  }
  return undefined;
}

/** The names a table's scope gives, normalized: the scope, and the page's title before it (`KeyValueLayout` + `Item`). */
export function scopeNames(scope: string | undefined, title: string | undefined): string[] {
  const name = scope ? normalize(scope) : "";
  if (!name) return [];
  const base = title ? normalize(title) : "";
  return base && !name.startsWith(base) ? [name, base + name] : [name];
}

/** A members table and the component its headings name (`scope`), if any: `Props › Card Header` → `Card Header`. */
export interface MemberTable {
  kind: MemberKind;
  scope?: string;
  members: ReviewViewComponentDocMember[];
}

/**
 * The kind and scope of a table under `headings` (outermost first): the
 * nearest heading with a kind gives the kind; the scope is the nearest name
 * between the table and that heading — a heading below it (`Props › Card`)
 * or the heading's own (`Card Props`).
 */
function tableKind(headings: readonly string[]): { kind: MemberKind; scope?: string } | undefined {
  for (let at = headings.length - 1; at >= 0; at -= 1) {
    const found = headingKind(headings[at]!);
    if (!found) continue;
    const below = headings.slice(at + 1).reverse().find((text) => normalize(text));
    // An unnamed `Props` under a component's own section (`DemoOption 组件设计 › Props`) is that component's.
    const above = below ?? found.name ? undefined : sectionName(headings.slice(0, at));
    const scope = below ?? found.name ?? above;
    return scope ? { kind: found.kind, scope } : { kind: found.kind };
  }
  return undefined;
}

const GENERIC_SECTION = /^(detail design|design|api|apis|spec|specs|usage|reference|summary|examples?|demo|组件设计|设计|接口|说明)$/i;

/** The component a section heading names: the nearest one above that is no kind heading nor a generic section (`组件设计` is dropped). */
function sectionName(headings: readonly string[]): string | undefined {
  for (let at = headings.length - 1; at >= 0; at -= 1) {
    const text = headings[at]!.replace(/\s*(组件设计|设计|组件)\s*$/, "").trim();
    if (headingKind(headings[at]!)) return undefined;
    if (!text || GENERIC_SECTION.test(text) || GENERIC_SECTION.test(headings[at]!.trim())) continue;
    return normalize(text) ? text : undefined;
  }
  return undefined;
}

const COLUMN: Record<string, RegExp> = {
  type: /^(type|types|类型)$/i,
  default: /^(default|默认|默认值)$/i,
  options: /^(options|可选值|可选)$/i,
  description: /^(desc|description|descriptions|说明|描述)$/i,
  params: /^(variable|variables|parameter|parameters|paramter|paramters|params|arguments|args|回调参数|参数)$/i,
};

/** Inline markdown as plain text: links keep their text, images and HTML go, `code` keeps its backticks. */
export function inlineText(text: string): string {
  return text
    .split(/(`[^`]*`)/)
    .map((part) =>
      part.startsWith("`")
        ? part
        : part
            .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
            .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/<[^>]+>/g, "")
            .replace(/(\*\*|__)(.+?)\1/g, "$2")
            .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, "$1"),
    )
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function tableCells(line: string): string[] {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let current = "";
  let code = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char === "\\" && body[index + 1] === "|") {
      current += "|";
      index += 1;
    } else if (char === "`") {
      code = !code;
      current += char;
    } else if (char === "|" && !code) {
      cells.push(current);
      current = "";
    } else current += char;
  }
  cells.push(current);
  return cells.map((cell) => inlineText(cell));
}

/** `modelValue/v-model` → `["modelValue"]`, `close-on-click-outside` → `["closeOnClickOutside"]`. */
export function memberNames(label: string): string[] {
  const names = label
    .replace(/`/g, "")
    .split(/[\s/,，、|]+/)
    .map((name) => name.replace(/[()（）]/g, "").trim())
    .filter((name) => name && name !== "-" && name !== "—")
    .map((name) => (name === "v-model" ? "modelValue" : name.startsWith("v-model:") ? name.slice(8) : name))
    .map((name) => camelize(name.replace(/^[:@#]/, "")));
  return names.filter((name, position) => names.indexOf(name) === position);
}

export function camelize(name: string): string {
  return name.replace(/-+([a-zA-Z0-9])/g, (_, char: string) => char.toUpperCase());
}

function membersOf(header: string[], rows: string[][]): ReviewViewComponentDocMember[] | undefined {
  if (!/^(name|names|名称|属性|属性名|参数|事件|事件名|插槽|插槽名|props?|events?|slots?|attribute)$/i.test(header[0] ?? "")) return undefined;
  const column = (key: keyof typeof COLUMN) => header.findIndex((cell, position) => position > 0 && COLUMN[key]!.test(cell.trim()));
  const at = { type: column("type"), default: column("default"), options: column("options"), description: column("description"), params: column("params") };
  const value = (row: string[], index: number) => {
    const cell = index > 0 ? row[index]?.trim() : undefined;
    return cell && cell !== "-" && cell !== "—" ? cell : undefined;
  };
  return rows
    .filter((row) => row[0]?.trim())
    .map((row) => {
      const member: ReviewViewComponentDocMember = { label: row[0]!.trim(), names: memberNames(row[0]!) };
      const type = value(row, at.type);
      const fallback = value(row, at.default);
      const options = value(row, at.options);
      const params = value(row, at.params);
      const description = value(row, at.description);
      if (type) member.type = type;
      if (fallback) member.default = fallback;
      if (options) member.options = options;
      if (params) member.params = params;
      if (description) member.description = description;
      return member;
    });
}

export interface ParsedPage {
  title?: string;
  summary?: string;
  blocks: ReviewViewDocBlock[];
  props: ReviewViewComponentDocMember[];
  events: ReviewViewComponentDocMember[];
  slots: ReviewViewComponentDocMember[];
  /** Every members table, in page order (one page may document several components). */
  tables: MemberTable[];
  /** The first paragraph under each heading, by the component the heading names (normalized): a sub-component's own summary. */
  sections: { name: string; text: string }[];
}

/**
 * A documentation page as blocks. Dropped: HTML, images, front matter, the
 * generator's「Demo Index」section and「> Demo code / Source doc」lines. Every
 * members table is kept in `tables` with the component its headings name;
 * `props` / `events` / `slots` are the page's own (`membersFor` without a
 * component). Code outside members sections is kept for the first
 * `MAX_FREE_CODE_BLOCKS` blocks.
 */
export function parseDocPage(markdown: string): ParsedPage {
  const lines = markdown.replace(/^---\n[\s\S]*?\n---\n?/, "").split(/\r?\n/);
  const page: ParsedPage = { blocks: [], props: [], events: [], slots: [], tables: [], sections: [] };
  let sectionOpen: string | undefined;
  /** The open headings below the title, outermost first. */
  const headings: { level: number; text: string }[] = [];
  const texts = () => headings.map((entry) => entry.text);
  let skipLevel = 0;
  let freeCode = 0;
  let omittedCode = 0;
  let paragraph: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) {
      const text = inlineText(paragraph.join(" "));
      if (text) {
        page.blocks.push({ kind: "paragraph", text });
        page.summary ??= text;
        if (sectionOpen) page.sections.push({ name: sectionOpen, text });
        sectionOpen = undefined;
      }
      paragraph = [];
    }
    if (list.length > 0) {
      page.blocks.push({ kind: "list", items: list });
      list = [];
    }
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const head = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (head) {
      flush();
      const level = head[1]!.length;
      const text = inlineText(head[2]!);
      if (skipLevel && level > skipLevel) continue;
      skipLevel = 0;
      if (level === 1) {
        page.title ??= text;
        continue;
      }
      if (/^demo index$/i.test(text)) {
        skipLevel = level;
        continue;
      }
      while (headings.length > 0 && headings[headings.length - 1]!.level >= level) headings.pop();
      headings.push({ level, text });
      sectionOpen = normalize((headingKind(text)?.name ?? text).replace(/\s*(组件设计|设计|组件)\s*$/, "")) || undefined;
      page.blocks.push({ kind: "heading", level: Math.min(level, 4) as 2 | 3 | 4, text });
      continue;
    }
    if (skipLevel) continue;
    const fence = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (fence) {
      flush();
      const close = new RegExp(`^\\s*${fence[1]![0]}{${fence[1]!.length},}\\s*$`);
      const body: string[] = [];
      for (index += 1; index < lines.length && !close.test(lines[index]!); index += 1) body.push(lines[index]!);
      const inMembers = tableKind(texts()) !== undefined;
      if (!inMembers && freeCode >= MAX_FREE_CODE_BLOCKS) {
        omittedCode += 1;
        continue;
      }
      if (!inMembers) freeCode += 1;
      const block: ReviewViewDocBlock = { kind: "code", text: body.slice(0, MAX_CODE_LINES).join("\n") };
      if (fence[2]) block.lang = fence[2];
      if (body.length > MAX_CODE_LINES) block.truncated = true;
      page.blocks.push(block);
      continue;
    }
    if (/^\s*\|/.test(line) && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[index + 1] ?? "") && (lines[index + 1] ?? "").includes("-")) {
      flush();
      const header = tableCells(line);
      const rows: string[][] = [];
      for (index += 2; index < lines.length && /^\s*\|/.test(lines[index]!); index += 1) rows.push(tableCells(lines[index]!));
      index -= 1;
      page.blocks.push({ kind: "table", header, rows });
      const at = tableKind(texts());
      const members = at ? membersOf(header, rows) : undefined;
      if (at && members && members.length > 0) page.tables.push({ ...at, members });
      continue;
    }
    if (/^\s*>\s*(demo code|source doc|source):/i.test(line) || /^\s*<[^>]+>\s*$/.test(line)) {
      flush();
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (item) {
      if (paragraph.length > 0) flush();
      const text = inlineText(item[1]!);
      if (text) list.push(text);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (list.length > 0) flush();
    paragraph.push(line.replace(/^\s*>\s?/, ""));
  }
  flush();
  if (omittedCode > 0) page.blocks.push({ kind: "note", text: `另有 ${omittedCode} 段代码未列出，见文档站` });
  Object.assign(page, membersFor(page));
  return page;
}

/**
 * The members a page gives `component`, per kind: the table its headings
 * name it in (`DemoFormItemValidate Props`, `Props › Card Header`,
 * `demo-tab-item`). Without one, a page that is the component's own (`own`)
 * gives its unnamed table (`Spec`, `Props`), else its only table of the kind;
 * a page found by a prefix only (`Breadcrumb` for `DemoBreadcrumbItem`) gives
 * nothing. Without a component: the unnamed table, else the first.
 */
export function membersFor(
  page: Pick<ParsedPage, "tables" | "title">,
  component?: string,
  own = true,
): Pick<ParsedPage, "props" | "events" | "slots"> {
  const keys = component ? componentKeys(component) : [];
  const names = (table: MemberTable) => scopeNames(table.scope, page.title);
  const namesIt = (table: MemberTable) => names(table).some((name) => keys.includes(name));
  // A page that names the component somewhere tells its tables apart: no guessing for the kinds it leaves out.
  const anyNamed = keys.length > 0 && page.tables.some(namesIt);
  const pick = (kind: MemberKind) => {
    const tables = page.tables.filter((table) => table.kind === kind);
    const named = keys.length > 0 ? tables.find(namesIt) : undefined;
    if (named) return named.members;
    if (!own) return [];
    const unnamed = tables.find((table) => table.scope === undefined);
    if (unnamed) return unnamed.members;
    if (!component) return tables[0]?.members ?? [];
    return tables.length === 1 && !anyNamed ? tables[0]!.members : [];
  };
  return { props: pick("props"), events: pick("events"), slots: pick("slots") };
}

/** The whole doc, cut from its last blocks to `MAX_DOC_BYTES` (the member tables live in the card and are never cut). */
export function capDoc(doc: ReviewViewComponentDoc, maxBytes = MAX_DOC_BYTES): ReviewViewComponentDoc {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  if (size(doc) <= maxBytes) return doc;
  const blocks = [...doc.blocks];
  while (blocks.length > 0 && size({ ...doc, blocks, truncated: true }) > maxBytes) blocks.pop();
  return { ...doc, blocks, truncated: true };
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------


export function sourceFor(sources: readonly ComponentDocsSource[], pkg: string): ComponentDocsSource | undefined {
  return (
    sources.find((source) => source.pattern === pkg) ??
    sources.find((source) => source.pattern.endsWith("*") && pkg.startsWith(source.pattern.slice(0, -1)))
  );
}

/** The package's root inside the dependency cache, from a file's `cachePath` in it. */
export function packageRootOf(cachePath: string | undefined, pkg: string): string | undefined {
  if (!cachePath) return undefined;
  const marker = `node_modules/${pkg}/`;
  const at = cachePath.lastIndexOf(marker);
  return at < 0 ? undefined : cachePath.slice(0, at + marker.length - 1);
}

export type DocsFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * This machine's own addresses: loopback (127.0.0.0/8, ::1), unspecified
 * (0.0.0.0/8, ::), and IPv4-mapped forms of them. Every other address, private
 * ranges and link-local included, may be fetched (the user's rule for
 * component documentation: 「除了本机地址不可访问以外，其他无所谓」).
 */
export function isLocalAddress(address: string): boolean {
  let bare = address.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIPv6(bare)) {
    // Normalized by the URL parser: `0:0:0:0:0:0:0:1` → `::1`, `::ffff:127.0.0.1` → `::ffff:7f00:1`.
    bare = new URL(`http://[${bare}]`).hostname.replace(/^\[|\]$/g, "");
    if (bare === "::1" || bare === "::") return true;
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
    if (!mapped) return false;
    const high = parseInt(mapped[1]!, 16);
    bare = `${high >> 8}.${high & 255}.0.0`;
  }
  if (!net.isIPv4(bare)) return false;
  const first = Number(bare.split(".")[0]);
  return first === 127 || first === 0;
}

/** A host name that is this machine before any lookup: `localhost`, `*.localhost`, a local IP literal. */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return host === "localhost" || host.endsWith(".localhost") || isLocalAddress(host);
}

type LookupImpl = (host: string, options: { all: true; verbatim: true }, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/** The connect-time lookup: resolves the name itself and refuses it when any address it gets is local (DNS rebinding). */
export function localOnlyLookup(lookup: LookupImpl = dns.lookup as unknown as LookupImpl) {
  return (host: string, _options: unknown, callback: (error: Error | null, addresses: LookupAddress[]) => void) => {
    lookup(host, { all: true, verbatim: true }, (error, addresses) => {
      if (error) return callback(error, []);
      const local = addresses.find((entry) => isLocalAddress(entry.address));
      if (local) return callback(new Error(`blocked: ${host} resolves to local address ${local.address}`), []);
      callback(null, addresses);
    });
  };
}

const componentDocsAgent = new Agent({ connect: { lookup: localOnlyLookup() as never } });

/**
 * The fetch component documentation goes through, for configured sites and
 * homepages alike: no redirects, no local address by name, literal or
 * resolution. Apart from the shared `safeFetch`, whose stricter rule (no
 * private ranges) stays as it is.
 */
export const componentDocsFetch: DocsFetch = async (url, init) => {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`blocked: ${parsed.protocol} is not http(s)`);
  if (isLocalHost(parsed.hostname)) throw new Error(`blocked: ${parsed.hostname} is this machine`);
  return fetch(url, { ...init, redirect: "error", dispatcher: componentDocsAgent } as RequestInit);
};


const REQUEST_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const NEGATIVE_TTL_MS = 60 * 60_000;
const CACHE_MAX_BYTES = 100 * 1024 * 1024;
const PACKAGE_FILES = ["llms.txt", "docs/llms.txt", "dist/llms.txt"];

interface CachedDocument {
  url: string;
  fetchedAt: number;
  text?: string;
  error?: string;
  etag?: string;
  lastModified?: string;
}

class FetchFailed extends Error {}

/** One llms.txt and the pages it links to, wherever they came from. */
interface DocsSite {
  kind: ReviewViewComponentDocSourceKind;
  url: string;
  /** What the site is, for its index: the package's directory in the cache, or the URL and its llms.txt. */
  identity: string;
  entries: LlmsEntry[];
  page: (entry: LlmsEntry) => Promise<{ text: string; url: string } | undefined>;
}

export interface ComponentDocsDeps {
  options: ComponentDocsOptions;
  /** `<REVIEW_VIEW_HOVER_ROOT>/cache`: where package files are read. */
  cacheRoot: string;
  /** Where fetched documents are kept (`<cacheRoot>/docs`). */
  docsDir: string;
  fetch: DocsFetch;
  now?: () => number;
  log?: (message: string) => unknown;
}

const inflight = new Map<string, Promise<string>>();

/** An online document through the disk cache: fresh within `ttlMs`, failures remembered for an hour, stale kept when a refresh fails. */
async function fetchDocument(deps: ComponentDocsDeps, url: string, signal: AbortSignal): Promise<string> {
  const running = inflight.get(url);
  if (running) return running;
  const work = (async () => {
    const now = deps.now ?? Date.now;
    const file = path.join(deps.docsDir, `${createHash("sha1").update(url).digest("hex")}.json`);
    const cached = await readFile(file, "utf8")
      .then((text) => JSON.parse(text) as CachedDocument)
      .catch(() => undefined);
    if (cached?.text !== undefined && now() - cached.fetchedAt < deps.options.ttlMs) return cached.text;
    if (cached?.error && now() - cached.fetchedAt < NEGATIVE_TTL_MS) throw new FetchFailed(cached.error);
    const save = async (entry: CachedDocument) => {
      await mkdir(deps.docsDir, { recursive: true });
      await writeFile(file, JSON.stringify(entry));
      void trimDocsCache(deps.docsDir).catch(() => undefined);
    };
    const timer = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const headers: Record<string, string> = { accept: "text/plain, text/markdown, */*" };
    if (cached?.text !== undefined && cached.etag) headers["if-none-match"] = cached.etag;
    if (cached?.text !== undefined && cached.lastModified) headers["if-modified-since"] = cached.lastModified;
    try {
      const response = await deps.fetch(url, { headers, redirect: "error", signal: AbortSignal.any([signal, timer]) });
      if (response.status === 304 && cached?.text !== undefined) {
        await save({ ...cached, fetchedAt: now() });
        return cached.text;
      }
      if (!response.ok) throw new FetchFailed(`HTTP ${response.status}`);
      const type = response.headers.get("content-type") ?? "";
      if (type && !/^text\/|^application\/octet-stream/i.test(type)) throw new FetchFailed(`不是文本（${type.split(";")[0]}）`);
      const text = await readLimited(response, MAX_RESPONSE_BYTES);
      const etag = response.headers.get("etag");
      const lastModified = response.headers.get("last-modified");
      await save({ url, fetchedAt: now(), text, ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) });
      return text;
    } catch (error) {
      const reason = error instanceof FetchFailed ? error.message : failureText(error, timer.aborted);
      if (signal.aborted) throw new FetchFailed(reason);
      if (cached?.text !== undefined) {
        deps.log?.(`组件文档：刷新 ${url} 失败（${reason}），继续用缓存`);
        return cached.text;
      }
      await save({ url, fetchedAt: now(), error: reason }).catch(() => undefined);
      throw new FetchFailed(reason);
    }
  })();
  inflight.set(url, work);
  try {
    return await work;
  } finally {
    inflight.delete(url);
  }
}

function failureText(error: unknown, timedOut: boolean): string {
  if (timedOut) return `超时（${REQUEST_TIMEOUT_MS / 1000} 秒）`;
  const text = error instanceof Error ? `${error.message}${error.cause instanceof Error ? `：${error.cause.message}` : ""}` : String(error);
  if (/blocked/i.test(text)) return "地址被拦截（本机地址）";
  if (/redirect/i.test(text)) return "地址重定向，未跟随";
  return text.slice(0, 200);
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > maxBytes) throw new FetchFailed("超过 2 MB");
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new FetchFailed("超过 2 MB");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Least recently written documents out until the folder is under 100 MB. */
async function trimDocsCache(dir: string, maxBytes = CACHE_MAX_BYTES): Promise<void> {
  const names = await readdir(dir);
  const files = await Promise.all(names.map(async (name) => ({ name, info: await stat(path.join(dir, name)).catch(() => undefined) })));
  const present = files.filter((file) => file.info?.isFile()).sort((a, b) => a.info!.mtimeMs - b.info!.mtimeMs);
  let total = present.reduce((sum, file) => sum + file.info!.size, 0);
  for (const file of present) {
    if (total <= maxBytes) break;
    await rm(path.join(dir, file.name), { force: true });
    total -= file.info!.size;
  }
}

async function packageFile(deps: ComponentDocsDeps, root: string, inner: string): Promise<string | undefined> {
  const normalized = path.posix.normalize(`${root}/${inner}`);
  if (!normalized.startsWith(`${root}/`)) return undefined;
  const read = await readDependencySource(deps.cacheRoot, normalized, MAX_RESPONSE_BYTES);
  return read.kind === "lines" ? read.lines.join("\n") : undefined;
}

function onlineSite(deps: ComponentDocsDeps, kind: ReviewViewComponentDocSourceKind, url: string, text: string, signal: AbortSignal): DocsSite {
  return {
    kind,
    url,
    identity: `${url} ${createHash("sha1").update(text).digest("hex")}`,
    entries: parseLlmsTxt(text),
    page: async (entry) => {
      let pageUrl: URL;
      try {
        pageUrl = new URL(entry.href, url);
      } catch {
        return undefined;
      }
      if (pageUrl.protocol !== "http:" && pageUrl.protocol !== "https:") return undefined;
      // A site's pages stay on its host.
      if (pageUrl.host !== new URL(url).host) return undefined;
      const pageText = await fetchDocument(deps, pageUrl.toString(), signal);
      return { text: pageText, url: pageUrl.toString() };
    },
  };
}

/** Finds a package's llms.txt: in the package, the configured site, then its homepage. */
async function siteOf(
  deps: ComponentDocsDeps,
  pkg: string,
  root: string | undefined,
  signal: AbortSignal,
): Promise<{ site?: DocsSite; status: ReviewViewComponentDocPackage }> {
  if (root) {
    for (const inner of PACKAGE_FILES) {
      const text = await packageFile(deps, root, inner);
      if (text === undefined) continue;
      const dir = path.posix.dirname(inner);
      const url = `${pkg}/${inner}`;
      return {
        site: {
          kind: "package",
          identity: `${deps.cacheRoot}/${root}/${inner}`,
          url,
          entries: parseLlmsTxt(text),
          page: async (entry) => {
            if (/^[a-z]+:/i.test(entry.href)) return undefined;
            const relative = path.posix.normalize(path.posix.join(dir, entry.href.split(/[?#]/)[0] ?? ""));
            if (relative.startsWith("..")) return undefined;
            const pageText = await packageFile(deps, root, relative);
            return pageText === undefined ? undefined : { text: pageText, url: `${pkg}/${relative}` };
          },
        },
        status: { package: pkg, status: "ready", source: "package", url },
      };
    }
  }
  const configured = sourceFor(deps.options.sources, pkg);
  if (configured) {
    const url = `${configured.base}/llms.txt`;
    try {
      const text = await fetchDocument(deps, url, signal);
      return { site: onlineSite(deps, "configured", url, text, signal), status: { package: pkg, status: "ready", source: "configured", url } };
    } catch (error) {
      return { status: { package: pkg, status: "error", source: "configured", url, reason: error instanceof Error ? error.message : String(error) } };
    }
  }
  if (deps.options.homepage && root) {
    const manifest = await packageFile(deps, root, "package.json");
    let homepage: string | undefined;
    try {
      homepage = manifest ? (JSON.parse(manifest) as { homepage?: unknown }).homepage as string | undefined : undefined;
    } catch {
      homepage = undefined;
    }
    if (typeof homepage === "string" && /^https?:\/\//i.test(homepage)) {
      const url = `${homepage.replace(/#.*$/, "").replace(/\/+$/, "")}/llms.txt`;
      try {
        const text = await fetchDocument(deps, url, signal);
        return { site: onlineSite(deps, "homepage", url, text, signal), status: { package: pkg, status: "ready", source: "homepage", url } };
      } catch (error) {
        return { status: { package: pkg, status: "error", source: "homepage", url, reason: error instanceof Error ? error.message : String(error) } };
      }
    }
  }
  return { status: { package: pkg, status: "none", reason: `${pkg} 没有提供 llms.txt` } };
}

/** How a sub-component's page was found (§18.8.21「子组件归属索引」). */
export type ChildVia = "heading" | "mention" | "prefix";

interface IndexedPage {
  entry: LlmsEntry;
  url: string;
  parsed: ParsedPage;
}

/**
 * A documentation site's component → page index, for components without a
 * page of their own: every component page is read once; the names its table
 * headings give (`Dropdown Item Props`, `DemoOption 组件设计 › Props`) and the
 * component tags / names its text mentions (`<demo-dropdown-item>`,
 * `DemoDropdownItem`) point at it.
 */
export interface SiteIndex {
  pages: Map<string, IndexedPage>;
  headings: Map<string, string[]>;
  mentions: Map<string, Map<string, number>>;
}

const MAX_INDEXED_PAGES = 200;
const INDEX_CONCURRENCY = 6;

/** What a page's text names: kebab tags (`<demo-dropdown-item`) and PascalCase names of two words or more, normalized, with counts. */
export function pageMentions(markdown: string): Map<string, number> {
  const found = new Map<string, number>();
  const add = (name: string) => {
    const key = normalize(name);
    if (key) found.set(key, (found.get(key) ?? 0) + 1);
  };
  for (const match of markdown.matchAll(/<([a-z][a-z0-9]*(?:-[a-z0-9]+)+)/g)) add(match[1]!);
  for (const match of markdown.matchAll(/\b([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+)\b/g)) add(match[1]!);
  return found;
}

export function indexPages(pages: readonly { entry: LlmsEntry; url: string; text: string }[]): SiteIndex {
  const index: SiteIndex = { pages: new Map(), headings: new Map(), mentions: new Map() };
  for (const page of pages) {
    const parsed = parseDocPage(page.text);
    index.pages.set(page.entry.href, { entry: page.entry, url: page.url, parsed });
    for (const table of parsed.tables) {
      for (const name of scopeNames(table.scope, parsed.title ?? page.entry.title)) {
        const known = index.headings.get(name) ?? [];
        if (!known.includes(page.entry.href)) index.headings.set(name, [...known, page.entry.href]);
      }
    }
    for (const [name, count] of pageMentions(page.text)) {
      const known = index.mentions.get(name) ?? new Map<string, number>();
      known.set(page.entry.href, count);
      index.mentions.set(name, known);
    }
  }
  return index;
}

/** The longest of an entry's names that starts `key` (de-pluralized too), 0 when none: `Dropdown` for `demodropdownitem`. */
function prefixScore(entry: LlmsEntry, keys: readonly string[]): number {
  return Math.max(0, ...entryNames(entry).flatMap((name) => [name, name.replace(/s$/, "")]).filter((name) => name.length >= 3 && keys.some((key) => key.startsWith(name))).map((name) => name.length));
}

/**
 * The page documenting a component that has none of its own: a page whose
 * table headings name it, else one that mentions it (the parent by name
 * first, then the most mentions), else the longest-prefix page (`Dropdown`
 * for `DemoDropdownItem`) — that last one gives its summary only.
 */
export function childPage(index: SiteIndex, entries: readonly LlmsEntry[], component: string): { page: IndexedPage; via: ChildVia } | undefined {
  const keys = componentKeys(component);
  const rank = (hrefs: readonly string[], count: (href: string) => number = () => 0) =>
    hrefs
      .map((href) => index.pages.get(href))
      .filter((page): page is IndexedPage => Boolean(page))
      .sort((a, b) => prefixScore(b.entry, keys) - prefixScore(a.entry, keys) || count(b.entry.href) - count(a.entry.href))[0];
  const named = rank([...new Set(keys.flatMap((key) => index.headings.get(key) ?? []))]);
  if (named) return { page: named, via: "heading" };
  const mentioned = index.mentions.get(keys[0]!);
  const mention = mentioned ? rank([...mentioned.keys()], (href) => mentioned.get(href) ?? 0) : undefined;
  if (mention) return { page: mention, via: "mention" };
  const prefix = prefixPages(entries, component, 1)[0];
  const byPrefix = prefix ? index.pages.get(prefix.href) : undefined;
  return byPrefix ? { page: byPrefix, via: "prefix" } : undefined;
}

const siteIndexes = new Map<string, { at: number; index: Promise<SiteIndex> }>();

/** The site's index, built once per site and TTL (the pages come through the document cache). */
function siteIndexOf(deps: ComponentDocsDeps, site: DocsSite, signal: AbortSignal): Promise<SiteIndex> {
  const now = (deps.now ?? Date.now)();
  const key = `${site.kind} ${site.identity}`;
  const known = siteIndexes.get(key);
  if (known && now - known.at < deps.options.ttlMs) return known.index;
  const ranked = rankedPages(site.entries);
  const components = ranked.filter((entry) => /component/i.test(entry.section ?? ""));
  const wanted = (components.length > 0 ? components : ranked).slice(0, MAX_INDEXED_PAGES);
  let missing = 0;
  const index = (async () => {
    const pages: { entry: LlmsEntry; url: string; text: string }[] = [];
    let next = 0;
    const worker = async () => {
      while (next < wanted.length && !signal.aborted) {
        const entry = wanted[next++]!;
        const page = await pageOf(site, entry);
        if (page) pages.push({ entry, ...page });
        else missing += 1;
      }
    };
    await Promise.all(Array.from({ length: INDEX_CONCURRENCY }, worker));
    return indexPages(pages);
  })();
  siteIndexes.set(key, { at: now, index });
  // A partial index (cut short, or a page that failed) is not kept: the next view builds it again — its pages
  // from the document cache, a failed one tried again once its hour of negative cache is over.
  void index.then(() => (signal.aborted || missing > 0) && siteIndexes.delete(key), () => siteIndexes.delete(key));
  return index;
}

/** For tests: forget the built site indexes. */
export function clearSiteIndexes(): void {
  siteIndexes.clear();
}

async function pageOf(site: DocsSite, entry: LlmsEntry): Promise<{ text: string; url: string } | undefined> {
  try {
    return await site.page(entry);
  } catch {
    return undefined;
  }
}

async function componentDoc(site: DocsSite, pkg: string, component: string, index: () => Promise<SiteIndex>): Promise<ReviewViewComponentDoc | undefined> {
  const own = matchComponent(site.entries, component);
  let entry: LlmsEntry;
  let page: { text?: string; url: string } | undefined;
  let parsed: ParsedPage | undefined;
  let parent: ReviewViewComponentDoc["parent"];
  let summary: string | undefined;
  if (own) {
    entry = own;
    page = await pageOf(site, own);
    parsed = page ? parseDocPage(page.text!) : undefined;
    summary = entry.summary ?? parsed?.summary;
  } else {
    // §18.8.21 子组件归属索引: no page of its own — the page that documents it with its parent.
    const found = childPage(await index(), site.entries, component);
    if (!found) return undefined;
    entry = found.page.entry;
    page = { url: found.page.url };
    parsed = found.page.parsed;
    const keys = componentKeys(component);
    const section = parsed.sections.find((each) => keys.includes(each.name))?.text;
    summary = section ?? entry.summary ?? parsed.summary;
    parent = { title: parsed.title ?? entry.title, via: found.via, ...(section ? { section: true as const } : {}) };
  }
  const members = parsed ? membersFor(parsed, component, Boolean(own)) : { props: [], events: [], slots: [] };
  const doc: ReviewViewComponentDoc = {
    component,
    package: pkg,
    title: parsed?.title ?? entry.title,
    ...(summary ? { summary } : {}),
    ...(parent ? { parent } : {}),
    ...members,
    source: { kind: site.kind, url: page?.url ?? site.url },
    blocks: parsed?.blocks ?? (summary ? [{ kind: "paragraph", text: summary }] : []),
  };
  return capDoc(doc);
}

export function cardOf(doc: ReviewViewComponentDoc): ReviewViewComponentDocCard {
  const { blocks: _blocks, truncated: _truncated, ...card } = doc;
  return card;
}

// ---------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------

const COMPONENT_SUMMARY = /^组件 ([A-Za-z_$][\w$]*)（(.+)）$/;

function externalParts(external: string | undefined): { pkg: string; version?: string } | undefined {
  if (!external || external.startsWith("typescript@")) return undefined;
  const at = external.lastIndexOf("@");
  if (at <= 0) return { pkg: external };
  return { pkg: external.slice(0, at), version: external.slice(at + 1) };
}

/**
 * §18.8.21 the doc key an on-demand card uses for `pkg`'s `component`: the
 * exact version's when the view stored it, else the nearest stored version of
 * the same package (same major first, then the closest minor / patch, then
 * the newest). A docs site serves one page per component whatever the
 * version (`componentDoc` never reads it), so any stored version's page is
 * that page.
 */
export function nearestDocKey(keys: readonly string[], pkg: string, version: string | undefined, component: string): string | undefined {
  const exact = `${pkg}@${version ?? ""}#${component}`;
  if (keys.includes(exact)) return exact;
  const prefix = `${pkg}@`;
  const suffix = `#${component}`;
  const candidates = keys.filter((key) => key.startsWith(prefix) && key.endsWith(suffix) && !key.slice(prefix.length, -suffix.length).includes("#"));
  if (candidates.length === 0) return undefined;
  const parts = (text: string) => text.split(/[.+-]/).map((part) => Number.parseInt(part, 10)).map((part) => (Number.isFinite(part) ? part : 0));
  const want = parts(version ?? "");
  const rank = (key: string) => {
    const have = parts(key.slice(prefix.length, -suffix.length));
    const sameMajor = version !== undefined && have[0] === want[0] ? 0 : 1;
    const distance = Math.abs((have[1] ?? 0) - (want[1] ?? 0)) * 10_000 + Math.abs((have[2] ?? 0) - (want[2] ?? 0));
    return { sameMajor, distance, have };
  };
  return candidates
    .map((key) => ({ key, ...rank(key) }))
    .sort((a, b) => a.sameMajor - b.sameMajor || a.distance - b.distance || compareVersions(b.have, a.have) || a.key.localeCompare(b.key))[0]!.key;
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * §18.8.21 an on-demand quickinfo token (§18.8.19) as the hover task would
 * have marked it: a component tag gets `component` (its package from the
 * def), an attribute's `member` its package, and both the doc key of the
 * view's stored documentation (`nearestDocKey`). Returns the cards to send
 * with the token; the token is changed in place.
 */
export async function linkLookupComponentDocs(
  token: ReviewViewHoverToken,
  docs: { keys: () => Promise<string[]>; get: (key: string) => Promise<ReviewViewComponentDoc | undefined> },
): Promise<Record<string, ReviewViewComponentDocCard> | undefined> {
  const summary = COMPONENT_SUMMARY.exec(token.hover);
  const external = externalParts(token.def?.external);
  const refs: Array<{ ref: { name: string; doc?: string }; owner: { pkg: string; version?: string } }> = [];
  if (summary && external) {
    token.component = { name: summary[1]!, package: external.pkg };
    refs.push({ ref: token.component, owner: external });
  }
  const vueOwn = (pkg: string) => pkg === "vue" || pkg.startsWith("@vue/");
  if (token.member && !summary && external && !vueOwn(external.pkg)) {
    token.member.package = external.pkg;
    refs.push({ ref: token.member, owner: external });
  }
  // An attribute declared in vue's own typings (an event's `onX`): the tag's package is not in this one
  // answer, so the view's stored docs tell it — the one package documenting a component of that name, if just one does.
  const ownerless = token.member && !summary && (!external || vueOwn(external.pkg)) ? token.member : undefined;
  if (refs.length === 0 && !ownerless) return undefined;
  const keys = await docs.keys();
  if (ownerless) {
    const suffix = `#${ownerless.name}`;
    const packages = new Set(keys.filter((key) => key.endsWith(suffix)).map((key) => key.slice(0, key.lastIndexOf("@", key.length - suffix.length))));
    if (packages.size === 1) {
      const pkg = [...packages][0]!;
      ownerless.package = pkg;
      refs.push({ ref: ownerless, owner: { pkg } });
    }
  }
  const cards: Record<string, ReviewViewComponentDocCard> = {};
  for (const { ref, owner } of refs) {
    const key = nearestDocKey(keys, owner.pkg, owner.version, ref.name);
    const doc = key ? await docs.get(key) : undefined;
    if (!key || !doc) continue;
    ref.doc = key;
    cards[key] = cardOf(doc);
  }
  return Object.keys(cards).length > 0 ? cards : undefined;
}

interface Wanted {
  pkg: string;
  version?: string;
  root?: string;
  components: Set<string>;
}

/**
 * Marks the index's component tags (`component`) and attributes (`member`,
 * set by the extractor) with their package and doc key, and stores the
 * documentation found: the card part in each slice using it, the whole page
 * in `index.docs`, the per-package outcome in `index.componentDocs`. The
 * index is changed in place; a failure leaves the tokens without `doc`.
 */
export async function attachComponentDocs(index: ReviewViewHoverIndex, deps: ComponentDocsDeps): Promise<void> {
  if (!deps.options.enabled) return;
  const wanted = new Map<string, Wanted>();
  const want = (pkg: string, version: string | undefined, root: string | undefined, component: string) => {
    const key = `${pkg}@${version ?? ""}`;
    const entry = wanted.get(key) ?? { pkg, ...(version ? { version } : {}), components: new Set<string>() };
    if (!entry.root && root) entry.root = root;
    entry.components.add(component);
    wanted.set(key, entry);
  };
  // Owners are per file and side: two files may use same-named components from different libraries
  //, and a deleted line's component may be another version of it.
  type Owner = { pkg: string; version?: string };
  const sides = (file: ReviewViewHoverIndex["files"][string]) => [file.tokens, file.oldTokens ?? []];
  // Kept per token, not per ref object: a pending write and the final one may run over the same tokens at once
  //, each replacing `token.component` with its own object.
  const componentOwner = new Map<ReviewViewHoverToken, Owner>();
  const memberOwner = new Map<ReviewViewHoverToken, Owner>();
  const owners = new Map<ReviewViewHoverToken[], Map<string, Owner>>();
  // Component tags first: their package tells the attributes' (an event's def may be in vue's typings).
  for (const file of Object.values(index.files)) {
    for (const tokens of sides(file)) {
      const here = new Map<string, Owner>();
      owners.set(tokens, here);
      for (const token of tokens) {
        const summary = COMPONENT_SUMMARY.exec(token.hover);
        const external = externalParts(token.def?.external);
        if (!summary || !external) continue;
        const name = summary[1]!;
        token.component = { name, package: external.pkg };
        componentOwner.set(token, external);
        here.set(name, external);
        want(external.pkg, external.version, packageRootOf(token.def?.cachePath, external.pkg), name);
      }
    }
  }
  for (const file of Object.values(index.files)) {
    for (const tokens of sides(file)) {
      for (const token of tokens) {
        if (!token.member) continue;
        const owner = owners.get(tokens)?.get(token.member.name) ?? externalParts(token.def?.external);
        if (!owner || owner.pkg === "vue" || owner.pkg.startsWith("@vue/")) continue;
        token.member.package = owner.pkg;
        memberOwner.set(token, owner);
        want(owner.pkg, owner.version, packageRootOf(token.def?.cachePath, owner.pkg), token.member.name);
      }
    }
  }
  if (wanted.size === 0) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.options.timeoutMs);
  const docs: Record<string, ReviewViewComponentDoc> = {};
  const packages: ReviewViewComponentDocPackage[] = [];
  const keyOf = (pkg: string, version: string | undefined, component: string) => `${pkg}@${version ?? ""}#${component}`;
  try {
    await Promise.all(
      [...wanted.values()].map(async (entry) => {
        const work = (async () => {
          const { site, status } = await siteOf(deps, entry.pkg, entry.root, controller.signal);
          if (!packages.some((known) => known.package === status.package)) packages.push(status);
          if (!site) return;
          let index: Promise<SiteIndex> | undefined;
          const siteIndex = () => (index ??= siteIndexOf(deps, site, controller.signal));
          for (const component of entry.components) {
            if (controller.signal.aborted) break;
            const doc = await componentDoc(site, entry.pkg, component, siteIndex);
            if (doc) docs[keyOf(entry.pkg, entry.version, component)] = doc;
          }
        })();
        const aborted = new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
        await Promise.race([work.catch((error: unknown) => deps.log?.(`组件文档：${entry.pkg} 失败：${error instanceof Error ? error.message : String(error)}`)), aborted]);
        if (controller.signal.aborted && !packages.some((known) => known.package === entry.pkg)) {
          packages.push({ package: entry.pkg, status: "error", reason: `获取超时（${Math.round(deps.options.timeoutMs / 1000)} 秒）` });
        }
      }),
    );
  } finally {
    clearTimeout(timer);
  }

  // Work cut off by the timeout may still finish later: only what is here now is stored.
  const found = { ...docs };
  const outcome = [...packages];
  for (const file of Object.values(index.files)) {
    const cards: Record<string, ReviewViewComponentDocCard> = {};
    const link = (ref: { name: string; doc?: string }, owner: Owner | undefined) => {
      if (!owner) return;
      const key = keyOf(owner.pkg, owner.version, ref.name);
      const doc = found[key];
      if (!doc) return;
      ref.doc = key;
      cards[key] = cardOf(doc);
    };
    for (const token of [...file.tokens, ...(file.oldTokens ?? [])]) {
      if (token.component) link(token.component, componentOwner.get(token));
      if (token.member) link(token.member, memberOwner.get(token));
    }
    if (Object.keys(cards).length > 0) file.componentDocs = cards;
  }
  if (Object.keys(found).length > 0) index.docs = found;
  index.componentDocs = { packages: outcome.sort((a, b) => a.package.localeCompare(b.package)) };
  deps.log?.(
    `组件文档：${outcome.map((entry) => `${entry.package} ${entry.status}${entry.source ? `（${entry.source}）` : ""}${entry.reason ? `：${entry.reason}` : ""}`).join("；")}，` +
      `${Object.keys(found).length} 个组件有文档`,
  );
}

/** For tests: whether a token names a component per the summary text. */
export function isComponentToken(token: Pick<ReviewViewHoverToken, "hover">): boolean {
  return COMPONENT_SUMMARY.test(token.hover);
}
