import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import type WebSocket from "ws";

const { Terminal } = createRequire(import.meta.url)("@xterm/headless") as typeof import("@xterm/headless");
const cols = 120;
const rows = 40;
const themeSelection = /Choose the text style that looks best with your terminal/i;
const onboarding = [
  { id: "trust", title: /quick safety check|trust this folder/i, choice: /\byes,? I trust this folder\b/i },
  { id: "bypass", title: /running in bypass permissions mode|bypass permissions warning/i, choice: /\byes,? I accept\b/i },
];

/** Drive only the pinned CLI's observed synthetic-workspace prompts over its actual PTY. */
export async function verifyStockTerminal(
  socket: WebSocket, prompt: string, expected: string, sessionState: () => Promise<string>,
): Promise<"fixed" | "resized"> {
  const terminal = new Terminal({ cols, rows, scrollback: 100, allowProposedApi: true });
  const handled = new Set<string>();
  const screens = new Set<string>();
  const terminalReplies: string[] = [];
  let ready = false;
  let resizeAdvertised = false;
  let resizeRequested = false;
  let resized = false;
  let submitted = false;
  let malformed = false;
  let dataFrames = 0;
  let repliesSent = 0;
  let choiceState = "none";
  let closeCode: number | undefined;
  const closed = (code: number) => { closeCode = code; };
  const receive = (data: WebSocket.RawData) => {
    try {
      const frame = JSON.parse(data.toString()) as { type: string; data?: string; resize?: boolean;
        sequence?: number; cols?: number; rows?: number };
      if (frame.type === "data" && typeof frame.data === "string") {
        dataFrames++;
        terminal.write(frame.data);
      }
      if (frame.type === "ready") {
        ready = true;
        resizeAdvertised = frame.resize === true;
      }
      if (frame.type === "resized" && frame.sequence === 1 && frame.cols === cols && frame.rows === rows) resized = true;
    } catch { malformed = true; }
  };
  const send = (data: string) => socket.send(JSON.stringify({ type: "input", data }));
  // The browser's xterm onData path forwards terminal-generated device reports too.
  const replySubscription = terminal.onData(data => terminalReplies.push(data));
  socket.on("message", receive);
  socket.on("close", closed);
  try {
    const deadline = performance.now() + 60_000;
    while (performance.now() < deadline) {
      assert(!malformed, "The stock terminal received a malformed WebSocket frame");
      if (socket.readyState >= socket.CLOSING) break;
      if (ready && resizeAdvertised && !resizeRequested) {
        socket.send(JSON.stringify({ type: "resize", sequence: 1, cols, rows }));
        resizeRequested = true;
      }
      // The pinned legacy Runner still has a real Docker PTY with fixed 120×40 geometry.
      if (ready && (!resizeAdvertised || resized)) {
        for (const reply of terminalReplies.splice(0)) {
          send(reply);
          repliesSent++;
        }
        const buffer = terminal.buffer.active;
        const screen = Array.from({ length: rows }, (_, line) =>
          buffer.getLine(buffer.viewportY + line)?.translateToString(true) ?? "").join("\n");
        if (submitted && screen.includes(expected)) return resized ? "resized" : "fixed";
        if (/login method|sign in|use this api key/i.test(screen)) screens.add("authorization");
        if (/Claude Code/i.test(screen)) screens.add("claude");
        if (/bypass permissions on|shift\+tab to cycle/i.test(screen)) screens.add("input-footer");
        for (const item of onboarding) if (item.title.test(screen)) screens.add(item.id);
        if (themeSelection.test(screen)) {
          screens.add("theme");
          if (!submitted && !handled.has("theme")) {
            // Select the highlighted cosmetic default in the disposable stock CLI profile.
            send("\r");
            handled.add("theme");
          }
        }
        const step = !submitted && onboarding.find(item => !handled.has(item.id) && item.title.test(screen));
        if (step) {
          const options = [...screen.matchAll(/^[ \t]*([❯›>])?[ \t]*(\d+)\.[ \t]+(.+)$/gm)];
          const selected = options.findIndex(([, marker]) => Boolean(marker));
          const target = options.findIndex(([, , , label]) => step.choice.test(label!));
          choiceState = `${step.id}:options=${options.length},selected=${selected >= 0},target=${target >= 0}`;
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
    throw new Error(`Stock terminal did not complete the scoped request (Session=${await sessionState()}, ` +
      `ready=${ready}, resize advertised=${resizeAdvertised}, resized=${resized}, data frames=${dataFrames}, ` +
      `terminal replies=${repliesSent}, close code=${closeCode ?? "none"}, screens=${[...screens].join(",")}, ` +
      `choices=${choiceState}, onboarding=${[...handled].join(",")}, prompt submitted=${submitted})`);
  } finally {
    socket.off("message", receive);
    socket.off("close", closed);
    replySubscription.dispose();
    terminal.dispose();
  }
}
