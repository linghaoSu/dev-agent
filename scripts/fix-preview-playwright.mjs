import { createServer } from "node:http";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

function matchesRevision(html, sha) {
  const markers = [...html.matchAll(/<meta\s+name="ci-commit-sha"\s+content="([a-f0-9]{40})"\s*\/?>/g)];
  return markers.length === 1 && markers[0][1] === sha;
}

// This process and the project checks live outside the task and its checkout.
async function verify(browser, project, { projectId, taskId, sourceBranch, iid, previewUrl, sha }, signal, setStage) {
  if (!Number.isSafeInteger(projectId) || projectId < 1 ||
      typeof taskId !== "string" || !taskId || typeof sourceBranch !== "string" || !sourceBranch ||
      !Number.isSafeInteger(iid) || iid < 1 || !/^[a-f0-9]{40}$/.test(sha) ||
      !project.previewUrl.includes("{iid}") || project.previewUrl.replace("{iid}", String(iid)) !== previewUrl) {
    throw new Error("Invalid preview binding");
  }
  const preview = new URL(previewUrl);
  const revisionPath = project.revisionPath?.replace("{iid}", String(iid));
  if (project.revisionPath !== undefined && !project.revisionPath.includes("{iid}")) throw new Error("Invalid revision path");
  const paths = [preview.pathname, ...(revisionPath ? [revisionPath] : []), ...(project.paths ?? [])];
  if (preview.protocol !== "https:" || previewUrl !== preview.origin + preview.pathname ||
      paths.some(path => !/^\/[\w./~-]+$/.test(path) || new URL(path, preview).href !== preview.origin + path)) {
    throw new Error("Invalid preview scope");
  }
  const within = (url, path) => url.pathname === path || url.pathname.startsWith(path.endsWith("/") ? path : path + "/");
  const allowed = url => url.origin === preview.origin && !url.username && !url.password &&
    !/%(?:25|2f|5c|2e)/i.test(url.pathname) && paths.some(path => within(url, path));
  if (project.authorize && await project.authorize({ projectId, taskId, sourceBranch, iid, previewUrl, sha, signal }) !== true) {
    throw new Error("Preview unavailable");
  }
  signal.throwIfAborted();
  setStage("browser");
  const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
  const close = () => context.close().catch(() => undefined);
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    setStage("navigation");
    let stale = false, denied = false, matched = false, observed = false;
    let authenticated = !project.login;
    if (revisionPath) {
      // A shared shell only loads the MR's actual HTML after sign-in.
      const probe = await context.request.get(preview.origin + revisionPath, {
        maxRedirects: 0, headers: { "cache-control": "no-cache" },
      });
      try {
        if (probe.status() !== 200 || !matchesRevision(await probe.text(), sha)) return;
        matched = true;
      } finally {
        await probe.dispose();
      }
    }
    const page = await context.newPage();
    // Playwright routes see only the first URL of a redirected navigation.
    // Chromium pauses each hop, including an SSO form submission and its redirects.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] });
    cdp.on("Fetch.requestPaused", async ({ requestId, request, responseStatusCode, responseErrorReason }) => {
      try {
        const url = new URL(request.url), document = !revisionPath && within(url, preview.pathname);
        if (!allowed(url) || (!matched && !document)) denied = true;
        if (!denied && document && responseStatusCode && (responseStatusCode < 300 || responseStatusCode >= 400)) {
          const { body, base64Encoded } = await cdp.send("Fetch.getResponseBody", { requestId });
          const html = base64Encoded ? Buffer.from(body, "base64").toString() : body;
          if (responseStatusCode !== 200 || !matchesRevision(html, sha)) stale = true;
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
        const checkRevision = revisionPath === url.pathname && ["fetch", "xhr"].includes(request.resourceType());
        const afterLogin = authenticated;
        response = await route.fetch({ maxRedirects: 0 });
        // A cached shell asset may revalidate during the post-login reload.
        // A 304 has no new destination and still cannot prove a revision below.
        if (response.status() >= 300 && response.status() < 400 && response.status() !== 304) {
          denied = true;
          return await route.abort();
        }
        if (checkRevision && (response.status() !== 200 || !matchesRevision(await response.text(), sha))) {
          stale = true;
          return await route.abort();
        }
        await route.fulfill({ response });
        if (checkRevision && afterLogin) observed = true;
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
    if (denied || stale || !matched) throw new Error("Missing preview revision");
    setStage("login");
    const state = await project.login?.(page);
    if (revisionPath && project.login) {
      setStage("navigation");
      authenticated = true;
      await page.goto(previewUrl, { waitUntil: "domcontentloaded" });
    }
    setStage("check");
    const count = await project.check(page, state) ?? 1;
    setStage("revision");
    const url = new URL(page.url());
    if (denied || stale || !allowed(url) || !within(url, preview.pathname) ||
        (revisionPath ? !observed : await page.locator('head meta[name="ci-commit-sha"]').getAttribute("content", { timeout: 3000 }) !== sha)) {
      throw new Error("Invalid preview page");
    }
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid check count");
    return { sha, count };
  } finally {
    signal.removeEventListener("abort", close);
    await close();
  }
}

// Share Chromium startup, never the context or the authenticated page.
export function idlePreviewBrowser(launch, idleMs = 60_000) {
  let current, idle, active = 0;
  function release() {
    if (--active || !current) return;
    idle = setTimeout(() => {
      const previous = current;
      current = undefined;
      void previous.then(browser => browser.close()).catch(() => undefined);
    }, idleMs);
    idle.unref();
  }
  return {
    async newContext(options) {
      clearTimeout(idle);
      active++;
      try {
        if (!current) {
          const opening = launch();
          current = opening;
          const forget = () => {
            if (current !== opening) return;
            clearTimeout(idle);
            current = undefined;
          };
          opening.then(browser => browser.once("disconnected", forget), forget);
        }
        const context = await (await current).newContext(options);
        context.once("close", release);
        return context;
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}

export function previewServer(browser, projects) {
  return createServer(async (request, response) => {
    const controller = new AbortController();
    let stage = "binding";
    response.on("close", () => controller.abort());
    try {
      if (request.method !== "POST" || request.url !== "/verify") return response.writeHead(404).end();
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 8192) return response.writeHead(413).end();
      }
      const input = JSON.parse(body);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
      const result = await verify(browser, projects[input.projectId], input, signal, value => { stage = value; });
      signal.throwIfAborted();
      if (!result) return response.writeHead(202).end();
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch {
      // Playwright and project assertion errors may contain URLs, cookies or API data.
      response.writeHead(422, { "x-preview-stage": stage }).end();
    }
  });
}

if (import.meta.main) {
  const [, , socket, modulePath] = process.argv;
  if (!isAbsolute(socket) || !isAbsolute(modulePath)) throw new Error("Expected absolute socket and checks paths");
  process.umask(0o077);
  const { default: projects } = await import(pathToFileURL(modulePath).href);
  const { chromium } = createRequire(new URL("../docker/playwright-runtime/package.json", import.meta.url))("playwright-core");
  const browser = idlePreviewBrowser(() => chromium.launch({
    channel: "chromium", chromiumSandbox: true, env: { HOME: process.env.HOME, PATH: process.env.PATH },
  }));
  previewServer(browser, projects).listen(socket);
}
