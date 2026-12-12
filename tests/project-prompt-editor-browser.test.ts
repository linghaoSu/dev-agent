import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { ProjectPromptSettingSection } from "./src/components/ProjectPromptSettingSection.tsx";

const root = createRoot(document.querySelector("#fixture"));
const network = window.fetch.bind(window);
const initial = "请检查权限校验与错误处理。\n优先复用项目已有组件。";
const updated = "请检查权限校验与错误处理。\n追加测试说明和边界条件。";
let prompt = initial;
let writes = 0;
window.fetch = async (input, options) => {
  const path = new URL(input, location.origin).pathname;
  if (!path.startsWith("/api/projects/")) return network(input, options);
  if (options?.method === "PUT") {
    prompt = JSON.parse(options.body).prompt;
    writes++;
  }
  return Response.json({ prompt, canEdit: path === "/api/projects/7/prompt" });
};
const query = selector => document.querySelector(selector);
const button = name => [...document.querySelectorAll("button")].find(item => item.textContent.trim() === name);
const input = () => query("textarea");
const preview = () => query(".project-prompt-value");
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description + ": " + document.body.textContent.slice(0, 160));
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}
function change(value) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
}
async function capture(name, narrow = false) {
  const response = await network("/capture/" + name + ".png", {
    method: "POST", body: JSON.stringify({ ...(narrow ? { width: 390, height: 844 } : { width: 1440, height: 900 }),
      scrollTo: ".project-prompt-setting" }),
  });
  if (!response.ok) throw new Error(await response.text());
}
try {
  root.render(<ProjectPromptSettingSection key="7" projectId="7" />);
  await waitFor(() => preview()?.textContent === initial && button("编辑") && !input(), "The saved Prompt did not open as a summary");
  await capture("desktop-summary");
  await capture("narrow-summary", true);
  button("编辑").click();
  await waitFor(() => input()?.value === initial && document.activeElement === input(), "Edit did not open or focus");
  const clear = button("清空内容").getBoundingClientRect();
  const cancel = button("取消").getBoundingClientRect();
  const save = button("保存").getBoundingClientRect();
  if (!(clear.left < cancel.left && cancel.right <= save.left) || input().rows !== 5) {
    throw new Error("The project Prompt editor action layout regressed");
  }
  await capture("desktop-edit");
  await capture("narrow-edit", true);
  change("未保存的编辑");
  button("取消").click();
  await waitFor(() => !input() && preview()?.textContent === initial && button("编辑") === document.activeElement,
    "Cancel did not restore the saved summary");
  if (writes !== 0) throw new Error("Cancel wrote to the server");
  await capture("desktop-cancel");
  await capture("narrow-cancel", true);
  button("编辑").click();
  await waitFor(input, "The editor did not reopen");
  change(updated);
  await waitFor(() => !button("保存").disabled, "Changing the Prompt did not enable save");
  button("保存").click();
  await waitFor(() => !input() && preview()?.textContent === updated && button("编辑") === document.activeElement &&
    query('[role="status"]')?.textContent.includes("已保存"), "Save did not return to the new summary");
  await capture("desktop-save");
  await capture("narrow-save", true);
  button("编辑").click();
  await waitFor(input, "The editor did not open to clear");
  button("清空内容").click();
  await waitFor(() => input().value === "" && !button("保存").disabled, "Clear did not empty the draft");
  button("保存").click();
  await waitFor(() => !input() && !preview() && document.body.textContent.includes("未配置"), "Clearing did not persist");

  prompt = initial;
  root.render(<ProjectPromptSettingSection key="8" projectId="8" />);
  await waitFor(() => preview()?.textContent === initial && !button("编辑") && !input(), "Read-only access rendered an editor");
  await capture("narrow-read-only", true);
  await network("/receipt", { method: "POST", body: JSON.stringify({ cancelled: true, saved: true, cleared: true, readOnly: true, writes }) });
} catch (error) {
  await network("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("opens the project Prompt only for editing and keeps save and clear behavior", async () => {
  const [css, bundle] = await Promise.all([
    readFile("apps/web/src/styles.css"),
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
  ]);
  const profile = await mkdtemp(path.join(os.tmpdir(), "project-prompt-chromium-"));
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>(resolve => { report = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url === "/fixture.css") return response.writeHead(200, { "content-type": "text/css" }).end(css);
    if (request.url === "/fixture.js") {
      return response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    }
    const name = request.url?.match(/^\/capture\/([a-z-]+\.png)$/)?.[1];
    if (request.method === "POST" && (name || request.url === "/receipt")) {
      let body = "";
      for await (const chunk of request) body += chunk;
      if (!name) {
        report(JSON.parse(body));
        return response.writeHead(204).end();
      }
      try {
        await captureConsoleVisual(profile, origin, "project-prompt", name, undefined, JSON.parse(body));
        return response.writeHead(204).end();
      } catch (error) {
        return response.writeHead(500).end(String(error));
      }
    }
    return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/fixture.css"><style>#fixture { padding: 24px; } @media (max-width:600px) { #fixture { padding: 14px; } }</style>
      <main class="settings-view" aria-label="fe-agent 项目设置" id="fixture"></main><script type="module" src="/fixture.js"></script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No project prompt browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--window-size=1440,900",
    ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, `${origin}/project-settings`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt, closed.then(([code]) => { throw new Error(`Chromium exited before project Prompt receipt (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No project Prompt browser receipt")), 33_000); }),
    ])).toEqual({ cancelled: true, saved: true, cleared: true, readOnly: true, writes: 2 });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 40_000);
