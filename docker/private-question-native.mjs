import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { request } from "node:http";

const [cli, ...args] = process.argv.slice(2);
const last = "/tmp/evidence/last";
args.splice(-1, 0, "--output-last-message", last);
let input = readFileSync(0);
for (;;) {
  const result = spawnSync(cli, args, { input, maxBuffer: 1024 * 1024 });
  if (result.status !== 0) process.exit(1);
  const text = readFileSync(last, "utf8");
  unlinkSync(last);
  if (!/^\s*\{\s*"review_read"\s*:/.test(text)) {
    process.stdout.write(result.stdout);
    break;
  }
  const response = await new Promise((resolve, reject) => {
    request({ socketPath: "/run/private-reads.sock", method: "POST", path: "/read", agent: false }, resolve)
      .on("error", reject).end(text);
  });
  if (response.statusCode !== 200) process.exit(1);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  input = Buffer.concat(chunks);
}
