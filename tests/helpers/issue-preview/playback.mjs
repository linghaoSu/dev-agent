import assert from "node:assert/strict";
import { loadPackagedPlaywrightChromium } from "/opt/ci-agent/playwright-browser-session.mjs";

let source = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) source += chunk;
const { video, png, rsbuild } = JSON.parse(source);
const chromium = await loadPackagedPlaywrightChromium();
const browser = await chromium.launch({ channel: "chromium", chromiumSandbox: false });
try {
  const page = await browser.newPage();
  const proof = await page.evaluate(async ({ video, png, rsbuild }) => {
    const image = new Image();
    image.src = "data:image/png;base64," + png;
    await image.decode();
    const clip = document.createElement("video");
    document.body.append(clip);
    clip.muted = true;
    clip.src = "data:video/webm;base64," + video;
    // The Rsbuild entry applies this background only after its JS bundle executes.
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 8;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const rendered = media => {
      ctx.drawImage(media, 0, 0, 8, 8);
      const pixels = ctx.getImageData(0, 0, 8, 8).data;
      let green = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const g = pixels[i+1];
        if (g > 110 && g > pixels[i] + 50 && g > pixels[i+2] + 40) green++;
      }
      return green > 32;
    };
    if (rsbuild && !rendered(image)) throw new Error("Missing rendered Rsbuild heading in PNG");
    const frame = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("No rendered WebM frame")), 10000);
      const check = (_, meta) => {
        if (rsbuild && !rendered(clip)) return clip.requestVideoFrameCallback(check);
        clearTimeout(timeout);
        resolve(meta.presentedFrames);
      };
      clip.requestVideoFrameCallback(check);
    });
    if (rsbuild) clip.playbackRate = 2;
    await clip.play();
    return { width: clip.videoWidth, height: clip.videoHeight, frames: await frame, imageWidth: image.width };
  }, { video, png, rsbuild });
  assert(proof.width === 960 && proof.height === 540 && proof.frames > 0 && proof.imageWidth > 0);
  console.log("Verified recording playback and PNG decode");
} finally { await browser.close(); }
