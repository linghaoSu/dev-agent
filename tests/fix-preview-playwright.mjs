import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { loadPackagedPlaywrightChromium } from "/opt/ci-agent/playwright-browser-session.mjs";
import { previewServer } from "../scripts/fix-preview-playwright.mjs";

const sha = "b".repeat(40);
let served = "a".repeat(40), login = 0, outside = 0, redirect = "/site-9/";
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
  "-keyout", "/tmp/key", "-out", "/tmp/cert"], { stdio: "ignore" });
const site = createServer({ key: readFileSync("/tmp/key"), cert: readFileSync("/tmp/cert") }, (req, res) => {
  if (req.url === "/site-9") return res.writeHead(301, { location: "/site-9/" }).end();
  if (req.url === "/site-9/") {
    return res.writeHead(200, { "content-type": "text/html" }).end(
      '<head><meta name="ci-commit-sha" content="' + served + '"></head>' +
      '<body><button onclick="fetch(\'/api/items\').then(r=>r.json()).then(rows=>document.querySelector(\'output\').textContent=rows.join())">Filter</button>' +
      '<output></output><img src="/site-90/other"></body>');
  }
  if (req.url === "/auth/start") {
    login++;
    return res.writeHead(302, { location: "/auth/finish" }).end();
  }
  if (req.url === "/auth/finish") return res.writeHead(302, { location: redirect, "set-cookie": "temporary=fixture; Secure; HttpOnly; Path=/" }).end();
  if (req.url === "/api/items" && req.headers.cookie === "temporary=fixture") {
    return res.writeHead(200, { "content-type": "application/json" }).end('["synthetic"]');
  }
  outside++;
  res.writeHead(403).end();
});
await once(site.listen(0, "127.0.0.1"), "listening");
const origin = "https://127.0.0.1:" + site.address().port;
const chromium = await loadPackagedPlaywrightChromium();
const browser = await chromium.launch({ channel: "chromium", chromiumSandbox: false });
const verifier = previewServer({
  // Only the loopback fixture uses a self-signed certificate.
  newContext: options => browser.newContext({ ...options, ignoreHTTPSErrors: true }),
}, { 17: {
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
} });
const socketPath = "/tmp/fix-preview.sock";
await once(verifier.listen(socketPath), "listening");
function verify() {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: "POST", path: "/verify" }, async res => {
      let body = "";
      for await (const chunk of res) body += chunk;
      resolve([res.statusCode, body]);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ projectId: 17, iid: 9, previewUrl: origin + "/site-9", sha }));
  });
}
try {
  assert.deepEqual(await verify(), [202, ""]);
  assert.equal(login, 0);
  served = sha;
  assert.deepEqual(await verify(), [200, JSON.stringify({ sha, count: 2 })]);
  assert.equal(login, 1);
  redirect = "/site-90/another-project";
  assert.deepEqual(await verify(), [422, ""]);
  assert.equal(login, 2);
  assert.equal(outside, 0);
  assert.equal(browser.contexts().length, 0);
} finally {
  verifier.close();
  site.close();
  await browser.close();
}
