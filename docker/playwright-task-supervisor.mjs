import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { browserResourceBytes, browserResourceFile, browserResourceLimit, isBrowserResourceName, parseBrowserResources } from "./substrate-review/browser-resources.mjs";
import { loadPackagedPlaywrightChromium, MAX_PLAYWRIGHT_TASK_COMMANDS, openPlaywrightBrowserSession } from "./playwright-browser-session.mjs";

const MAX_REQUEST_BYTES = 40_960;
const MAX_MANIFEST_BYTES = 1024 * 1024;

function shotCommand(args) {
  const command = { name: "shot" };
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--selector" && !command.selector && !command.fullPage) {
      const selector = args[++index];
      if (!selector || selector.startsWith("--")) return;
      command.selector = selector;
    } else if (value === "--full" && !command.fullPage && !command.selector) {
      command.fullPage = true;
    } else if (value && !value.startsWith("--") && !command.label && value.length <= 200) {
      command.label = value;
    } else {
      return;
    }
  }
  return command;
}

function commandOf(argv) {
  if (!Array.isArray(argv) || argv.length > 4 || argv.some(arg => typeof arg !== "string" || arg.length > 8192)) return;
  const [name = "status", first, second, third] = argv;
  switch (name) {
    case "status":
    case "end":
    case "url":
    case "title":
    case "pages":
      if (argv.length <= 1) return { name };
      break;
    case "start":
      if (argv.length === 1 || (argv.length === 2 && first)) return { name, first };
      break;
    case "open":
    case "focus":
    case "text":
    case "press":
      if (first && argv.length === 2) return { name, first };
      break;
    case "click":
      if (first && (argv.length === 2 || (argv.length === 3 && second === "--shot"))) return { name, first, shot: second === "--shot" };
      break;
    case "fill":
      if (first && (argv.length === 3 || (argv.length === 4 && third === "--shot"))) return { name, first, second, shot: third === "--shot" };
      break;
    case "shot": return shotCommand(argv.slice(1));
    case "resource":
      if (argv.length === 3 && ["create", "cleanup"].includes(first) && isBrowserResourceName(second)) return { name, first, second };
      break;
  }
}

async function registerSession(artifactRoot, session, ownArtifact) {
  const destination = path.join(artifactRoot, "manifest.json");
  let file;
  let manifest = { sessions: [] };
  try {
    file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) throw new Error("Invalid browser artifact manifest");
    manifest = JSON.parse(await file.readFile("utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  } finally {
    await file?.close();
  }
  if (!manifest || !Array.isArray(manifest.sessions) || manifest.sessions.length >= 20) {
    throw new Error("Invalid or full browser artifact manifest");
  }

  manifest.sessions.unshift({
    sessionId: session.sessionId, browserSessionId: session.sessionId, browser: "playwright",
    browserVersion: session.browserVersion, startedAt: new Date().toISOString(),
  });
  const contents = JSON.stringify(manifest) + "\n";
  if (Buffer.byteLength(contents) > MAX_MANIFEST_BYTES) throw new Error("Browser artifact manifest is full");
  const staging = destination + "." + randomUUID();
  try {
    await writeFile(staging, contents, { mode: 0o600, flag: "wx" });
    await ownArtifact?.(staging);
    await rename(staging, destination);
  } finally {
    await rm(staging, { force: true });
  }
}

function acceptsToken(candidate, token) {
  return typeof candidate === "string" && /^[a-f0-9]{64}$/.test(candidate)
    && timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(token, "hex"));
}

async function recordTestResource(root, event, name, ownArtifact) {
  const destination = path.join(root, browserResourceFile);
  const saved = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code !== "ENOENT") throw error; });
  let resources = [];
  if (saved) {
    try {
      const info = await saved.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > browserResourceBytes) throw new Error("Invalid test resource ledger");
      resources = parseBrowserResources(JSON.parse(await saved.readFile("utf8")));
      if (!resources) throw new Error("Invalid test resource ledger");
    } finally { await saved.close(); }
  }
  const current = resources.find(resource => resource.name === name);
  if (event === "cleanup" && !current) throw new Error("Test resource was not registered in this task");
  if (current && Boolean(current.cleanedAt) === (event === "cleanup")) return {};
  if (!current && resources.length === browserResourceLimit) throw new Error("Test resource limit reached");
  const now = new Date().toISOString();
  const resource = event === "create" ? { name, createdAt: now }
    : { ...current, cleanedAt: now < current.createdAt ? current.createdAt : now };
  const contents = JSON.stringify([...resources.filter(entry => entry.name !== name), resource]);
  if (Buffer.byteLength(contents) > browserResourceBytes) throw new Error("Test resource ledger is full");
  const temporary = destination + "." + randomUUID();
  try {
    await writeFile(temporary, contents, { flag: "wx", mode: 0o600 });
    await ownArtifact?.(temporary);
    await rename(temporary, destination);
  } finally { await rm(temporary, { force: true }); }
  return {};
}

/**
 * The runner lease owner supplies a private artifact directory, allowed entry origins,
 * task cancellation, and real network containment in configureContext. An origin check
 * on explicit navigation cannot by itself contain browser redirects or subresources.
 * Socket permissions and the task capability assume processes outside this task cannot
 * read its environment (including task siblings with the same Unix uid).
 * The owner passes env to its agent invocations and awaits close on task exit.
 * If close cannot confirm cleanup, the owner must terminate the process boundary.
 */
export async function startPlaywrightTaskSupervisor(chromium, {
  taskId, artifactRoot, ownArtifact, signal, permittedOrigins, configureContext, transportRoot = tmpdir(),
  chromiumSandbox, proxy, recordVideo = true, captureFrames = false, replayCommands = false, protectedScreenshotOrigin, testResources = false,
  onRecordingStarted, deniedTestApiOrigins,
}) {
  signal.throwIfAborted();
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(taskId) || !path.isAbsolute(artifactRoot)
      || !path.isAbsolute(transportRoot) || typeof configureContext !== "function" || typeof chromiumSandbox !== "boolean"
      || !Array.isArray(permittedOrigins) || permittedOrigins.length === 0) {
    throw new Error("Missing Playwright task ownership or network policy");
  }
  if (!(await lstat(artifactRoot)).isDirectory()) throw new Error("Invalid Playwright artifact directory");
  const allowed = new Set(permittedOrigins.map(origin => {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.href !== url.origin + "/") throw new Error("Invalid Playwright entry origin");
    return url.origin;
  }));
  const directory = await mkdtemp(path.join(transportRoot, "ci-playwright-"));
  const socketPath = path.join(directory, "browser.sock");
  const token = randomBytes(32).toString("hex");
  const controller = new AbortController();
  const clients = new Set();
  let session;
  let pending;
  let closing;
  let commandCount = 0;
  let lastCommand;

  async function dispatch(command) {
    const { name, first, second, shot } = command;
    if (name === "status") {
      const browser = session?.isActive() ? { active: true, sessionId: session.sessionId } : { active: false };
      return { ...browser, allowedOrigins: [...allowed], ...(testResources && { testResources: true }),
        ...(deniedTestApiOrigins?.size && { deniedTestApiOrigins: [...deniedTestApiOrigins] }) };
    }
    if (name === "resource") {
      if (!testResources) throw new Error("Test resource reporting is unavailable");
      return recordTestResource(artifactRoot, first, second, ownArtifact);
    }
    if (name === "end") {
      const ending = session;
      session = undefined;
      return ending?.close();
    }
    if ((name === "start" || name === "open") && first) {
      const url = new URL(first);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !allowed.has(url.origin)) {
        const error = new Error("Browser entry origin is outside this task's scope");
        error.code = "entry_origin_denied";
        throw error;
      }
    }
    if (session && !session.isActive()) {
      const disconnected = session;
      session = undefined;
      await disconnected.close().catch(() => undefined);
    }
    if (!session) {
      const browserType = chromium ?? await loadPackagedPlaywrightChromium();
      const sessionId = randomUUID();
      session = await openPlaywrightBrowserSession(browserType, {
        sessionId, artifactRoot, ownArtifact, signal: controller.signal, configureContext,
        chromiumSandbox, proxy, recordVideo, captureFrames, protectedScreenshotOrigin, onRecordingStarted,
      });
      try {
        await registerSession(artifactRoot, session, ownArtifact);
      } catch (error) {
        try {
          await session.close();
        } finally {
          session = undefined;
          await rm(path.join(artifactRoot, "sessions", sessionId), { recursive: true, force: true });
        }
        throw error;
      }
    }
    controller.signal.throwIfAborted();
    switch (name) {
      case "start":
        if (first) await session.navigate(first);
        return { sessionId: session.sessionId, browserVersion: session.browserVersion };
      case "open": return session.navigate(first, { shot: true });
      case "click": return session.click(first, { shot });
      case "fill": return session.fill(first, second, { shot });
      case "press": return session.press(undefined, first);
      case "text": return session.text(first);
      case "url": return session.url();
      case "title": return session.title();
      case "shot": return session.screenshot(command);
      case "pages": return session.listPages();
      case "focus": return session.focus(first);
    }
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    clients.add(socket);
    const timer = setTimeout(() => socket.destroy(), 3000);
    timer.unref();
    let input = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("close", () => { clearTimeout(timer); clients.delete(socket); });
    socket.on("data", chunk => {
      if (input.length + chunk.length > MAX_REQUEST_BYTES) socket.destroy();
      else input = Buffer.concat([input, chunk]);
    });
    socket.once("end", () => {
      clearTimeout(timer);
      const reply = result => socket.end(JSON.stringify(result) + "\n");
      let request;
      try {
        request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input));
      } catch {
        return reply({ ok: false, error: "Invalid browser command request" });
      }
      if (request?.taskId !== taskId || !acceptsToken(request.token, token)) {
        return reply({ ok: false, error: "Browser command is outside this task" });
      }
      const command = commandOf(request.argv);
      if (!command) return reply({ ok: false, error: "Unsupported browser command or arguments" });
      const sequence = request.sequence;
      const argv = replayCommands ? JSON.stringify(request.argv) : undefined;
      if (replayCommands) {
        if (!Number.isSafeInteger(sequence) || sequence < 1) {
          return reply({ ok: false, error: "Invalid browser command sequence" });
        }
        if (lastCommand?.sequence === sequence && lastCommand.argv === argv) {
          void lastCommand.result.then(reply);
          return;
        }
        if (lastCommand && sequence <= lastCommand.sequence) {
          return reply({ ok: false, error: "Browser command sequence already passed" });
        }
      }
      if (closing || pending) return reply({ ok: false, error: "Browser supervisor is closing or busy" });
      if (command.name !== "status" && command.name !== "end" && ++commandCount > MAX_PLAYWRIGHT_TASK_COMMANDS) {
        return reply({ ok: false, error: "Browser command limit reached" });
      }
      const result = dispatch(command).then(
        result => ({ ok: true, result }),
        error => ({ ok: false, error: error.code === "entry_origin_denied" ? error.message : "Browser command failed" }),
      );
      if (replayCommands) lastCommand = { sequence, argv, result };
      pending = result.then(reply).finally(() => { pending = undefined; });
    });
  });
  server.maxConnections = 8;
  const abort = () => { void close().catch(() => {}); };

  function close({ interrupt = false } = {}) {
    closing ??= (async () => {
      signal.removeEventListener("abort", abort);
      // Start the bounded cancellation close before abort dispatch can choose
      // the ordinary close, which waits for the command to complete.
      const interrupted = interrupt ? session?.close({ interrupt }) : undefined;
      controller.abort();
      for (const socket of clients) socket.destroy();
      const stopped = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      const [serverResult, browserResult] = await Promise.allSettled([
        stopped,
        interrupted ?? Promise.resolve(pending).then(() => session?.close()),
      ]);
      await rm(directory, { recursive: true, force: true });
      const failures = [serverResult, browserResult].filter(result => result.status === "rejected").map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, "Playwright task supervisor cleanup failed");
      return browserResult.value;
    })();
    return closing;
  }

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        server.on("error", abort);
        resolve();
      });
    });
    await chmod(socketPath, 0o600);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      await close();
      signal.throwIfAborted();
    }
  } catch (error) {
    if (server.listening) await close();
    else await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    env: { CI_AGENT_PLAYWRIGHT_TASK: taskId, CI_AGENT_PLAYWRIGHT_SOCKET: socketPath, CI_AGENT_PLAYWRIGHT_TOKEN: token },
    latestFrame: () => !closing && session?.isActive() ? session.latestFrame() : undefined,
    async protectedPreviewFrame() {
      const current = session;
      if (closing || !current?.isActive()) return;
      const frame = await current.protectedPreviewFrame();
      const stillSafe = () => !closing && session === current && Boolean(frame?.stillSafe());
      if (frame && stillSafe()) return { jpeg: frame.jpeg, stillSafe };
    },
    close,
  };
}
