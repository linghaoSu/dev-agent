import { cn } from "../../lib/utils.ts";
import { CodeBlock, CodeBlockCopyButton } from "./code-block.tsx";
import { Children, Suspense, createContext, isValidElement, lazy, useContext, type ComponentProps, type ReactNode } from "react";

/**
 * Streaming markdown for agent prose (assistant messages, reasoning, subagent
 * prompts).
 *
 * Streamdown rather than a plain markdown renderer because a transcript is
 * live: the tail of a streaming message is routinely mid-token — an unclosed
 * `**`, a half-written fence, a table with no delimiter row yet. Streamdown
 * repairs the incomplete tail each frame instead of flickering between broken
 * and fixed renderings.
 *
 * Loaded lazily so the markdown stack (~76 KB) stays out of the initial
 * bundle; a transcript of nothing but command output never pays for it. It is
 * ALSO what keeps SSR working — the render tests have no Suspense boundary of
 * their own, so the fallback below is what they see.
 *
 * `mermaid` is a separate entry point in Streamdown and is deliberately not
 * imported: diagram rendering pulls in a graph layout engine, and a CI agent
 * never emits mermaid.
 */
const Streamdown = lazy(() => import("streamdown").then((m) => ({ default: m.Streamdown })));

export type MarkdownProps = {
  children: string;
  className?: string;
  /** True while the enclosing turn is still producing this text. */
  isStreaming?: boolean;
  /** Keep private answers passive, even when repository text contains markup or tracking pixels. */
  privateAnswer?: boolean;
  privateLink?: (href: string, label: ReactNode) => ReactNode;
} & Omit<ComponentProps<"div">, "children">;

/**
 * Prose styling is applied here rather than by a typography plugin: the app
 * owns its own type tokens, and Streamdown emits plain semantic HTML.
 */
const PROSE = cn(
  "min-w-0 break-words",
  "[&_p]:leading-relaxed [&_p:not(:last-child)]:mb-2",
  "[&_h1]:mt-3 [&_h2]:mt-3 [&_h3]:mt-3 [&_h4]:mt-3",
  "[&_h1]:mb-1.5 [&_h2]:mb-1.5 [&_h3]:mb-1.5 [&_h4]:mb-1.5",
  "[&_h1]:text-[15px] [&_h2]:text-[14px] [&_h3]:text-[13.5px] [&_h4]:text-[13px]",
  "[&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_h4]:font-semibold",
  "[&_h1]:first:mt-0 [&_h2]:first:mt-0 [&_h3]:first:mt-0 [&_h4]:first:mt-0",
  "[&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5",
  "[&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5",
  "[&_li]:my-0.5 [&_li]:leading-relaxed",
  "[&_strong]:font-semibold [&_strong]:text-fg",
  "[&_a]:text-accent [&_a]:underline [&_a]:underline-offset-2",
  // Inline code is by far the most common markdown in this transcript (76 of
  // 131 sampled agent messages), so it gets the surface treatment rather than
  // the italic-ish default.
  "[&_code]:rounded [&_code]:bg-surface-2 [&_code]:px-1 [&_code]:py-px",
  "[&_code]:font-mono [&_code]:text-[11.5px]",
  // Fenced blocks go through the app's own CodeBlock (see MarkdownCode), which
  // brings its own surface and <pre> typography; only the block spacing is set
  // from here. `[&_pre_code]` still matters because the plain-text fallback
  // inside CodeBlock has no <code>, but Shiki's output does.
  "[&_pre]:my-0",
  "[&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-[12px]",
  "[&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-border-strong",
  "[&_blockquote]:pl-3 [&_blockquote]:text-fg-muted",
  // Tables arrive with Streamdown's own wrapper, scroll container and
  // copy/download toolbar, so only the cell padding and type scale are set
  // here — restyling the table itself fought that markup and left the toolbar
  // overlapping the header row.
  "[&_table]:text-[12px]",
  "[&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold",
  "[&_td]:px-2 [&_td]:py-1 [&_td]:align-top",
  // The transcript lives in a narrow side panel. Headers stay on one line, but
  // cell content wraps — including inline code, which in practice is file
  // paths that break cleanly at `/`. Forcing paths onto one line pushed the
  // last column past the panel edge and made every table need horizontal
  // scrolling to read at all.
  "[&_th]:whitespace-nowrap [&_td]:min-w-[7rem]",
  "[&_td]:break-words [&_td_code]:break-all",
  "[&_hr]:my-3 [&_hr]:border-border-subtle",
);

const FENCE_LANGUAGE = /language-([^\s]+)/;

/**
 * Collapse the fenced block's children back to its source text. Streamdown
 * hands a string for a plain fence, but an element tree once a rehype plugin
 * (its own streaming animation wrapper) has been through it.
 */
function textOf(children: ReactNode): string {
  let text = "";
  for (const child of Children.toArray(children)) {
    if (typeof child === "string" || typeof child === "number") {
      text += String(child);
    } else if (isValidElement<{ children?: ReactNode }>(child)) {
      text += textOf(child.props.children);
    }
  }
  return text;
}

/**
 * Streamdown's own fenced block ships a header with the language name plus
 * copy/download buttons, in its own (shadcn) tokens, and does no highlighting
 * at all unless the optional `@streamdown/code` plugin is installed. Routing
 * fences through this app's CodeBlock instead keeps one visual system with
 * tool output and commands, and one Shiki setup.
 *
 * Overriding `code` rather than `pre`: Streamdown's default `pre` marks its
 * child with `data-block` and renders the `code` component for BOTH inline and
 * fenced code, so this one component has to split the two cases. Supplying
 * `code` replaces Streamdown's handling of both.
 */
export function MarkdownCode({ children, className, ...props }: ComponentProps<"code"> & { node?: unknown; "data-block"?: unknown }) {
  if (!("data-block" in props)) {
    // Inline code keeps the PROSE pill.
    return <code className={className}>{children}</code>;
  }
  const language = className?.match(FENCE_LANGUAGE)?.[1];
  return (
    <CodeBlock className="my-2" code={textOf(children)} language={language}>
      <CodeBlockCopyButton />
    </CodeBlock>
  );
}

const COMPONENTS = { code: MarkdownCode };
const PrivateLink = createContext<MarkdownProps["privateLink"]>(undefined);

// Stable component identity keeps the citation button focused when the code dialog closes.
function PrivateAnchor({ href, children }: ComponentProps<"a"> & { node?: unknown }) {
  const render = useContext(PrivateLink);
  return <>{href && render ? render(href, children) : children}</>;
}
const PRIVATE_COMPONENTS = { ...COMPONENTS, a: PrivateAnchor };
const PRIVATE_PROSE = {
  skipHtml: true, unwrapDisallowed: true,
  allowedElements: ["a", "p", "strong", "em", "s", "del", "code", "pre", "ul", "ol", "li", "blockquote",
    "h1", "h2", "h3", "h4", "h5", "h6", "hr", "br", "table", "thead", "tbody", "tr", "th", "td"],
};

export function Markdown({ children, className, isStreaming = false, privateAnswer, privateLink, ...props }: MarkdownProps) {
  return (
    <div className={cn(PROSE, className)} {...props}>
      <Suspense fallback={<PlainText>{children}</PlainText>}>
        <PrivateLink.Provider value={privateLink}>
          <Streamdown
            components={privateAnswer ? PRIVATE_COMPONENTS : COMPONENTS}
            {...(privateAnswer ? PRIVATE_PROSE : {})}
            // Streamdown's code header/copy/download chrome is replaced wholesale
            // by CodeBlock's own copy button, so its controls must be off or both
            // would render.
            controls={{ code: false }}
            parseIncompleteMarkdown={isStreaming}
          >
            {children}
          </Streamdown>
        </PrivateLink.Provider>
      </Suspense>
    </div>
  );
}

/**
 * What shows before the markdown chunk resolves, and on SSR. Pre-wrapped so
 * the text is fully readable either way — the transcript must never blank out
 * waiting on a lazy import.
 */
function PlainText({ children }: { children: string }) {
  return <p className="whitespace-pre-wrap break-words leading-relaxed">{children}</p>;
}
