import { createServer } from "node:http";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

// This process and the project checks live outside the task and its checkout.
async function verify(browser, project, { iid, previewUrl, sha }, signal) {
  if (!Number.isSafeInteger(iid) || iid < 1 || !/^[a-f0-9]{40}$/.test(sha) ||
      !project.previewUrl.includes("{iid}") || project.previewUrl.replace("{iid}", String(iid)) !== previewUrl) {
    throw new Error("Invalid preview binding");
  }
  const preview = new URL(previewUrl);
  const paths = [preview.pathname, ...(project.paths ?? [])];
  if (preview.protocol !== "https:" || previewUrl !== preview.origin + preview.pathname ||
      paths.some(path => !/^\/[\w./~-]+$/.test(path) || new URL(path, preview).href !== preview.origin + path)) {
    throw new Error("Invalid preview scope");
  }
  const within = (url, path) => url.pathname === path || url.pathname.startsWith(path.endsWith("/") ? path : path + "/");
  const allowed = url => url.origin === preview.origin && !url.username && !url.password &&
    !/%(?:25|2f|5c|2e)/i.test(url.pathname) && paths.some(path => within(url, path));
  const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
  const close = () => context.close().catch(() => undefined);
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    let stale = false, denied = false, matched = false;
    const page = await context.newPage();
    // Playwright routes see only the first URL of a redirected navigation.
    // Chromium pauses each hop, including an SSO form submission and its redirects.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] });
    cdp.on("Fetch.requestPaused", async ({ requestId, request, responseStatusCode, responseErrorReason }) => {
      try {
        const url = new URL(request.url), document = within(url, preview.pathname);
        if (!allowed(url) || (!matched && !document)) denied = true;
        if (!denied && document && responseStatusCode && (responseStatusCode < 300 || responseStatusCode >= 400)) {
          const { body, base64Encoded } = await cdp.send("Fetch.getResponseBody", { requestId });
          const html = base64Encoded ? Buffer.from(body, "base64").toString() : body;
          const markers = [...html.matchAll(/<meta\s+name="ci-commit-sha"\s+content="([a-f0-9]{40})"\s*\/?>/g)];
          if (responseStatusCode !== 200 || markers.length !== 1 || markers[0][1] !== sha) stale = true;
          else matched = true;
        }
        if (denied || stale || responseErrorReason) {
          await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
        } else {
          await cdp.send("Fetch.continueRequest", { requestId, ...(!responseStatusCode && { interceptResponse: document }) });
        }
      } catch {
        denied = true;
        await close();
      }
    });
    await context.routeWebSocket("**/*", socket => socket.close());
    await context.route("**/*", async route => {
      const request = route.request(), url = new URL(request.url());
      if (!allowed(url)) {
        if (request.isNavigationRequest()) denied = true;
        return route.abort();
      }
      if (request.isNavigationRequest()) {
        // A popup or subframe does not own the page's interception session.
        try {
          if (request.frame() !== page.mainFrame()) return route.abort();
        } catch {
          return route.abort();
        }
        return route.continue();
      }
      let response;
      try {
        response = await route.fetch({ maxRedirects: 0 });
        if (response.status() >= 300 && response.status() < 400) {
          denied = true;
          return await route.abort();
        }
        await route.fulfill({ response });
      } catch {
        await route.abort().catch(() => undefined);
      } finally {
        await response?.dispose().catch(() => undefined);
      }
    });
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame() && !allowed(new URL(frame.url()))) denied = true;
    });
    try {
      await page.goto(previewUrl, { waitUntil: "domcontentloaded" });
    } catch (error) {
      if (stale && !denied) return;
      throw error;
    }
    const current = async () => {
      const url = new URL(page.url());
      if (denied || stale || !matched || !allowed(url) || !within(url, preview.pathname) ||
          await page.locator('head meta[name="ci-commit-sha"]').getAttribute("content", { timeout: 3000 }) !== sha) {
        throw new Error("Invalid preview page");
      }
    };
    if (denied || stale || !matched) throw new Error("Missing preview revision");
    await project.login?.(page);
    const count = await project.check(page) ?? 1;
    await current();
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid check count");
    return { sha, count };
  } finally {
    signal.removeEventListener("abort", close);
    await close();
  }
}

export function previewServer(browser, projects) {
  return createServer(async (request, response) => {
    const controller = new AbortController();
    response.on("close", () => controller.abort());
    try {
      if (request.method !== "POST" || request.url !== "/verify") return response.writeHead(404).end();
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 8192) return response.writeHead(413).end();
      }
      const input = JSON.parse(body);
      const result = await verify(browser, projects[input.projectId], input, controller.signal);
      if (!result) return response.writeHead(202).end();
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch {
      // Playwright and project assertion errors may contain URLs, cookies or API data.
      response.writeHead(422).end();
    }
  });
}

if (import.meta.main) {
  const [, , socket, modulePath] = process.argv;
  if (!isAbsolute(socket) || !isAbsolute(modulePath)) throw new Error("Expected absolute socket and checks paths");
  process.umask(0o077);
  const { default: projects } = await import(pathToFileURL(modulePath).href);
  const { chromium } = createRequire(new URL("../docker/playwright-runtime/package.json", import.meta.url))("playwright-core");
  const browser = await chromium.launch({ channel: "chromium", chromiumSandbox: true, env: { HOME: process.env.HOME, PATH: process.env.PATH } });
  previewServer(browser, projects).listen(socket);
}
