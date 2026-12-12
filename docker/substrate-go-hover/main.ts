import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { prewarmGoSnapshots } from "./prewarm.ts";
import { extractPreparedGoHover } from "./extract.ts";

const paths = { snapshots: "/run/ci-agent-go-snapshots", cache: "/run/ci-agent-go-cache", tools: "/opt/ci-agent-goindex" };

async function main(inputFile: string | undefined) {
  if (!inputFile) throw new Error("Native Go preparation ledger is required");
  const fd = await open(inputFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let value: unknown;
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size > 64 * 1024) throw new Error("Invalid native Go preparation ledger");
    // Bound the read even if a concurrent writer grows the file between stat and read.
    const bytes = Buffer.alloc(64 * 1024 + 1);
    const { bytesRead } = await fd.read(bytes);
    if (bytesRead > 64 * 1024) throw new Error("Invalid native Go preparation ledger");
    value = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as unknown;
  } finally { await fd.close(); }
  const config = {
    snapshotRoot: paths.snapshots, cache: paths.cache, tools: paths.tools, proxy: process.env.CI_AGENT_GO_PROXY ?? "",
    sumDb: process.env.CI_AGENT_GO_SUMDB, caFile: process.env.SSL_CERT_FILE,
  };
  const prepared = await prewarmGoSnapshots(value, config);
  const hover = (value as { hover?: unknown }).hover;
  const result = hover === undefined ? prepared : { ...prepared, hover: await extractPreparedGoHover(hover, prepared, config) };
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

await main(process.argv[2]).catch(() => {
  process.stderr.write("Native Go hover workload failed\n");
  process.exitCode = 1;
});
