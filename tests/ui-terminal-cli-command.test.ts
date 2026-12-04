import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyTerminalCommand, TerminalCliCommand } from "../apps/web/src/components/TerminalTab.tsx";

const require = createRequire(import.meta.url);
const { createElement } = require("../apps/web/node_modules/react/index.js");
const { renderToStaticMarkup } = require("../apps/web/node_modules/react-dom/server.node.js");

afterEach(() => vi.unstubAllGlobals());

describe("CLI 接入命令", () => {
  it("renders the whole long command with a wrapping class and copy action", () => {
    const command = `node ci-agent.mjs attach --url https://example.test --token synthetic-${"x".repeat(180)}`;
    const html = renderToStaticMarkup(createElement(TerminalCliCommand, { command }));
    expect(html).toContain(command);
    expect(html).toContain("terminal-cli-command__code");
    expect(html).toContain('aria-label="复制 CLI 接入命令"');
    expect(html).toContain("terminal-cli-command__copy");
  });

  it("copies the exact command through the available clipboard without adding a newline", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await copyTerminalCommand("synthetic command with spaces");
    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith("synthetic command with spaces");
  });

  it.each([false, true])("uses and removes the HTTP fallback after clipboard failure (copy=%s)", async (copied) => {
    const field = { value: "", readOnly: false, style: {}, select: vi.fn(), remove: vi.fn() };
    const append = vi.fn();
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("unavailable")) } });
    vi.stubGlobal("document", { activeElement: null, createElement: () => field, body: { append }, execCommand: vi.fn(() => copied) });
    vi.stubGlobal("HTMLElement", class {});
    if (copied) await copyTerminalCommand("synthetic exact command");
    else await expect(copyTerminalCommand("synthetic exact command")).rejects.toThrow("copy unavailable");
    expect(field.value).toBe("synthetic exact command");
    expect(field.select).toHaveBeenCalledOnce();
    expect(field.remove).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledWith(field);
  });
});
