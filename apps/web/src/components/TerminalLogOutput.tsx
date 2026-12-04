import { useEffect, useMemo, useRef, useState } from "react";

/** A saved screen only: no socket, Session API, input callback or CLI launch. */
export function TerminalLogOutput({ chunks }: { chunks: readonly string[] }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const [screen, setScreen] = useState<string>();
  // Every log refresh rebuilds the chunk arrays. Key the replay on content so
  // only a screen whose output actually changed is parsed again.
  const output = useMemo(() => chunks.join(""), [chunks]);
  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;
    void import("@xterm/xterm").then(({ Terminal }) => {
      if (cancelled || !mountRef.current) return;
      const terminal = new Terminal({
        cols: 120,
        rows: 40,
        scrollback: 1000,
        disableStdin: true,
        cursorBlink: false,
        screenReaderMode: true,
        fontFamily: "SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: 12,
        lineHeight: 1.25,
        theme: { background: "#0f1720", foreground: "#d8dee8" },
      });
      terminal.open(mountRef.current);
      // One ordered write preserves split CSI/OSC and avoids 5,000 async
      // callbacks. xterm bounds the screen/scrollback; original rows stay saved.
      dispose = () => terminal.dispose();
      terminal.write(output, () => {
        if (cancelled) return;
        const buffer = terminal.buffer.active;
        let text = "";
        for (let index = 0; index < buffer.length; index += 1) {
          const line = buffer.getLine(index);
          if (!line) continue;
          if (index > 0 && !line.isWrapped) text += "\n";
          text += line.translateToString(true);
        }
        setScreen(text.trimEnd());
        terminal.dispose();
        dispose = undefined;
      });
    }).catch(() => {
      if (!cancelled) setScreen("终端画面加载失败，请刷新重试。");
    });
    return () => { cancelled = true; dispose?.(); };
  }, [output]);

  return (
    <div className="terminal-log-output">
      <p>终端画面 · 最后保存状态 · 120 × 40 · 只读</p>
      <div aria-hidden="true" className="terminal-log-parser" ref={mountRef} />
      <pre aria-label="保存的终端画面" className="terminal-log-frame"><code>{screen ?? "正在还原终端画面…"}</code></pre>
    </div>
  );
}
