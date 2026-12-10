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
import { BrowserRouter } from "react-router-dom";
import { Root } from "./src/App.tsx";

const root = createRoot(document.querySelector("#fixture"));
const network = window.fetch.bind(window);
let mounts = 0;
let locale = "zh-CN";
let manager = true;
let writes = 0;
let reviewStates = 0;
window.fetch = async (input, options) => {
  const { pathname } = new URL(input, location.origin);
  if (!pathname.startsWith("/api/")) return network(input, options);
  if (pathname === "/api/locale") return Response.json({ locale });
  if (pathname === "/api/system/locale" && options?.method === "PUT") {
    if (!manager) return Response.json({}, { status: 403 });
    locale = JSON.parse(options.body).locale;
    writes++;
    return Response.json({ locale });
  }
  if (pathname === "/api/auth/gitlab/me") return Response.json({
    user: { id: 7, username: "fixture", scopes: manager ? ["api", "write_repository"] : ["read_api"] },
    canWrite: manager, canManageAgentAuth: manager, docsUrl: "https://example.test/docs",
  });
  if (pathname === "/api/auth-sources") return Response.json({ readOnly: !manager, agents: [], copilot: { connected: false } });
  if (pathname === "/api/runners") return Response.json({ runners: [], defaultAgent: "codex", readOnly: !manager });
  if (pathname === "/api/project-stars") return Response.json({ projectIds: [] });
  const statuses = { "fixture-login": 401, "fixture-denied": 403, "fixture-failed": 502 };
  const status = statuses[pathname.split("/").at(-1)];
  if (pathname.startsWith("/api/review-views/") && status) {
    return Response.json({ message: locale === "en" ? "Synthetic upstream failure" : "模拟上游读取失败" }, { status });
  }
  return Response.json({ message: "Fixture endpoint unavailable" }, { status: 404 });
};

function open(url) {
  if (url) history.replaceState(null, "", url);
  root.render(<BrowserRouter key={++mounts}><Root /></BrowserRouter>);
}
const query = selector => document.querySelector(selector);
async function waitFor(check, description) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description + ": " + document.body.textContent.slice(0, 240));
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}
async function capture(name, width, height) {
  window.scrollTo(0, 0);
  const response = await network("/capture/" + name + ".png", { method: "POST", body: JSON.stringify({ width, height }) });
  if (!response.ok) throw new Error(await response.text());
}
try {
  const reviewPath = "/reviews/fixture-login?generation=4#lines";
  const cases = [
    ["login", ["/reviews/fixture-login?generation=4#lines", "使用 GitLab 登录", "Sign in with GitLab"]],
    ["denied", ["/reviews/fixture-denied", "无权查看审查视图", "You cannot access this review view"]],
    ["failed", ["/reviews/fixture-failed", "审查视图加载失败", "Could not load the review view"]],
  ];
  for (const currentLocale of ["zh-CN", "en"]) {
    locale = currentLocale;
    for (const [state, [url, zh, en]] of cases) {
      open(url);
      await waitFor(() => document.documentElement.lang === locale &&
        query(".rv-state-page h1")?.textContent === (locale === "en" ? en : zh), "Wrong language for " + state);
      if (state === "login") {
        const target = new URL(query(".rv-login-page a.rv-primary").href);
        if (target.pathname !== "/api/auth/gitlab/start" || target.searchParams.get("returnTo") !== reviewPath) {
          throw new Error("The translated login changed the review return path");
        }
      }
      await capture(currentLocale.toLowerCase() + "-desktop-" + state, 1440, 900);
      await capture(currentLocale.toLowerCase() + "-narrow-" + state, 390, 844);
      reviewStates++;
    }
  }
  open("/settings/system?section=defaults");
  const field = () => query('[aria-labelledby="system-locale-heading"] select');
  const button = () => query('[aria-labelledby="system-locale-heading"] button');
  await waitFor(() => query(".topbar-copy h1")?.textContent === "System settings" && field()?.value === "en" && !field().disabled,
    "The signed-in console did not read its system language");
  field().value = "zh-CN";
  field().dispatchEvent(new Event("change", { bubbles: true }));
  button().click();
  await waitFor(() => document.documentElement.lang === "zh-CN" && query(".topbar-copy h1")?.textContent === "系统管理",
    "Saving a locale did not update the current console");
  manager = false;
  open("/settings/system?section=defaults");
  await waitFor(() => field()?.value === "zh-CN" && field().disabled && button().disabled,
    "A read-only user could edit the locale");
  await network("/receipt", { method: "POST", body: JSON.stringify({ locale, writes, reviewStates, returnPath: true, readOnly: true }) });
} catch (error) {
  await network("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome)("uses the saved language on the console and actual review entry states", async () => {
  const [css, bundle] = await Promise.all([
    readFile("apps/web/src/styles.css"),
    esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
      define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
      stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } }),
  ]);
  const profile = await mkdtemp(path.join(os.tmpdir(), "system-locale-chromium-"));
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
        await captureConsoleVisual(profile, origin, "system-locale", name, undefined, JSON.parse(body));
        return response.writeHead(204).end();
      } catch (error) {
        return response.writeHead(500).end(String(error));
      }
    }
    return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/fixture.css">
      <main id="fixture"></main><script type="module" src="/fixture.js"></script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No system locale browser fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--window-size=1440,900",
    ...consoleVisualChromeArgs, `--user-data-dir=${profile}`, `${origin}/reviews/fixture-login?generation=4#lines`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt, closed.then(([code]) => { throw new Error(`Chromium exited before system locale receipt (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No system settings browser receipt")), 43_000); }),
    ])).toEqual({ locale: "zh-CN", writes: 1, reviewStates: 6, returnPath: true, readOnly: true });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 50_000);
