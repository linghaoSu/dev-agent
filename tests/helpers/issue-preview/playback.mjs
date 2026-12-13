import assert from "node:assert/strict";
import { loadPackagedPlaywrightChromium } from "/opt/ci-agent/playwright-browser-session.mjs";

let source = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) source += chunk;
const { video, png } = JSON.parse(source);
const chromium = await loadPackagedPlaywrightChromium();
const browser = await chromium.launch({ channel: "chromium", chromiumSandbox: false });
try {
  const page = await browser.newPage();
  const proof = await page.evaluate(async ({ video, png }) => {
    const image = new Image();
    image.src = "data:image/png;base64," + png;
    await image.decode();
    const clip = document.createElement("video");
    document.body.append(clip);
    clip.muted = true;
    clip.src = "data:video/webm;base64," + video;
    const frame = new Promise(resolve => clip.requestVideoFrameCallback((_, meta) => resolve(meta.presentedFrames)));
    await clip.play();
    return { width: clip.videoWidth, height: clip.videoHeight, frames: await frame, imageWidth: image.width };
  }, { video, png });
  assert(proof.width === 960 && proof.height === 540 && proof.frames > 0 && proof.imageWidth > 0);
  console.log("Verified recording playback and PNG decode");
} finally { await browser.close(); }

