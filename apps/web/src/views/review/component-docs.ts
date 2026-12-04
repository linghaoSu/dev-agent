import type {
  ReviewViewComponentDocCard,
  ReviewViewComponentDocMember,
  ReviewViewHoverComponentRef,
  ReviewViewHoverFile,
  ReviewViewHoverMember,
  ReviewViewHoverSummary,
  ReviewViewHoverToken,
} from "@ci-agent/shared";

/**
 * §18.8.21 component documentation on the hover card: which tokens get the
 * 「类型 | 文档」tabs, the documentation they name, and what a prop's card
 * shows (type from TS; default and description from the docs, else JSDoc).
 */

export type CardTab = "type" | "doc";

/** The component (or component attribute) a token names; undefined for any other token. */
export function docRefOf(token: Pick<ReviewViewHoverToken, "component" | "member">): ReviewViewHoverComponentRef | ReviewViewHoverMember | undefined {
  return token.member ?? token.component;
}

/** A card or peek level below the token (a drilled symbol, a lookup level): its name and where it is declared. */
export interface DocLevel {
  name: string;
  external?: string;
}

/**
 * §18.8.21 whether a level shows the component's documentation: the token
 * itself, or a level below it that is the component again — drilling
 * `demo-label-extend` into `DemoLabelExtend` (same name, same package) is still
 * the component; `LabelExtendColor` below it is not, nor is any level of an
 * attribute's card.
 */
export function componentLevel(token: Pick<ReviewViewHoverToken, "component" | "member">, level?: DocLevel): boolean {
  if (!docRefOf(token)) return false;
  if (!level) return true;
  if (!token.component || token.member || level.name !== token.component.name) return false;
  const pkg = level.external ? packageOfExternal(level.external) : undefined;
  return !pkg || !token.component.package || pkg === token.component.package;
}

/** The doc key a level shows (`componentLevel`), undefined when it shows none. */
export function docKeyAt(token: Pick<ReviewViewHoverToken, "component" | "member">, level?: DocLevel): string | undefined {
  return componentLevel(token, level) ? docRefOf(token)?.doc : undefined;
}

/** `@example-ui/extend@1.27.1` → `@example-ui/extend`. */
function packageOfExternal(external: string): string {
  const at = external.lastIndexOf("@");
  return at > 0 ? external.slice(0, at) : external;
}

export function cardOf(ref: Pick<ReviewViewHoverComponentRef, "doc"> | undefined, slice: Pick<ReviewViewHoverFile, "componentDocs"> | undefined): ReviewViewComponentDocCard | undefined {
  return ref?.doc ? slice?.componentDocs?.[ref.doc] : undefined;
}

export const MEMBER_LABEL: Record<ReviewViewHoverMember["kind"], string> = { prop: "属性", event: "事件", slot: "插槽" };

/** The card's title: 「组件 DemoDialog（@example-ui/core）」 or 「属性 size · DemoDialog」. */
export function docTitle(ref: ReviewViewHoverComponentRef | ReviewViewHoverMember): { kind: string; name: string; owner: string } {
  return "member" in ref
    ? { kind: MEMBER_LABEL[ref.kind], name: ref.member, owner: ref.name }
    : { kind: "组件", name: ref.name, owner: ref.package ?? "" };
}

/** The documentation row of a member, by any of its names. */
export function memberRow(card: ReviewViewComponentDocCard | undefined, member: Pick<ReviewViewHoverMember, "kind" | "member">): ReviewViewComponentDocMember | undefined {
  if (!card) return undefined;
  const rows = member.kind === "prop" ? card.props : member.kind === "event" ? card.events : card.slots;
  const wanted = memberKey(member.member);
  return rows.find((row) => row.names.some((name) => memberKey(name) === wanted));
}

/** How member names compare: `after-close`, `afterClose` and `AfterClose` are one name. */
export function memberKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** A prop's type from its hover: `(property) size?: "sm" | "md" | undefined` → `"sm" | "md"`. */
export function memberType(hover: string): string {
  const body = hover.replace(/^\((?:property|method)\)\s+/, "");
  const colon = /^["']?[\w$:.-]+["']?\??:\s*/.exec(body);
  const type = colon ? body.slice(colon[0].length) : body;
  const optional = colon ? colon[0].includes("?:") : false;
  return optional ? type.replace(/\s*\|\s*undefined$/, "") : type;
}

export type FactSource = "doc" | "jsdoc";
export interface Fact {
  value: string;
  source?: FactSource;
}

export interface MemberFacts {
  /** From TS; the docs' type column only when TS has nothing. */
  type?: Fact;
  default?: Fact;
  options?: Fact;
  params?: Fact;
  description?: Fact;
}

/** What a prop / event / slot card shows, each with where it came from. */
export function memberFacts(token: Pick<ReviewViewHoverToken, "hover" | "member">, card: ReviewViewComponentDocCard | undefined): MemberFacts {
  const member = token.member;
  if (!member) return {};
  const row = memberRow(card, member);
  const facts: MemberFacts = {};
  const fromTs = memberType(token.hover).trim();
  if (fromTs) facts.type = { value: fromTs };
  else if (row?.type) facts.type = { value: row.type, source: "doc" };
  if (row?.default) facts.default = { value: row.default, source: "doc" };
  else if (member.jsdoc?.default) facts.default = { value: member.jsdoc.default, source: "jsdoc" };
  // A union of literals already lists the options.
  if (row?.options && !/^(['"`][^'"`]*['"`]\s*\|?\s*)+$/.test(fromTs)) facts.options = { value: row.options, source: "doc" };
  if (row?.params) facts.params = { value: row.params, source: "doc" };
  if (row?.description) facts.description = { value: row.description, source: "doc" };
  else if (member.jsdoc?.description) facts.description = { value: member.jsdoc.description, source: "jsdoc" };
  return facts;
}

/** Why a component has no documentation, as the「文档」tab says it. */
export function docEmptyReason(
  ref: ReviewViewHoverComponentRef | ReviewViewHoverMember,
  summary: Pick<ReviewViewHoverSummary, "componentDocs"> | undefined,
): { title: string; text: string; error?: string; url?: string } {
  const pkg = ref.package;
  if (!summary?.componentDocs) {
    return { title: "没有组件文档", text: "这份类型信息生成时还不支持组件文档，点「重新生成」后可用。" };
  }
  const entry = pkg ? summary.componentDocs.packages.find((candidate) => candidate.package === pkg) : undefined;
  if (!pkg || !entry) return { title: `没有找到 ${ref.name} 的文档`, text: "这个组件不来自组件库，没有可查的 llms.txt。" };
  if (entry.status === "error") {
    return { title: "获取文档失败", text: "1 小时内不再重试；之后重新生成视图会再次获取。", ...(entry.reason ? { error: entry.reason } : {}), ...(entry.url ? { url: entry.url } : {}) };
  }
  if (entry.status === "none") {
    return { title: `没有找到 ${ref.name} 的文档`, text: `${pkg} 没有提供 llms.txt，部署方可在 REVIEW_VIEW_COMPONENT_DOCS_SOURCES 配置文档站地址。` };
  }
  return { title: `${pkg} 的 llms.txt 里没有 ${ref.name}`, text: "按组件名、去掉前缀后的名字和文件名都没有匹配到。" };
}

/** The doc's source as the footer shows it: the host and path of a URL, or the package path. */
export function sourceText(card: Pick<ReviewViewComponentDocCard, "source">): string {
  const { kind, url } = card.source;
  if (kind === "package") return `包内 ${url}`;
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return url;
  }
}

/**
 * §18.8.21 a sub-component documented on its parent's page:「来自 Dropdown 文档」,
 * and when the page has no section of its own for it, that the summary is the parent's.
 */
export function parentText(card: Pick<ReviewViewComponentDocCard, "component" | "parent" | "props" | "events" | "slots">): string {
  if (!card.parent) return "";
  const from = `来自 ${card.parent.title} 文档`;
  const ownPart = card.parent.section || card.props.length + card.events.length + card.slots.length > 0;
  return ownPart ? `${from}（${card.component} 一节）` : `${from} · 没有 ${card.component} 专属的段落，以下是 ${card.parent.title} 的摘要`;
}

/** §18.8.21 how a documentation table's column wraps: names and defaults stay whole, types break after `|`, descriptions take the rest. */
export type DocColumn = "name" | "type" | "default" | "options" | "desc";

/** A page table's column by its header (the first is the name); an unknown header wraps like a description. */
export function docColumn(header: string, position: number): DocColumn {
  const text = header.replace(/[`*_]/g, "").trim();
  if (position === 0) return "name";
  if (/^(types?|类型|parameters?|paramters?|params|arguments|args|variables?|参数|回调参数)$/i.test(text)) return "type";
  if (/^(default|默认|默认值)$/i.test(text)) return "default";
  if (/^(options|可选值|可选)$/i.test(text)) return "options";
  return "desc";
}
