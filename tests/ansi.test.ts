import { describe, expect, it } from "vitest";

import { stripAnsi } from "../packages/shared/src/ansi.ts";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

describe("stripAnsi", () => {
  it("removes SGR colour sequences", () => {
    expect(stripAnsi(`${ESC}[0m●  GitHub Copilot ${ESC}[90moauth${ESC}[0m`)).toBe("●  GitHub Copilot oauth");
    expect(stripAnsi(`${ESC}[1;31mred${ESC}[m`)).toBe("red");
  });

  it("removes cursor and erase sequences", () => {
    expect(stripAnsi(`a${ESC}[2K${ESC}[1Ab${ESC}[?25l`)).toBe("ab");
  });

  it("removes OSC title sequences terminated by BEL or ST", () => {
    expect(stripAnsi(`${ESC}]0;title${BEL}done`)).toBe("done");
    expect(stripAnsi(`${ESC}]8;;https://x${ESC}\\link`)).toBe("link");
  });

  it("leaves plain text and its newlines untouched", () => {
    expect(stripAnsi("┌  Credentials\n│\n└  2 credentials")).toBe("┌  Credentials\n│\n└  2 credentials");
    expect(stripAnsi("")).toBe("");
  });
});
