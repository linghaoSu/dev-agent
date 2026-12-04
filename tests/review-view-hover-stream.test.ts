import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { runProcess } from "../apps/server/src/container-exec/child-process.ts";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const extractorPath = path.join(repoRoot, "docker/ci-agent-hover-ts.mjs");

describe("§18.8.5 incremental hover output", () => {
  it("decodes a multi-byte character split across two stdout chunks", async () => {
    const script = [
      "const bytes = Buffer.from('中文类型\\n', 'utf8');",
      "process.stdout.write(bytes.subarray(0, 1));",
      "setTimeout(() => process.stdout.write(bytes.subarray(1)), 100);",
    ].join("\n");
    const chunks: string[] = [];
    const result = await runProcess(process.execPath, ["-e", script], 10_000, undefined, undefined, (chunk) => chunks.push(chunk));
    expect(result.exitCode).toBe(0);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe("中文类型\n");
  });

  it("gets a large progress line out whole before the extractor's next synchronous work", async () => {
    const script = [
      `const { writeAllSync } = await import(${JSON.stringify(extractorPath)});`,
      "writeAllSync(1, JSON.stringify({ progress: 'added', result: { pad: 'x'.repeat(1024 * 1024) } }) + '\\n');",
      "const until = Date.now() + 1500; while (Date.now() < until) {}",
      "process.stdout.write('{}');",
    ].join("\n");
    let buffered = "";
    let lineAt: number | undefined;
    const started = Date.now();
    const result = await runProcess(process.execPath, ["--input-type=module", "-e", script], 20_000, undefined, undefined, (chunk) => {
      buffered += chunk;
      if (lineAt === undefined && buffered.includes("\n")) lineAt = Date.now() - started;
    });
    const endedAt = Date.now() - started;
    expect(result.exitCode).toBe(0);
    expect(lineAt).toBeDefined();
    // The whole line was readable while the 1.5 s of synchronous work still ran.
    expect(endedAt - lineAt!).toBeGreaterThan(1000);
    expect(JSON.parse(buffered.split("\n")[0]!).progress).toBe("added");
  });
});
