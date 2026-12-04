import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { writeSecretFile } from "../apps/server/src/file-write-queue.ts";

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "secret-file-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe("writeSecretFile", () => {
  it("writes the file with 0600", async () => {
    const file = path.join(workDir, "auth.json");
    await writeSecretFile(file, "{}\n");

    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).toBe("{}\n");
  });

  it("creates missing parent directories", async () => {
    const file = path.join(workDir, "clx1", "data", "auth.json");
    await writeSecretFile(file, "token\n");

    expect(await readFile(file, "utf8")).toBe("token\n");
  });

  it("writes raw bytes unchanged, including invalid UTF-8 sequences", async () => {
    const file = path.join(workDir, "auth.json");
    const bytes = Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]);
    await writeSecretFile(file, bytes);

    expect(await readFile(file)).toEqual(bytes);
  });

  it("leaves no temp file behind", async () => {
    const file = path.join(workDir, "auth.json");
    await writeSecretFile(file, "{}\n");

    expect(await readdir(workDir)).toEqual(["auth.json"]);
  });

  it("replaces an existing file and keeps it 0600", async () => {
    const file = path.join(workDir, "auth.json");
    await writeSecretFile(file, "first\n");
    await writeSecretFile(file, "second\n");

    expect(await readFile(file, "utf8")).toBe("second\n");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(workDir)).toEqual(["auth.json"]);
  });

  it("stays atomic under concurrent writes to the same file", async () => {
    const file = path.join(workDir, "auth.json");
    const contents = Array.from({ length: 10 }, (_, index) => `payload-${index}\n`);

    await Promise.all(contents.map((content) => writeSecretFile(file, content)));

    // Whichever rename landed last wins, but never a spliced or truncated mix.
    expect(contents).toContain(await readFile(file, "utf8"));
    expect(await readdir(workDir)).toEqual(["auth.json"]);
  });
});
