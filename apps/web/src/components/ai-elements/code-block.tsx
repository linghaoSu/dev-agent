import { cn } from "../../lib/utils.ts";
import { copyText } from "../../lib/clipboard.ts";
import { CheckIcon, CopyIcon, XIcon } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ComponentProps, type ReactNode } from "react";
import type { HighlighterCore } from "shiki/core";

import { patchGrammar } from "./grammar-patches.ts";

/**
 * AI Elements' CodeBlock, with Shiki narrowed to what a CI transcript is
 * actually made of.
 *
 * The upstream component imports `shiki`'s bundled `createHighlighter`, which
 * pulls in every grammar and theme it knows: adopting that verbatim took this
 * app's build from 5 chunks / 1.1 MB to 673 chunks / 25 MB. `createHighlighterCore`
 * costs one small chunk per grammar, loaded only when a block in that language
 * is rendered, and the JavaScript RegExp engine avoids shipping the Oniguruma
 * WASM blob entirely.
 *
 * One theme, not two: a code block is dark in BOTH app themes (`--code-bg` is
 * `#0f1720` light / `#05090e` dark), so a light Shiki theme would never be
 * shown. `bg: "transparent"` lets the block keep the app's own `--code-bg`
 * rather than github-dark's, so it still matches the surrounding surface.
 */
export type CodeBlockProps = ComponentProps<"div"> & {
  code: string;
  language?: string;
  children?: ReactNode;
};

/**
 * Fence languages an agent actually writes, mapped to the Shiki grammar id.
 * Anything not listed here renders as plain text rather than pulling an
 * unknown grammar in at runtime.
 */
const HIGHLIGHTED = new Map([
  ["json", "json"],
  ["jsonc", "json"],
  ["bash", "shellscript"],
  ["sh", "shellscript"],
  ["zsh", "shellscript"],
  ["shell", "shellscript"],
  ["console", "shellscript"],
  ["shellscript", "shellscript"],
  ["ts", "typescript"],
  ["typescript", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  ["tsx", "tsx"],
  ["js", "javascript"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["javascript", "javascript"],
  ["jsx", "jsx"],
  ["vue", "vue"],
  ["yml", "yaml"],
  ["yaml", "yaml"],
  ["md", "markdown"],
  ["markdown", "markdown"],
  ["diff", "diff"],
  ["patch", "diff"],
  ["html", "html"],
  ["css", "css"],
  ["toml", "toml"],
  ["py", "python"],
  ["python", "python"],
  ["go", "go"],
  ["golang", "go"],
  ["sql", "sql"],
  ["docker", "dockerfile"],
  ["dockerfile", "dockerfile"],
]);

/**
 * One dynamic import per grammar, so a language only reaches the browser when
 * a block written in it is actually rendered. The keys are Shiki grammar ids,
 * i.e. the values of HIGHLIGHTED — a static literal map rather than a computed
 * `import(...)` path because the bundler can only split what it can see.
 */
const GRAMMARS: Record<string, () => Promise<{ default: unknown }>> = {
  css: () => import("shiki/langs/css.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  dockerfile: () => import("shiki/langs/dockerfile.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
};

/** The grammar module for a Shiki grammar id, unpatched (tests compare it with `patchGrammar`'s output). */
export function grammarModule(lang: string): Promise<{ default: unknown }> {
  return GRAMMARS[lang]();
}

/**
 * Fence language (`ts`, `Dockerfile`, ...) to Shiki grammar id, or undefined
 * when nothing is loadable for it — the caller then keeps plain text.
 */
export function resolveHighlightLanguage(language: string | undefined): string | undefined {
  if (!language) {
    return undefined;
  }
  const lang = HIGHLIGHTED.get(language.toLowerCase());
  return lang && lang in GRAMMARS ? lang : undefined;
}

let highlighterPromise: Promise<HighlighterCore> | undefined;
const loadedLangs = new Map<string, Promise<HighlighterCore>>();

/**
 * Loaded once, lazily, and only when a block that can be highlighted is
 * actually rendered — a transcript of nothing but command output never pays
 * for Shiki at all.
 */
function loadHighlighter(): Promise<HighlighterCore> {
  highlighterPromise ??= Promise.all([
    import("shiki/core"),
    import("shiki/engine/javascript"),
    import("shiki/themes/github-dark-default.mjs"),
  ]).then(([core, engine, theme]) =>
    core.createHighlighterCore({
      engine: engine.createJavaScriptRegexEngine(),
      // Grammars are attached by `loadGrammar` below, never listed here: an
      // eager list is what `shiki`'s bundled `createHighlighter` does, and
      // adopting that took this app from 5 chunks / 1.1 MB to 673 / 25 MB.
      langs: [],
      themes: [theme.default],
    }),
  );
  return highlighterPromise;
}

/**
 * Resolves once the grammar for `lang` is registered on the shared core.
 * Exported for the review view's diff highlighting (`views/review/syntax.ts`),
 * which shares this core and these grammar chunks with its own theme.
 */
export function loadGrammar(lang: string): Promise<HighlighterCore> {
  let pending = loadedLangs.get(lang);
  if (!pending) {
    pending = Promise.all([loadHighlighter(), GRAMMARS[lang]()]).then(async ([highlighter, grammar]) => {
      await highlighter.loadLanguage(patchGrammar(lang, grammar.default) as never);
      return highlighter;
    });
    // A failed chunk (a deploy rotating hashed filenames under an open tab)
    // must not be cached: drop the entry so the next block of that language
    // retries instead of staying plain text for the rest of the session.
    const settling = pending;
    settling.catch(() => {
      if (loadedLangs.get(lang) === settling) {
        loadedLangs.delete(lang);
      }
    });
    loadedLangs.set(lang, pending);
  }
  return pending;
}

const CodeBlockContext = createContext("");

export function CodeBlock({ children, className, code, language, ...props }: CodeBlockProps) {
  const lang = resolveHighlightLanguage(language);
  // Tool/command output is passed as "text": it has no language to announce,
  // and a "text" badge on every output block would be pure noise.
  const tag = language && language !== "text" ? language : undefined;
  const [html, setHtml] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!lang) {
      setHtml(undefined);
      return;
    }
    let active = true;
    void loadGrammar(lang)
      .then((highlighter) => {
        if (!active) {
          return;
        }
        setHtml(highlighter.codeToHtml(code, {
          lang,
          theme: "github-dark-default",
          // The wrapper below already provides the surface colour and padding.
          colorReplacements: { "#0d1117": "transparent" },
        }));
      })
      // Highlighting is decoration. A grammar that fails to load leaves the
      // plain-text rendering below in place rather than blanking the block.
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [code, lang]);

  return (
    <CodeBlockContext.Provider value={code}>
      <div
        className={cn(
          "group relative min-w-0 overflow-hidden rounded-md bg-code-bg",
          // Shiki emits its own <pre>; these match it to the plain-text one so
          // the block does not shift when highlighting resolves.
          "[&_pre]:overflow-x-auto [&_pre]:bg-transparent [&_pre]:px-2.5 [&_pre]:py-2",
          "[&_pre]:font-mono [&_pre]:text-[12px] [&_pre]:leading-relaxed",
          // The language tag is always on screen (the copy button only appears
          // on hover), so the first line has to stop before it instead of
          // running underneath.
          tag ? "[&_pre]:pr-14" : undefined,
          className,
        )}
        data-language={language}
        {...props}
      >
        {html
          // Shiki output is generated from `code` by a tokenizer that emits
          // only spans and escaped text, so there is no untrusted markup path
          // here — the log text itself is never interpreted as HTML.
          ? <div dangerouslySetInnerHTML={{ __html: html }} />
          : <pre className="text-code-fg">{code}</pre>}
        {tag || children ? (
          <div className="absolute top-1 right-1 flex items-center gap-1.5">
            {/* The label stays visible: which language a fence is in is part of
                reading it, unlike the copy button, which is an action. */}
            {tag ? <span className="font-mono text-[10.5px] text-fg-faint">{tag}</span> : null}
            {children ? (
              // Hover reveals it for a pointer; `focus-within` is the keyboard's
              // equivalent, without which the button takes focus while invisible
              // and the tab order appears to stop on nothing.
              <div className="opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                {children}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </CodeBlockContext.Provider>
  );
}

export function CodeBlockCopyButton({ className, ...props }: ComponentProps<"button">) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const code = useContext(CodeBlockContext);
  return (
    <button
      className={cn(
        "flex size-6 items-center justify-center rounded border border-border bg-surface text-fg-muted hover:text-fg",
        className,
      )}
      onClick={() => {
        void copyText(code).then((ok) => {
          setCopied(ok ? "copied" : "failed");
          window.setTimeout(() => setCopied("idle"), 1200);
        });
      }}
      title={copied === "failed" ? "复制失败" : undefined}
      type="button"
      {...props}
    >
      {copied === "copied" ? <CheckIcon size={12} /> : copied === "failed" ? <XIcon size={12} /> : <CopyIcon size={12} />}
      <span className="sr-only">{copied === "copied" ? "已复制" : copied === "failed" ? "复制失败" : "复制"}</span>
    </button>
  );
}
