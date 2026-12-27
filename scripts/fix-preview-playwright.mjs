import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

function matchesRevision(html, sha, proof) {
  const markers = [...html.matchAll(/<meta\s+name="ci-commit-sha"\s+content="([a-f0-9]{40})"\s*\/?>/g)];
  if (markers.length !== 1) {
    proof.reason = "build_pending";
    return false;
  }
  if (markers[0][1] !== sha) {
    proof.reason = "version_mismatch";
    proof.versionMatch = false;
    return false;
  }
  return true;
}

function statusReason(status) {
  if (status === 404) return "route_missing";
  if (status === 401 || status === 403) return "access_denied";
  if (status === 202) return "build_pending";
}

async function readRevision(context, url, sha) {
  const response = await context.request.get(url, { maxRedirects: 0, headers: { "cache-control": "no-cache" } });
  try {
    const code = response.status(), headers = response.headers();
    const facts = {};
    const status = code !== 200 ? statusReason(code) ?? "navigation_failed"
      : matchesRevision(await response.text(), sha, facts) ? "ready" : facts.reason;
    const share = (code === 202 || (code === 200 && /^text\/html(?:\s*;|$)/i.test(headers["content-type"] ?? ""))) &&
      !["set-cookie", "location", "www-authenticate"].some(key => Object.hasOwn(headers, key)) &&
      !/\b(?:private|no-store)\b/i.test(headers["cache-control"] ?? "") &&
      !/(?:\*|cookie|authorization)/i.test(headers.vary ?? "");
    return { status, share };
  } finally {
    await response.dispose();
  }
}

// Only concurrent, independently authorized callers see the same anonymous status.
// A private result or transport error belongs to the initiating request alone.
async function revisionStatus(probes, key, signal, read) {
  if (!key) return (await read(signal)).status;
  let probe = probes.get(key), own;
  if (!probe) {
    probe = { controller: new AbortController(), readers: 0 };
    probes.set(key, probe);
    const response = read(probe.controller.signal);
    own = response.then(result => result.status);
    probe.status = response.then(result => result.share ? result.status : undefined, () => undefined).finally(() => {
      if (probes.get(key) === probe) probes.delete(key);
    });
  }
  probe.readers++;
  const cancelled = Promise.withResolvers();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const status = await Promise.race([own ?? probe.status, cancelled.promise]);
    signal.throwIfAborted();
    if (status) return status;
  } finally {
    signal.removeEventListener("abort", abort);
    if (--probe.readers === 0 && probes.get(key) === probe) {
      probes.delete(key);
      probe.controller.abort();
    }
  }
  return (await read(signal)).status;
}

// Only the verifier sees the response or business data. The trusted module
// compares the actual page and API, and returns an aggregate for this attempt.
async function compareApi(project, page, state, response, proof) {
  if (!response || !response.ok() || response.status() === 202 || await response.finished()) {
    proof.reason = statusReason(response?.status()) ?? "api_unavailable";
    throw new Error("API unavailable");
  }
  const elapsed = response.request().timing().responseEnd;
  if (Number.isFinite(elapsed) && elapsed >= 0) proof.apiMs = Math.round(elapsed);
  proof.apiAvailable = true;
  if (response.status() === 204) {
    proof.reason = "empty_data";
    throw new Error("Empty API response");
  }
  const result = await project.compare(page, state, response);
  if (typeof result?.empty !== "boolean" || Object.keys(result).some(key =>
      !["empty", "totalMatches", "fieldsMatch"].includes(key) || typeof result[key] !== "boolean")) {
    throw new Error("Invalid comparison");
  }
  if (result.empty) proof.reason = "empty_data";
  else {
    if (typeof result.fieldsMatch === "boolean") proof.fieldsMatch = result.fieldsMatch;
    if (typeof result.totalMatches === "boolean") proof.totalMatches = result.totalMatches;
    if (result.fieldsMatch === false || result.totalMatches === false) proof.reason = "comparison_failed";
    else if (result.fieldsMatch !== true && result.totalMatches !== true) proof.reason = "api_unavailable";
  }
  if (proof.reason) throw new Error("Comparison failed");
}

// This process and the project checks live outside the task and its checkout.
async function verify(browser, probes, project, { projectId, taskId, sourceBranch, iid, previewUrl, sha }, signal, setStage, proof, expectedStep) {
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
  const apiPath = project.apiPath?.replace("{iid}", String(iid));
  if (apiPath !== undefined || project.compare !== undefined) {
    const location = new URL(apiPath, preview);
    const index = (project.paths ?? []).findIndex(path => within(location, path));
    if (typeof project.compare !== "function" || !apiPath || !allowed(location) || index < 0 ||
        location.href !== preview.origin + apiPath || location.pathname !== apiPath) throw new Error("Invalid API binding");
    proof.apiRef = index + 1;
  }
  const reuseLanding = project.reuseLoginLanding === true;
  if (reuseLanding && (!revisionPath || !project.login || !apiPath)) throw new Error("Incomplete login landing checks");
  const steps = [projectId, previewUrl, paths, apiPath, !!project.login];
  if (reuseLanding) steps.push("login-landing");
  proof.step = createHash("sha256").update(JSON.stringify(steps)).digest("hex");
  if (expectedStep !== undefined && expectedStep !== proof.step) throw new Error("Preview changed");
  if (project.authorize && await project.authorize({ projectId, taskId, sourceBranch, iid, previewUrl, sha, signal }) !== true) {
    throw new Error("Preview unavailable");
  }
  signal.throwIfAborted();
  setStage("browser");
  const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
  let closing, probing = false;
  const close = () => closing ??= context.close().catch(() => undefined);
  const release = () => probing ? undefined : close();
  signal.addEventListener("abort", release, { once: true });
  try {
    signal.throwIfAborted();
    let stale = false, denied = false, matched = false, observed = false;
    let authenticated = !project.login;
    if (revisionPath) {
      setStage("navigation", "probe");
      const key = revisionPath === apiPath ? undefined : JSON.stringify([projectId, iid, sourceBranch, sha, revisionPath, proof.step]);
      const status = await revisionStatus(probes, key, signal, async owner => {
        // This context is still empty. Keep only its anonymous GET alive if
        // its caller leaves while another task is waiting for that GET.
        probing = true;
        owner.addEventListener("abort", close, { once: true });
        try {
          owner.throwIfAborted();
          return await readRevision(context, preview.origin + revisionPath, sha);
        } finally {
          probing = false;
          owner.removeEventListener("abort", close);
          if (signal.aborted) await close();
        }
      });
      signal.throwIfAborted();
      if (status !== "ready") {
        proof.reason = status;
        if (status === "version_mismatch") proof.versionMatch = false;
        if (status === "build_pending" || status === "version_mismatch") return;
        throw new Error("Revision unavailable");
      }
      matched = true;
    }
    setStage("navigation", "setup");
    const page = await context.newPage();
    let apiRequest, apiResponse, loginFailure;
    let signingIn = false;
    // A refresh supersedes the previous result even if it fails or is cancelled.
    page.on("request", request => {
      if (!apiPath || !authenticated || !["fetch", "xhr"].includes(request.resourceType())) return;
      const url = new URL(request.url());
      if (url.pathname !== apiPath || !allowed(url)) return;
      apiRequest = request;
      apiResponse = undefined;
      // Null means no matching request ran. A failed request has no measured response.
      if (proof.apiMs === null) delete proof.apiMs;
    });
    page.on("response", response => {
      const url = new URL(response.url());
      if (!allowed(url)) return;
      if (signingIn && response.request().isNavigationRequest()) loginFailure = statusReason(response.status());
      if (response.request() === apiRequest) apiResponse = response;
    });
    // Playwright routes see only the first URL of a redirected navigation.
    // Chromium pauses each hop, including an SSO form submission and its redirects.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Fetch.enable", { patterns: [{ resourceType: "Document" }] });
    cdp.on("Fetch.requestPaused", async ({ requestId, request, responseStatusCode, responseErrorReason }) => {
      try {
        const url = new URL(request.url), document = !revisionPath && within(url, preview.pathname);
        if (!allowed(url) || (!matched && !document)) denied = true;
        if (!denied && document && responseStatusCode && (responseStatusCode < 300 || responseStatusCode >= 400)) {
          if (responseStatusCode !== 200) {
            proof.reason = statusReason(responseStatusCode) ?? "navigation_failed";
            stale = true;
          } else {
            const { body, base64Encoded } = await cdp.send("Fetch.getResponseBody", { requestId });
            const html = base64Encoded ? Buffer.from(body, "base64").toString() : body;
            if (!matchesRevision(html, sha, proof)) stale = true;
            else matched = true;
          }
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
        if (checkRevision && (response.status() !== 200 || !matchesRevision(await response.text(), sha, proof))) {
          if (response.status() !== 200) proof.reason = statusReason(response.status()) ?? "navigation_failed";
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
    setStage("navigation", "navigate");
    try {
      const landing = await page.goto(previewUrl, { waitUntil: "domcontentloaded" });
      if (landing && !landing.ok()) {
        proof.reason = statusReason(landing.status()) ?? "navigation_failed";
        throw new Error("Navigation failed");
      }
    } catch (error) {
      if (stale && !denied && ["build_pending", "version_mismatch"].includes(proof.reason)) return;
      throw error;
    }
    if (denied || stale || !matched) throw new Error("Missing preview revision");
    let state;
    if (project.login) {
      setStage("login");
      signingIn = true;
      try {
        state = await project.login(page);
        if (loginFailure) throw new Error("Authorization failed");
        authenticated = true;
      } catch (error) {
        if (loginFailure) proof.reason = loginFailure;
        throw error;
      } finally {
        signingIn = false;
      }
    }
    if (revisionPath && project.login) {
      // Reuse only the exact SSO return page. We still require a fresh revision request and API comparison below.
      const current = new URL(page.url());
      if (!reuseLanding || !allowed(current) || current.pathname !== preview.pathname) {
        setStage("navigation", "reload");
        const landing = await page.goto(previewUrl, { waitUntil: "domcontentloaded" });
        if (landing && !landing.ok()) {
          proof.reason = statusReason(landing.status()) ?? "navigation_failed";
          throw new Error("Navigation failed");
        }
      }
    }
    setStage("check");
    let count;
    try {
      count = await project.check(page, state) ?? 1;
    } catch (error) {
      if (apiRequest && !apiResponse?.ok()) {
        setStage("api", "check");
        proof.reason = statusReason(apiResponse?.status()) ?? "api_unavailable";
      }
      throw error;
    }
    const checkedRequest = apiRequest;
    let comparisonError;
    if (apiPath) {
      setStage("api", "compare");
      try {
        await compareApi(project, page, state, apiResponse, proof);
      } catch (error) {
        comparisonError = error instanceof Error ? error : new Error("API check failed");
      }
    }
    setStage("revision");
    const url = new URL(page.url());
    if (denied || stale || !allowed(url) || !within(url, preview.pathname) ||
        (revisionPath ? !observed : await page.locator('head meta[name="ci-commit-sha"]').getAttribute("content", { timeout: 3000 }) !== sha)) {
      delete proof.fieldsMatch;
      delete proof.totalMatches;
      if (denied) proof.reason = "binding_changed";
      else if (stale) proof.reason = proof.versionMatch === false ? "version_mismatch" : "build_pending";
      else proof.reason = "revision_unknown";
      throw new Error("Invalid preview page");
    }
    if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid check count");
    proof.versionMatch = true;
    if (checkedRequest !== apiRequest) {
      delete proof.fieldsMatch;
      delete proof.totalMatches;
      delete proof.apiMs;
      delete proof.apiAvailable;
      proof.reason = "api_unavailable";
      comparisonError ??= new Error("API check failed");
    }
    if (comparisonError) {
      setStage("api", "compare");
      throw comparisonError;
    }
    return { sha, count };
  } finally {
    setStage(); // Stop the last operation before context teardown.
    signal.removeEventListener("abort", release);
    await release();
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
  const probes = new Map();
  return createServer(async (request, response) => {
    const controller = new AbortController();
    let stage = "binding", step = stage, deadline;
    const proof = { v: 1, loginMs: null, pageMs: null, apiMs: null };
    // Socket diagnostics stay separate from the strict v1 proof and the retry fingerprint.
    const timings = { v: 1 };
    let since = performance.now();
    const setStage = (next, detail = next) => {
      if (since === undefined) return;
      const now = performance.now();
      const elapsed = Math.round(now - since);
      // A failed comparison can be reported after revision verification. Keep its actual interval.
      timings[step + "Ms"] ??= elapsed;
      const key = stage === "login" ? "loginMs" : stage === "browser" ? "browserMs"
        : ["navigation", "check", "revision"].includes(stage) ? "pageMs" : null;
      if (key) proof[key] = (proof[key] ?? 0) + elapsed;
      if (!next) {
        since = undefined;
        return;
      }
      since = now;
      stage = next;
      step = detail;
    };
    const finish = () => {
      setStage(); // Binding and browser startup may have failed before a context existed.
      response.setHeader("x-preview-proof", JSON.stringify(proof));
      response.setHeader("x-preview-timings", JSON.stringify(timings));
    };
    response.on("close", () => controller.abort());
    try {
      if (request.method !== "POST" || request.url !== "/verify") return response.writeHead(404).end();
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 8192) return response.writeHead(413).end();
      }
      const input = JSON.parse(body);
      deadline = AbortSignal.timeout(120_000);
      const signal = AbortSignal.any([controller.signal, deadline]);
      const result = await verify(browser, probes, projects[input.projectId], input, signal, setStage, proof, request.headers["x-preview-step"]);
      signal.throwIfAborted();
      finish();
      if (!result) return response.writeHead(202).end();
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      // Playwright and project assertion errors may contain URLs, cookies or API data.
      timings.failed = step;
      if (deadline?.aborted || (error instanceof Error && error.name === "TimeoutError")) timings.timeout = true;
      finish();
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
