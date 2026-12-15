import { readFile, writeFile, rename } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const entries = { preparer: "./cache-entry.mjs", checkout: "./checkout.mjs", manager: "./manager.mjs", playwright: "browser-owner" };

// Only the fixed entrypoints mount this directory. Never expose it
// through the package store, which the unprivileged agent can modify.
export async function activeEntry(role, uid, directory) {
  if (!Object.hasOwn(entries, role) || !uuid.test(uid)) throw new Error("Missing review store identity");
  const marker = directory + "/producer";
  const preparing = role === "preparer";
  for (let i = 0; i < 300; i++) {
    try {
      const producer = await readFile(marker, "utf8");
      if (!uuid.test(producer)) throw new Error("Invalid review store owner");
      return (producer === uid) === preparing ? entries[role] : undefined;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (preparing) {
        // A single preparer publishes the UID atomically before dropping privileges.
        await writeFile(marker + ".tmp", uid, { mode: 0o600 });
        await rename(marker + ".tmp", marker);
      } else {
        await sleep(100);
      }
    }
  }
  throw new Error("Review store owner not ready");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const uid = (await readFile("/run/ci-agent-store-identity/actor-uid", "utf8")).trim();
  const entry = await activeEntry(process.argv[2], uid, "/run/ci-agent-store-owner");
  if (!entry) {
    // Stand by until the Actor stops. Never let a timer expiry start the browser.
    if (process.argv[2] === "playwright") console.log("Browser withheld from store producer");
    for (;;) await sleep(60 * 60 * 1000);
  }
  // Only the shell wrapper may start the browser, after dropping privileges.
  if (entry !== "browser-owner") await import(entry);
}
