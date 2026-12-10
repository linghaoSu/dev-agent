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
import { BrowserRouter, Link } from "react-router-dom";
import { App } from "./src/App.tsx";

const credentialScope = new URL(location.href).searchParams.get("credential-proof");
const manager = location.pathname === "/skills" || credentialScope === "operator";
const developer = credentialScope === "project";
const projectBindingsPath = "/api/projects/7/credential-bindings";
const adminPath = "/api/admin/credentials";
const requests = [];
const syntheticMaterial = "fixture-material-must-not-render";
const knownModel = "model-review-v2";
const ownProvider = { id: "custom-provider", label: "Review Provider", ownerUsername: "alice",
  ownerGitlabUserId: 42, method: "openai_responses", verifiedOk: true, bindingCount: 0 };
const foreign = { id: "foreign", credentialId: "published-provider", label: "Team Codex", ownerUsername: "carol",
  ownerGitlabUserId: 55, method: "apikey", runnerAgent: "codex", targetKind: "project", targetRef: "7",
  boundByUserId: 55, boundAt: "2026-12-01T08:00:00Z", effective: true };
const expired = { ...foreign, id: "old", label: "Expired Codex", method: "oauth",
  disabledReason: "auth_expired", effective: false };
let myBinding;

const lifecycle = new URL(location.href).searchParams.has("credentials-lifecycle");
const verifiedToday = new Date();
verifiedToday.setHours(9, 12, 0, 0);
let interactiveStarts = 0;
const networkFetch = window.fetch.bind(window);
const responses = {
  "/api/auth/gitlab/me": {
    user: { id: credentialScope === "operator" ? 43 : 42, username: credentialScope === "operator" ? "bob" : "alice", profileUrl: "https://gitlab.example.com/alice" },
    canWrite: manager || developer, canManageAgentAuth: manager, canManageArtifacts: manager, skillRegistryEnabled: !manager,
    docsUrl: "https://example.com/docs",
  },
  "/api/approvals": { approvals: [] },
  "/api/project-stars": { projectIds: [] },
  "/api/task-groups": { groups: [] },
  "/api/profile/integrated": { projects: [] },
  "/api/auth-sources": { agents: [], readOnly: !manager },
  "/api/runners": { runners: [], defaultAgent: "codex", readOnly: !manager },
  "/api/credentials": { credentials: [
    { id: "healthy", label: "alice-codex", method: "apikey", agent: "codex",
      verifiedOk: true, verifiedAt: verifiedToday.toISOString(), createdAt: "2026-11-20T08:00:00Z", bindingCount: 1 },
    lifecycle
      ? { id: "stopped", label: "alice-claude", method: "oauth", agent: "claude", createdAt: "2026-11-20T08:00:00Z",
        disabledReason: "ax_backend_stopped_without_auth_sync" }
      : { id: "claude", label: "alice-claude", method: "oauth", agent: "claude", createdAt: "2026-11-20T08:00:00Z",
        verifiedOk: true, verifiedAt: "2026-11-20T09:00:00Z" },
    { id: lifecycle ? "expired" : "pending", label: "alice-copilot", method: "copilot",
      createdAt: "2026-11-23T08:00:00Z", copilotPending: true, copilotPendingExpired: lifecycle },
  ].map((row) => ({ ...row, ownerUsername: "alice", ownerGitlabUserId: 42, storageDir: "fixture-material-must-not-render" })) },
  "/api/credentials/healthy/verify": {
    verified: { ok: true, at: verifiedToday.toISOString(), code: "verified", message: "验证通过" },
    detail: "Runner credential probe completed.",
  },
  "/api/skills/v1/sources": { sources: [] },
  "/api/system/version-info": {
    server: { commit: "a123456789bc", node: "v22.14.0", startedAt: "2026-12-01T08:00:00Z" },
    backend: "local", runners: [],
  },
  "/api/preferences/effective": {
    defaultAgent: { value: "codex", source: { scopeKind: "default", scopeRef: null } },
    perAgent: {}, chain: [{ scopeKind: "system", scopeRef: null }], layeredPreferenceEffective: true,
  },
  "/api/preferences/system": {
    scopeKind: "system", scopeRef: null, defaultAgent: null, perAgent: null,
    updatedByUserId: null, updatedAt: null, layeredPreferenceEffective: true,
  },
  "/api/preferences/project/7": {
    scopeKind: "project", scopeRef: "7", defaultAgent: null, perAgent: null,
    updatedByUserId: null, updatedAt: null, layeredPreferenceEffective: true,
  },
  "/api/system/credential-bindings": { bindings: [], canUnbindOthers: true },
  "/api/credential-targets": { targets: [{ kind: "project", ref: "7", label: "sample/allowed", bindingCount: 2 }], truncated: false },
  "/api/credential-targets/bound": { targets: [{ kind: "project", ref: "7", label: "sample/allowed", bindingCount: 2 }], degraded: false },
};
window.fetch = (input, options) => {
  const pathname = new URL(input, location.origin).pathname;
  if (!pathname.startsWith("/api/")) return networkFetch(input, options);
  if (credentialScope) {
    const method = options?.method ?? "GET";
    if (pathname === adminPath || pathname.startsWith(projectBindingsPath)) requests.push([method, pathname, options?.body]);
    if (pathname === adminPath) return Promise.resolve(manager ? Response.json({ credentials: [
      { id: "operator-expired", label: "operator-codex", ownerUsername: "carol", method: "oauth", agent: "codex",
        updatedAt: "2026-12-01T08:00:00Z", disabledReason: "auth_expired", disabledReasonText: "登录已过期",
        systemBound: true, storageDir: syntheticMaterial },
    ] }) : Response.json({ error: "没有管理员权限" }, { status: 403 }));
    if (pathname === "/api/credentials") return Promise.resolve(Response.json({ credentials: [ownProvider] }));
    if (pathname === projectBindingsPath && method === "GET") return Promise.resolve(Response.json({
      bindings: [...(myBinding ? [myBinding] : []), { ...foreign, effective: !myBinding?.effective }, expired], canUnbindOthers: false,
    }));
    if (pathname === projectBindingsPath && method === "POST") {
      myBinding = { ...foreign, id: "own", credentialId: ownProvider.id, label: ownProvider.label,
        ownerUsername: ownProvider.ownerUsername, ownerGitlabUserId: 42, method: ownProvider.method, boundByUserId: 42,
        modelSlots: [{ key: "model", label: "主模型", required: true, defaultModel: "" }], effective: false };
      return Promise.resolve(Response.json(myBinding, { status: 201 }));
    }
    if (pathname === projectBindingsPath + "/own/models") return Promise.resolve(Response.json({
      models: [{ id: knownModel, name: "Review Model" }, { id: "model-general", name: "General Model" }],
      fetchedAt: "2026-12-01T08:00:00Z",
    }));
    if (pathname === projectBindingsPath + "/own/model-mapping" && method === "PUT") {
      const model = JSON.parse(options.body).models.model;
      myBinding = { ...myBinding, effective: true, modelSlots: [{ ...myBinding.modelSlots[0], model }] };
      return Promise.resolve(Response.json(myBinding));
    }
    if (pathname === projectBindingsPath + "/own" && method === "DELETE") {
      myBinding = undefined;
      return Promise.resolve(new Response(null, { status: 204 }));
    }
  }
  if (pathname === "/api/credentials/stopped/interactive-login") {
    if (options?.method !== "POST") return Promise.resolve(Response.json({}));
    interactiveStarts += 1;
    return Promise.resolve(Response.json({ error: "测试用 Runner 暂时不可用" }, { status: 503 }));
  }
  if (pathname in responses) return Promise.resolve(Response.json(responses[pathname]));
  return Promise.resolve(Response.json({ error: "Unconfigured fixture endpoint" }, { status: 404 }));
};
createRoot(document.getElementById("root")).render(<BrowserRouter><App />
  {developer ? <Link hidden data-testid="credential-scope-link"
    to="/settings/project?scope=project%3A7&label=sample%2Fallowed#credential-bindings">选择项目</Link> : null}
</BrowserRouter>);

function check(condition, message) {
  if (!condition) throw new Error(message);
}
async function waitFor(check, description) {
  const deadline = performance.now() + 4000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}
async function capture(name) {
  const response = await fetch("/capture/" + name);
  if (!response.ok) throw new Error(await response.text());
  if (credentialScope) check(!document.body.innerText.includes("Unconfigured fixture endpoint"), "Credential capture included a fixture error");
}
const nav = () => document.querySelector(".nav-list");
const navLink = (path) => nav().querySelector('a[href^="' + path + '"]');
const account = () => document.querySelector(".operator-identity");
const accountLink = (hash) => document.querySelector('#account-links a[href$="' + hash + '"]');
const pathname = () => location.pathname;
const returnLink = () => document.querySelector(".settings-return");
const keyEscape = (control) => control.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

async function checkCredentialScopes() {
  const adminRow = () => document.querySelector('[data-testid="admin-cred-operator-expired"]');
  const button = (root, text) => [...root.querySelectorAll("button")].find((item) => item.textContent.trim() === text);
  const codex = () => document.querySelector('[data-testid="runner-credential-codex"]');
  const administer = () => document.querySelector(".admin-creds");
  await waitFor(() => nav() && document.querySelector(".settings-view"), "System settings did not load");
  if (manager) {
    await waitFor(adminRow, "Operator credentials did not load");
    if (document.querySelector(".version-info")) {
      await waitFor(() => document.querySelector('[data-testid="version-info-copy"]'), "Adjacent version information did not load");
    }
    check(adminRow().textContent.includes("登录已过期") && adminRow().textContent.includes("@carol") &&
      !adminRow().textContent.includes(syntheticMaterial), "Operator row exposed material or omitted owner and expiry");
    check(!button(adminRow(), "交互登录"), "Operator can take over another user's credential");
    await capture("operator-credentials-desktop");
    button(adminRow(), "删除").click();
    await waitFor(() => document.querySelector('dialog[open]')?.textContent.includes("同时移除它的全部绑定"), "Operator removal skipped impact confirmation");
    await capture("operator-confirm-narrow");
    button(document.querySelector("dialog[open]"), "取消").click();
    check(!requests.some(([method]) => method === "DELETE"), "Cancelling the operator confirmation removed the credential");
    return;
  }

  check(!administer() && !requests.some(([, path]) => path === adminPath), "Developer can read operator credential metadata");
  document.querySelector('[data-testid="credential-scope-link"]').click();
  await waitFor(() => codex()?.value === "binding:foreign", "Project-scoped active credential did not load");
  check(codex().querySelector('option[value="binding:old"]').disabled &&
    !document.querySelector('[data-testid="unbind-foreign"]'), "Expired binding was selectable or Developer can unbind another user's binding");
  await capture("scope-binding-desktop");

  codex().value = "credential:custom-provider";
  codex().dispatchEvent(new Event("change", { bubbles: true }));
  const modal = () => document.querySelector(".route-mapping-dialog[open]");
  await waitFor(() => modal()?.querySelector('datalist option[value="' + knownModel + '"]'), "Provider model catalog did not load");
  check(button(modal(), "保存映射").disabled, "A required model could be saved blank");
  await capture("scope-model-narrow");
  const picker = modal().querySelector("input[list]");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(picker, knownModel);
  picker.dispatchEvent(new Event("input", { bubbles: true }));
  await waitFor(() => !button(modal(), "保存映射").disabled, "Model choice did not enable save");
  button(modal(), "保存映射").click();
  await waitFor(() => !modal() && codex()?.value === "binding:own", "Saved model binding did not become active");
  check(document.querySelector('[data-testid="runner-route-codex"]').textContent.includes(knownModel), "The bound model was not displayed");
  document.querySelector('[data-testid="unbind-own"]').click();
  await waitFor(() => button(document.querySelector(".auth-confirm[open]") ?? document, "确认解绑"), "Unbind skipped impact confirmation");
  button(document.querySelector(".auth-confirm[open]"), "确认解绑").click();
  await waitFor(() => codex()?.value === "binding:foreign", "Unbind did not restore the prior binding");
  const writes = requests.filter(([method]) => method !== "GET").map(([method, path, body]) => [method, path, body && JSON.parse(body)]);
  check(JSON.stringify(writes) === JSON.stringify([
    ["POST", projectBindingsPath, { credentialId: ownProvider.id, runnerAgent: "codex" }],
    ["PUT", projectBindingsPath + "/own/model-mapping", { models: { model: knownModel } }],
    ["DELETE", projectBindingsPath + "/own", null],
  ]), "Credential actions targeted the wrong scope, binding or model");
}

try {
  if (credentialScope) {
    await checkCredentialScopes();
    await fetch("/receipt", { method: "POST", body: JSON.stringify({ manager }) });
  } else {
  await waitFor(() => nav() && pathname() === "/tasks", "Task navigation did not load or disabled direct link failed");
  check(Boolean(navLink("/skills")) === !manager, "Optional skill registry link did not follow runtime support");
  check(Boolean(navLink("/sources")) === manager, "Artifact sources visibility did not follow access");
  nav().querySelector(".nav-parent").click();
  await waitFor(() => navLink("/settings/system")?.textContent.trim() === (manager ? "系统管理" : "部署状态"), "System navigation did not show the role-specific destination");
  nav().querySelector(".nav-parent").click();
  if (!manager) {
    const origin = location.pathname + location.search + location.hash;
    await capture("desktop-dark");
    account().focus();
    account().click();
    await waitFor(() => account().getAttribute("aria-expanded") === "true", "Account did not open");
    check([...document.querySelectorAll("#account-links a")].map((a) => a.textContent.trim()).join(" ") === "偏好 凭证", "Account destinations did not match the design");
    await capture("desktop-account");
    accountLink("#preferences").focus();
    keyEscape(accountLink("#preferences"));
    await waitFor(() => account().getAttribute("aria-expanded") === "false" && document.activeElement === account(), "Escape did not restore account trigger focus");
    account().click();
    await waitFor(() => account().getAttribute("aria-expanded") === "true", "Account did not reopen");
    accountLink("/settings/credentials").click();
    await waitFor(() => pathname() === "/settings/credentials" && document.activeElement?.id === "credentials", "Credentials did not open and focus the target");
    await waitFor(() => document.querySelector('[data-testid="cred-row-healthy"]'), "Read-only credential list did not load");
    check(!document.querySelector('[data-testid="cred-new"]') && !document.querySelector(".credential-row-menu"),
      "Read-only credential list exposed a write action");
    check(returnLink().getAttribute("href") === origin, "Settings did not preserve the URL search and hash");
    returnLink().click();
    await waitFor(() => location.pathname + location.search + location.hash === origin, "Settings did not return to the original URL");
    history.back();
    await waitFor(() => pathname() === "/settings/credentials", "Browser Back did not re-open credentials");
    history.forward();
    await waitFor(() => location.pathname + location.search + location.hash === origin, "Browser Forward did not restore tasks");

    await capture("narrow-dark");
    document.querySelector('button[aria-label="切换到浅色主题"]').click();
    await waitFor(() => document.documentElement.dataset.theme === "light", "Light theme did not apply");
    await capture("narrow-light");
    check(innerWidth <= 900, "Native viewport did not use the compact shell");
    const links = [...nav().querySelectorAll(":scope > a")];
    const [top] = links.map((link) => link.getBoundingClientRect().top);
    check(links.length === 4 && links.every((link) => link.getBoundingClientRect().top === top), "Primary destinations wrapped on the narrow viewport");
    check(nav().getBoundingClientRect().height <= 48, "Narrow navigation took more than a single row");
    const more = nav().querySelector(".nav-more");
    more.focus();
    more.click();
    const approvals = navLink("/approvals");
    await waitFor(() => approvals.getBoundingClientRect().width > 0, "More did not reveal approvals");
    approvals.focus();
    keyEscape(approvals);
    await waitFor(() => more.getAttribute("aria-expanded") === "false" && document.activeElement === more, "Escape did not restore More trigger focus");
    more.click();
    await waitFor(() => approvals.getBoundingClientRect().width > 0, "More did not reopen");
    await capture("narrow-utilities");
    approvals.click();
    await waitFor(() => pathname() === "/approvals", "Approvals did not open from More");
    navLink("/projects").click();
    await waitFor(() => pathname() === "/projects" && navLink("/projects").getAttribute("aria-current") === "page", "Projects did not open from primary navigation");
    account().click();
    await waitFor(() => account().getAttribute("aria-expanded") === "true", "Account did not open in Projects");
    accountLink("#preferences").click();
    await waitFor(() => location.hash === "#preferences" && document.activeElement?.id === "preferences", "Preferences did not open and focus the target");
    check(returnLink().getAttribute("href").startsWith("/projects"), "Return link did not update after navigating projects");
  } else {
    account().click();
    await waitFor(() => account().getAttribute("aria-expanded") === "true", "Manager account did not open");
    accountLink("/settings/credentials").click();
    const primary = (id) => document.querySelector('[data-testid="cred-row-' + id + '"] .cred-acts > button:last-of-type');
    await waitFor(() => pathname() === "/settings/credentials" && primary("healthy"), "Writable credential page did not load");
    check(document.querySelector('[data-testid="cred-new"]'), "Create credential did not appear");
    check(primary("healthy").textContent.trim() === "验证", "Healthy credential did not offer verification");
    check(document.querySelector('[data-testid="cred-row-healthy"] .cred-acts > [data-testid="cred-audit-healthy"]'),
      "Healthy credential history is missing from the row");
    check(!document.body.textContent.includes("fixture-material-must-not-render"), "Credential material reached the page");
    if (lifecycle) {
      check(primary("stopped").textContent.trim() === "交互登录" && primary("expired").textContent.trim() === "删除",
        "Recovery or expiry actions did not follow their credential state");
      primary("healthy").click();
      const row = document.querySelector('[data-testid="cred-row-healthy"]');
      await waitFor(() => row.querySelector(".cred-note")?.textContent === "验证通过" &&
        row.querySelector(".cred-detail pre")?.textContent === "Runner credential probe completed.", "Verify notice and redacted probe were not rendered together");
      const checked = () => {
        const note = row.querySelector(".cred-note").getBoundingClientRect();
        const detail = row.querySelector(".cred-detail").getBoundingClientRect();
        return note.height > 0 && detail.height > 0 && note.bottom <= detail.top;
      };
      check(checked(), "Verify notice and probe detail overlap");
      await capture("credentials-verify-narrow");
      primary("stopped").click();
      await waitFor(() => interactiveStarts === 1 && document.querySelector('[data-testid="cred-row-stopped"] [role="alert"]'),
        "Interactive login did not use the recovering credential");
      primary("expired").click();
      await waitFor(() => document.querySelector('[data-testid="cred-delete-dialog"]')?.open, "Expired credential skipped delete confirmation");
    } else {
      check(document.querySelectorAll(".credential-type-icon").length === 3, "Credential type icons are missing");
      check(document.querySelector('[data-testid="cred-row-claude"]').textContent.includes("已验证可用") &&
        document.querySelector('[data-testid="cred-row-pending"]').textContent.includes("待完成 GitHub 授权"), "Design scenario did not include both verified rows and pending Copilot");
      await capture("credentials-desktop");
      await capture("credentials-narrow");
      const menu = document.querySelector('[data-testid="cred-row-healthy"] .credential-row-menu');
      menu.querySelector("summary").click();
      await waitFor(() => menu.open && menu.querySelector('[data-testid="cred-delete-healthy"]').getBoundingClientRect().width > 0, "Credential delete is missing from the row menu");
      await capture("credentials-narrow-menu");
      keyEscape(menu.querySelector("summary"));
      await waitFor(() => !menu.open && document.activeElement === menu.querySelector("summary"), "Escape did not close the row menu");
    }
  }
  await fetch("/receipt", { method: "POST", body: JSON.stringify({ manager }) });
  }
} catch (error) {
  await fetch("/receipt", { method: "POST", body: JSON.stringify({ error: String(error) }) });
}
`;

it.skipIf(!chrome).each([
  ["/tasks?scope=all&filter=failed#queue", false],
  ["/skills", true],
  ["/skills?credentials-lifecycle=1", true],
  ["/settings/system?section=credentials&credential-proof=operator", true],
  ["/settings/system?section=credentials&credential-proof=project", false],
] as const)("has accessible responsive navigation, settings return and feature gates from %s", async (entry, manager) => {
  const bundle = await esbuild.build({
    bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
    stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") },
  });
  const profile = await mkdtemp(path.join(os.tmpdir(), "console-shell-chromium-"));
  const [stylesheet, darkLogo, lightLogo] = await Promise.all([
    readFile("apps/web/src/styles.css", "utf8"), readFile("apps/web/public/logo-dark.svg"), readFile("apps/web/public/logo.svg"),
  ]);
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>((resolve) => { report = resolve; });
  const server = createServer(async (request, response) => {
    const url = request.url ?? "/";
    if (url === "/fixture.js") {
      response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    } else if (url === "/console.css") {
      response.writeHead(200, { "content-type": "text/css" }).end(stylesheet);
    } else if (url === "/logo.svg" || url === "/logo-dark.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml" }).end(url === "/logo.svg" ? lightLogo : darkLogo);
    } else if (url.startsWith("/capture/")) {
      const frame = url.slice("/capture/".length);
      const scopeFrame = frame.startsWith("scope-") || frame.startsWith("operator-");
      const credentialFrame = frame.startsWith("credentials");
      const viewport = frame.includes("narrow") ? {
        width: 390, height: 844, scrollTo: ".sidebar",
        check: credentialFrame ? `(() => {
          const page = document.querySelector(".personal-credentials-page");
          const row = page.querySelector('[data-testid="cred-row-healthy"]');
          const menu = row.querySelector(".credential-row-menu").getBoundingClientRect();
          const rowEnd = row.getBoundingClientRect().right;
          const note = row.querySelector(".cred-note")?.getBoundingClientRect();
          const detail = row.querySelector(".cred-detail")?.getBoundingClientRect();
          return innerWidth === 390 && page.getBoundingClientRect().width > 320 &&
            document.documentElement.scrollWidth <= innerWidth && getComputedStyle(page).outlineStyle === "none" &&
            rowEnd - menu.right < 25 && (note ? Boolean(detail?.height && note.height && note.bottom <= detail.top) : true);
        })()` : `(() => {
          const links = [...document.querySelectorAll(".nav-list > a")];
          const positions = links.map((link) => link.getBoundingClientRect().top);
          const nav = document.querySelector(".nav-list").getBoundingClientRect();
          return innerWidth === 390 && links.length === 4 && nav.y >= 0 && nav.height <= 48 &&
            positions.every((top) => top === positions[0]);
        })()`,
      } : { width: 1440, height: 900 };
      const scopeViewport = frame.endsWith("-narrow")
        ? { width: 390, height: 844, check: "Boolean(document.querySelector('dialog[open]')) && document.documentElement.scrollWidth <= innerWidth" }
        : { width: 1440, height: 900, scrollTo: frame.startsWith("operator-") ? ".admin-creds" : '[data-testid="runner-route-codex"]' };
      try {
        await captureConsoleVisual(profile, origin, scopeFrame ? "credential-scopes" : credentialFrame ? "credentials" : "shell",
          frame + ".png", undefined, scopeFrame ? scopeViewport : viewport);
        response.writeHead(204).end();
      } catch (error) {
        response.writeHead(500).end(String(error));
      }
    } else if (url === "/receipt" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      report(JSON.parse(body));
      response.writeHead(204).end();
    } else {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/console.css"><main id="root"></main><script type="module" src="/fixture.js"></script>');
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No shell fixture socket");
  const origin = `http://127.0.0.1:${address.port}`;
  const child = spawn(chrome!, [
    "--headless", "--no-sandbox", "--disable-dev-shm-usage", "--window-size=800,844", ...consoleVisualChromeArgs,
    `--user-data-dir=${profile}`, origin + entry,
  ], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([
      receipt,
      closed.then(([code]) => { throw new Error(`Chromium exited early (${code})`); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No shell fixture receipt")), 24_000); }),
    ])).toEqual({ manager });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
