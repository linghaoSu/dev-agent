import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { captureConsoleVisual, consoleVisualChromeArgs } from "./helpers/console-visual-capture.ts";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;
const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { ProjectSettingsFields } from "./src/components/GroupEditor.tsx";
import { ProjectToolEnvironments } from "./src/components/ProjectToolEnvironments.tsx";
import { ScopeSections } from "./src/components/ScopeSections.tsx";
import { TaskLocaleContext } from "./src/components/task-i18n.ts";

const network = window.fetch.bind(window);
const root = createRoot(document.querySelector("#fixture"));
const prefix = "registry.example.invalid/ci";
const candidate = prefix + "/helm:4";
const GiB = 1024 ** 3;
let settings = {
  revision: null, canWrite: true, defaultEnvironment: "go",
  environments: [
    { name: "go", image: prefix + "/go:1.24", prewarm: "apt-get update\napt-get install -y jq", initialize: "go mod download", pullCredentialId: "build-pull" },
    { name: "helm", image: prefix + "/helm:3", prewarm: "", initialize: "", pullCredentialId: "build-pull" },
  ],
  tools: { helm: "3.16.1" }, idleDays: 14, maxBytes: 20 * GiB, limits: { maxBytes: 100 * GiB, maxIdleDays: 30 },
  discovery: "available", commitSha: "4e8cda12".repeat(5), candidates: [{ jobs: ["lint-chart"], image: candidate, isDefault: false }],
  pullCredentials: [{ id: "build-pull", repositoryPrefix: prefix }],
};
let reads = 0, writes = 0, prompts = 0, allow = false, conflict = false, unlock;
const select = selector => document.querySelector(selector);
const button = name => [...document.querySelectorAll(".project-tools button")].find(el => el.textContent.trim() === name);
const input = name => select('[name="' + name + '"]');
const assert = (state, message) => { if (!state) throw new Error(message); };
const wait = async (check, message) => {
  const end = performance.now() + 5000;
  while (!check()) {
    assert(performance.now() < end, message + " " + (select("[role=alert]")?.textContent ?? ""));
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
};
function change(name, value) {
  const el = input(name);
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
  el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
}
function render(canManage, locale = "zh-CN") {
  root.render(<TaskLocaleContext.Provider value={locale}>
    <MemoryRouter initialEntries={["/profile/42/settings#tool-environments"]}>
      <ProjectSettingsFields key={locale}>
        <ScopeSections scope="project" skills={false}>
          <div id="tool-environments">
            <ProjectToolEnvironments projectId="42" canManage={canManage} />
          </div>
        </ScopeSections>
      </ProjectSettingsFields>
    </MemoryRouter>
  </TaskLocaleContext.Provider>);
}
async function capture(name, theme) {
  document.documentElement.dataset.theme = theme;
  await document.fonts.ready;
  const receipt = await network("/capture/" + name + ".png", { method: "POST" });
  assert(receipt.ok, await receipt.text());
  assert(select(".project-tools").scrollWidth <= select(".project-tools").clientWidth, "Desktop editor overflow");
}
window.confirm = () => { prompts++; return allow; };
window.fetch = async (path, options) => {
  const url = new URL(path, location.origin);
  assert(url.pathname === "/api/projects/42/tool-environments", "Unexpected URL");
  assert(options.cache === "no-store" && options.redirect === "error", "Unsafe request");
  if (options.method === "PUT") {
    const next = JSON.parse(options.body);
    assert(!("pullCredentials" in next || "candidates" in next || "limits" in next || "canWrite" in next), "Saved a display field");
    assert(next.revision === settings.revision, "Wrong revision");
    if (conflict) return Response.json({}, { status: 409 });
    if (writes === 0) await new Promise(resolve => { unlock = resolve; });
    writes++;
    settings = { ...settings, defaultEnvironment: undefined, ...next, revision: crypto.randomUUID(),
      candidates: settings.candidates.filter(row => !next.environments.some(item => item.image === row.image)) };
  } else {
    reads++;
    if (url.searchParams.has("commitSha")) settings.commitSha = url.searchParams.get("commitSha");
  }
  return Response.json(settings);
};
try {
  render(false);
  await wait(() => select("#tool-environments")?.textContent.includes("Maintainer"), "Missing permissions message");
  assert(!reads && !writes, "Developer loaded settings");
  render(true);
  await wait(() => button("添加环境") && select('.scope-rail [aria-current][aria-controls="tool-environments"]'), "Missing tool settings");
  await capture("overview-light", "light");
  select('[aria-label="编辑 go"]').click();
  await wait(() => document.activeElement === input("name"), "Editor did not receive focus");
  assert(input("makeDefault").checked && input("initialize").value === "go mod download", "Wrong environment");
  await capture("editor-light", "light");
  await capture("editor-dark", "dark");
  change("initialize", "go mod verify");
  await new Promise(resolve => requestAnimationFrame(resolve));
  button("编辑策略").click();
  assert(prompts === 1 && input("initialize").value === "go mod verify", "Discarded a dirty form");
  button("保存环境").click();
  await wait(() => unlock && button("编辑策略").disabled, "Save was not locked");
  unlock();
  await wait(() => !select("form"), "Save did not finish");
  assert(settings.environments[0].initialize === "go mod verify" && settings.environments[0].pullCredentialId === "build-pull", "Lost script or binding");
  button("按提交识别").click();
  await wait(() => input("commitSha"), "Missing discovery action");
  change("commitSha", "main");
  button("识别镜像").click();
  await wait(() => select("[role=alert]"), "Accepted a branch name");
  assert(reads === 1, "Requested invalid ref");
  change("commitSha", "F".repeat(40));
  button("识别镜像").click();
  await wait(() => !select("form") && settings.commitSha === "f".repeat(40), "Did not discover by SHA");
  button("配置").click();
  await wait(() => input("image")?.value === candidate, "Missing CI candidate");
  assert(writes === 1, "Approved a candidate automatically");
  change("name", "helm4");
  change("pullCredentialId", "build-pull");
  input("makeDefault").click();
  button("保存环境").click();
  await wait(() => !select("form") && !button("配置"), "Candidate still present");
  assert(settings.defaultEnvironment === "helm4" && settings.environments.at(-1).pullCredentialId === "build-pull", "Confirmation lost settings");
  button("编辑策略").click();
  await wait(() => input("tools"), "Missing policy editor");
  change("tools", "helm=3\nhelm=4");
  button("保存策略").click();
  await wait(() => select("[role=alert]"), "Accepted duplicate pin");
  assert(writes === 2 && input("capacity").max === "100" && input("idleDays").max === "30", "Invalid policy limits");
  change("tools", "helm=4\njq=1.7");
  change("capacity", "2.5");
  change("idleDays", "3");
  button("保存策略").click();
  await wait(() => !select("form"), "Policy save failed");
  assert(settings.tools.jq === "1.7" && settings.maxBytes === 2.5 * GiB && settings.idleDays === 3, "Policy units changed");
  select('[aria-label="编辑 helm4"]').click();
  await wait(() => button("移除环境"), "Missing remove action");
  allow = true;
  button("移除环境").click();
  await wait(() => !select("form"), "Remove failed");
  assert(!settings.defaultEnvironment && settings.environments.length === 2, "Dangling default");
  conflict = true;
  button("添加环境").click();
  await wait(() => input("name"), "Add failed");
  change("name", "node");
  change("image", "node:22");
  button("保存环境").click();
  await wait(() => select("[role=alert]")?.textContent.includes("已更新配置"), "Missing conflict");
  assert(input("name").value === "node" && writes === 4, "Conflict lost the draft or overwrote settings");
  button("重新读取").click();
  await wait(() => reads === 3 && button("添加环境") && !select("form"), "Reload failed");
  settings.canWrite = false;
  render(true, "en");
  await wait(() => select("#tool-environments").textContent.includes("Read only"), "Missing read-only state");
  assert(!select(".project-tools button"), "Read-only viewer could edit");
  await network("/receipt", { method: "POST", body: JSON.stringify({ reads, writes }) });
} catch (error) {
  await network("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("manages confirmed project tool environments, CI discovery, quotas and credentials in desktop settings", async () => {
  const [css, bundle] = await Promise.all([
    readFile("apps/web/src/styles.css"),
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" }, alias: { "@": resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: resolve("apps/web") } }),
  ]);
  const profile = await mkdtemp(join(tmpdir(), "project-tools-chromium-"));
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>(resolve => { report = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url === "/fixture.css") return response.writeHead(200, { "content-type": "text/css" }).end(css);
    if (request.url === "/fixture.js") return response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0].text);
    const name = request.url?.match(/^\/capture\/([a-z-]+\.png)$/)?.[1];
    if (request.method === "POST" && name) {
      try {
        await captureConsoleVisual(profile, origin, "project-tools", name, undefined, { width: 1440, height: 1100 });
        return response.writeHead(204).end();
      } catch (cause) { return response.writeHead(500).end(String(cause)); }
    }
    if (request.method === "POST" && request.url === "/receipt") {
      let body = "";
      for await (const chunk of request) body += chunk;
      report(JSON.parse(body));
      return response.writeHead(204).end();
    }
    return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
      '<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css">' +
      '<style>* {transition:none!important}</style><div class="app-shell" style="display:block">' +
      '<main class="pp-page" id="fixture" style="padding:28px;max-width:1216px;margin:auto"></main></div>' +
      '<script type="module" src="/fixture.js"></script></html>');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing tool settings fixture socket");
  const origin = "http://127.0.0.1:" + address.port;
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--window-size=1440,1100",
    ...consoleVisualChromeArgs, "--user-data-dir=" + profile, origin + "/project-settings"], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt, closed.then(([code]) => { throw new Error("Chromium exited before tool settings receipt " + code); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No tool settings receipt")), 45_000); }),
    ])).toEqual({ reads: 4, writes: 4 });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 60_000);
