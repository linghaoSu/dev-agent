import { randomUUID } from "node:crypto";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const protectedPreviewName = ".live-preview.json";
export const protectedPreviewRequest = "preview-request";
const policy = "preview-masked-v1";
const sampleInterval = 500;

/** One file in the existing sidecar-only write volume. The reader must check
 * mtime and consume each sequence only once, including after the sidecar exits. */
export async function publishProtectedPlaywrightPreview(artifactRoot, readFrame, signal) {
  const destination = join(artifactRoot, protectedPreviewName);
  let sequence = 0;
  let ownsFrame = false;
  let cleared = false;
  try {
    while (!signal.aborted) {
      const frame = await readFrame();
      if (signal.aborted) break;
      if (frame || !cleared) {
        const id = ++sequence;
        const staging = destination + "." + randomUUID();
        const clear = { kind: "clear", policy, sequence: id };
        let visible = Boolean(frame?.stillSafe());
        try {
          await writeFile(staging, JSON.stringify(visible
            ? { kind: "frame", policy, sequence: id, jpegBase64: frame.jpeg.toString("base64") } : clear),
          { flag: "wx", mode: 0o600 });
          await chmod(staging, 0o640);
          // A navigation or a sensitive operation can begin while the frame is written.
          if (visible && !frame.stillSafe()) {
            visible = false;
            await writeFile(staging, JSON.stringify(clear));
          }
          if (signal.aborted) break;
          await rename(staging, destination);
          ownsFrame = true;
          cleared = !visible;
        } finally {
          await rm(staging, { force: true });
        }
      }
      await delay(sampleInterval, undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error;
      });
    }
  } finally {
    if (ownsFrame) await rm(destination, { force: true });
  }
}
