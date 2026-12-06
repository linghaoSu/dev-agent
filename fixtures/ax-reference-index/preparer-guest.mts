import assert from "node:assert/strict";
import { join } from "node:path";
import { withAxPreparerGuest } from "../../packages/runner/src/ax/preparer-guest.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const address = process.env.AX_PREPARER_TLS_ADDRESS;
const directory = process.env.AX_PREPARER_TLS_DIR;
const [atespace, name, referencePayload] = process.argv.slice(2);
assert(address && /^127\.0\.0\.1:[0-9]+$/.test(address));
assert(directory && atespace && name && referencePayload);

const ref = { atespace, name };
const signal = AbortSignal.timeout(90_000);
await withAxPreparerGuest({ address, authority: "reference-preparer.example.invalid", caFile: join(directory, "ca.pem"),
  certFile: join(directory, "accepted.pem"), keyFile: join(directory, "accepted.key") }, ref, async guest => {
  const started = await guest.startProcess(ref, { cwd: "/workspace", timeoutMs: 60_000, command: [
    "/bin/sh", "-ec", `node /opt/reference-index/index.mjs prepare
node -e 'require("node:fs").writeFileSync("/mnt/ate-reference/seed.txt", process.argv[1])' "$1"`,
    "seed-reference", referencePayload,
  ] }, signal);
  const { process } = await guest.followProcess(ref, started.processId, { timeoutMs: 65_000, signal,
    onOutput: (stream, bytes) => { if (stream === "stderr") console.error(bytes.toString()); } });
  assert.equal(process.exitCode, 0);
  const content: Buffer[] = [];
  for await (const chunk of guest.readFile(ref, "/mnt/ate-reference/seed.txt", signal)) content.push(chunk);
  assert.equal(Buffer.concat(content).toString(), referencePayload);
  await guest.writeFile(ref, "/tmp/reference-preparer.stop", "stop", signal);
});
console.log("real AX preparer Guest seeded the reference over the authenticated tunnel");
