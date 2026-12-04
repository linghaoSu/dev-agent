type Modes = { mouse?: number | false; sgr?: boolean; scroll?: boolean; alternate?: number | false };
type Kind = "ground" | "escape" | "csi" | "osc" | "string";
type Part = { data: string; control: boolean };
const ESC = "\u001b";
const MAX_CONTROL_CHARS = 4096;
const MOUSE = [9, 1000, 1002, 1003];

function applyModes(state: Modes, raw: string): void {
  if (raw === `${ESC}c`) {
    Object.assign(state, { mouse: false, sgr: false, scroll: false, alternate: false });
    return;
  }
  const match = /^(?:\u001b\[|\u009b)\?([\d;]*)[hl]$/.exec(raw.replace(/[\u0000-\u001a\u001c-\u001f\u007f]/g, ""));
  if (!match) return;
  const enabled = raw.endsWith("h");
  for (const parameter of match[1]!.split(";")) {
    const mode = Number(parameter);
    if (MOUSE.includes(mode)) state.mouse = enabled ? mode : false;
    else if (mode === 1006) state.sgr = enabled;
    else if (mode === 1007) state.scroll = enabled;
    else if ([47, 1047, 1049].includes(mode)) state.alternate = enabled ? mode : false;
  }
}

function bootstrap(state: Modes): string {
  let output = "";
  // Enter the buffer before painting. In particular, never append 1049h after
  // the tail: real terminals can clear the alternate buffer on that command.
  if (state.alternate !== undefined) output += `${ESC}[?${state.alternate || 47}${state.alternate ? "h" : "l"}`;
  if (state.mouse !== undefined) {
    output += `${ESC}[?9;1000;1002;1003l`;
    if (state.mouse !== false) output += `${ESC}[?${state.mouse}h`;
  }
  if (state.sgr !== undefined) output += `${ESC}[?1006${state.sgr ? "h" : "l"}`;
  if (state.scroll !== undefined) output += `${ESC}[?1007${state.scroll ? "h" : "l"}`;
  return output;
}

/** Synchronous replay of an already-redacted, ordered terminal stream.
 * Tracks only DEC mouse/SGR/alternate-scroll and alternate-buffer modes, not a
 * complete screen or keyboard protocol. An empty/unknown prefix enables nothing.
 * ponytail: Add other protocols only when a supported agent needs their replay.
 * maxChars bounds the retained raw tail; fixed control parsing adds at most 4096
 * pending chars. read() rejects a partial control which cannot fit that budget.
 * Existing xterm has only asynchronous public write(), and cannot export its
 * pending parser state. This small lexer supplies synchronous token boundaries;
 * it does not use DOM, a global self shim, xterm internals or generated queries.
 */
export class SessionTerminalReplay {
  private parts: Part[] = [];
  private head = 0;
  private length = 0;
  private readonly base: Modes = {};
  private readonly current: Modes = {};
  private kind: Kind = "ground";
  private pending = "";
  private stringEscape = false;
  private overflow = false;
  private unknown = false;

  constructor(private readonly maxChars = 200_000) {
    if (!Number.isSafeInteger(maxChars) || maxChars <= 0) throw new Error("Terminal replay budget must be positive");
  }

  append(chunk: string): void {
    let text = "";
    const flush = () => { if (text) { this.push(text, false); text = ""; } };
    for (const character of chunk) {
      if (this.kind === "ground") {
        const kind = this.introducer(character);
        if (!kind) { text += character; continue; }
        flush();
        this.kind = kind;
        this.pending = character;
        continue;
      }
      if (character === "\u0018" || character === "\u001a") {
        this.extend(character);
        this.finish(character);
        continue;
      }
      const replacement = this.introducer(character);
      // C1 introducers restart a control from every parser state, including
      // inside an opaque string; its preceding payload is never mode syntax.
      if (replacement && character !== ESC) {
        this.finish("");
        this.kind = replacement;
        this.pending = character;
        continue;
      }
      if (this.kind === "osc" || this.kind === "string") {
        if (this.stringEscape) {
          this.stringEscape = false;
          if (character === "\\") { this.extend(character); this.finish(character); continue; }
          // ESC followed by something other than ST aborts the old string and
          // starts a new escape, matching VT parser cancellation semantics.
          if (!this.overflow) this.pending = this.pending.slice(0, -1);
          this.finish("");
          this.kind = "escape";
          this.pending = ESC;
        } else {
          this.extend(character);
          if (character === ESC) this.stringEscape = true;
          else if (character === "\u009c" || (this.kind === "osc" && character === "\u0007")) this.finish(character);
          continue;
        }
      }
      if (replacement) {
        this.finish("");
        this.kind = replacement;
        this.pending = character;
        continue;
      }
      this.extend(character);
      if (this.kind === "escape") {
        if (this.pending.length === 2 && ["[", "]", "P", "X", "^", "_"].includes(character)) {
          this.kind = character === "[" ? "csi" : character === "]" ? "osc" : "string";
        } else if (character >= "0" && character <= "~") this.finish(character);
      } else if ((character >= "@" && character <= "~") || character === "\u009c") this.finish(character);
    }
    flush();
    this.trim();
  }

  /** Bootstrap at the retained tail's start, then unchanged raw output. */
  read(): string {
    if (this.unknown || this.overflow || this.pending.length > this.maxChars) throw new Error("Terminal replay control state is unavailable");
    return bootstrap(this.base) + this.parts.slice(this.head).map(part => part.data).join("") + this.pending;
  }

  /** Current confirmed modes only: never historical text or OSC/DCS payload.
   * A numeric, incomplete DEC mode header may end the result so the next live
   * fragment can finish it. Other incomplete controls are outside this contract.
   * Use only after reading the exact execution prefix; never guess a missing one.
   */
  modes(): string {
    if (this.unknown || (this.overflow && this.kind === "csi")) throw new Error("Terminal replay mode state is unavailable");
    const header = this.pending.replace(/[\u0000-\u001a\u001c-\u001f\u007f]/g, "");
    const continuation = header === ESC || (this.kind === "csi" && /^(?:\u001b\[|\u009b)(?:\?[\d;]*)?$/.test(header))
      ? header : "";
    return bootstrap(this.current) + continuation;
  }

  private introducer(character: string): Exclude<Kind, "ground"> | undefined {
    if (character === ESC) return "escape";
    if (character === "\u009b") return "csi";
    if (character === "\u009d") return "osc";
    if (["\u0090", "\u0098", "\u009e", "\u009f"].includes(character)) return "string";
    return undefined;
  }

  private extend(character: string): void {
    if (!this.overflow) {
      if (this.pending.length + character.length > MAX_CONTROL_CHARS) this.overflow = true;
      else this.pending += character;
    }
  }

  private finish(final: string): void {
    const raw = this.pending, kind = this.kind, overflow = this.overflow;
    this.pending = "";
    this.kind = "ground";
    this.overflow = false;
    this.stringEscape = false;
    if (overflow) {
      // A huge opaque string changes none of these modes. An unparsed SM/RM
      // could; reject replay instead of forcing the previous mouse policy.
      if (kind === "csi" && ["h", "l"].includes(final)) this.unknown = true;
    } else {
      if (raw === `${ESC}c`) this.unknown = false;
      applyModes(this.current, raw);
      this.push(raw, true);
    }
  }

  private push(data: string, control: boolean): void {
    if (!data) return;
    this.parts.push({ data, control });
    this.length += data.length;
    this.trim();
  }

  private trim(): void {
    const budget = Math.max(0, this.maxChars - this.pending.length);
    while (this.length > budget && this.head < this.parts.length) {
      const part = this.parts[this.head]!;
      if (!part.control && part.data.length > this.length - budget) {
        let cut = this.length - budget;
        // Never retain only the low half of a UTF-16 surrogate pair.
        if (/^[\uDC00-\uDFFF]$/.test(part.data[cut]!) && /^[\uD800-\uDBFF]$/.test(part.data[cut - 1]!)) cut++;
        part.data = part.data.slice(cut);
        this.length -= cut;
      } else {
        if (part.control) applyModes(this.base, part.data);
        this.length -= part.data.length;
        part.data = ""; // Release discarded chunks before the periodic array compaction.
        this.head++;
      }
    }
    if (this.head > 1024 && this.head * 2 > this.parts.length) { this.parts = this.parts.slice(this.head); this.head = 0; }
  }
}
