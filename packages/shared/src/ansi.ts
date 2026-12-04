/**
 * Terminal escape sequences leak into the transcript whenever a runner shells
 * out to a CLI that draws itself (`opencode auth list` boxes its output in
 * colour, `claude doctor` colours its banner). They are invisible in a
 * terminal and literal garbage in HTML or a gist, so they are stripped at the
 * parser boundary, once, for every consumer.
 */
const ESC = String.fromCharCode(27);

const ANSI = new RegExp(
  [
    // OSC: ESC ] ... BEL | ESC \
    `${ESC}\\][^\\u0007${ESC}]*(?:\\u0007|${ESC}\\\\)`,
    // CSI: ESC [ ... final byte — SGR colours, cursor moves, erases
    `${ESC}\\[[0-?]*[ -/]*[@-~]`,
    // Charset selection (ESC ( B) and the other two-byte escapes
    `${ESC}[()#][0-9A-Za-z]`,
    `${ESC}[@-Z\\\\-_]`,
  ].join("|"),
  "g",
);

export function stripAnsi(text: string): string {
  return text.includes(ESC) ? text.replaceAll(ANSI, "") : text;
}
