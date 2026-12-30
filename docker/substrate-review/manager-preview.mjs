import { createHash, sign } from "node:crypto";
import { constants, lstat, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { request } from "./actor-io.mjs";
import { deniedApiFile, isTestApiOrigin, maxApiOrigins } from "./browser-resources.mjs";

export const browserPreviewNonceHeader = "x-dev-agent-browser-preview-nonce";
const policy = "preview-masked-v1";
const jpegLimit = 256 * 1024;
const base64Limit = 4 * Math.ceil(jpegLimit / 3);
const maxSampleAge = 1_000;
const sampleInterval = 500;
const previewTimeout = 750;
const paths = { artifacts: "/run/ci-agent-browser-artifacts", finalize: "/run/ci-agent-browser-finalize" };

export function acceptsBrowserPreview(input) {
  // The intake releases a nonce only for an eligible run. Never infer it from recording capability.
  const review = input.outputKind === undefined && input.supportsLiveReviewActivity === true;
  return (review || input.outputKind === "approved-issue-implementation") && input.workspaceKind === undefined &&
    input.browserArtifactsVersion === 1 && input.supportsBrowserRecording === true;
}

function isSidecarFile(info, mode) {
  return info.isFile() && info.uid === 1000 && info.gid === 1000 && info.nlink === 1 && (info.mode & 0o777) === mode;
}

function fresh(mtimeMs) {
  // Both containers share the Actor's local filesystem and clock. The server
  // uses its own receipt clock for the user-facing frame expiry.
  const age = Date.now() - mtimeMs;
  return age >= 0 && age <= maxSampleAge;
}

async function readSample(filename, denials = false) {
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return;
  try {
    const info = await file.stat();
    if (!isSidecarFile(info, 0o640) || info.size < 1 || info.size > (denials ? 4096 : base64Limit + 512) ||
        (!denials && !fresh(info.mtimeMs))) return;
    const bytes = Buffer.alloc(info.size + 1);
    const read = await file.read(bytes);
    if (read.bytesRead !== info.size) return;
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, info.size)));
    if (denials) return Array.isArray(value) && value.length <= maxApiOrigins && value.every(isTestApiOrigin) ? value : undefined;
    const { kind, sequence, jpegBase64 } = value ?? {};
    if (value?.policy !== policy || !Number.isSafeInteger(sequence) || sequence <= 0) return;
    if (kind === "clear" && Object.keys(value).length === 3) return { kind, sequence, mtimeMs: info.mtimeMs };
    if (kind !== "frame" || Object.keys(value).length !== 4 || typeof jpegBase64 !== "string" || jpegBase64.length > base64Limit) return;
    const jpeg = Buffer.from(jpegBase64, "base64");
    if (jpeg.length < 5 || jpeg.length > jpegLimit || jpeg.toString("base64") !== jpegBase64 ||
        jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) return;
    return { kind, sequence, jpegBase64, mtimeMs: info.mtimeMs };
  } catch { return; }
  finally { await file.close(); }
}

async function startSampling(volume) {
  const ready = await lstat(join(volume.artifacts, ".recording-ready")).catch(() => undefined);
  if (!ready || !isSidecarFile(ready, 0o640) || ready.size !== 0) return;
  const [artifacts, finalize] = await Promise.all([lstat(volume.artifacts), lstat(volume.finalize)]);
  if (!artifacts.isDirectory() || artifacts.uid !== 1000 || artifacts.gid !== 1000 || (artifacts.mode & 0o777) !== 0o750 ||
      !finalize.isDirectory() || finalize.uid !== 0 || finalize.gid !== 1000 || (finalize.mode & 0o777) !== 0o750) return;
  const marker = join(volume.finalize, "preview-request");
  const file = await open(marker, "wx", 0o640);
  try {
    return await file.stat();
  } finally { await file.close(); }
}

export function startBrowserPreviewHandoff(runPath, key, input, nonce, cancellation, volume = paths) {
  if (!acceptsBrowserPreview(input) || typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) return;
  const ended = new AbortController();
  const signal = AbortSignal.any([cancellation, ended.signal]);
  const domain = Buffer.from(`ci-agent.substrate.review.browser-preview.v1\n${input.runId}\n${input.actorUid}\n`);
  let marker, observed = 0, delivered = 0, mayBeVisible = false;

  async function send(kind, jpegBase64, active, origins) {
    if (active.aborted) return;
    if (!origins) mayBeVisible = kind === "frame";
    const body = JSON.stringify({ kind, sequence: ++delivered, policy, nonce, targetSha: input.targetSha, jpegBase64, origins });
    const signature = sign(null, Buffer.concat([domain, createHash("sha256").update(body).digest()]), key).toString("base64url");
    const status = await request(`${runPath}/browser-preview`, { method: "PUT", body, signature, signal: active,
      timeoutMs: previewTimeout, codeOnly: true, allowedStatus: 409 }).catch(() => false);
    if (status === 409) ended.abort();
    return status;
  }

  const pump = (async () => {
    let reported = 0;
    while (!signal.aborted) {
      marker ??= await startSampling(volume);
      if (marker) {
        const sample = await readSample(join(volume.artifacts, ".live-preview.json"));
        if (sample && fresh(sample.mtimeMs) && sample.sequence > observed) {
          observed = sample.sequence;
          await send(sample.kind, sample.jpegBase64, signal);
        } else if ((!sample || !fresh(sample.mtimeMs)) && mayBeVisible) await send("clear", undefined, signal);
        if (input.outputKind === undefined && reported < maxApiOrigins) {
          const origins = await readSample(join(volume.artifacts, deniedApiFile), true);
          if (origins?.length > reported) {
            const status = await send("test-api-denials", undefined, signal, origins);
            // Older intakes and reviews without an identifiable requester still accept ordinary frames.
            if (status === false) reported = maxApiOrigins;
            else if (status === 204) reported = origins.length;
          }
        }
      }
      await delay(sampleInterval, undefined, { signal });
    }
  })().catch(() => undefined);

  return async () => {
    ended.abort();
    await pump;
    if (mayBeVisible) await send("clear", undefined, cancellation);
    if (marker) {
      const filename = join(volume.finalize, "preview-request");
      const current = await lstat(filename).catch(() => undefined);
      if (current?.dev === marker.dev && current.ino === marker.ino) await unlink(filename).catch(() => undefined);
    }
  };
}
