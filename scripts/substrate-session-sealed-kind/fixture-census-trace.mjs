import { writeSync } from "node:fs";

const fd = Number(process.env.CI_AGENT_SUBSTRATE_PEER_CONTROL_FD);
const notes = new Set();
let pastOtherUnsubscribe = false;
export function traceCensus(marker) {
  if (marker.startsWith("unsubscribe-other-")) pastOtherUnsubscribe = true;
  if (pastOtherUnsubscribe && !marker.startsWith("unsubscribe-")) marker = "after-unsubscribe " + marker;
  if (!Number.isSafeInteger(fd) || fd < 3 || notes.size >= 48 || notes.has(marker)) return;
  if (!/^[a-z0-9][a-z0-9 /:=-]{0,110}$/u.test(marker)) return;
  notes.add(marker);
  try { writeSync(fd, JSON.stringify({ fixtureCensus: marker }) + "\n"); }
  catch { /* A diagnostic cannot change the census outcome. */ }
}
