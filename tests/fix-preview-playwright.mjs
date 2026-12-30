import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { loadPackagedPlaywrightChromium } from "/opt/ci-agent/playwright-browser-session.mjs";
import { idlePreviewBrowser, previewServer } from "../scripts/fix-preview-playwright.mjs";

const sha = "b".repeat(40);
let served = "a".repeat(40), login = 0, outside = 0, redirect = "/site-9/";
let child = sha, mounted = true;
let assetStatus = 304;
let shellLoads = 0, requestAfterLogin = true;
let apiStatus = 200, rows = ["synthetic"], latestProof, latestTimings;
let rejectShellAt, timeoutAt;
let overlap, refreshAt;
let probes;
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
  "-keyout", "/tmp/key", "-out", "/tmp/cert"], { stdio: "ignore" });
const site = createServer({ key: readFileSync("/tmp/key"), cert: readFileSync("/tmp/cert") }, (req, res) => {
  if (req.url === "/shell-9") {
    shellLoads++;
    if (shellLoads === rejectShellAt) return res.writeHead(404).end("private-page");
    return res.writeHead(200, { "content-type": "text/html" }).end(mounted
      ? '<script>window.mount = () => fetch("/ui/app-9/?live").then(r => r.text())</script>'
      : '<script>window.mount = () => "shell only"</script>');
  }
  if (req.url === "/ui/shared.js") {
    return res.writeHead(assetStatus, assetStatus === 304 ? { etag: '"fixture"' } : { location: "/outside" }).end();
  }
  if (req.url === "/ui/app-9/" || req.url === "/ui/app-9/?live") {
    if (probes && req.url === "/ui/app-9/") {
      assert.equal(req.headers.cookie, undefined);
      const group = probes;
      if (++group.requests === 1) {
        // Hold the first response until the scenario releases it.
        void group.release.promise.then(() => group.disconnect ? res.destroy() : res.writeHead(group.status, {
          "content-type": "text/html", ...group.headers,
        }).end('<meta name="ci-commit-sha" content="' + served + '">'));
        return;
      }
    }
    if (probes && req.url.endsWith("?live")) probes.live++;
    const version = req.headers.cookie === "temporary=fixture" ? child : served;
    return res.writeHead(200, { "content-type": "text/html" }).end('<meta name="ci-commit-sha" content="' + version + '">');
  }
  if (req.url === "/site-9") return res.writeHead(301, { location: "/site-9/" }).end();
  if (req.url === "/site-9/") {
    return res.writeHead(200, { "content-type": "text/html" }).end(
      '<head><meta name="ci-commit-sha" content="' + served + '"></head>' +
      '<body><button onclick="fetch(\'/api/items\').then(r=>r.json()).then(rows=>document.querySelector(\'output\').textContent=rows.join())">Filter</button>' +
      '<output></output><img src="/site-90/other"></body>');
  }
  if (req.url === "/auth/landing") return res.writeHead(200, { "content-type": "text/html" }).end("Signed in");
  if (req.url === "/auth/start") {
    login++;
    return res.writeHead(302, { location: "/auth/finish" }).end();
  }
  if (req.url === "/auth/finish") return res.writeHead(302, { location: redirect, "set-cookie": "temporary=fixture; Secure; HttpOnly; Path=/" }).end();
  if (req.url === "/api/items" && req.headers["x-synthetic-refresh"]) return res.destroy();
  if (req.url === "/api/items" && !req.headers.cookie && req.headers["x-synthetic-prelogin"] === "1") {
    // A plausible cached response from before login must not satisfy the authenticated check.
    return res.writeHead(200, { "content-type": "application/json" }).end('["synthetic"]');
  }
  if (req.url === "/api/items" && req.headers.cookie === "temporary=fixture") {
    if (probes) probes.api++;
    return res.writeHead(apiStatus, { "content-type": "application/json" }).end(JSON.stringify(rows));
  }
  outside++;
  res.writeHead(403).end();
});
await once(site.listen(0, "127.0.0.1"), "listening");
const origin = "https://127.0.0.1:" + site.address().port;
const chromium = await loadPackagedPlaywrightChromium();
let browser, launches = 0, account = "one", activeScope;
const pool = idlePreviewBrowser(async () => {
  launches++;
  browser = await chromium.launch({ channel: "chromium", chromiumSandbox: false });
  return browser;
}, 1000);
const contexts = {
  // Only the loopback fixture uses a self-signed certificate.
  async newContext(options) {
    const context = await pool.newContext({ ...options, ignoreHTTPSErrors: true });
    const group = probes;
    if (group) {
      group.opened++;
      context.once("close", () => group.closed++);
    }
    return context;
  },
};
const projects = { 17: {
  previewUrl: origin + "/site-{iid}", paths: ["/auth/", "/api/"],
  async login(page) {
    assert.deepEqual(await page.context().cookies(), []);
    await page.goto(origin + "/auth/start");
  },
  async check(page) {
    const results = page.waitForResponse(origin + "/api/items");
    await page.getByRole("button").click();
    const rows = await (await results).json();
    assert.equal(rows.length, 1);
    await page.getByText(rows[0], { exact: true }).waitFor({ timeout: 3000 });
    return 2;
  },
}, 18: {
  previewUrl: origin + "/shell-{iid}", revisionPath: "/ui/app-{iid}/", paths: ["/auth/", "/ui/shared.js"],
  async login(page) {
    await page.goto(origin + "/auth/start");
    return { page, responses: [] };
  },
  async check(page, state) {
    assert.equal(page, state.page);
    if (overlap) {
      const { promise, resolve } = overlap;
      if (overlap.waiting) resolve();
      else overlap.waiting = true;
      await promise;
    }
    await page.evaluate(() => fetch("/ui/shared.js", { headers: { "If-None-Match": '"fixture"' } }).catch(() => null));
    state.responses.push(await page.evaluate(() => window.mount()));
    assert.equal(state.responses.length, 1);
  },
}, 19: {
  previewUrl: origin + "/site-{iid}",
  authorize({ taskId, sourceBranch, signal }) {
    activeScope = signal;
    return taskId === "task-" + account && sourceBranch === "preview";
  },
  async login(page) {
    assert.deepEqual(await page.context().cookies(), []);
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
    await page.evaluate(user => {
      document.cookie = "user=" + user + "; Secure; Path=/";
      localStorage.setItem("user", user);
      sessionStorage.setItem("user", user);
    }, account);
    if (account === "failed") throw new Error("Synthetic login failed");
    return account;
  },
  async check(page, user) {
    assert.equal(user, account);
    assert.equal(await page.evaluate(() => document.cookie), "user=" + user);
    const pending = page.waitForEvent("download", { timeout: 5000 });
    await page.evaluate(() => {
      const link = document.createElement("a");
      link.download = "sample.txt";
      link.href = URL.createObjectURL(new Blob(["synthetic"]));
      link.click();
    });
    assert.ok(await (await pending).failure());
  },
}, 20: {
  previewUrl: origin + "/site-{iid}", paths: ["/auth/", "/api/"], apiPath: "/api/items",
  async login(page) {
    assert.deepEqual(await page.context().cookies(), []);
    if (!requestAfterLogin) {
      const cached = await page.evaluate(() => fetch("/api/items", { headers: { "x-synthetic-prelogin": "1" } }).then(r => r.json()));
      assert.deepEqual(cached, ["synthetic"]);
    }
    await page.goto(origin + "/auth/start");
    return { page };
  },
  async check(page) {
    if (requestAfterLogin) await page.evaluate(() => fetch("/api/items").then(response => response.text()));
    if (refreshAt === "check") await failedRefresh(page);
    return 1;
  },
  async compare(page, state, response) {
    assert.equal(page, state.page);
    const actual = await response.json();
    if (refreshAt === "compare") await failedRefresh(page);
    return { empty: !actual.length, fieldsMatch: actual[0] === "synthetic" };
  },
}, 21: {
  previewUrl: origin + "/shell-{iid}", revisionPath: "/ui/app-{iid}/", paths: ["/auth/", "/api/"],
  reuseLoginLanding: true, apiPath: "/api/items",
  authorize({ taskId, signal }) {
    probes?.authorizations.set(taskId, signal);
    return taskId !== "denied";
  },
  async login(page) {
    assert.deepEqual(await page.context().cookies(), []);
    const cached = await page.evaluate(() => fetch("/api/items", { headers: { "x-synthetic-prelogin": "1" } }).then(r => r.json()));
    assert.deepEqual(cached, ["synthetic"]);
    await page.goto(origin + "/auth/start", { waitUntil: "commit" });
  },
  async check(page) {
    await page.waitForLoadState("domcontentloaded");
    if (timeoutAt === "check") await page.locator("#private-check").waitFor({ timeout: 50 });
    await page.evaluate(() => window.mount());
    if (requestAfterLogin) await page.evaluate(() => fetch("/api/items").then(r => r.text()));
    return 1;
  },
  async compare(page, _state, response) {
    if (timeoutAt === "compare") await page.locator("#private-compare").waitFor({ timeout: 50 });
    return { fieldsMatch: (await response.json())[0] === "synthetic", empty: false };
  },
}, 22: {
  previewUrl: origin + "/site-{iid}", paths: ["/api/"], apiPath: "/api/items",
  async check(page) {
    await page.evaluate(() => fetch("/api/items", { headers: { "x-synthetic-prelogin": "1" } }).then(r => r.text()));
  },
  async compare(_page, _state, response) {
    return { fieldsMatch: (await response.json())[0] === "synthetic", empty: false };
  },
} };
// Same host, paths and checks. Only the project ID differs.
const verifier = previewServer(contexts, { ...projects, 23: projects[21] });
async function failedRefresh(page) {
  const failed = await page.evaluate(() => fetch("/api/items", { headers: { "x-synthetic-refresh": "1" } })
    .then(() => false, () => true));
  assert.equal(failed, true);
}
const socketPath = "/tmp/fix-preview.sock";
await once(verifier.listen(socketPath), "listening");
function verify(projectId = 17, stage, binding = {}, signal, step) {
  return new Promise((resolve, reject) => {
    const headers = step ? { "x-preview-step": step } : {};
    const req = request({ socketPath, method: "POST", path: "/verify", signal, headers }, async res => {
      let body = "";
      for await (const chunk of res) body += chunk;
      latestProof = JSON.parse(res.headers["x-preview-proof"] ?? "{}");
      probes?.proofs.set(binding.taskId, latestProof);
      latestTimings = JSON.parse(res.headers["x-preview-timings"] ?? "{}");
      resolve([res.statusCode, body, ...(stage ? [res.headers["x-preview-stage"]] : [])]);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ projectId, iid: 9, previewUrl: origin + ([18, 21].includes(projectId) ? "/shell-9" : "/site-9"), sha,
      taskId: "task-" + account, sourceBranch: "preview", ...binding }));
  });
}

function assertTimings(steps, failed, timeout = false) {
  const expected = { v: 1 };
  for (const step of steps) {
    const key = step + "Ms", ms = latestTimings[key];
    assert.ok(Number.isInteger(ms) && ms >= 0, key);
    expected[key] = ms;
  }
  if (failed) expected.failed = failed;
  if (timeout) expected.timeout = true;
  // Reject any additional keys, URLs, selector text or exception details.
  assert.deepEqual(latestTimings, expected);
  // Proof and diagnostics stop together, before closing the browser context.
  assert.equal(latestProof.browserMs, expected.browserMs);
  assert.equal(latestProof.loginMs, expected.loginMs ?? null);
  const page = steps.filter(step => ["probe", "setup", "navigate", "reload", "check", "revision"].includes(step));
  assert.equal(latestProof.pageMs, page.length ? page.reduce((sum, step) => sum + expected[step + "Ms"], 0) : null);
}

const revisionChecks = {};
async function pair(name, expected, { status = 200, headers, second, cancel = [], deny, serial, disconnect } = {}) {
  const group = probes = { release: Promise.withResolvers(), authorizations: new Map(), proofs: new Map(), status, headers, disconnect,
    opened: 0, closed: 0, requests: 0, api: 0, live: 0 };
  const deadline = AbortSignal.timeout(15_000);
  const until = async ready => {
    while (!ready()) {
      deadline.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const initialLogins = login;
  const controllers = [new AbortController(), new AbortController()];
  const run = index => verify(21, false, { taskId: name + index, ...(index && second) }, controllers[index].signal)
    .catch(error => { assert.equal(error.name, "AbortError"); return [0, ""]; });
  try {
    const first = run(0);
    await until(() => group.requests === 1);
    if (serial) {
      group.release.resolve();
      await first;
    }
    if (deny) assert.deepEqual(await verify(21, true, { taskId: "denied" }), [422, "", "binding"]);
    const next = run(1);
    await until(() => group.opened === 2);
    assert.equal(group.authorizations.size, deny ? 3 : 2);
    for (const index of cancel) {
      controllers[index].abort();
      await until(() => group.authorizations.get(name + index).aborted);
    }
    if (cancel.length === 2) await until(() => group.closed === 2);
    group.release.resolve();
    const responses = await Promise.all([first, next]);
    await until(() => group.closed === 2);
    const ready = responses.filter(([code]) => code === 200).length;
    assert.equal(login - initialLogins, ready);
    assert.equal(group.live, ready);
    assert.equal(group.api, ready);
    assert.equal(group.opened, 2);
    assert.deepEqual([group.requests, ...responses.map(([code]) => code)], expected, name);
    const tasks = responses.map(([code, body], index) => {
      const proof = group.proofs.get(name + index);
      if (!code) {
        assert.equal(proof, undefined);
        return { cancelled: true };
      }
      if (code === 200) {
        assert.deepEqual(JSON.parse(body), { sha, count: 1 });
        assert.equal(proof.versionMatch, true);
        assert.equal(proof.fieldsMatch, true);
      } else {
        assert.equal(body, "");
        assert.equal(proof.fieldsMatch, undefined);
      }
      return { code, reason: proof.reason, versionMatch: proof.versionMatch, fieldsMatch: proof.fieldsMatch };
    });
    revisionChecks[name] = { requests: group.requests, logins: login - initialLogins, live: group.live, api: group.api, tasks };
  } finally {
    group.release.resolve();
    probes = undefined;
  }
}

async function checkRevisions() {
  served = sha;
  redirect = "/shell-9";
  await pair("serial", [2, 200, 200], { serial: true });
  await pair("parallel", [1, 200, 200]);
  await pair("deniedCaller", [1, 200, 200], { deny: true });
  await pair("pending", [1, 202, 202], { status: 202 });
  await pair("differentProject", [2, 200, 200], { second: { projectId: 23 } });
  await pair("differentCommit", [2, 200, 202], { second: { sha: "c".repeat(40) } });
  await pair("differentBranch", [2, 200, 200], { second: { sourceBranch: "another" } });
  await pair("cookie", [2, 202, 200], { status: 202, headers: { "set-cookie": "probe=one; Secure; Path=/" } });
  await pair("private", [2, 202, 200], { status: 202, headers: { "cache-control": "private" } });
  await pair("redirect", [2, 422, 200], { status: 302, headers: { location: "/auth/start" } });
  await pair("cancelFirst", [1, 0, 200], { cancel: [0] });
  await pair("cancelSecond", [1, 200, 0], { cancel: [1] });
  await pair("cancelBoth", [1, 0, 0], { cancel: [0, 1] });
  await pair("upstreamUnavailable", [2, 422, 200], { status: 503 });
  await pair("disconnect", [2, 422, 200], { disconnect: true });
  await pair("afterDisconnect", [1, 200, 200]);
}

async function checkPreviews() {
  assert.deepEqual(await verify(19, true, { sourceBranch: "wrong" }), [422, "", "binding"]);
  assertTimings(["binding"], "binding");
  assert.deepEqual(await verify(19, true, { taskId: "task-two" }), [422, "", "binding"]);
  assert.equal(launches, 0);
  assert.deepEqual(await verify(), [202, ""]);
  assert.equal(latestProof.reason, "version_mismatch");
  assert.equal(latestProof.loginMs, null);
  assert.deepEqual(await verify(18), [202, ""]);
  const probe = ["binding", "browser", "probe"];
  assertTimings(probe);
  assert.equal(login, 0);
  served = sha;
  assert.deepEqual(await verify(), [200, JSON.stringify({ sha, count: 2 })]);
  assert.equal(login, 1);
  redirect = "/site-90/another-project";
  assert.deepEqual(await verify(17, true), [422, "", "login"]);
  assert.equal(login, 2);
  redirect = "/shell-9";
  const navigation = [...probe, "setup", "navigate"];
  const signedIn = [...navigation, "login"];
  // The default policy reloads even when the sign-in return has the exact preview path.
  shellLoads = 0;
  rejectShellAt = 1;
  assert.deepEqual(await verify(18, true), [422, "", "navigation"]);
  assertTimings(navigation, "navigate");
  shellLoads = 0;
  rejectShellAt = 3;
  assert.deepEqual(await verify(18, true), [422, "", "navigation"]);
  assertTimings([...signedIn, "reload"], "reload");
  shellLoads = 0;
  rejectShellAt = undefined;
  assert.deepEqual(await verify(18), [200, JSON.stringify({ sha, count: 1 })]);
  assert.equal(shellLoads, 3);
  assertTimings([...signedIn, "reload", "check", "revision"]);
  overlap = Promise.withResolvers();
  setTimeout(overlap.reject, 15_000, new Error("Checks did not overlap")).unref();
  const ok = [200, JSON.stringify({ sha, count: 1 })];
  assert.deepEqual(await Promise.all([verify(18), verify(18)]), [ok, ok]);
  overlap = undefined;
  assetStatus = 302;
  assert.deepEqual(await verify(18, true), [422, "", "revision"]);
  assetStatus = 304;
  shellLoads = 0;
  assert.deepEqual(await verify(21), ok);
  assert.equal(shellLoads, 2, "the sign-in return already loaded the shell");
  const compared = [...signedIn, "check", "compare", "revision"];
  assertTimings(compared);
  const step = latestProof.step;
  assert.match(step, /^[a-f0-9]{64}$/);
  assert.equal(latestProof.compareMs, undefined);
  assert.deepEqual(await verify(21, true, {}, undefined, "0".repeat(64)), [422, "", "binding"]);
  assertTimings(["binding"], "binding");
  timeoutAt = "check";
  assert.deepEqual(await verify(21, true, {}, undefined, step), [422, "", "check"]);
  assertTimings([...signedIn, "check"], "check", true);
  timeoutAt = "compare";
  assert.deepEqual(await verify(21, true), [422, "", "api"]);
  assertTimings(compared, "compare", true);
  assert.equal(latestProof.step, step);
  timeoutAt = undefined;
  requestAfterLogin = false;
  assert.deepEqual(await verify(21, true), [422, "", "api"]);
  requestAfterLogin = true;
  await checkRevisions();
  redirect = "/auth/landing";
  assert.deepEqual(await verify(21), ok);
  assertTimings([...compared, "reload"]);
  redirect = "/shell-9";
  child = "a".repeat(40);
  assert.deepEqual(await verify(21), [422, ""]);
  assert.deepEqual(await verify(18), [422, ""]);
  mounted = false;
  assert.deepEqual(await verify(21, true), [422, "", "revision"]);
  assertTimings(compared, "revision");
  assert.deepEqual(await verify(18), [422, ""]);
  redirect = "/site-9/";
  requestAfterLogin = false;
  assert.deepEqual(await verify(20, true), [422, "", "api"]);
  assert.equal(latestProof.reason, "api_unavailable");
  assert.equal(latestProof.apiMs, null);
  assert.deepEqual(await verify(22), ok);
  assert.equal(latestProof.loginMs, null);
  requestAfterLogin = true;
  assert.deepEqual(await verify(20), ok);
  assert.equal(latestProof.apiRef, 2);
  assert.equal(latestProof.apiAvailable, true);
  assert.equal(latestProof.fieldsMatch, true);
  assert.equal(latestProof.totalMatches, undefined);
  assert.equal(latestProof.versionMatch, true);
  assert.ok(Number.isInteger(latestProof.pageMs) && Number.isInteger(latestProof.loginMs));
  for (refreshAt of ["check", "compare"]) {
    assert.deepEqual(await verify(20, true), [422, "", "api"]);
    assert.equal(latestProof.reason, "api_unavailable");
    assert.equal(latestProof.fieldsMatch, undefined);
    assert.equal(latestProof.apiAvailable, undefined);
    assert.equal(latestProof.apiMs, undefined);
  }
  refreshAt = undefined;
  rows = ["private-row"];
  assert.deepEqual(await verify(20, true), [422, "", "api"]);
  assert.equal(latestProof.reason, "comparison_failed");
  assert.equal(latestProof.fieldsMatch, false);
  assert.doesNotMatch(JSON.stringify(latestProof), /private-row|api\/items|temporary|https:/);
  rows = [];
  assert.deepEqual(await verify(20, true), [422, "", "api"]);
  assert.equal(latestProof.reason, "empty_data");
  for (const [status, reason] of [[404, "route_missing"], [403, "access_denied"]]) {
    apiStatus = status;
    assert.deepEqual(await verify(20, true), [422, "", "api"]);
    assert.equal(latestProof.reason, reason);
  }
  assert.equal(outside, 0);
  assert.equal(browser.contexts().length, 0);
  assert.deepEqual(await verify(19), ok);
  assert.equal(activeScope.aborted, true);
  account = "failed";
  assert.deepEqual(await verify(19, true), [422, "", "login"]);
  assertTimings(["binding", "browser", "setup", "navigate", "login"], "login");
  account = "two";
  assert.deepEqual(await verify(19), ok);
  assert.equal(browser.contexts().length, 0);
  const before = launches;
  const [held, other] = await Promise.all([pool.newContext({}), pool.newContext({})]);
  await other.close();
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(browser.isConnected(), true);
  const closed = once(browser, "disconnected", { signal: AbortSignal.timeout(8000) });
  await held.close();
  await closed;
  assert.deepEqual(await verify(19), ok);
  assert.equal(launches, before + 1);
}

try {
  if (process.argv[2] === "--revisions") {
    await checkRevisions();
    console.log(JSON.stringify(revisionChecks));
  } else {
    await checkPreviews();
  }
} finally {
  verifier.close();
  site.close();
  await browser?.close();
}
