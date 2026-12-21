import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};
const chrome = process.env.WEBTTY_TEST_CHROMIUM;
const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { CredentialBindingsSection } from "./src/components/CredentialBindingsSection.tsx";
const root = createRoot(document.querySelector("main"));
const network = window.fetch.bind(window);
const make = (id, agent, effective=true) => ({ id, credentialId: "credential-"+id, revision: id+"-rev", label: id,
  runnerAgent: agent, method: "apikey", ownerGitlabUserId: 1, ownerUsername: "operator",
  targetKind: "system", boundAt: "2026-11-15T00:00:00Z", effective });
const codex = make("codex-current", "codex");
const claude = make("claude-current", "claude");
const current = make("primary", "opencode");
const fallback = make("backup", "opencode", false);
let rows = [codex, claude, current, fallback];
let writes = [], fail = "", revision = 0;
window.fetch = async (url, opts = {}) => {
  if (url === "/api/credentials") return Response.json({ credentials: [] });
  if (url === "/api/system/credential-bindings") return Response.json({ bindings: rows, canUnbindOthers: true });
  if (opts.method !== "DELETE" || !url.startsWith("/api/system/credential-bindings/")) throw new Error("unexpected write");
  const id = url.split("/").at(-1);
  writes.push(id);
  const row = rows.find(b => b.id === id);
  if (id === fail || opts.headers["If-Match"] !== JSON.stringify(row.revision)) {
    return Response.json({ error: "binding changed" }, {status:412});
  }
  rows = rows.filter(b => b !== row);
  return new Response(null,{status:204});
};
const select = (runner="opencode") => document.querySelector('[data-testid="runner-credential-'+runner+'"]');
const dialog = () => document.querySelector("dialog[open]");
const contains = text => document.body.textContent.includes(text);
const check = (truth, message) => { if (!truth) throw new Error(message); };
async function wait(test, message) {
  const end = performance.now()+3000;
  while (!test()) {
    check(performance.now() < end, message);
    await new Promise(requestAnimationFrame);
  }
}
const summary = (runner="opencode") => [...document.querySelectorAll("summary")].find(row =>
  row.querySelector(".group-setting-row span")?.textContent === ({codex:"Codex",claude:"Claude Code",opencode:"opencode"})[runner]);
async function open(runner="opencode") {
  if (!select(runner)) summary(runner).click();
  await wait(() => select(runner) && !select(runner).disabled && document.activeElement === select(runner), "focus "+runner);
  check(document.querySelectorAll(".runner-route").length === 1, "overlapping deployment controls");
  return select(runner);
}
async function mount() {
  const previous = summary();
  root.render(<CredentialBindingsSection currentUserId={1} key={++revision} target={{kind:"system"}} heading="部署级路由" targetLabel="system" />);
  await wait(() => summary() && summary() !== previous, "load");
  check(summary().closest('.runner-routes[role="group"][aria-label="部署级路由 · system"]'), "deployment route scope");
  check(!select() && summary("codex") && summary("claude"), "not three independent rows");
  await open();
}
function unset(runner) {
  const target = select(runner);
  target.focus();
  target.value = "";
  target.dispatchEvent(new Event("change", { bubbles: true }));
}
async function confirm() {
  await wait(dialog, "confirm dialog");
  dialog().querySelector(".btn-danger").click();
  await wait(() => !dialog() && select() && !select().disabled, "read back");
}
try {
  await mount();
  unset();
  await wait(dialog, "unset did not ask");
  check(dialog().textContent.includes("2 份") && dialog().textContent.includes("primary") &&
    dialog().textContent.includes("backup") && !dialog().textContent.includes("claude-current"), "affected scope");
  check(document.activeElement.textContent === "取消", "dangerous default");
  document.activeElement.click();
  await wait(() => !dialog() && document.activeElement===select(), "focus");
  check(!writes.length && select().value==="binding:primary", "cancel changed binding");
  unset();
  await wait(dialog, "stale dialog");
  rows = [codex, claude, {...current, revision:"changed"}, fallback];
  await confirm();
  check(!writes.length && contains("绑定已变化"), "stale confirmation");
  fail="primary";
  unset();
  await confirm();
  check(writes.join(",")==="backup,primary" && contains("1/2") && select().value==="binding:primary", "partial");
  fail="";
  unset();
  await confirm();
  check(select().value==="" && select().selectedOptions[0].textContent==="不设置", "unset");
  await mount();
  check(select().value==="" && (await open("codex")).value==="binding:codex-current" &&
    (await open("claude")).value==="binding:claude-current", "did not persist or touched sibling");
  summary("claude").click();
  await wait(() => !select("claude") && document.activeElement===summary("claude"), "header did not restore focus");
  rows = [{...fallback,disabledReason:"disabled"}, {...codex, runnerAgent: undefined, method:"copilot"}, claude];
  await mount();
  await wait(() => select()?.value==="inactive", "disabled binding hidden");
  await open("codex");
  unset("codex");
  await wait(() => contains("共用") && contains("处理共享绑定"), "no shared warning");
  check(!dialog() && writes.length===3, "shared binding removed");
  await network("/receipt", {method:"POST",body: JSON.stringify({writes})});
} catch(e) {
  await network("/receipt", {method:"POST",body: JSON.stringify({error: String(e)})});
}
`;

it.skipIf(!chrome)("confirms only the selected deployment runner and reads back partial changes in Chromium", async () => {
  const bundle = await esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
    define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
    stdin: { contents: fixture, loader: "tsx", resolveDir: path.resolve("apps/web") } });
  const profile = await mkdtemp(path.join(os.tmpdir(), "deployment-routing-"));
  let report!: (value: unknown) => void;
  const receipt = new Promise<unknown>(resolve => { report = resolve; });
  const server = createServer(async (request, response) => {
    if (request.url === "/fixture.js") return response.writeHead(200, { "content-type": "application/javascript" }).end(bundle.outputFiles[0]!.text);
    if (request.method === "POST" && request.url === "/receipt") {
      let body = "";
      for await (const chunk of request) body += chunk;
      report(JSON.parse(body));
      return response.writeHead(204).end();
    }
    return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end('<main></main><script type="module" src="/fixture.js"></script>');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const child = spawn(chrome!, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--window-size=1440,900",
    `--user-data-dir=${profile}`, `http://127.0.0.1:${address.port}/`], { stdio: "ignore" });
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    expect(await Promise.race([receipt, closed.then(() => { throw new Error("Chromium exited"); }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No browser receipt")), 30_000); }),
    ])).toEqual({ writes: ["backup", "primary", "primary"] });
  } finally {
    clearTimeout(timer);
    child.kill();
    await closed.catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 40_000);
