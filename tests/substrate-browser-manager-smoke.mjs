// GitHub Actions: isolated runner network, pinned Chromium and Manager files
// copied from their release images. The coding agent and HTTP peers are fixtures.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { chmod, chown, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { loadPackagedPlaywrightChromium } from "/opt/ci-agent/playwright-browser-session.mjs";
import { startPlaywrightTaskSupervisor } from "/opt/ci-agent/playwright-task-supervisor.mjs";

const root = "/run/ci-agent-browser-artifacts";
const output = "/run/ci-agent-output";
const { mode } = process.env;
const wrongRunner = mode === "issue-recording-cancelled-wrong-run";
const activeNavigation = mode === "issue-recording-cancelled-active";
const cancelled = mode === "issue-recording-cancelled" || wrongRunner || activeNavigation;
const directIssue = mode === "direct-issue-recording";
const issueImplementation = directIssue || mode === "issue-recording" || mode === "issue-recording-reject" || cancelled;
const origin = issueImplementation ? "http://127.0.0.1:4173" : "https://preview.example.test";
const recordingMode = mode === "recording" || mode === "recording-reject" || issueImplementation;
const resourceOnly = mode === "resources-only";
const finalizeRoot = "/run/ci-agent-browser-finalize";
const review = "https://review.example.test";
process.env.CI_AGENT_REVIEW_ORIGIN = review;
const runId = randomUUID(), actorUid = randomUUID(), targetSha = "a".repeat(40);
const input = {
  runId, actorUid, targetSha, baseSha: "b".repeat(40), targetBranch: "main",
  prompt: "Review", repositoryUrl: "https://git.example.test/team/repo.git",
  supportsFailureStage: true, browserArtifactsVersion: 1, supportsReviewActivity: mode === "accept" || resourceOnly,
  supportsReviewPreparation: resourceOnly, supportsLiveReviewActivity: resourceOnly,
};
if (directIssue) Object.assign(input, {
  outputKind: "direct-issue-implementation", issueIid: 42, baseSha: targetSha, directActorId: 9,
});
else if (issueImplementation) Object.assign(input, {
  outputKind: "approved-issue-implementation", issueIid: 42, baseSha: targetSha,
  approvedPlan: { artifactId: randomUUID(), planHash: "c".repeat(64) },
});
if (cancelled) input.supportsBrowserSeal = true;
if (recordingMode || resourceOnly) {
  input.supportsBrowserRecording = true;
  input.supportsBrowserOperationScreenshots = true;
  input.supportsBrowserTestResources = true;
}
const checkout = "/run/ci-agent-checkout";
for (const dir of [checkout, root, output + "/answer", "/run/ci-agent-manager"]) await mkdir(dir, { recursive: true });
await writeFile(checkout + "/checkout.json", JSON.stringify({ ...input, state: "ready" }));
const title = issueImplementation ? "Approved Issue loopback app" : "Test card";
const html = `<h1>${title}</h1><input id="ordinary" style="position:absolute;top:80px;left:32px;width:150px;height:30px;background:red">` +
  '<input id="sensitive" type="password" style="position:absolute;top:140px;left:32px">' +
  '<button style="position:absolute;top:190px;left:32px">Toggle</button>';
let issuePageRequests = 0, navigationStartedAt, navigationClosedAt, recordingReceivedAt;
const issueApp = issueImplementation ? createServer((request, response) => {
  if (activeNavigation && request.method === "GET" && request.url === "/stalled-navigation") {
    navigationStartedAt = performance.now();
    response.once("close", () => { navigationClosedAt = performance.now(); });
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.write("<!doctype html><title>Still loading</title>");
    issueApp.emit("navigation-pending");
    return;
  }
  if (request.method !== "GET" || request.url !== "/private-page") return response.writeHead(404).end();
  issuePageRequests++;
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
}) : undefined;
const session = await startPlaywrightTaskSupervisor(undefined, {
  taskId: runId, artifactRoot: root, signal: new AbortController().signal, recordVideo: recordingMode ? "on-demand" : false,
  permittedOrigins: [origin], chromiumSandbox: false,
  ...(recordingMode && { protectedScreenshotOrigin: origin }),
  testResources: recordingMode || resourceOnly,
  ...(cancelled && { onRecordingStarted: async () => {
    const marker = root + "/.recording-started";
    await writeFile(marker, "", { mode: 0o640, flag: "wx" });
    await chown(marker, 1000, 1000);
  } }),
  configureContext: context => context.route("**/*", route => new URL(route.request().url()).origin === origin
    ? issueImplementation ? route.continue() : route.fulfill({ contentType: "text/html", body: html }) : route.abort()),
});
const cli = async (...args) => (await promisify(execFile)("/usr/local/bin/ci-agent-playwright", args, {
  env: { ...process.env, ...session.env }, timeout: 30_000,
})).stdout.trim();

async function finishForManager(signal) {
  while (true) {
    try {
      assert((await lstat(finalizeRoot + "/request")).isFile());
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(25, undefined, { signal });
    }
  }
  const interrupt = await lstat(finalizeRoot + "/interrupt").catch(() => undefined);
  assert.equal(Boolean(interrupt), cancelled);
  if (interrupt) assert(interrupt.isFile() && interrupt.uid === 0 && interrupt.size === 0);
  await session.close({ interrupt: Boolean(interrupt) });
  await writeFile(root + "/.recording-finalized", "", { mode: 0o640 });
  await chown(root + "/.recording-finalized", 1000, 1000);
}

async function verifyPlayback(bytes, screenshot) {
  const chromium = await loadPackagedPlaywrightChromium();
  const browser = await chromium.launch({ channel: "chromium", chromiumSandbox: false });
  try {
    const page = await browser.newPage();
    const trace = await page.evaluate(async (data) => {
      const video = document.createElement("video");
      video.muted = true;
      video.src = "data:video/webm;base64," + data;
      document.body.append(video);
      const frame = new Promise(resolve => video.requestVideoFrameCallback((_, metadata) => resolve(metadata.presentedFrames)));
      await video.play();
      return { duration: video.duration, width: video.videoWidth, height: video.videoHeight, frames: await frame };
    }, bytes.toString("base64"));
    assert(trace.duration > 0 && Number.isFinite(trace.duration));
    assert.equal(trace.width, 960);
    assert.equal(trace.height, 540);
    assert(trace.frames > 0);
    const pixels = await page.evaluate(async data => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      return [[40, 90], [20, 90]].map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data));
    }, screenshot);
    assert.deepEqual(pixels, [[0, 0, 0, 255], [255, 255, 255, 255]]);
  } finally {
    await browser.close();
  }
}

try {
  if (issueApp) await once(issueApp.listen(4173, "127.0.0.1"), "listening");
  if (recordingMode || resourceOnly) {
    assert.deepEqual(JSON.parse(await cli("status")), { active: false, allowedOrigins: [origin], testResources: true, batch: true });
    await assert.rejects(cli("resource", "cleanup", "Not registered"), /Browser command failed/);
    await assert.rejects(cli("resource", "create", "../private-data"), /Unsupported browser command/);
    await cli("resource", "create", "Temporary item");
    await cli("resource", "create", "Temporary item");
    await cli("resource", "cleanup", "Temporary item");
    await cli("resource", "create", "预览测试 1");
  }
  let opened, filled, expected;
  if (!resourceOnly) {
    await cli("start");
    if (cancelled) await assert.rejects(lstat(root + "/.recording-started"), { code: "ENOENT" });
    opened = JSON.parse(await cli("open", origin + "/private-page"));
    if (cancelled) {
      const marker = await lstat(root + "/.recording-started");
      assert.equal(marker.size, 0);
      assert.equal(marker.uid, 1000);
      await chown(root, 1000, 1000);
      await chmod(root, 0o750);
    }
    filled = JSON.parse(await cli("fill", "#ordinary", "private-field", "--shot"));
    assert.equal(await cli("text", "h1"), title);
    if (issueImplementation) {
      assert(issuePageRequests > 0);
      await assert.rejects(cli("open", "http://127.0.0.1:4174/private-page"), /Browser entry origin is outside this task's scope/);
    }
    if (recordingMode) {
      assert.equal(JSON.parse(await cli("click", "button")).screenshotPath, undefined);
      assert(JSON.parse(await cli("click", "button", "--shot")).screenshotPath);
    }
    const shot = JSON.parse(await cli("shot", "private-label", "--selector", "h1"));
    expected = (await readFile(root + "/" + shot.screenshotPath)).toString("base64");
  }
  let finalization;
  if (recordingMode) {
    const withheld = JSON.parse(await cli("fill", "#sensitive", "private-secret", "--shot"));
    assert.equal(withheld.screenshotPath, undefined);
    assert.equal(withheld.screenshotError, "Screenshot could not be captured");
    const reopened = JSON.parse(await cli("open", origin + "/private-page"));
    assert.equal(reopened.status, 200);
    assert.equal(reopened.screenshotPath, undefined);
    await mkdir(finalizeRoot, { mode: 0o750 });
    await chown(finalizeRoot, 0, 1000);
    await chmod(finalizeRoot, 0o750);
    await writeFile(root + "/.recording-ready", "", { mode: 0o640 });
    await chown(root + "/.recording-ready", 1000, 1000);
    if (!wrongRunner) finalization = finishForManager(AbortSignal.timeout(activeNavigation ? 35_000 : 20_000));
  }
  if (activeNavigation) {
    const waiting = once(issueApp, "navigation-pending", { signal: AbortSignal.timeout(8000) });
    void cli("open", origin + "/stalled-navigation").catch(() => undefined);
    await waiting;
  }
  const path = review + "/internal/substrate/runs/" + runId;
  const runner = "http://127.0.0.1:8091";
  let key, receipt, first, terminal, recording, candidateResult, calls = 0, granted = false, observedStop = false;
  const candidateBundle = Buffer.from("signed fixture candidate bundle");
  const order = [];
  const ok = () => new Response(null, { status: 204 });
  globalThis.fetch = async (url, init) => {
    if (url === review + "/internal/substrate/run/input") return Response.json(input);
    if (url === path + "/manager-key") {
      key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: JSON.parse(init.body).publicKey }, format: "jwk" });
      return cancelled ? new Response(null, { status: 204, headers: {
        "x-dev-agent-browser-preview-nonce": "a".repeat(43),
      } }) : ok();
    }
    if (url === runner + "/healthz" || (!cancelled && init.method === "DELETE")) return ok();
    if (url === runner + "/runs/" + runId) {
      if (init.method === "DELETE") {
        assert(granted && receipt.state === "running");
        await assert.rejects(lstat(finalizeRoot + "/request"), { code: "ENOENT" });
        order.push("runner-stop");
        receipt = { ...receipt, state: "cancelled", ...(wrongRunner && { runId: randomUUID() }) };
        return new Response(null, { status: 202 });
      }
      if (init.method === "GET") {
        if (cancelled && receipt.state === "cancelled") observedStop = true;
        return Response.json(receipt);
      }
      if (calls++ === 0 || mode === "timeout") return new Response(null, { status: 425 });
      // Replay only the synthetic request body, never the control headers, in the real Runner image.
      if (mode === "issue-recording" || mode === "recording") {
        await writeFile(`/tmp/manager-start/${mode}.json`, init.body, { flag: "wx", mode: 0o600 });
      }
      const { prompt, implementation } = JSON.parse(init.body);
      assert.equal(implementation, issueImplementation ? true : undefined);
      if (!issueImplementation) {
        assert.ok(prompt.startsWith(input.prompt));
        assert.match(prompt, /including changeSummary and comments/);
        assert.doesNotMatch(prompt, /Chinese|中文/);
      }
      receipt = { runId, targetSha, state: cancelled ? "running" : "exited", exitCode: 0, promptDigest: createHash("sha256").update(prompt).digest("hex") };
      if (cancelled) { receipt.implementation = true; return ok(); }
      if (issueImplementation) {
        receipt.implementation = true;
        receipt.candidate = { candidateSha: "d".repeat(40), candidateTree: "e".repeat(40),
          bundleSha256: createHash("sha256").update(candidateBundle).digest("hex") };
        await writeFile(output + "/git-candidate.bundle", candidateBundle, { mode: 0o640 });
      }
      await writeFile(output + "/review-store.status", "exit:124\n", { mode: 0o640 });
      await writeFile(output + "/stderr.log", "Review package store: offline install completed\n");
      await writeFile(output + "/result.json", JSON.stringify(receipt));
      await writeFile(output + "/stdout.jsonl", JSON.stringify({ type: "item.completed", item: {
        id: "item_1", type: "command_execution", command: "git status -- private-field",
        aggregated_output: "private-output", exit_code: 0,
      } }), { mode: 0o640 });
      await writeFile(output + "/answer/final.txt", issueImplementation ? "实施候选已准备: verified" : JSON.stringify({ changeSummary: "Verified", comments: [] }));
      return ok();
    }
    const kind = url.slice(path.length + 1);
    const signature = init.headers["x-dev-agent-manager-signature"];
    const domain = Buffer.from(`ci-agent.substrate.review.${kind}.v1\n${runId}\n${actorUid}\n`);
    const signed = Buffer.concat([domain, createHash("sha256").update(init.body).digest()]);
    if (init.method !== (kind === "activity" ? "POST" : "PUT") || !verify(null, signed, key, Buffer.from(signature, "base64url"))) {
      return new Response(null, { status: 403 });
    }
    if (kind === "activity") {
      assert(resourceOnly);
      assert.deepEqual(JSON.parse(init.body), { targetSha, reviewStore: { state: "exit", exitCode: 124 } });
      order.push(kind);
      return ok();
    }
    if (kind === "browser-seal" && cancelled) {
      assert.deepEqual(JSON.parse(init.body), { targetSha, started: true });
      if (receipt?.state !== "running" || !await lstat(finalizeRoot + "/preview-request").catch(() => undefined)) return ok();
      if (activeNavigation) assert.equal(navigationClosedAt, undefined);
      granted = true;
      order.push(kind);
      return new Response(null, { status: 202, headers: { "x-dev-agent-browser-seal-ms": "29000" } });
    }
    order.push(kind);
    if (url === path + "/result") {
      terminal = JSON.parse(init.body);
      return ok();
    }
    if (url === path + "/git-candidate" && issueImplementation) {
      candidateResult = JSON.parse(init.body);
      return ok();
    }
    if (url === path + "/browser-recording") {
      assert.equal(init.headers["content-type"], "video/webm");
      assert(Buffer.isBuffer(init.body));
      recording = init.body;
      recordingReceivedAt = performance.now();
      return mode === "recording-reject" ? new Response(null, { status: 413 }) : ok();
    }
    if (url !== path + "/browser-artifacts") return new Response(null, { status: 400 });
    if (mode === "reject" || mode === "issue-recording-reject") return new Response(null, { status: 409 });
    if (!first) {
      first = { signature, body: init.body };
      return new Response(null, { status: 404 });
    }
    if (first.signature !== signature || first.body !== init.body) return new Response(null, { status: 409 });
    return ok();
  };
  await import("/opt/review/manager.mjs");
  await finalization;
  if (cancelled) await assert.rejects(lstat(finalizeRoot + "/preview-request"), { code: "ENOENT" });
  if (mode === "timeout") {
    assert.equal(receipt, undefined);
    assert.deepEqual(order, ["result"]);
    assert.deepEqual(terminal, { targetSha, status: "failed", stage: "browser-start" });
  } else assert.equal(calls, 2); // 425 and a single successful start.
  if (mode === "issue-recording-reject") {
    assert.deepEqual(order, ["browser-artifacts", "git-candidate"]);
    assert.equal(terminal, undefined);
    assert.equal(candidateResult.bundleSha256, receipt.candidate.bundleSha256);
  } else if (mode === "reject") {
    assert.deepEqual(order, ["browser-artifacts", "result"]);
    assert.deepEqual(terminal, { targetSha, status: "failed", stage: "browser-artifacts" });
  } else if (mode === "accept") {
    assert.deepEqual(order, ["browser-artifacts", "browser-artifacts", "result"]);
    assert.equal(terminal.status, "completed");
    assert.deepEqual(terminal.activity, { steps: [{ tool: "git status", status: "completed", exitCode: 0 }] });
    assert.doesNotMatch(first.body, /private-|preview\.example|screenshotPath|operationId/);
    const ops = JSON.parse(first.body).operations;
    assert.deepEqual(ops.map(o => o.action), ["open", "fill", "text", "screenshot"]);
    assert.ok(ops.at(-1).pngBase64 === expected);
    process.stdout.write(first.body);
  } else if (resourceOnly) {
    assert.deepEqual(order, ["activity", "browser-artifacts", "browser-artifacts", "result"]);
    assert.equal(terminal.status, "completed");
    const bundle = JSON.parse(first.body);
    assert.equal(bundle.version, 2);
    assert.deepEqual(bundle.operations, []);
    assert.equal(bundle.recording, undefined);
    assert.deepEqual(bundle.resources.map(({ name, cleanedAt }) => [name, Boolean(cleanedAt)]),
      [["Temporary item", true], ["预览测试 1", false]]);
    assert.doesNotMatch(first.body, /private-data|Not registered/);
    process.stdout.write(first.body);
  } else if (wrongRunner) {
    assert(granted && observedStop);
    assert.deepEqual(order, ["browser-seal", "runner-stop"]);
    assert.equal(terminal, undefined);
    assert.equal(candidateResult, undefined);
    assert.equal(recording, undefined);
    await assert.rejects(lstat(finalizeRoot + "/request"), { code: "ENOENT" });
  } else if (recordingMode) {
    const media = ["browser-artifacts", "browser-artifacts", "browser-recording"];
    if (cancelled) {
      assert(granted && observedStop);
      assert.deepEqual(order, ["browser-seal", "runner-stop", ...media]);
      assert.equal(terminal, undefined);
      assert.equal(candidateResult, undefined);
      if (activeNavigation) {
        assert(navigationStartedAt !== undefined && navigationClosedAt !== undefined && recordingReceivedAt !== undefined);
        // This response never completes on its own. In the normal 15 s browser
        // action budget, waiting for navigation would consume the seal window.
        assert(recordingReceivedAt - navigationStartedAt < 12_000,
          `Recording upload waited for stalled navigation: ${Math.round(recordingReceivedAt - navigationStartedAt)} ms`);
        assert(navigationClosedAt <= recordingReceivedAt);
      }
    } else assert.deepEqual(order, [...media, issueImplementation ? "git-candidate" : "result"]);
    if (issueImplementation && !cancelled) {
      assert.equal(terminal, undefined);
      assert.equal(candidateResult.bundleSha256, receipt.candidate.bundleSha256);
      assert.equal(candidateResult.bundle, candidateBundle.toString("base64url"));
    } else if (!cancelled) assert.equal(terminal.status, "completed");
    const bundle = JSON.parse(first.body);
    assert.equal(bundle.version, 2);
    assert.equal(bundle.recording.bytes, recording.length);
    assert.equal(bundle.recording.sha256, createHash("sha256").update(recording).digest("hex"));
    assert.deepEqual(bundle.resources.map(({ name, cleanedAt }) => [name, Boolean(cleanedAt)]),
      [["Temporary item", true], ["预览测试 1", false]]);
    assert.doesNotMatch(first.body, /private-|preview\.example|screenshotPath|screenshotPolicy|operationId/);
    const shots = bundle.operations.filter(op => op.pngBase64);
    assert.deepEqual(shots.map(op => op.action), ["open", "fill", "click", "screenshot"]);
    const openPng = (await readFile(root + "/" + opened.screenshotPath)).toString("base64");
    assert.equal(shots[0].pngBase64, openPng);
    assert.equal(shots[1].pngBase64, (await readFile(root + "/" + filled.screenshotPath)).toString("base64"));
    assert.equal(shots[3].pngBase64, expected);
    assert(bundle.operations.some(op => Number.isSafeInteger(op.videoTimeMs)));
    if (mode === "recording" || issueImplementation) {
      await verifyPlayback(recording, openPng);
      process.stdout.write(JSON.stringify({ bundle, video: recording.toString("base64") }));
    }
  }
} finally {
  await session.close();
  issueApp?.closeAllConnections();
  issueApp?.close();
}
