import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import type { ReviewViewComponentDoc, ReviewViewComponentDocCard, ReviewViewComponentDocMember, ReviewViewDocBlock, ReviewViewHoverMember } from "@ci-agent/shared";

import { docParts } from "./hover.ts";
import { shortcutHint } from "./shortcuts.ts";
import { docColumn, MEMBER_LABEL, memberKey, parentText, sourceText, type DocColumn, type CardTab, type Fact, type MemberFacts } from "./component-docs.ts";

/** §18.8.21 the hover card's「类型 | 文档」tabs and the documentation views. */

/** Inline text: `code` in backticks as code, the rest as text. */
export function DocText({ text }: { text: string }) {
  return (
    <>
      {docParts(text).map((part, position) => (part.code ? <code key={position}>{part.text}</code> : <Fragment key={position}>{part.text}</Fragment>))}
    </>
  );
}

export function CardTabs({ title, tab, onTab, noDoc }: { title: ReactNode; tab: CardTab; onTab: (tab: CardTab) => void; noDoc: boolean }) {
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    event.stopPropagation();
    const next: CardTab = tab === "type" ? "doc" : "type";
    onTab(next);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")[next === "type" ? 0 : 1]?.focus();
  };
  return (
    <div className="rv-card-tabs">
      <span className="rv-card-tabs-title">{title}</span>
      <div aria-label="类型与文档" onKeyDown={keys} role="tablist">
        {(["type", "doc"] as const).map((each) => (
          <button
            aria-selected={tab === each}
            className="rv-def-peek-tab"
            key={each}
            onClick={() => onTab(each)}
            role="tab"
            tabIndex={tab === each ? 0 : -1}
            title={each === "doc" ? "组件文档（来自组件库的 llms.txt）" : undefined}
            type="button"
          >
            {each === "type" ? "类型" : "文档"}
            {each === "doc" && noDoc ? <span className="rv-card-tab-none">无</span> : null}
          </button>
        ))}
      </div>
    </div>
  );
}

function FactValue({ fact, code, sourceUrl }: { fact: Fact | undefined; code?: boolean; sourceUrl?: string | undefined }) {
  if (!fact) return <span className="rv-fact-none">未记录</span>;
  return (
    <>
      {code ? <code>{fact.value}</code> : <DocText text={fact.value} />}
      {fact.source ? (
        <span className="rv-fact-source" title={fact.source === "doc" ? sourceUrl : "声明上的 JSDoc"}>
          {fact.source === "doc" ? "文档" : "JSDoc"}
        </span>
      ) : null}
    </>
  );
}

/** A prop / event / slot card's facts: type, default, options, description (events and slots: parameters, description). */
export function MemberFactsView({ member, facts, sourceUrl, note }: { member: ReviewViewHoverMember; facts: MemberFacts; sourceUrl?: string | undefined; note?: ReactNode }) {
  const prop = member.kind === "prop";
  return (
    <div className="rv-member-facts">
      <dl>
        <dt>{prop ? "类型" : member.kind === "event" ? "签名" : "类型"}</dt>
        <dd>
          <FactValue code fact={facts.type} sourceUrl={sourceUrl} />
        </dd>
        {prop ? (
          <>
            <dt>默认值</dt>
            <dd>
              <FactValue code fact={facts.default} sourceUrl={sourceUrl} />
            </dd>
          </>
        ) : null}
        {facts.options ? (
          <>
            <dt>可选值</dt>
            <dd>
              <FactValue fact={facts.options} sourceUrl={sourceUrl} />
            </dd>
          </>
        ) : null}
        {facts.params ? (
          <>
            <dt>参数</dt>
            <dd>
              <FactValue fact={facts.params} sourceUrl={sourceUrl} />
            </dd>
          </>
        ) : null}
        <dt>说明</dt>
        <dd>
          <FactValue fact={facts.description} sourceUrl={sourceUrl} />
        </dd>
      </dl>
      {note ? <p className="rv-member-note">{note}</p> : null}
    </div>
  );
}

/** §18.8.21 how a members-table column wraps (see `.rv-col-*`). */
const COLUMN_CLASS: Record<string, DocColumn> = { label: "name", type: "type", default: "default", options: "options", params: "type", description: "desc" };

/**
 * A members-table cell: a name breaks only between its aliases
 * (`v-model:active-index/active-index`), a type only after its `|`, never
 * inside a word; anything else as text.
 */
function MemberCell({ column, text, code }: { column: DocColumn; text: string; code?: boolean }) {
  const plain = text.replace(/`/g, "");
  const parts = column === "name" ? plain.split(/(?<=\/)/) : column === "type" ? plain.split(/(?<=\|)/) : undefined;
  if (!parts || parts.length === 1) return code || column === "name" || column === "type" ? <code>{plain}</code> : <DocText text={text} />;
  const body = parts.map((part, position) => (
    <Fragment key={position}>
      {position > 0 ? <wbr /> : null}
      <span className="rv-doc-unit">{part}</span>
    </Fragment>
  ));
  return <code>{body}</code>;
}

function MemberTable({ kind, rows, highlight }: { kind: "props" | "events" | "slots"; rows: readonly ReviewViewComponentDocMember[]; highlight?: string | undefined }) {
  const columns =
    kind === "props"
      ? (["label", "type", "default", "description"] as const)
      : kind === "events"
        ? (["label", "params", "description"] as const)
        : (["label", "params", "description"] as const);
  const head: Record<string, string> = { label: kind === "props" ? "属性" : kind === "events" ? "事件" : "插槽", type: "类型", default: "默认值", params: "参数", description: "说明" };
  const hit = highlight === undefined ? undefined : memberKey(highlight);
  const shown = kind === "props" ? columns : columns.filter((column) => column !== "params" || rows.some((row) => row.params));
  return (
    <div className="rv-doc-table-scroll">
      <table className="rv-doc-members">
        <thead>
          <tr>
            {shown.map((column) => (
              <th className={`rv-col-${COLUMN_CLASS[column]}`} key={column}>
                {head[column]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, position) => {
            const current = hit !== undefined && row.names.some((name) => memberKey(name) === hit);
            return (
              <tr aria-current={current ? "true" : undefined} className={current ? "rv-doc-member-hit" : undefined} key={position}>
                {shown.map((column) => {
                  const value = row[column];
                  return (
                    <td className={`rv-col-${COLUMN_CLASS[column]}`} key={column}>
                      {value ? <MemberCell column={COLUMN_CLASS[column]} code={column === "type" || column === "label"} text={value} /> : null}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The「文档」tab of a card: summary, the props table, events and slots folded unless the card is one of them. */
export function ComponentDocPane({
  card,
  highlight,
  onOpenFull,
}: {
  card: ReviewViewComponentDocCard;
  highlight?: Pick<ReviewViewHoverMember, "kind" | "member"> | undefined;
  onOpenFull?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const kinds = [
    { kind: "props" as const, member: "prop" as const, rows: card.props },
    { kind: "events" as const, member: "event" as const, rows: card.events },
    { kind: "slots" as const, member: "slot" as const, rows: card.slots },
  ];
  const shown = kinds.filter((entry) => entry.rows.length > 0 && (entry.kind === "props" || open || highlight?.kind === entry.member));
  const folded = kinds.filter((entry) => entry.rows.length > 0 && !shown.includes(entry));
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const row = body?.querySelector<HTMLElement>(".rv-doc-member-hit");
    if (body && row) body.scrollTop = Math.max(0, row.offsetTop - body.clientHeight / 3);
  }, [card, highlight?.kind, highlight?.member]);
  return (
    <>
      <div className="rv-doc-pane" ref={bodyRef} tabIndex={0}>
        {card.parent ? <p className="rv-doc-parent">{parentText(card)}</p> : null}
        {card.summary ? (
          <p className="rv-doc-summary">
            <DocText text={card.summary} />
          </p>
        ) : null}
        {shown.map((entry) => (
          <Fragment key={entry.kind}>
            <h4 className="rv-doc-heading">
              {MEMBER_LABEL[entry.member]} <span>{entry.rows.length}</span>
            </h4>
            <MemberTable highlight={highlight?.kind === entry.member ? highlight.member : undefined} kind={entry.kind} rows={entry.rows} />
          </Fragment>
        ))}
        {folded.length > 0 ? (
          <button className="rv-doc-unfold" onClick={() => setOpen(true)} type="button">
            ▸ {folded.map((entry) => `${MEMBER_LABEL[entry.member]} ${entry.rows.length}`).join(" · ")}
          </button>
        ) : null}
        {card.props.length + card.events.length + card.slots.length === 0 ? (
          <p className="rv-muted rv-doc-summary">{card.parent ? `${card.parent.title} 文档里没有 ${card.component} 的属性、事件、插槽表格，见完整文档。` : "文档里没有属性、事件、插槽表格，见完整文档。"}</p>
        ) : null}
      </div>
      <div className="rv-hover-footer rv-doc-footer">
        <span className="rv-doc-from" title={card.source.url}>
          来自 llms.txt · {sourceText(card)}
        </span>
        {onOpenFull ? (
          <button className="rv-peek-open" onClick={onOpenFull} title={`在 diff 行下打开完整文档（${shortcutHint("card-docs")}）`} type="button">
            完整文档 <kbd>{shortcutHint("card-docs")}</kbd>
          </button>
        ) : null}
      </div>
    </>
  );
}

/** Empty「文档」tab: why there is none. */
export function ComponentDocEmpty({ reason }: { reason: { title: string; text: string; error?: string; url?: string } }) {
  return (
    <div className="rv-doc-empty">
      <strong>{reason.title}</strong>
      {reason.error ? (
        <p>
          <span className="rv-doc-error">{reason.error}</span>
          {reason.url ? (
            <>
              {" · "}
              <code>{reason.url}</code>
            </>
          ) : null}
        </p>
      ) : null}
      <p>
        <DocText text={reason.text.replace("REVIEW_VIEW_COMPONENT_DOCS_SOURCES", "`REVIEW_VIEW_COMPONENT_DOCS_SOURCES`")} />
      </p>
    </div>
  );
}

function DocBlock({ block }: { block: ReviewViewDocBlock }) {
  switch (block.kind) {
    case "heading": {
      const Tag = block.level === 2 ? "h3" : block.level === 3 ? "h4" : "h5";
      return (
        <Tag>
          <DocText text={block.text} />
        </Tag>
      );
    }
    case "paragraph":
      return (
        <p>
          <DocText text={block.text} />
        </p>
      );
    case "note":
      return <p className="rv-doc-note">{block.text}</p>;
    case "list":
      return (
        <ul>
          {block.items.map((item, position) => (
            <li key={position}>
              <DocText text={item} />
            </li>
          ))}
        </ul>
      );
    case "code":
      return (
        <>
          <pre translate="no">{block.text}</pre>
          {block.truncated ? <p className="rv-doc-note">代码较长，只显示前 40 行</p> : null}
        </>
      );
    case "table": {
      const columns = block.header.map((cell, position) => docColumn(cell, position));
      return (
        <div className="rv-doc-table-scroll">
          <table className="rv-doc-members">
            <thead>
              <tr>
                {block.header.map((cell, position) => (
                  <th className={`rv-col-${columns[position]}`} key={position}>
                    <DocText text={cell} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, position) => (
                <tr key={position}>
                  {row.map((cell, column) => (
                    <td className={`rv-col-${columns[column] ?? "desc"}`} key={column}>
                      {columns[column] === "name" || columns[column] === "type" ? <MemberCell column={columns[column]!} text={cell} /> : <DocText text={cell} />}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
  }
}

type DocLoad = { state: "loading" } | { state: "ready"; doc: ReviewViewComponentDoc } | { state: "error"; message: string };

/** The definition peek's「文档」tab: the whole page, loaded on open. */
export function ComponentDocPage({ docKey, load, height }: { docKey: string; load: (key: string) => Promise<ReviewViewComponentDoc>; height: number }) {
  const [loaded, setLoaded] = useState<DocLoad>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setLoaded({ state: "loading" });
    load(docKey).then(
      (doc) => live && setLoaded({ state: "ready", doc }),
      (error: unknown) => live && setLoaded({ state: "error", message: error instanceof Error ? error.message : String(error) }),
    );
    return () => {
      live = false;
    };
  }, [docKey, load, attempt]);
  if (loaded.state === "loading") {
    return (
      <div aria-busy="true" className="rv-doc-page" style={{ height }}>
        <div className="rv-skeleton rv-skeleton-line" />
        <div className="rv-skeleton rv-skeleton-line" />
        <div className="rv-skeleton rv-skeleton-line rv-skeleton-short" />
      </div>
    );
  }
  if (loaded.state === "error") {
    return (
      <div className="rv-doc-page rv-def-peek-message" style={{ height }}>
        文档加载失败：{loaded.message}
        <button onClick={() => setAttempt((count) => count + 1)} type="button">
          重试
        </button>
      </div>
    );
  }
  const { doc } = loaded;
  return (
    <>
      <div className="rv-doc-page" style={{ height }} tabIndex={0}>
        <h3>{doc.title}</h3>
        {doc.parent ? <p className="rv-doc-parent">{parentText(doc)}</p> : null}
        {doc.blocks.map((block, position) => (
          <DocBlock block={block} key={position} />
        ))}
        {doc.truncated ? <p className="rv-doc-note">文档较长，只保存了前面部分，见文档站。</p> : null}
      </div>
      <div className="rv-def-peek-actions rv-doc-page-foot">
        <span className="rv-doc-from" title={doc.source.url}>
          来自 {doc.source.kind === "package" ? `包内 ${doc.source.url}` : doc.source.url}
        </span>
      </div>
    </>
  );
}
