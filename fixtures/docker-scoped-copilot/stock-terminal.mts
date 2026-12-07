import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import type WebSocket from "ws";

const { Terminal } = createRequire(import.meta.url)("@xterm/headless") as typeof import("@xterm/headless");
const cols = 120;
const rows = 40;
const onboarding = [
  { id: "theme", title: /choose .*text style|choose .*theme/i, choice: /\bdark mode\b/i },
  { id: "trust", title: /quick safety check|trust this folder/i, choice: /\byes,? I trust this folder\b/i },
  { id: "bypass", title: /running in bypass permissions mode|bypass permissions warning/i, choice: /\byes,? I accept\b/i },
];

/** Drive only the pinned CLI's observed synthetic-workspace prompts over its actual PTY. */
export async function verifyStockTerminal(socket: WebSocket, prompt: string, expected: string): Promise<void> {
  const terminal = new Terminal({ cols, rows, scrollback: 100, allowProposedApi: true });
  const handled = new Set<string>();
  let ready = false;
  let resizeRequested = false;
  let resized = false;
  let submitted = false;
  let malformed = false;
  const receive = (data: WebSocket.RawData) => {
    try {
      const frame = JSON.parse(data.toString()) as { type: string; data?: string; resize?: boolean;
        sequence?: number; cols?: number; rows?: number };
      if (frame.type === "data" && typeof frame.data === "string") terminal.write(frame.data);
      if (frame.type === "ready") ready = frame.resize === true;
      if (frame.type === "resized" && frame.sequence === 1 && frame.cols === cols && frame.rows === rows) resized = true;
    } catch { malformed = true; }
  };
  const send = (data: string) => socket.send(JSON.stringify({ type: "input", data }));
  socket.on("message", receive);
  try {
    const deadline = performance.now() + 60_000;
    while (performance.now() < deadline) {
      assert(!malformed, "The stock terminal received a malformed WebSocket frame");
      assert(socket.readyState < socket.CLOSING, "Stock Claude terminal closed before producing its scoped answer");
      if (ready && !resizeRequested) {
        socket.send(JSON.stringify({ type: "resize", sequence: 1, cols, rows }));
        resizeRequested = true;
      }
      if (resized) {
        const buffer = terminal.buffer.active;
        const screen = Array.from({ length: rows }, (_, line) =>
          buffer.getLine(buffer.viewportY + line)?.translateToString(true) ?? "").join("\n");
        if (submitted && screen.includes(expected)) return;
        const step = !submitted && onboarding.find(item => !handled.has(item.id) && item.title.test(screen));
        if (step) {
          const options = [...screen.matchAll(/^[ \t]*([❯›>])?[ \t]*(\d+)\.[ \t]+(.+)$/gm)];
          const selected = options.findIndex(([, marker]) => Boolean(marker));
          const target = options.findIndex(([, , , label]) => step.choice.test(label!));
          if (selected >= 0 && target >= 0) {
            send((target < selected ? "\u001b[A" : "\u001b[B").repeat(Math.abs(target - selected)) + "\r");
            handled.add(step.id);
          }
        } else if (!submitted && /bypass permissions on|shift\+tab to cycle/i.test(screen) && /^\s*[❯›>] /m.test(screen)) {
          send(`${prompt}\r`);
          submitted = true;
        }
      }
      await delay(40);
    }
    throw new Error(`Stock terminal did not complete the scoped request (PTY ready=${ready}, resized=${resized}, ` +
      `onboarding=${[...handled].join(",")}, prompt submitted=${submitted})`);
  } finally {
    socket.off("message", receive);
    terminal.dispose();
  }
}
