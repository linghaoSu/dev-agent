#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const remote = process.env.SELENIUM_REMOTE_URL ?? "http://selenium:4444/wd/hub";
const command = process.argv[2] ?? "status";
const sessionName = process.env.BROWSER_SESSION_ID ?? `session-${Date.now()}`;
const readyTimeoutMs = Number(process.env.SELENIUM_READY_TIMEOUT_MS ?? 15000);

/** W3C element reference key; older drivers still answer with the legacy one. */
const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";
const LEGACY_ELEMENT_KEY = "ELEMENT";

/**
 * Read lazily rather than at import time: an in-process caller (the unit tests)
 * must be able to point BROWSER_TASK_ARTIFACT_DIR at a fresh temp dir per case.
 * For the CLI this is equivalent — the process reads it once either way.
 */
function artifactRoot() {
  return process.env.BROWSER_TASK_ARTIFACT_DIR;
}

/**
 * Recording defaults to ON. runner-options.ts only injects
 * BROWSER_RECORDING_ENABLED when `config.browserRecordingEnabled !== undefined`,
 * so an absent (or empty) value must preserve today's recording behaviour;
 * only an explicit off-ish value disables it.
 */
export function recordingEnabled(raw = process.env.BROWSER_RECORDING_ENABLED) {
  if (raw === undefined || raw === null || raw === "") {
    return true;
  }
  return !["0", "false", "no", "off"].includes(String(raw).trim().toLowerCase());
}

export function sessionCapabilities(profileDir, recording = recordingEnabled()) {
  return {
    browserName: "chrome",
    acceptInsecureCerts: true,
    // Always explicit, never omitted. The pinned Grid's video sidecar treats an
    // ABSENT se:recordVideo as "record" and only an explicit false as "don't",
    // so omitting the key on the disabled path left recording on and produced
    // orphan videos nobody moves into artifacts.
    "se:recordVideo": recording,
    "goog:chromeOptions": {
      args: chromeArguments(profileDir),
    },
  };
}

export function parseCommandArgs(commandName, argv) {
  const wantsShot = argv.at(-1) === "--shot"
    && (commandName === "click" || (commandName === "fill" && argv.length > 2));
  return {
    positionals: wantsShot ? argv.slice(0, -1) : argv,
    wantsShot,
  };
}

const { positionals, wantsShot } = parseCommandArgs(command, process.argv.slice(3));
const arg = positionals[0];

const COMMANDS = [
  "status", "resource", "start", "open", "shot", "end", "text", "eval", "click", "fill",
  // Design-verification set: drive states, observe computed results, shape the
  // environment, capture, and mock network via CDP.
  "inspect", "hover", "focus", "press", "select", "scroll", "force-state", "wait", "attrs",
  "console", "dom", "url", "title", "resize", "cookie", "storage", "mock",
  // Hidden: detached holders for CDP state that only lives while a CDP
  // connection stays open. Spawned by mock / force-state / resize --dpr.
  "mock-daemon", "pseudo-daemon", "dpr-daemon",
];
// Commands whose FIRST positional is mandatory (selector, key, sub-command,
// size or fixture path). `dom`, `shot`, `console` take an optional argument and
// `url` / `title` take none, so they are deliberately absent.
const NEEDS_SELECTOR = [
  "open", "text", "eval", "click", "fill",
  "inspect", "hover", "focus", "press", "select", "scroll", "force-state", "wait", "attrs",
  "resize", "cookie", "storage", "mock",
];
async function main() {
  if (command === "status") {
    console.log(JSON.stringify(await wd("GET", "/status"), null, 2));
    return;
  }
  if (command === "resource") {
    await recordResource(process.argv[3], process.argv[4], process.argv.slice(5).join(" "));
    return;
  }
  if (!COMMANDS.includes(command)) {
    usage();
  }
  // An empty first argument is never meaningful: `open ""` used to slip past a
  // `=== undefined` check and then skip navigation (the guard below is falsy,
  // not undefined), so it screenshotted whatever page was already open and
  // exited 0 — an error page recorded as a passing validation.
  if (NEEDS_SELECTOR.includes(command) && !arg) {
    usage();
  }
  // `fill`'s VALUE, by contrast, is legitimately empty: that is how a field is
  // cleared. Only `undefined` (argument omitted) is a usage error here.
  if (command === "fill" && positionals[1] === undefined) {
    usage();
  }
  if (!artifactRoot()) {
    console.error("BROWSER_TASK_ARTIFACT_DIR is required for browser artifacts");
    process.exit(2);
  }

  if (command === "end") {
    await endSession();
    return;
  }
  if (command === "mock-daemon") {
    await runMockDaemon(positionals[0], positionals[1], positionals[2], positionals[3]);
    return;
  }
  if (command === "pseudo-daemon") {
    await runPseudoDaemon(positionals[0], positionals[1], positionals[2], positionals[3], positionals[4]);
    return;
  }
  if (command === "dpr-daemon") {
    await runDprDaemon(positionals[0], positionals[1], positionals[2], positionals[3], positionals[4], positionals[5]);
    return;
  }
  if (command === "mock" && arg === "--clear") {
    // Clearing must not create a fresh browser session as a side effect: use
    // whatever session state is already on disk.
    await clearMock((await candidateSessions())[0]);
    return;
  }

  const session = await ensureSession();
  if (command in commandHandlers) {
    await commandHandlers[command](session, positionals);
    return;
  }
  if ((command === "start" || command === "open") && arg) {
    await navigate(session.seleniumSessionId, arg);
  }
  if (command === "start") {
    await appendTimeline(session, timelineEntry(session, { action: "start", url: arg }));
    console.log(JSON.stringify(session, null, 2));
    return;
  }
  if (command === "open") {
    await waitForReady(session.seleniumSessionId);
    await sleep(Number(process.env.SELENIUM_OPEN_WAIT_MS ?? 500));
    const result = await capture(session, `open ${arg}`, arg);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "text") {
    // Printed raw, not JSON: this string is the whole assertion target, so an
    // agent can compare `$(ci-agent-selenium text .title)` directly.
    console.log(await readText(session.seleniumSessionId, arg));
    return;
  }
  if (command === "eval") {
    // Printed as compact JSON so "" / null / 0 / false stay distinguishable and
    // the output is always parseable with a single JSON.parse.
    console.log(JSON.stringify(await evaluateScript(session.seleniumSessionId, positionals.join(" "))));
    return;
  }
  if (command === "click" || command === "fill") {
    const value = command === "fill" ? positionals.slice(1).join(" ") : undefined;
    console.log(JSON.stringify(await interact(session, command, arg, value, wantsShot), null, 2));
    return;
  }
  await runShot(session, positionals);
}

export function noSuchElement(selector) {
  const error = new Error(`element not found: ${selector}`);
  error.webdriverError = "no such element";
  return error;
}

export async function findElement(sessionId, selector, request = wd) {
  let element;
  try {
    element = await request("POST", `/session/${sessionId}/element`, {
      using: "css selector",
      value: selector,
    });
  } catch (error) {
    // A real Grid answers a miss with HTTP 404, so the friendly message has to
    // be synthesised here; anything else (dead session, Grid down) must survive.
    if (error?.webdriverError === "no such element") {
      throw noSuchElement(selector);
    }
    throw error;
  }
  const elementId = element?.[ELEMENT_KEY] ?? element?.[LEGACY_ELEMENT_KEY];
  if (!elementId) {
    throw noSuchElement(selector);
  }
  return elementId;
}

export async function readText(sessionId, selector, request = wd) {
  const elementId = await findElement(sessionId, selector, request);
  const text = await request("GET", `/session/${sessionId}/element/${elementId}/text`);
  return typeof text === "string" ? text : "";
}

/**
 * `execute/sync` runs the script as a *function body*, so a bare expression
 * would silently evaluate to null. Detect that by asking the JS parser whether
 * the script is a valid expression — no regex, no false positives on the word
 * "return" appearing inside a string or property name.
 *
 * A trailing semicolon is stripped first: `document.title;` is how anyone used
 * to a JS console writes an expression, but `return (document.title;)` does not
 * parse, so without this the probe would fall through to the function-body path
 * and the command would print `null` with exit 0 — an assertion failure that
 * reads like a real value.
 */
export function wrapScript(script) {
  const expression = script.replace(/;\s*$/, "");
  try {
    // eslint-disable-next-line no-new-func -- parse-only syntax probe, never invoked.
    new Function(`return (${expression}\n)`);
    return `return (${expression}\n)`;
  } catch (error) {
    // Only a parse failure means "this is not an expression". Anything else
    // (a RangeError from a pathological script, say) must not be swallowed
    // into the function-body path, where it would fail far less visibly.
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return script;
  }
}

export async function evaluateScript(sessionId, script, request = wd) {
  const value = await request("POST", `/session/${sessionId}/execute/sync`, {
    script: wrapScript(script),
    args: [],
  });
  return value === undefined ? null : value;
}

/**
 * Perform the interaction BEFORE writing any timeline row, so a failed click or
 * fill never leaves an artifact claiming it happened.
 */
export async function interact(session, action, selector, value, shot = false, deps = {}) {
  const request = deps.request ?? wd;
  const sessionId = session.seleniumSessionId;
  const elementId = await findElement(sessionId, selector, request);
  const url = await request("GET", `/session/${sessionId}/url`);
  if (action === "fill") {
    // Clear first: WebDriver sendKeys appends, so a second fill would otherwise
    // concatenate onto the first, and a server-prefilled default would survive.
    await request("POST", `/session/${sessionId}/element/${elementId}/clear`, {});
    const text = String(value ?? "");
    await request("POST", `/session/${sessionId}/element/${elementId}/value`, {
      text,
      // Array.from, not split(""): keeps astral characters (emoji) intact for
      // drivers that honour the legacy per-character `value` form.
      value: Array.from(text),
    });
  } else {
    // Centre the target first so a sticky header / footer cannot sit over it.
    // Best-effort: WebDriver's click algorithm already scrolls the element into
    // view, so a failed scroll must not turn a clickable element into a failed
    // click — any real problem (dead session, stale element) resurfaces on the
    // click request itself and is classified there.
    await request("POST", `/session/${sessionId}/execute/sync`, {
      script: 'arguments[0].scrollIntoView({block:"center"})',
      args: [{ [ELEMENT_KEY]: elementId }],
    }).catch(() => undefined);
    await request("POST", `/session/${sessionId}/element/${elementId}/click`, {});
  }
  const label = `${action} ${selector}`;
  if (shot) {
    // capture() mints its own operationId and row, so an interaction is exactly
    // one timeline row whether or not a screenshot was requested.
    //
    // tolerateScreenshotFailure: the click/fill has ALREADY landed by this
    // point. If the screenshot then fails (page navigated away, window closed,
    // transient Grid error) and we let that propagate, no row is written and
    // the agent reads a non-zero exit as "the interaction failed" and retries —
    // duplicate submit, duplicate create, duplicate delete. The row must be
    // durable once the action succeeded; the screenshot is best-effort evidence
    // and its loss is reported on the row and on stderr instead.
    const result = await (deps.capture ?? capture)(session, label, url, {
      tolerateScreenshotFailure: true,
      // Forwarded so the interaction path can be driven end-to-end (through the
      // real capture()) without stubbing capture itself, which would hide
      // whether interact actually asks for the tolerance.
      ...(deps.request ? { request: deps.request } : {}),
      ...(deps.writeArtifact ? { writeArtifact: deps.writeArtifact } : {}),
      ...(deps.appendTimeline ? { appendTimeline: deps.appendTimeline } : {}),
    });
    if (result?.screenshotError) {
      console.warn(
        `${label} succeeded; screenshot failed and was skipped: ${result.screenshotError}`,
      );
    }
    return result;
  }
  const entry = (deps.timelineEntry ?? timelineEntry)(session, { action: label, url });
  await (deps.appendTimeline ?? appendTimeline)(session, entry);
  return { sessionId, operationId: entry.operationId };
}

/**
 * Stable exit codes so an agent can branch without parsing prose: 2 usage,
 * 3 no such element (retryable — the thing may not have rendered yet),
 * 4 script error (the agent's own JS is wrong), 1 everything else (abort).
 */
export function exitCodeFor(error) {
  if (error?.webdriverError === "no such element" || error?.webdriverError === "stale element reference") {
    return 3;
  }
  if (error?.webdriverError === "javascript error" || error?.webdriverError === "script timeout") {
    return 4;
  }
  return 1;
}

/**
 * One line, built from WebDriver's own error fields — never from the raw HTTP
 * body, which carries a multi-frame stacktrace and would defeat the whole point
 * of preferring text assertions over screenshots.
 */
export function failureLine(error) {
  const kind = error?.webdriverError;
  const detail = error?.webdriverMessage ?? (error instanceof Error ? error.message : String(error));
  const firstLine = String(detail).split("\n")[0].trim();
  return kind && !firstLine.startsWith(kind) ? `${kind}: ${firstLine}` : firstLine;
}

async function ensureSession() {
  for (const existing of await candidateSessions()) {
    if (await isAlive(existing.seleniumSessionId)) {
      await writeManifest(existing);
      return existing;
    }
  }
  const recording = recordingEnabled();
  const created = await wd("POST", "/session", {
    capabilities: {
      alwaysMatch: sessionCapabilities(process.env.BROWSER_PROFILE_DIR, recording),
    },
  });
  const seleniumSessionId = created.sessionId;
  if (!seleniumSessionId) {
    throw new Error("Selenium did not return a sessionId");
  }
  // `recording` is persisted so the SERVER-side terminal cleanup
  // (apps/server/src/browser-cleanup.ts) knows whether this session ever asked
  // for a video. That path runs when the agent is cancelled, crashes, or never
  // reaches `ci-agent-selenium end`, and without this flag it polls 60s for a
  // file that will never exist. The session record — not current server env —
  // is the accurate source: it describes the session that actually ran, and
  // survives a BROWSER_RECORDING_ENABLED change between task start and cleanup.
  // `se:cdp` is the Grid's per-session CDP websocket; persisted so the CDP-backed
  // commands (mock, force-state, resize --dpr, shot --full) reach the same node
  // that owns this browser instead of guessing from SELENIUM_REMOTE_URL.
  const cdpUrl = created.capabilities?.["se:cdp"];
  const session = {
    seleniumSessionId,
    sessionName,
    startedAt: Date.now(),
    recording,
    ...(typeof cdpUrl === "string" && cdpUrl ? { cdpUrl } : {}),
  };
  await writeSession(session);
  await writeManifest(session);
  return session;
}

export function chromeArguments(profileDir) {
  return [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--ignore-certificate-errors",
    "--window-size=1920,1080",
    ...(profileDir ? [`--user-data-dir=${profileDir}`] : []),
  ];
}

async function endSession() {
  const sessions = await candidateSessions();
  if (sessions.length === 0) {
    console.warn("No browser session.json found");
    return;
  }
  for (const session of sessions) {
    await wd("DELETE", `/session/${session.seleniumSessionId}`).catch((error) => {
      console.warn(error instanceof Error ? error.message : String(error));
    });
    const entry = timelineEntry(session, { action: "end" });
    const videoPath = await moveVideo(session);
    if (videoPath) {
      entry.videoPath = videoPath;
    }
    await appendTimeline(session, entry);
    await rm(artifactPath(`sessions/${session.sessionName}/session.json`), { force: true });
  }
}

export async function capture(session, action, url, options = {}) {
  const request = options.request ?? wd;
  const write = options.writeArtifact ?? writeArtifact;
  const append = options.appendTimeline ?? appendTimeline;
  await waitForReady(session.seleniumSessionId, request);
  const operationId = operationName();
  const screenshotPath = `sessions/${session.sessionName}/screenshots/${operationId}.png`;
  let screenshotError;
  let captured = true;
  try {
    const screenshot = await request("GET", `/session/${session.seleniumSessionId}/screenshot`);
    await write(screenshotPath, Buffer.from(screenshot, "base64"));
  } catch (error) {
    // Only the interaction path tolerates this. For a plain `shot`/`open` the
    // screenshot IS the deliverable, so a failure must still abort.
    if (!options.tolerateScreenshotFailure) {
      throw error;
    }
    captured = false;
    screenshotError = error instanceof Error ? error.message : String(error);
  }
  const entry = timelineEntry(session, {
    operationId,
    action,
    url,
    // Omit rather than point at a PNG that was never written. Note this is not
    // by itself a guarantee: browser-artifacts.ts substitutes the conventional
    // screenshots/<operationId>.png for an absent field, and relies on its own
    // artifactFileExists gate to avoid serving a broken URL. Omitting keeps the
    // row honest; the existence gate is what keeps the API honest.
    ...(captured ? { screenshotPath } : {}),
    ...(captured ? {} : { screenshotError }),
  });
  await append(session, entry);
  return {
    sessionId: session.seleniumSessionId,
    operationId,
    ...(captured ? { screenshotPath } : { screenshotError }),
  };
}

async function recordResource(event, name, note) {
  if (!["create", "cleanup"].includes(event) || !name) {
    usage();
  }
  if (!artifactRoot()) {
    console.error("BROWSER_TASK_ARTIFACT_DIR is required for browser artifacts");
    process.exit(2);
  }
  const entry = {
    event,
    name,
    timestamp: new Date().toISOString(),
    ...(note ? { note } : {}),
  };
  appendFileSync(artifactPath("resources.jsonl"), `${JSON.stringify(entry)}\n`);
  try {
    for (const session of await candidateSessions()) {
      if (!await isAlive(session.seleniumSessionId)) {
        continue;
      }
      await appendTimeline(session, timelineEntry(session, {
        action: `${event}: ${name}`,
        ...(note ? { note } : {}),
      }));
      break;
    }
  } catch (error) {
    console.warn(error instanceof Error ? error.message : String(error));
  }
}

export async function moveVideo(session, root = artifactRoot(), recording = recordingEnabled()) {
  if (!recording) {
    // Nothing was recorded, so skip scanAndWaitVideo entirely rather than
    // burning its 60s poll waiting for a file that will never appear.
    return undefined;
  }
  const videoDir = process.env.SELENIUM_VIDEO_DIR;
  if (!videoDir) {
    console.warn("SELENIUM_VIDEO_DIR is not set; skipping video move");
    return undefined;
  }
  const source = await scanAndWaitVideo(session.seleniumSessionId, 60_000);
  if (!source) {
    console.warn(`Selenium video did not appear in time: ${path.join(videoDir, `${session.seleniumSessionId}*.mp4`)}`);
    return undefined;
  }
  const videoPath = `sessions/${session.sessionName}/videos/session.mp4`;
  const target = artifactPath(videoPath, root);
  await mkdir(path.dirname(target), { recursive: true });
  await rename(source, target);
  return videoPath;
}

async function navigate(sessionId, url) {
  await wd("POST", `/session/${sessionId}/url`, { url });
}

async function waitForReady(sessionId, request = wd, pause = sleep) {
  const deadline = Date.now() + readyTimeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = await request("POST", `/session/${sessionId}/execute/sync`, {
        script: "return document.readyState",
        args: [],
      });
      if (state === "complete") {
        return;
      }
    } catch (error) {
      console.warn(error instanceof Error ? error.message : String(error));
      return;
    }
    await pause(500);
  }
}

async function isAlive(sessionId) {
  try {
    await wd("GET", `/session/${sessionId}/url`);
    return true;
  } catch {
    return false;
  }
}

async function brokerGrantHeaders() {
  const file = process.env.CI_AGENT_SELENIUM_GRANT_FILE;
  if (!file) return undefined;
  const grant = (await readFile(file, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/u.test(grant)) throw new Error("Invalid Selenium task grant");
  return { authorization: `Bearer ${grant}` };
}

export async function wd(method, route, body, doFetch = globalThis.fetch, baseUrl = remote) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.SELENIUM_REQUEST_TIMEOUT_MS ?? 30000));
  try {
    const headers = baseUrl === remote ? await brokerGrantHeaders() : undefined;
    const response = await doFetch(`${baseUrl}${route}`, {
      method,
      headers: body ? { ...headers, "content-type": "application/json" } : headers,
      ...(headers ? { redirect: "error" } : {}),
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) : {};
    if (!response.ok) {
      // Lift WebDriver's own error fields onto the Error so callers can classify
      // (exitCodeFor) and print one clean line (failureLine) instead of dumping
      // the response body with its stacktrace.
      const webdriverError = json?.value?.error;
      const webdriverMessage = json?.value?.message;
      const error = new Error(webdriverError
        ? `${webdriverError}: ${String(webdriverMessage ?? "").split("\n")[0] || route}`
        : `${method} ${route} failed: ${response.status} ${text}`);
      error.webdriverError = webdriverError;
      error.webdriverMessage = webdriverMessage;
      error.status = response.status;
      throw error;
    }
    // `"value" in json`, not `json.value ?? json`: a script that legitimately
    // returns null must yield null, not the whole {"value":null} envelope.
    return "value" in json ? json.value : json;
  } finally {
    clearTimeout(timeout);
  }
}

async function candidateSessions() {
  if (process.env.BROWSER_SESSION_ID) {
    const session = await readSession(sessionFile());
    return session ? [session] : [];
  }
  let entries;
  try {
    entries = await readdir(artifactPath("sessions"), { withFileTypes: true });
  } catch {
    return [];
  }
  const sessions = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const session = await readSession(artifactPath(`sessions/${entry.name}/session.json`));
    if (session) {
      sessions.push(session);
    }
  }
  return sessions.sort((left, right) => right.startedAt - left.startedAt);
}

async function readSession(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    if (
      parsed
      && typeof parsed.seleniumSessionId === "string"
      && typeof parsed.sessionName === "string"
      && typeof parsed.startedAt === "number"
    ) {
      return parsed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function writeSession(session) {
  await writeArtifactAtomically(`sessions/${session.sessionName}/session.json`, JSON.stringify(session, null, 2));
}

async function writeManifest(session) {
  let current;
  try {
    current = JSON.parse(await readFile(artifactPath("manifest.json"), "utf8"));
  } catch {
    current = {};
  }
  await writeArtifact("manifest.json", JSON.stringify(mergeManifestSessions(current, {
    browserSessionId: session.sessionName,
    sessionId: session.sessionName,
    seleniumSessionId: session.seleniumSessionId,
    startedAt: new Date(session.startedAt).toISOString(),
  }), null, 2));
}

export function mergeManifestSessions(manifest, session) {
  const current = manifest && typeof manifest === "object" && !Array.isArray(manifest) ? manifest : {};
  const sessions = Array.isArray(current.sessions) ? current.sessions : [];
  const byId = new Map();
  for (const item of sessions) {
    const id = sessionKey(item);
    if (id) {
      byId.set(id, item);
    }
  }
  byId.set(sessionKey(session), session);
  return { ...current, sessions: [...byId.values()] };
}

function sessionKey(session) {
  if (typeof session === "string") {
    return session;
  }
  if (!session || typeof session !== "object" || Array.isArray(session)) {
    return undefined;
  }
  for (const value of [session.sessionId, session.browserSessionId, session.id]) {
    if (typeof value === "string" && value) {
      return value;
    }
  }
  return undefined;
}

export function timelineEntry(session, entry, recording = recordingEnabled()) {
  const operationId = entry.operationId ?? operationName();
  return {
    operationId,
    timestamp: new Date().toISOString(),
    videoTimeMs: Date.now() - session.startedAt,
    status: "ok",
    // Omitted when recording is off: a row pointing at a video that will never
    // be written is self-contradictory evidence.
    ...(recording ? { videoPath: `sessions/${session.sessionName}/videos/session.mp4` } : {}),
    ...entry,
  };
}

async function appendTimeline(session, entry) {
  const timelinePath = artifactPath(`sessions/${session.sessionName}/timeline.jsonl`);
  await mkdir(path.dirname(timelinePath), { recursive: true });
  await writeFile(timelinePath, `${JSON.stringify(entry)}\n`, { flag: "a" });
}

async function writeArtifact(relativePath, content) {
  const filePath = artifactPath(relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
}

async function writeArtifactAtomically(relativePath, content) {
  const filePath = artifactPath(relativePath);
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, content);
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

function artifactPath(relativePath, rootDir = artifactRoot()) {
  const root = path.resolve(rootDir);
  const filePath = path.resolve(root, relativePath);
  if (!filePath.startsWith(`${root}${path.sep}`) && filePath !== root) {
    throw new Error("artifact path escapes BROWSER_TASK_ARTIFACT_DIR");
  }
  return filePath;
}

function sessionFile() {
  return artifactPath(`sessions/${sessionName}/session.json`);
}

async function scanAndWaitVideo(sessionId, timeoutMs) {
  const videoDir = process.env.SELENIUM_VIDEO_DIR;
  const deadline = Date.now() + timeoutMs;
  let lastPath;
  let lastSize = -1;
  while (Date.now() < deadline) {
    try {
      const candidates = (await Promise.all((await readdir(videoDir))
        .filter((name) => name.startsWith(sessionId) && name.endsWith(".mp4"))
        .map(async (name) => {
          const filePath = path.join(videoDir, name);
          const file = await stat(filePath);
          return file.isFile() ? { filePath, size: file.size } : undefined;
        })))
        .filter(Boolean)
        .sort((left, right) => right.size - left.size);
      const video = candidates[0];
      if (video?.size > 0 && video.filePath === lastPath && video.size === lastSize) {
        return video.filePath;
      }
      lastPath = video?.filePath;
      lastSize = video?.size ?? -1;
    } catch {
      lastPath = undefined;
      lastSize = -1;
    }
    await sleep(1000);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Design-verification command set. Every handler below follows the upstream
// contract: perform the action, THEN write the timeline row; on failure write
// a clearly labelled `status: "error"` row (never an "ok" one) and rethrow so
// main()'s catch classifies the exit code. Nothing here calls process.exit.
// ---------------------------------------------------------------------------

function elementRef(elementId) {
  return { [ELEMENT_KEY]: elementId };
}

async function executeSync(sessionId, script, args = []) {
  return wd("POST", `/session/${sessionId}/execute/sync`, { script, args });
}

async function pageUrl(sessionId) {
  const url = await wd("GET", `/session/${sessionId}/url`);
  return typeof url === "string" ? url : undefined;
}

/**
 * Run `run()`; if it throws, record an error row for `action` and rethrow the
 * ORIGINAL error so exitCodeFor() still sees its webdriverError classification.
 */
async function attempt(session, action, run) {
  try {
    return await run();
  } catch (error) {
    await appendTimeline(session, timelineEntry(session, {
      action,
      status: "error",
      error: `${action} failed: ${failureLine(error)}`,
    }));
    throw error;
  }
}

async function done(session, action, extraEntry, output) {
  await appendTimeline(session, timelineEntry(session, { action, ...extraEntry }));
  console.log(JSON.stringify(output, null, 2));
}

/** Parse-time errors are usage errors: one line on stderr, then exit 2. */
function parseOrUsage(parse) {
  try {
    return parse();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    usage();
  }
  return undefined;
}

// --- inspect ---------------------------------------------------------------

const DEFAULT_INSPECT_STYLES = [
  "color",
  "background-color",
  "font-size",
  "font-family",
  "font-weight",
  "line-height",
  "letter-spacing",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "gap",
  "border-radius",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
];

export function parseInspectArgs(argv) {
  const selector = argv[0];
  if (!selector || selector.startsWith("--")) {
    throw new Error("inspect requires a CSS selector as its first argument");
  }
  let styles = DEFAULT_INSPECT_STYLES;
  let all = false;
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--all") {
      all = true;
    } else if (flag === "--styles") {
      const raw = argv[index + 1];
      if (raw === undefined || raw.startsWith("--")) {
        throw new Error("--styles requires a comma-separated list of CSS properties");
      }
      styles = raw.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
      if (styles.length === 0) {
        throw new Error("--styles list resolved to no CSS properties");
      }
      index += 1;
    } else {
      throw new Error(`Unknown inspect option: ${flag}`);
    }
  }
  return { selector, styles, all };
}

const INSPECT_SCRIPT = `
  const [selector, styles, all] = arguments;
  let nodes;
  try {
    nodes = document.querySelectorAll(selector);
  } catch (error) {
    return { error: "Invalid selector: " + String(error && error.message || error) };
  }
  const elements = all ? Array.from(nodes) : Array.from(nodes).slice(0, 1);
  return {
    matches: elements.map((element) => {
      const rect = element.getBoundingClientRect();
      const computed = getComputedStyle(element);
      const values = {};
      for (const property of styles) {
        values[property] = computed.getPropertyValue(property);
      }
      return {
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        styles: values,
      };
    }),
  };
`;

async function runInspect(session, argv) {
  const options = parseOrUsage(() => parseInspectArgs(argv));
  const action = `inspect ${options.selector}`;
  const result = await attempt(session, action, async () => {
    const value = await executeSync(session.seleniumSessionId, INSPECT_SCRIPT, [options.selector, options.styles, options.all]);
    if (value?.error) {
      throw new Error(value.error);
    }
    return value;
  });
  const matches = Array.isArray(result?.matches) ? result.matches : [];
  await done(session, action, { matchCount: matches.length }, { selector: options.selector, matches });
}

// --- hover / focus / press / select / scroll --------------------------------

async function runHover(session, argv) {
  const selector = argv[0];
  const action = `hover ${selector}`;
  const url = await attempt(session, action, async () => {
    const elementId = await findElement(session.seleniumSessionId, selector);
    const current = await pageUrl(session.seleniumSessionId);
    await wd("POST", `/session/${session.seleniumSessionId}/actions`, {
      actions: [{
        type: "pointer",
        id: "mouse",
        parameters: { pointerType: "mouse" },
        actions: [{ type: "pointerMove", duration: 100, origin: elementRef(elementId), x: 0, y: 0 }],
      }],
    });
    return current;
  });
  await done(session, action, { url }, { hovered: selector });
}

async function runFocus(session, argv) {
  const selector = argv[0];
  const action = `focus ${selector}`;
  const url = await attempt(session, action, async () => {
    const elementId = await findElement(session.seleniumSessionId, selector);
    const current = await pageUrl(session.seleniumSessionId);
    await executeSync(session.seleniumSessionId, "arguments[0].focus()", [elementRef(elementId)]);
    return current;
  });
  await done(session, action, { url }, { focused: selector });
}

const KEY_MAP = {
  Enter: "",
  Escape: "",
  Tab: "",
  Backspace: "",
  Delete: "",
  ArrowUp: "",
  ArrowDown: "",
  ArrowLeft: "",
  ArrowRight: "",
  Space: "",
  Home: "",
  End: "",
  PageUp: "",
  PageDown: "",
};

export function resolveKey(name) {
  if (typeof name !== "string" || name === "") {
    throw new Error("press requires a key name or single character");
  }
  if (name in KEY_MAP) {
    return KEY_MAP[name];
  }
  if ([...name].length === 1) {
    return name;
  }
  throw new Error(`Unknown key name: ${name} (known: ${Object.keys(KEY_MAP).join(", ")})`);
}

async function runPress(session, argv) {
  const name = argv[0];
  const key = parseOrUsage(() => resolveKey(name));
  const action = `press ${name}`;
  const url = await attempt(session, action, async () => {
    const current = await pageUrl(session.seleniumSessionId);
    await wd("POST", `/session/${session.seleniumSessionId}/actions`, {
      actions: [{
        type: "key",
        id: "keyboard",
        actions: [
          { type: "keyDown", value: key },
          { type: "keyUp", value: key },
        ],
      }],
    });
    return current;
  });
  await done(session, action, { url }, { pressed: name });
}

const SELECT_SCRIPT = `
  const [select, wanted] = arguments;
  if (select.tagName !== "SELECT") { return { error: "not a <select> element" }; }
  const options = Array.from(select.options);
  let index = options.findIndex((option) => option.value === wanted);
  if (index === -1) { index = options.findIndex((option) => option.text.trim() === wanted); }
  if (index === -1) { return { error: "no option matching value or text: " + wanted }; }
  select.selectedIndex = index;
  select.dispatchEvent(new Event("input", { bubbles: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
  return { value: options[index].value, text: options[index].text.trim() };
`;

async function runSelect(session, argv) {
  const selector = argv[0];
  const wanted = argv[1];
  if (wanted === undefined) {
    console.error("select requires <selector> <value-or-text>");
    usage();
  }
  const action = `select ${selector}`;
  const { url, result } = await attempt(session, action, async () => {
    const elementId = await findElement(session.seleniumSessionId, selector);
    const current = await pageUrl(session.seleniumSessionId);
    const value = await executeSync(session.seleniumSessionId, SELECT_SCRIPT, [elementRef(elementId), wanted]);
    if (value?.error) {
      throw new Error(`${value.error} (${selector})`);
    }
    return { url: current, result: value };
  });
  await done(session, action, { url, value: result.value }, { selector, selected: result });
}

export function parseScrollArgs(argv) {
  if (argv[0] === "--to") {
    const raw = argv[1] ?? "";
    const match = raw.match(/^(-?\d+),(-?\d+)$/);
    if (!match) {
      throw new Error("scroll --to requires coordinates as <x>,<y> (e.g. --to 100,400)");
    }
    return { to: { x: Number(match[1]), y: Number(match[2]) } };
  }
  if (!argv[0] || argv[0].startsWith("--")) {
    throw new Error("scroll requires a CSS selector or --to <x>,<y>");
  }
  return { selector: argv[0] };
}

async function runScroll(session, argv) {
  const options = parseOrUsage(() => parseScrollArgs(argv));
  const action = options.selector ? `scroll ${options.selector}` : `scroll --to ${options.to.x},${options.to.y}`;
  const url = await attempt(session, action, async () => {
    const current = await pageUrl(session.seleniumSessionId);
    if (options.selector) {
      const elementId = await findElement(session.seleniumSessionId, options.selector);
      await executeSync(session.seleniumSessionId, 'arguments[0].scrollIntoView({block:"center"})', [elementRef(elementId)]);
    } else {
      await executeSync(session.seleniumSessionId, "window.scrollTo(arguments[0], arguments[1])", [options.to.x, options.to.y]);
    }
    return current;
  });
  await done(session, action, { url }, options.selector ? { scrolled: options.selector } : { scrolled: options.to });
}

// --- wait / attrs / console / dom / url / title ------------------------------

async function runWait(session, argv) {
  const selector = argv[0];
  if (selector.startsWith("--")) {
    console.error("wait requires <selector> [--gone] [--timeout <ms>]");
    usage();
  }
  let gone = false;
  let timeoutMs = 10000;
  for (let index = 1; index < argv.length; index += 1) {
    if (argv[index] === "--gone") {
      gone = true;
    } else if (argv[index] === "--timeout") {
      timeoutMs = Number(argv[index + 1]);
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
        console.error("--timeout requires a millisecond count");
        usage();
      }
      index += 1;
    } else {
      console.error(`Unknown wait option: ${argv[index]}`);
      usage();
    }
  }
  const action = gone ? `wait ${selector} --gone` : `wait ${selector}`;
  const deadline = Date.now() + timeoutMs;
  await attempt(session, action, async () => {
    for (;;) {
      const present = await executeSync(session.seleniumSessionId, "return !!document.querySelector(arguments[0])", [selector]);
      if (present === !gone) {
        return;
      }
      if (Date.now() >= deadline) {
        // A timeout is neither a usage error nor "no such element" as addressed
        // (the selector may be perfectly valid and the page merely slow), so it
        // is a plain Error: exit 1, documented in usage().
        throw new Error(`wait timed out after ${timeoutMs}ms: ${selector} did not ${gone ? "disappear" : "appear"}`);
      }
      await sleep(250);
    }
  });
  await done(session, action, {}, { selector, present: !gone });
}

async function runAttrs(session, argv) {
  const selector = argv[0];
  const action = `attrs ${selector}`;
  const attrs = await attempt(session, action, async () => {
    const elementId = await findElement(session.seleniumSessionId, selector);
    return executeSync(session.seleniumSessionId, `
      const attrs = {};
      for (const attribute of arguments[0].attributes) { attrs[attribute.name] = attribute.value; }
      return attrs;
    `, [elementRef(elementId)]);
  });
  await done(session, action, {}, { selector, attrs: attrs ?? {} });
}

async function runConsoleLog(session, argv) {
  const clear = argv[0] === "--clear";
  if (argv[0] !== undefined && !clear) {
    console.error("console accepts only --clear");
    usage();
  }
  const action = clear ? "console --clear" : "console";
  const entries = await attempt(session, action, async () => {
    // Selenium 4 Grid routes the chromedriver log endpoint at /se/log; older
    // chromedriver setups still serve the JSON Wire /log route. Fetching the
    // browser log drains chromedriver's buffer, so --clear is just a fetch
    // whose entries are discarded.
    try {
      return await wd("POST", `/session/${session.seleniumSessionId}/se/log`, { type: "browser" });
    } catch {
      return await wd("POST", `/session/${session.seleniumSessionId}/log`, { type: "browser" });
    }
  });
  const list = Array.isArray(entries) ? entries : [];
  await done(session, action, { entryCount: list.length }, clear ? { cleared: true, drained: list.length } : { entries: list });
}

async function runDom(session, argv) {
  let selector;
  let maxBytes = 65536;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--max-bytes") {
      maxBytes = Number(argv[index + 1]);
      if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
        console.error("--max-bytes requires a positive integer");
        usage();
      }
      index += 1;
    } else if (argv[index] && !argv[index].startsWith("--") && selector === undefined) {
      selector = argv[index];
    } else {
      console.error(`Unknown dom option: ${argv[index]}`);
      usage();
    }
  }
  const action = selector ? `dom ${selector}` : "dom";
  const html = await attempt(session, action, async () => {
    if (selector) {
      const elementId = await findElement(session.seleniumSessionId, selector);
      return executeSync(session.seleniumSessionId, "return arguments[0].outerHTML", [elementRef(elementId)]);
    }
    return wd("GET", `/session/${session.seleniumSessionId}/source`);
  });
  const text = typeof html === "string" ? html : "";
  const bytes = Buffer.byteLength(text, "utf8");
  const truncated = bytes > maxBytes;
  const body = truncated
    ? `${Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8")}\n<!-- truncated -->`
    : text;
  await done(session, action, { bytes, truncated }, { bytes, truncated, html: body });
}

async function runUrl(session) {
  const url = await attempt(session, "url", () => wd("GET", `/session/${session.seleniumSessionId}/url`));
  await done(session, "url", { url }, { url });
}

async function runTitle(session) {
  const title = await attempt(session, "title", () => wd("GET", `/session/${session.seleniumSessionId}/title`));
  await done(session, "title", {}, { title });
}

// --- resize / cookie / storage ----------------------------------------------

export function parseResizeArgs(argv) {
  const size = argv[0] ?? "";
  const match = size.match(/^(\d+)x(\d+)$/);
  if (!match) {
    throw new Error("resize requires <width>x<height> (e.g. 1280x720)");
  }
  const options = { width: Number(match[1]), height: Number(match[2]), dpr: undefined, clearDpr: false };
  for (let index = 1; index < argv.length; index += 1) {
    if (argv[index] === "--dpr") {
      const dpr = Number(argv[index + 1]);
      if (!Number.isFinite(dpr) || dpr <= 0) {
        throw new Error("--dpr requires a positive number");
      }
      options.dpr = dpr;
      index += 1;
    } else if (argv[index] === "--clear-dpr") {
      options.clearDpr = true;
    } else {
      throw new Error(`Unknown resize option: ${argv[index]}`);
    }
  }
  if (options.dpr !== undefined && options.clearDpr) {
    throw new Error("--dpr and --clear-dpr are mutually exclusive");
  }
  return options;
}

function dprStatePath(session) {
  return artifactPath(`sessions/${session.sessionName}/dpr.json`);
}

async function readJsonState(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

async function runResize(session, argv) {
  const options = parseOrUsage(() => parseResizeArgs(argv));
  const action = `resize ${options.width}x${options.height}`;
  const url = await attempt(session, action, async () => {
    const current = await pageUrl(session.seleniumSessionId);
    await wd("POST", `/session/${session.seleniumSessionId}/window/rect`, {
      width: options.width,
      height: options.height,
    });
    if (options.dpr !== undefined) {
      // Emulation.setDeviceMetricsOverride is scoped to the CDP session that
      // set it and reverts when that connection closes (same model as
      // CSS.forcePseudoState), so the override must be held open by a detached
      // daemon — a one-shot connection would be a silent no-op.
      const cdpUrl = resolveCdpUrl(session);
      const WebSocketImpl = await loadWebSocket();
      // Verify the CDP endpoint and the override call before daemonizing.
      let probe;
      try {
        probe = await openCdp(cdpUrl, WebSocketImpl);
        const pending = new Map();
        const nextId = { value: 1 };
        wireCdpResponses(probe, pending);
        probe.on("error", () => {});
        const page = await bindCdpPage(probe, pending, nextId, session.seleniumSessionId);
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: options.width,
          height: options.height,
          deviceScaleFactor: options.dpr,
          mobile: false,
        });
        probe.close();
      } catch (error) {
        probe?.terminate?.();
        throw new Error(`resize --dpr failed via CDP endpoint ${cdpUrl}: ${error instanceof Error ? error.message : String(error)}`);
      }
      // Replace semantics: stop any previous dpr daemon first.
      const previous = await readJsonState(dprStatePath(session));
      if (previous) {
        await stopDaemon(dprStatePath(session), previous, "dpr daemon");
      }
      const child = spawn(process.execPath, [
        fileURLToPath(import.meta.url), "dpr-daemon",
        String(options.width), String(options.height), String(options.dpr),
        cdpUrl, session.seleniumSessionId, dprStatePath(session),
      ], { detached: true, stdio: "ignore", env: process.env });
      child.unref();
      await writeArtifact(`sessions/${session.sessionName}/dpr.json`, JSON.stringify({
        pid: child.pid,
        width: options.width,
        height: options.height,
        dpr: options.dpr,
        cdpUrl,
        startedAt: Date.now(),
      }, null, 2));
    } else if (options.clearDpr) {
      // The override lives only while the dpr daemon's CDP connection is open,
      // so clearing is just stopping the daemon.
      const state = await readJsonState(dprStatePath(session));
      if (state) {
        await stopDaemon(dprStatePath(session), state, "dpr daemon");
      } else {
        console.warn("No dpr.json found; no device metrics override to clear");
      }
    }
    return current;
  });
  const extras = {
    ...(options.dpr !== undefined ? { dpr: options.dpr } : {}),
    ...(options.clearDpr ? { clearedDpr: true } : {}),
  };
  await done(session, action, { url, ...extras }, { width: options.width, height: options.height, ...extras });
}

async function runCookie(session, argv) {
  const sub = argv[0];
  if (sub === "clear") {
    const url = await attempt(session, "cookie clear", async () => {
      const current = await pageUrl(session.seleniumSessionId);
      await wd("DELETE", `/session/${session.seleniumSessionId}/cookie`);
      return current;
    });
    await done(session, "cookie clear", { url }, { cleared: true });
    return;
  }
  if (sub !== "set" || !argv[1] || argv[2] === undefined) {
    console.error("cookie requires: cookie set <name> <value> [--domain <d>] [--path <p>] | cookie clear");
    usage();
  }
  const name = argv[1];
  const value = argv[2];
  let domain;
  let cookiePath;
  for (let index = 3; index < argv.length; index += 1) {
    if (argv[index] === "--domain" && argv[index + 1]) {
      domain = argv[index + 1];
      index += 1;
    } else if (argv[index] === "--path" && argv[index + 1]) {
      cookiePath = argv[index + 1];
      index += 1;
    } else {
      console.error(`Unknown cookie option: ${argv[index]}`);
      usage();
    }
  }
  // SECURITY: never write the cookie value into the timeline or stdout —
  // cookies commonly carry auth tokens.
  const action = `cookie set ${name}`;
  const url = await attempt(session, action, async () => {
    const current = await pageUrl(session.seleniumSessionId);
    await wd("POST", `/session/${session.seleniumSessionId}/cookie`, {
      cookie: {
        name,
        value,
        ...(domain ? { domain } : {}),
        path: cookiePath ?? "/",
      },
    });
    return current;
  });
  await done(session, action, { url, valueRedacted: true }, { name, value: "<redacted>" });
}

async function runStorage(session, argv) {
  const sub = argv[0];
  const area = argv[1];
  if (!["set", "clear"].includes(sub) || !["local", "session"].includes(area)) {
    console.error("storage requires: storage set <local|session> <key> <value> | storage clear <local|session>");
    usage();
  }
  const storageName = `${area}Storage`;
  if (sub === "clear") {
    const action = `storage clear ${area}`;
    const url = await attempt(session, action, async () => {
      const current = await pageUrl(session.seleniumSessionId);
      await executeSync(session.seleniumSessionId, `window.${storageName}.clear()`);
      return current;
    });
    await done(session, action, { url }, { cleared: area });
    return;
  }
  const key = argv[2];
  const value = argv[3];
  if (!key || value === undefined) {
    console.error("storage set requires <local|session> <key> <value>");
    usage();
  }
  // SECURITY: redact the value everywhere, same as cookie set.
  const action = `storage set ${area} ${key}`;
  const url = await attempt(session, action, async () => {
    const current = await pageUrl(session.seleniumSessionId);
    await executeSync(session.seleniumSessionId, `window.${storageName}.setItem(arguments[0], arguments[1])`, [key, value]);
    return current;
  });
  await done(session, action, { url, valueRedacted: true }, { area, key, value: "<redacted>" });
}

// --- CDP helper stack --------------------------------------------------------

export function deriveCdpUrl(remoteUrl, seleniumSessionId) {
  const base = remoteUrl.replace(/\/wd\/hub\/?$/, "").replace(/\/$/, "");
  const wsBase = base.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  return `${wsBase}/session/${seleniumSessionId}/se/cdp`;
}

export function resolveCdpUrl(session, remoteUrl = remote) {
  if (typeof session.cdpUrl === "string" && session.cdpUrl) {
    return session.cdpUrl;
  }
  return deriveCdpUrl(remoteUrl, session.seleniumSessionId);
}

async function stopDaemon(statePath, state, label) {
  if (state?.pid) {
    try {
      process.kill(state.pid, "SIGTERM");
    } catch (error) {
      if (error?.code !== "ESRCH") {
        console.warn(`Failed to stop ${label} pid ${state.pid}: ${error.message}`);
      }
    }
    // Wait for the old daemon to actually exit so two CDP sessions never hold
    // conflicting state (racing fulfill/continue on the same request).
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        process.kill(state.pid, 0);
      } catch {
        break;
      }
      await sleep(100);
    }
  }
  await rm(statePath, { force: true });
}

/**
 * The runner image copies this script alone into /usr/local/bin — no
 * node_modules — so the `ws` package is only present in the repo checkout
 * (tests). Prefer the runner's built-in WebSocket
 * wrapped in the small `.on/.once/.send(cb)/.terminate` surface the CDP
 * helpers use, and fall back to `ws` only when the global is missing.
 */
export async function loadWebSocket(globalImpl = globalThis.WebSocket) {
  // `null` is an explicit "no global" (tests); `undefined` takes the default.
  if (typeof globalImpl === "function") {
    return class BuiltinSocket {
      constructor(url, options) {
        this.raw = options ? new globalImpl(url, options) : new globalImpl(url);
        this.raw.binaryType = "arraybuffer";
      }

      #listen(event, handler, once) {
        const map = {
          open: () => handler(),
          close: () => handler(),
          error: (raw) => handler(raw?.error instanceof Error ? raw.error : new Error(raw?.message ?? "WebSocket error")),
          message: (raw) => handler(typeof raw.data === "string" ? raw.data : Buffer.from(raw.data)),
        };
        this.raw.addEventListener(event, map[event], { once });
        return this;
      }

      on(event, handler) {
        return this.#listen(event, handler, false);
      }

      once(event, handler) {
        return this.#listen(event, handler, true);
      }

      send(data, callback) {
        try {
          this.raw.send(data);
          callback?.();
        } catch (error) {
          callback?.(error);
        }
      }

      close() {
        this.raw.close();
      }

      terminate() {
        this.raw.close();
      }
    };
  }
  const { default: WebSocketImpl } = await import("ws");
  return WebSocketImpl;
}

async function openCdp(cdpUrl, WebSocketImpl, timeoutMs = Number(process.env.CDP_CONNECT_TIMEOUT_MS ?? 6000)) {
  const headers = await brokerGrantHeaders();
  if (headers) {
    const endpoint = new URL(cdpUrl);
    const sessionId = /\/session\/([a-f0-9]{32})\/se\/cdp$/u.exec(endpoint.pathname)?.[1];
    if (!sessionId || endpoint.href !== new URL(deriveCdpUrl(remote, sessionId)).href) {
      throw new Error("CDP requires the Task broker's exact session endpoint");
    }
  }
  return new Promise((resolve, reject) => {
    const socket = headers ? new WebSocketImpl(cdpUrl, { headers }) : new WebSocketImpl(cdpUrl);
    const timer = setTimeout(() => {
      socket.terminate?.();
      reject(new Error(`CDP websocket connect timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    socket.once("open", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

function cdpSend(socket, pending, nextId, method, params, sessionId) {
  const id = nextId.value;
  nextId.value += 1;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }), (error) => {
      if (error) {
        pending.delete(id);
        reject(error);
      }
    });
  });
}

async function bindCdpPage(socket, pending, nextId, seleniumSessionId) {
  const send = (method, params, sessionId) => cdpSend(socket, pending, nextId, method, params, sessionId);
  if (!process.env.CI_AGENT_SELENIUM_GRANT_FILE) {
    return { send, accepts: () => true };
  }

  // Grid's browser-level endpoint needs a flattened page attachment. Use the
  // current WebDriver window's id, never the first tab, URL or a Guest argument.
  if (!/^[a-f0-9]{32}$/u.test(seleniumSessionId)) throw new Error("Invalid Task browser session");
  const windowHandle = await wd("GET", `/session/${seleniumSessionId}/window`);
  const targetId = typeof windowHandle === "string" && /^(?:CDwindow-)?([a-f0-9]{32})$/iu.exec(windowHandle)?.[1];
  if (!targetId) throw new Error("CDP has no exact WebDriver window");
  const { targetInfos } = await send("Target.getTargets", {});
  const pages = Array.isArray(targetInfos) ? targetInfos.filter(info =>
    info?.type === "page" && typeof info.targetId === "string" && info.targetId.toLowerCase() === targetId.toLowerCase()) : [];
  if (pages.length !== 1) throw new Error("CDP has no exact page target for the WebDriver window");
  const { sessionId } = await send("Target.attachToTarget", { targetId: pages[0].targetId, flatten: true });
  if (typeof sessionId !== "string" || !/^[a-f0-9]{32}$/iu.test(sessionId)) throw new Error("CDP did not confirm the exact page attachment");
  return {
    send: (method, params) => send(method, params, sessionId),
    accepts: event => event.sessionId === sessionId,
  };
}

function wireCdpResponses(socket, pending, onEvent) {
  socket.on("close", () => {
    // Fail all in-flight calls instead of hanging forever when the se:cdp
    // proxy accepts the upgrade but the upstream browser CDP is gone.
    for (const [id, call] of pending) {
      pending.delete(id);
      call.reject(new Error("CDP websocket closed before a response arrived"));
    }
  });
  socket.on("message", (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) {
        reject(new Error(`CDP ${message.error.code ?? ""} ${message.error.message ?? "error"}`.trim()));
      } else {
        resolve(message.result ?? {});
      }
      return;
    }
    if (message.method && onEvent) {
      onEvent(message);
    }
  });
}

/**
 * Hold a CDP connection open (the state it carries — forced pseudo class,
 * device metrics override, Fetch interception — dies with the connection),
 * polling session aliveness so the daemon exits with the browser. `setup`
 * receives the wired socket and performs the domain calls; `onEvent` handles
 * CDP events. Resolves once the socket closes or the session is gone.
 */
async function holdCdp(cdpUrlArg, seleniumSessionId, label, setup, onEvent) {
  const WebSocketImpl = await loadWebSocket();
  const socket = await openCdp(cdpUrlArg, WebSocketImpl);
  const pending = new Map();
  const nextId = { value: 1 };
  let closed = false;
  socket.on("close", () => {
    closed = true;
  });
  socket.on("error", (error) => {
    console.error(`${label} websocket error: ${error instanceof Error ? error.message : String(error)}`);
    closed = true;
  });
  let page;
  wireCdpResponses(socket, pending, onEvent ? event => {
    if (page?.accepts(event)) onEvent(event, page.send);
  } : undefined);
  page = await bindCdpPage(socket, pending, nextId, seleniumSessionId);
  await setup(page.send);
  while (!closed) {
    if (!await isAlive(seleniumSessionId)) {
      break;
    }
    await sleep(Number(process.env.MOCK_DAEMON_POLL_MS ?? 5000));
  }
  try {
    socket.close();
  } catch {
    // best effort
  }
}

/**
 * Remove our own state file so a later command never SIGTERMs an unrelated
 * process that reused this pid — but only if the state still belongs to this
 * daemon; a successor may already have written a fresh file that must not be
 * deleted out from under it.
 */
async function releaseDaemonState(statePath) {
  const persisted = await readJsonState(statePath);
  if (persisted?.pid === process.pid) {
    await rm(statePath, { force: true }).catch(() => undefined);
  }
}

// --- force-state -------------------------------------------------------------

const PSEUDO_STATES = ["hover", "focus", "active", "visited", "focus-visible", "focus-within"];

function pseudoStatePath(session) {
  return artifactPath(`sessions/${session.sessionName}/pseudo.json`);
}

async function runForceState(session, argv) {
  if (argv[0] === "--clear" || argv[1] === "--clear") {
    // Forced pseudo state lives only while the daemon's CDP connection is
    // open, so clearing is just stopping the daemon.
    const state = await readJsonState(pseudoStatePath(session));
    if (!state) {
      console.warn("No pseudo.json found; nothing to clear");
      return;
    }
    await stopDaemon(pseudoStatePath(session), state, "pseudo daemon");
    await appendTimeline(session, timelineEntry(session, { action: "force-state --clear" }));
    console.log(JSON.stringify({ cleared: true, pid: state.pid }, null, 2));
    return;
  }
  const selector = argv[0];
  const state = argv[1];
  if (!state || argv[2] !== undefined) {
    console.error("force-state requires <selector> <hover|focus|active|visited|focus-visible|focus-within> [--clear]");
    usage();
  }
  if (!PSEUDO_STATES.includes(state)) {
    console.error(`Unknown pseudo state: ${state} (known: ${PSEUDO_STATES.join(", ")})`);
    usage();
  }
  const action = `force-state ${selector} ${state}`;
  const cdpUrl = resolveCdpUrl(session);
  const { url, child } = await attempt(session, action, async () => {
    const current = await pageUrl(session.seleniumSessionId);
    const WebSocketImpl = await loadWebSocket();
    // Verify the CDP endpoint AND resolve the selector before daemonizing so
    // failures surface here, not silently inside the detached process.
    let probe;
    try {
      probe = await openCdp(cdpUrl, WebSocketImpl);
      const pending = new Map();
      const nextId = { value: 1 };
      wireCdpResponses(probe, pending);
      probe.on("error", () => {});
      const page = await bindCdpPage(probe, pending, nextId, session.seleniumSessionId);
      await page.send("DOM.enable", {});
      const root = await page.send("DOM.getDocument", {});
      const { nodeId } = await page.send("DOM.querySelector", { nodeId: root.root.nodeId, selector });
      probe.close();
      if (!nodeId) {
        throw noSuchElement(selector);
      }
    } catch (error) {
      probe?.terminate?.();
      if (error?.webdriverError === "no such element") {
        throw error;
      }
      throw new Error(`force-state failed via CDP endpoint ${cdpUrl}: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Replace semantics: stop any previous pseudo daemon before starting a new one.
    const previous = await readJsonState(pseudoStatePath(session));
    if (previous) {
      await stopDaemon(pseudoStatePath(session), previous, "pseudo daemon");
    }
    const spawned = spawn(process.execPath, [
      fileURLToPath(import.meta.url), "pseudo-daemon", selector, state, cdpUrl, session.seleniumSessionId, pseudoStatePath(session),
    ], { detached: true, stdio: "ignore", env: process.env });
    spawned.unref();
    await writeArtifact(`sessions/${session.sessionName}/pseudo.json`, JSON.stringify({
      pid: spawned.pid, selector, state, cdpUrl, startedAt: Date.now(),
    }, null, 2));
    return { url: current, child: spawned };
  });
  await done(session, action, { url, selector, state }, { selector, state, cdpUrl, daemonPid: child.pid });
}

async function runPseudoDaemon(selector, state, cdpUrlArg, seleniumSessionId, statePath) {
  if (!selector || !state || !cdpUrlArg || !seleniumSessionId || !statePath) {
    usage();
  }
  // pseudo.json must never outlive this daemon — even on error paths (CDP
  // connect race with `end`, selector vanished, forcePseudoState rejection).
  try {
    await holdCdp(cdpUrlArg, seleniumSessionId, "pseudo-daemon", async (send) => {
      await send("DOM.enable", {});
      await send("CSS.enable", {});
      const root = await send("DOM.getDocument", {});
      const { nodeId } = await send("DOM.querySelector", { nodeId: root.root.nodeId, selector });
      if (!nodeId) {
        throw new Error(`pseudo-daemon: no such element: ${selector}`);
      }
      await send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [state] });
    });
  } finally {
    await releaseDaemonState(statePath);
  }
}

async function runDprDaemon(width, height, dpr, cdpUrlArg, seleniumSessionId, statePath) {
  if (!width || !height || !dpr || !cdpUrlArg || !seleniumSessionId || !statePath) {
    usage();
  }
  try {
    await holdCdp(cdpUrlArg, seleniumSessionId, "dpr-daemon", async (send) => {
      await send("Emulation.setDeviceMetricsOverride", {
        width: Number(width),
        height: Number(height),
        deviceScaleFactor: Number(dpr),
        mobile: false,
      });
    });
  } finally {
    await releaseDaemonState(statePath);
  }
}

// --- mock ----------------------------------------------------------------------

export function validateFixtures(parsed) {
  if (!Array.isArray(parsed)) {
    throw new Error("Fixture file must be a JSON array of fixture entries");
  }
  return parsed.map((entry, index) => {
    const label = `fixture[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${label}: must be an object`);
    }
    if (typeof entry.urlPattern !== "string" || entry.urlPattern === "") {
      throw new Error(`${label}: urlPattern must be a non-empty string`);
    }
    if (entry.method !== undefined && (typeof entry.method !== "string" || entry.method === "")) {
      throw new Error(`${label}: method must be a non-empty string when given`);
    }
    if (entry.status !== undefined
      && (!Number.isInteger(entry.status) || entry.status < 100 || entry.status > 599)) {
      throw new Error(`${label}: status must be an integer between 100 and 599`);
    }
    if (entry.body === undefined) {
      throw new Error(`${label}: body is required (string or JSON object)`);
    }
    let body;
    let defaultContentType;
    if (typeof entry.body === "string") {
      body = entry.body;
      defaultContentType = "text/plain";
    } else if (typeof entry.body === "object" && entry.body !== null) {
      body = JSON.stringify(entry.body);
      defaultContentType = "application/json";
    } else {
      throw new Error(`${label}: body must be a string or a JSON object`);
    }
    if (entry.contentType !== undefined && (typeof entry.contentType !== "string" || entry.contentType === "")) {
      throw new Error(`${label}: contentType must be a non-empty string when given`);
    }
    return {
      urlPattern: entry.urlPattern,
      ...(entry.method ? { method: entry.method.toUpperCase() } : {}),
      status: entry.status ?? 200,
      body,
      contentType: entry.contentType ?? defaultContentType,
    };
  });
}

export function matchesFixture(fixture, request) {
  if (fixture.method && fixture.method !== (request.method ?? "").toUpperCase()) {
    return false;
  }
  // CDP urlPattern semantics: `*` matches any run of characters.
  const pattern = fixture.urlPattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${pattern}$`).test(request.url);
}

function fetchEnablePatterns(fixtures) {
  return {
    patterns: fixtures.map((fixture) => ({ urlPattern: fixture.urlPattern, requestStage: "Request" })),
  };
}

function mockStatePath(session) {
  return artifactPath(`sessions/${session.sessionName}/mock.json`);
}

async function clearMock(session) {
  // The Fetch domain auto-disables when the daemon's CDP connection closes,
  // so killing the daemon is enough to stop interception.
  if (!session) {
    console.warn("No browser session.json found; nothing to clear");
    return;
  }
  const state = await readJsonState(mockStatePath(session));
  if (!state) {
    console.warn("No mock.json found; nothing to clear");
    return;
  }
  await stopDaemon(mockStatePath(session), state, "mock daemon");
  await appendTimeline(session, timelineEntry(session, { action: "mock --clear" }));
  console.log(JSON.stringify({ cleared: true, pid: state.pid }, null, 2));
}

async function runMock(session, argv) {
  const fixtureArg = argv[0];
  const fixtures = await attempt(session, "mock", async () => {
    let parsed;
    try {
      parsed = validateFixtures(JSON.parse(await readFile(fixtureArg, "utf8")));
    } catch (error) {
      throw new Error(`mock fixtures rejected: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (parsed.length === 0) {
      throw new Error("mock fixtures rejected: fixture array is empty");
    }
    return parsed;
  });

  const cdpUrl = resolveCdpUrl(session);
  const WebSocketImpl = await loadWebSocket();
  const child = await attempt(session, "mock", async () => {
    // Verify the CDP endpoint before daemonizing so failures surface here,
    // not silently inside the detached process.
    let probe;
    try {
      probe = await openCdp(cdpUrl, WebSocketImpl);
      const pending = new Map();
      const nextId = { value: 1 };
      wireCdpResponses(probe, pending);
      probe.on("error", () => {});
      const page = await bindCdpPage(probe, pending, nextId, session.seleniumSessionId);
      const enableTimeoutMs = Number(process.env.CDP_CONNECT_TIMEOUT_MS ?? 6000);
      // The timer must not keep the event loop (and this process) alive after
      // Fetch.enable wins the race, so track and clear it explicitly.
      let enableTimer;
      try {
        await Promise.race([
          page.send("Fetch.enable", fetchEnablePatterns(fixtures)),
          new Promise((_, reject) => {
            enableTimer = setTimeout(
              () => reject(new Error(`Fetch.enable got no response within ${enableTimeoutMs}ms`)),
              enableTimeoutMs,
            );
          }),
        ]);
      } finally {
        clearTimeout(enableTimer);
      }
      probe.close();
    } catch (error) {
      probe?.terminate?.();
      throw new Error(`mock failed to reach CDP endpoint ${cdpUrl}: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Replace semantics: stop any previous daemon before starting a new one.
    const previous = await readJsonState(mockStatePath(session));
    if (previous) {
      await stopDaemon(mockStatePath(session), previous, "mock daemon");
    }
    const fixturesPath = `sessions/${session.sessionName}/mock-fixtures.json`;
    await writeArtifact(fixturesPath, JSON.stringify(fixtures, null, 2));
    const fixturesAbsolute = artifactPath(fixturesPath);
    // Pass the verified CDP URL and session identity explicitly so the daemon
    // binds to exactly the session the parent probed, not whichever
    // session.json happens to sort first on disk.
    const spawned = spawn(process.execPath, [
      fileURLToPath(import.meta.url), "mock-daemon", fixturesAbsolute, cdpUrl, session.seleniumSessionId, mockStatePath(session),
    ], { detached: true, stdio: "ignore", env: process.env });
    spawned.unref();
    await writeArtifact(`sessions/${session.sessionName}/mock.json`, JSON.stringify({
      pid: spawned.pid, fixturesPath: fixturesAbsolute, cdpUrl, startedAt: Date.now(),
    }, null, 2));
    return spawned;
  });
  await done(session, "mock", {
    fixtures: fixtures.length,
    patterns: fixtures.map((fixture) => fixture.urlPattern),
  }, { mocked: fixtures.length, cdpUrl, daemonPid: child.pid });
}

async function runMockDaemon(fixturesFile, cdpUrlArg, seleniumSessionId, statePath) {
  if (!fixturesFile || !cdpUrlArg || !seleniumSessionId || !statePath) {
    usage();
  }
  const fixtures = validateFixtures(JSON.parse(await readFile(fixturesFile, "utf8")));
  try {
    await holdCdp(cdpUrlArg, seleniumSessionId, "mock-daemon", async (send) => {
      await send("Fetch.enable", fetchEnablePatterns(fixtures));
    }, (event, send) => {
      if (event.method !== "Fetch.requestPaused") {
        return;
      }
      const { requestId, request } = event.params;
      const fixture = fixtures.find((candidate) => matchesFixture(candidate, { url: request.url, method: request.method }));
      const action = fixture
        ? send("Fetch.fulfillRequest", {
          requestId,
          responseCode: fixture.status,
          responseHeaders: [{ name: "Content-Type", value: fixture.contentType }],
          body: Buffer.from(fixture.body, "utf8").toString("base64"),
        })
        : send("Fetch.continueRequest", { requestId });
      action.catch((error) => {
        console.error(`mock-daemon CDP send failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    });
  } finally {
    await releaseDaemonState(statePath);
  }
}

// --- shot --selector / --full ----------------------------------------------------

export function parseShotArgs(argv) {
  const options = { label: undefined, selector: undefined, full: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--selector") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--selector requires a CSS selector");
      }
      options.selector = value;
      index += 1;
    } else if (argv[index] === "--full") {
      options.full = true;
    } else if (argv[index] && !argv[index].startsWith("--") && options.label === undefined) {
      options.label = argv[index];
    } else {
      throw new Error(`Unknown shot option: ${argv[index]}`);
    }
  }
  if (options.selector && options.full) {
    throw new Error("--selector and --full are mutually exclusive");
  }
  return options;
}

async function runShot(session, argv) {
  const options = parseOrUsage(() => parseShotArgs(argv));
  if (!options.selector && !options.full) {
    // Plain `shot [label]` is upstream's capture, byte-for-byte.
    const result = await capture(session, options.label ? `shot ${options.label}` : "shot");
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const action = options.selector
    ? `shot${options.label ? ` ${options.label}` : ""} --selector ${options.selector}`
    : `shot${options.label ? ` ${options.label}` : ""} --full`;
  await waitForReady(session.seleniumSessionId);
  const operationId = operationName();
  const screenshotPath = options.selector
    ? `sessions/${session.sessionName}/screenshots/${operationId}-element.png`
    : `sessions/${session.sessionName}/screenshots/${operationId}.png`;
  // Unlike the interaction path there is no non-idempotent action to protect
  // here: the image IS the deliverable, so a failure aborts (exit non-zero, no
  // "ok" row) exactly like upstream's plain capture().
  const { url, base64 } = await attempt(session, action, async () => {
    const current = await pageUrl(session.seleniumSessionId);
    if (options.selector) {
      const elementId = await findElement(session.seleniumSessionId, options.selector);
      return { url: current, base64: await wd("GET", `/session/${session.seleniumSessionId}/element/${elementId}/screenshot`) };
    }
    const cdpUrl = resolveCdpUrl(session);
    const WebSocketImpl = await loadWebSocket();
    let socket;
    try {
      socket = await openCdp(cdpUrl, WebSocketImpl);
      const pending = new Map();
      const nextId = { value: 1 };
      wireCdpResponses(socket, pending);
      socket.on("error", () => {});
      const page = await bindCdpPage(socket, pending, nextId, session.seleniumSessionId);
      await page.send("Page.enable", {});
      const shot = await page.send("Page.captureScreenshot", { captureBeyondViewport: true, format: "png" });
      socket.close();
      return { url: current, base64: shot.data };
    } catch (error) {
      socket?.terminate?.();
      throw new Error(`CDP endpoint ${cdpUrl}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  await writeArtifact(screenshotPath, Buffer.from(base64, "base64"));
  await appendTimeline(session, timelineEntry(session, { operationId, action, url, screenshotPath }));
  console.log(JSON.stringify({ sessionId: session.seleniumSessionId, operationId, screenshotPath }, null, 2));
}

const commandHandlers = {
  inspect: runInspect,
  hover: runHover,
  focus: runFocus,
  press: runPress,
  select: runSelect,
  scroll: runScroll,
  "force-state": runForceState,
  wait: runWait,
  attrs: runAttrs,
  console: runConsoleLog,
  dom: runDom,
  url: runUrl,
  title: runTitle,
  resize: runResize,
  cookie: runCookie,
  storage: runStorage,
  mock: runMock,
};

function operationName() {
  return `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function usage() {
  console.error([
    "Usage: ci-agent-selenium <command>",
    "  status                      Grid readiness",
    "  start [url]                 open a persistent Chrome session",
    "  open <url>                  navigate and screenshot",
    "  text <css>                  print the element's rendered text (raw)",
    "  eval <script>               run JS and print the result as JSON",
    "  click <css> [--shot]        scroll into view, then click an element",
    "  fill <css> <value> [--shot] clear, then type into an element (replaces any existing content)",
    "  shot [label] [--selector <css> | --full]",
    "                              screenshot the page, one element, or the full scrollable page",
    "  end                         close the session and collect the video",
    "  resource create|cleanup <name> [note]",
    "Interact (state driving):",
    "  hover <css>                 move the pointer onto an element",
    "  focus <css>                 focus an element",
    "  press <key>                 press a key (Enter, Escape, Tab, Arrow*, ... or one character)",
    "  select <css> <value|text>   choose a <select> option and fire input/change",
    "  scroll <css> | scroll --to <x>,<y>",
    "  force-state <css> <hover|focus|active|visited|focus-visible|focus-within> | force-state --clear",
    "                              pin a CSS pseudo state via CDP until cleared or the session ends",
    "Observe:",
    "  inspect <css> [--styles <a,b,...>] [--all]",
    "                              rect + computed styles of the first (or every) match, as JSON",
    "  wait <css> [--gone] [--timeout <ms>]",
    "                              poll until present (or --gone); exit 1 on timeout",
    "  attrs <css>                 attributes of the first match, as JSON",
    "  console [--clear]           browser console entries (chromium-only)",
    "  dom [<css>] [--max-bytes <n>]",
    "                              outerHTML of one element, or the page source",
    "  url | title                 current page URL / title",
    "Environment:",
    "  resize <w>x<h> [--dpr <n>] [--clear-dpr]",
    "  cookie set <name> <value> [--domain <d>] [--path <p>] | cookie clear",
    "  storage set <local|session> <key> <value> | storage clear <local|session>",
    "                              cookie/storage values are never echoed to stdout or the timeline",
    "Mock:",
    "  mock <fixtures.json> | mock --clear",
    "                              fixtures: [{urlPattern, method?, status?, body, contentType?}]",
    "Exit codes: 0 ok, 2 usage, 3 no such element, 4 script error, 1 other (incl. wait timeout).",
    "A click/fill that lands but whose --shot screenshot fails still exits 0 and",
    "still writes its timeline row (with screenshotError): never retry it.",
  ].join("\n"));
  process.exit(2);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    // stderr only, one line: stdout must stay clean so `$(...)` capture of
    // `text`/`eval` is never polluted by an error message.
    console.error(failureLine(error));
    process.exit(exitCodeFor(error));
  });
}
