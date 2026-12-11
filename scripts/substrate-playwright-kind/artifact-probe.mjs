import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const [origin] = process.argv.slice(1);
const root = "/run/ci-agent-browser-artifacts";
const deadline = Date.now() + 90_000;
let png;
while (Date.now() < deadline && !png) {
  try {
    const { sessions } = JSON.parse(await readFile(root + "/manifest.json", "utf8"));
    const sessionId = sessions[0].sessionId;
    assert.match(sessionId, /^[a-f0-9-]{36}$/);
    const path = `${root}/sessions/${sessionId}/screenshots`;
    const files = (await readdir(path)).filter(name => /^[a-zA-Z0-9_-]+\.png$/.test(name));
    if (files.length >= 2) {
      const image = await readFile(`${path}/${files.at(-1)}`);
      if (image.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
        image.subarray(-8, -4).toString("ascii") === "IEND") png = image;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!png) await delay(500);
}
assert.ok(png && png.length <= 1024 * 1024);
const posted = await fetch(origin + "/browser-proof/artifact", { method: "POST",
  headers: { authorization: "Bearer substrate-egress-placeholder", "content-type": "application/json" },
  body: JSON.stringify({ sha256: createHash("sha256").update(png).digest("hex"), png: png.toString("base64") }),
});
assert.equal(posted.status, 204);
