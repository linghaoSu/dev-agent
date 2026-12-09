import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import type { IBuffer } from "@xterm/headless";
import type WebSocket from "ws";

const { Terminal } = createRequire(import.meta.url)("@xterm/headless") as typeof import("@xterm/headless");
const cols = 120;
const rows = 40;
// Claude Code 2.1.336 keeps the trust prompt guarded for 150 ms after it opens.
const trustInputGuardMs = 150;
const themeSelection = /Choose the text style that looks best with your terminal/i;
const themeChoices = /Auto \(match terminal\)[\s\S]+Dark mode[\s\S]+Light mode/;
const securityNotice = /Security notes:[\s\S]+Due to prompt injection risks[\s\S]+Press Enter to continue/i;
const focusPrefix = /^[❯›>]\s*/;
const inputFooter = /shift\+tab to cycle|for shortcuts/i;
// The 2.1.336 renderer joins its normal/ASCII pointer to a non-breaking space.
const composerPrefix = /^ *[❯>]\u00a0/;
const layoutGlyphs = new Set([0x20, 0x3e, 0xa0, 0x203a, 0x2500, 0x2502, 0x256d, 0x256e, 0x256f, 0x2570, 0x276f]);
const onboarding = [
  { id: "trust", title: /quick safety check|trust this folder/i,
    confirm: /^Yes, I trust this folder(?: and its repository)?$/i, cancel: /^No, (?:exit|continue without these permissions)$/i },
];

function describeInputLayout(buffer: IBuffer, footerRow: number): string {
  const cursorRow = buffer.baseY + buffer.cursorY - buffer.viewportY;
  const nearbyRows = new Set([cursorRow - 1, cursorRow, cursorRow + 1, footerRow - 3, footerRow - 2, footerRow - 1, footerRow]);
  const shapes = [...nearbyRows].filter(row => row >= 0 && row < rows).map(row => {
    const line = buffer.getLine(buffer.viewportY + row);
    const glyphs = Array.from({ length: 6 }, (_, col) => {
      const code = line?.getCell(col)?.getCode() ?? 0;
      return layoutGlyphs.has(code) ? code.toString(16) : code ? "text" : "empty";
    });
    return `${row}[${glyphs.join(",")}]`;
  });
  return `cursor=${cursorRow}/${buffer.cursorX}, footer=${footerRow}, rows=${shapes.join("/")}`;
}

/** Drive only the pinned CLI's observed synthetic-workspace prompts over its actual PTY. */
export async function verifyStockTerminal(
  socket: WebSocket, prompt: string, expected: string, sessionState: () => Promise<string>,
): Promise<"fixed" | "resized"> {
  const terminal = new Terminal({ cols, rows, scrollback: 100, allowProposedApi: true });
  const handled = new Set<string>();
  const moved = new Set<string>();
  const screens = new Set<string>();
  const terminalReplies: string[] = [];
  let ready = false;
  let resizeAdvertised = false;
  let resizeRequested = false;
  let resized = false;
  let typed = false;
  let submitted = false;
  let malformed = false;
  let dataFrames = 0;
  let appliedFrames = 0;
  let settledThemeFrame: number | undefined;
  let trustChoicesSeenAt: number | undefined;
  let repliesSent = 0;
  let choiceState = "none";
  let inputLayout = "unobserved";
  let closeCode: number | undefined;
  const closed = (code: number) => { closeCode = code; };
  const receive = (data: WebSocket.RawData) => {
    try {
      const frame = JSON.parse(data.toString()) as { type: string; data?: string; resize?: boolean;
        sequence?: number; cols?: number; rows?: number };
      if (frame.type === "data" && typeof frame.data === "string") {
        dataFrames++;
        terminal.write(frame.data, () => { appliedFrames++; });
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
        const replies = terminalReplies.splice(0);
        for (const reply of replies) {
          send(reply);
          repliesSent++;
        }
        const buffer = terminal.buffer.active;
        const lines = Array.from({ length: rows }, (_, line) =>
          buffer.getLine(buffer.viewportY + line)?.translateToString(true) ?? "");
        const screen = lines.join("\n");
        const footerRow = lines.findIndex(line => inputFooter.test(line));
        const cursorRow = buffer.baseY + buffer.cursorY - buffer.viewportY;
        assert(!/running in bypass permissions mode|bypass permissions warning/i.test(screen),
          "The stock terminal requested unexpected bypass consent");
        if (submitted && screen.includes(expected)) {
          assert(handled.has("security"), "The stock terminal did not acknowledge the initial Claude security notice");
          return resized ? "resized" : "fixed";
        }
        if (/login method|sign in|use this api key/i.test(screen)) screens.add("authorization");
        if (/Claude Code/i.test(screen)) screens.add("claude");
        if (footerRow >= 0) screens.add("input-footer");
        for (const item of onboarding) if (item.title.test(screen)) screens.add(item.id);
        if (!submitted && !handled.has("theme") && themeSelection.test(screen)) {
          screens.add("theme");
          const drawn = themeChoices.test(screen) && screen.includes("Hello, Claude!");
          const settled = drawn && dataFrames === appliedFrames && replies.length === 0;
          choiceState = `theme:drawn=${drawn},settled=${settled}`;
          // A complete, unchanged render gives the CLI a separate input turn after the device replies.
          if (settled && settledThemeFrame === appliedFrames) {
            send("\r");
            handled.add("theme");
          }
          settledThemeFrame = settled ? appliedFrames : undefined;
        } else if (!submitted && !handled.has("security") && securityNotice.test(screen) && dataFrames === appliedFrames) {
          screens.add("security");
          send("\r");
          handled.add("security");
        } else {
          const step = !submitted && onboarding.find(item => !handled.has(item.id) && item.title.test(screen));
          if (step) {
            const options = screen.split("\n").map(line => {
              const row = line.trim();
              return { focused: focusPrefix.test(row), label: row.replace(focusPrefix, "").replace(/^\d+\.\s+/, "") };
            }).filter(({ label }) => step.confirm.test(label) || step.cancel.test(label));
            const selected = options.findIndex(option => option.focused);
            const target = options.findIndex(option => step.confirm.test(option.label));
            const drawn = dataFrames === appliedFrames && options.length === 2 && selected >= 0 && target >= 0;
            const now = performance.now();
            if (step.id === "trust" && drawn) trustChoicesSeenAt ??= now;
            const armed = step.id !== "trust" || (trustChoicesSeenAt !== undefined && now - trustChoicesSeenAt >= trustInputGuardMs);
            choiceState = `${step.id}:options=${options.length},selected=${selected >= 0},target=${target >= 0},armed=${armed},moved=${moved.has(step.id)}`;
            if (drawn && armed) {
              if (selected === target) {
                send("\r");
                handled.add(step.id);
              } else if (!moved.has(step.id)) {
                send(target < selected ? "\u001b[A" : "\u001b[B");
                moved.add(step.id);
              }
            }
          } else if (!submitted && handled.has("trust") && screens.has("claude") &&
                     !/quick safety check|trust this folder/i.test(screen) && dataFrames === appliedFrames) {
            inputLayout = describeInputLayout(buffer, footerRow);
            // Default permissions may render no footer until the user types.
            const composer = lines.slice(0, footerRow >= 0 ? footerRow : cursorRow + 1)
              .reverse().find(line => composerPrefix.test(line));
            if (!typed && composer !== undefined) {
              send(prompt);
              typed = true;
            } else if (typed && composer?.replace(composerPrefix, "").trimEnd() === prompt) {
              send("\r");
              submitted = true;
            }
          }
        }
      }
      await delay(40);
    }
    throw new Error(`Stock terminal did not complete the scoped request (Session=${await sessionState()}, ` +
      `ready=${ready}, resize advertised=${resizeAdvertised}, resized=${resized}, data frames=${dataFrames}, ` +
      `terminal replies=${repliesSent}, close code=${closeCode ?? "none"}, screens=${[...screens].join(",")}, ` +
      `choices=${choiceState}, onboarding=${[...handled].join(",")}, prompt typed=${typed}, submitted=${submitted}, ` +
      `input layout=${inputLayout})`);
  } finally {
    socket.off("message", receive);
    socket.off("close", closed);
    replySubscription.dispose();
    terminal.dispose();
  }
}
