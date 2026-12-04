import { mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { extractNpmTarball } from "../apps/server/src/skills/npm-tarball.ts";
import { SkillPackageError } from "../apps/server/src/skills/package.ts";

/**
 * The npm tarball reader is the only thing between a registry download and
 * the server's disk (D16). These cases hand-craft ustar headers so every
 * hostile shape is exact, instead of relying on what a local `tar` emits.
 */

interface EntryOptions {
  type?: string;
  body?: string | Buffer;
  linkname?: string;
  mode?: string;
  /** ustar `prefix` field (joined to the name with `/`). */
  prefix?: string;
  /** Overwrite the computed checksum with this value. */
  checksum?: number;
  /** Declare this size instead of the body's real length. */
  size?: number;
}

function tarEntry(name: string, options: EntryOptions = {}): Buffer {
  const header = Buffer.alloc(512);
  const data = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body ?? "");
  header.write(name, 0, 100, "utf8");
  header.write(`${options.mode ?? "0000644"}\0`, 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${(options.size ?? data.length).toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  if (options.type !== "") header.write(options.type ?? "0", 156);
  header.write(options.linkname ?? "", 157);
  header.write("ustar\0", 257);
  header.write("00", 263);
  if (options.prefix) header.write(options.prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${(options.checksum ?? sum).toString(8).padStart(6, "0")}\0 `, 148);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

/** A PAX record: `<len> <key>=<value>\n`, where len counts the whole record. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) length += 1;
  return `${length}${body}`;
}

const tgz = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

const LIMITS = { maxBytes: 1024 * 1024, maxFiles: 100 };

/**
 * A fresh layout per case: `<parent>/archive.tgz` and `<parent>/out/dest`, so
 * a `..` escape from `dest` would land in `out` (or `parent`) where it shows.
 */
async function layout(archive: Buffer) {
  const parent = await mkdtemp(path.join(tmpdir(), "npm-tarball-"));
  const tarball = path.join(parent, "archive.tgz");
  await writeFile(tarball, archive);
  const out = path.join(parent, "out");
  return { parent, tarball, out, destination: path.join(out, "dest") };
}

async function listTree(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      found.push(path.relative(root, full));
      if (entry.isDirectory()) await walk(full);
    }
  };
  await walk(root);
  return found.sort();
}

/** Extraction must throw SkillPackageError and leave nothing anywhere under the case's parent dir. */
async function expectRejected(archive: Buffer, message: RegExp, limits = LIMITS): Promise<void> {
  const { parent, tarball, destination } = await layout(archive);
  const error = await extractNpmTarball(tarball, destination, limits).then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(SkillPackageError);
  expect((error as Error).message).toMatch(message);
  // Only the input archive remains: no destination, no escaped file above it.
  expect(await listTree(parent)).toEqual(["archive.tgz"]);
}

// A well-formed entry placed before each hostile one: a partial extraction
// would leave it behind.
const GOOD = tarEntry("package/skills/r/SKILL.md", { body: "---\nname: r\n---\n" });

describe("npm tarball extraction: rejected archives", () => {
  it("rejects `..` anywhere in an entry path", async () => {
    for (const name of ["package/../../evil.txt", "../evil.txt", "package/a/../../../evil.txt", "package/.."]) {
      await expectRejected(tgz(GOOD, tarEntry(name, { body: "x" })), /不安全的路径/);
    }
    // A directory entry is checked the same way.
    await expectRejected(tgz(GOOD, tarEntry("package/../../escape/", { type: "5" })), /不安全的路径/);
  });

  it("rejects absolute, drive-letter and backslash paths", async () => {
    for (const name of ["/etc/x", "C:\\x", "C:/x", "package\\..\\evil.txt", "package/sub\\file"]) {
      await expectRejected(tgz(GOOD, tarEntry(name, { body: "x" })), /不安全的路径/);
    }
  });

  it("rejects a NUL byte in a path (only reachable through a PAX path)", async () => {
    // ustar name fields end at the first NUL, so the PAX record is the way to smuggle one in.
    await expectRejected(
      tgz(GOOD, tarEntry("PaxHeader", { type: "x", body: paxRecord("path", "package/ok\0/../../evil") }), tarEntry("package/ok", { body: "x" })),
      /不安全的路径/,
    );
  });

  it("rejects symlinks, hard links and every special entry type", async () => {
    await expectRejected(tgz(GOOD, tarEntry("package/link", { type: "2", linkname: "/etc/passwd" })), /符号链接/);
    await expectRejected(tgz(GOOD, tarEntry("package/link", { type: "2", linkname: "../../outside" })), /符号链接/);
    await expectRejected(tgz(GOOD, tarEntry("package/hard", { type: "1", linkname: "package/skills/r/SKILL.md" })), /硬链接/);
    for (const [type, label] of [["3", "char device"], ["4", "block device"], ["6", "fifo"], ["K", "GNU long link name"], ["S", "sparse"]]) {
      await expectRejected(tgz(GOOD, tarEntry("package/special", { type })), /特殊文件/).catch((error: unknown) => {
        throw new Error(`type ${type} (${label}): ${String(error)}`);
      });
    }
  });

  it("rejects more files than maxFiles and more bytes than maxBytes", async () => {
    const files = Array.from({ length: 4 }, (_, index) => tarEntry(`package/f${index}.md`, { body: "x" }));
    await expectRejected(tgz(...files), /文件数超过上限 3/, { maxBytes: 1024 * 1024, maxFiles: 3 });
    // Sum of file sizes, not any one file.
    const sized = Array.from({ length: 3 }, (_, index) => tarEntry(`package/f${index}.md`, { body: "y".repeat(400) }));
    await expectRejected(tgz(...sized), /大小超过上限 1000/, { maxBytes: 1000, maxFiles: 100 });
  });

  it("stops a gzip bomb at decompression, before parsing", async () => {
    const bomb = tgz(tarEntry("package/zeros.bin", { body: Buffer.alloc(4 * 1024 * 1024) }));
    expect(bomb.length).toBeLessThan(64 * 1024);
    await expectRejected(bomb, /解压后超过大小上限/, { maxBytes: 1024, maxFiles: 2 });
  });

  it("rejects a header with a wrong checksum", async () => {
    await expectRejected(tgz(GOOD, tarEntry("package/x.md", { body: "x", checksum: 1 })), /校验失败/);
    // Tampering after the checksum was computed is caught too.
    const tampered = tarEntry("package/x.md", { body: "x" });
    tampered.write("package/y.md", 0);
    await expectRejected(tgz(GOOD, tampered), /校验失败/);
  });

  it("rejects truncated entries, non-octal headers and non-gzip input", async () => {
    await expectRejected(gzipSync(Buffer.concat([GOOD, tarEntry("package/x.md", { body: "x", size: 4096 })])), /已截断/);
    const badSize = tarEntry("package/x.md", { body: "x" });
    badSize.write("99999999999\0", 124);
    // Recompute the checksum so only the size field is wrong.
    badSize.write("        ", 148);
    let sum = 0;
    for (const byte of badSize.subarray(0, 512)) sum += byte;
    badSize.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    await expectRejected(tgz(GOOD, badSize), /格式不支持/);
    await expectRejected(Buffer.from("not a gzip stream"), /不是有效的 gzip/);
  });
});

describe("npm tarball extraction: accepted archives", () => {
  it("strips the top directory and writes directories and files", async () => {
    const { tarball, destination } = await layout(tgz(
      tarEntry("package/", { type: "5" }),
      tarEntry("package/package.json", { body: '{"name":"x"}' }),
      tarEntry("package/skills/", { type: "5" }),
      tarEntry("package/skills/r/SKILL.md", { body: "skill" }),
      tarEntry("package/empty-dir/", { type: "5" }),
      tarEntry("package/bin/run.sh", { body: "#!/bin/sh\n", mode: "0000755" }),
      tarEntry("package/./dot/file.md", { body: "dot" }),
    ));
    await extractNpmTarball(tarball, destination, LIMITS);
    expect(await listTree(destination)).toEqual([
      "bin", "bin/run.sh", "dot", "dot/file.md", "empty-dir", "package.json", "skills", "skills/r", "skills/r/SKILL.md",
    ]);
    expect(await readFile(path.join(destination, "skills/r/SKILL.md"), "utf8")).toBe("skill");
    expect((await stat(path.join(destination, "bin/run.sh"))).mode & 0o777).toBe(0o755);
    expect((await stat(path.join(destination, "package.json"))).mode & 0o777).toBe(0o644);
  });

  it("strips whatever the top directory is called, as npm does", async () => {
    const { tarball, destination } = await layout(tgz(tarEntry("node-foo/skills/r/SKILL.md", { body: "s" })));
    await extractNpmTarball(tarball, destination, LIMITS);
    expect(await listTree(destination)).toEqual(["skills", "skills/r", "skills/r/SKILL.md"]);
  });

  it("treats an old-style NUL type flag and the contiguous type as regular files", async () => {
    const { tarball, destination } = await layout(tgz(
      tarEntry("package/old.md", { type: "", body: "old" }),
      tarEntry("package/contig.md", { type: "7", body: "contig" }),
    ));
    await extractNpmTarball(tarball, destination, LIMITS);
    expect(await readFile(path.join(destination, "old.md"), "utf8")).toBe("old");
    expect(await readFile(path.join(destination, "contig.md"), "utf8")).toBe("contig");
  });

  it("joins the ustar prefix field to the name", async () => {
    const { tarball, destination } = await layout(tgz(tarEntry("SKILL.md", { prefix: "package/skills/deep", body: "p" })));
    await extractNpmTarball(tarball, destination, LIMITS);
    expect(await readFile(path.join(destination, "skills/deep/SKILL.md"), "utf8")).toBe("p");
  });

  it("applies a GNU long name (type L) to the next entry only", async () => {
    const longPath = `package/skills/${"a".repeat(120)}/SKILL.md`;
    const { tarball, destination } = await layout(tgz(
      tarEntry("././@LongLink", { type: "L", body: `${longPath}\0` }),
      tarEntry(longPath.slice(0, 99), { body: "long" }),
      tarEntry("package/short.md", { body: "short" }),
    ));
    await extractNpmTarball(tarball, destination, LIMITS);
    expect(await readFile(path.join(destination, longPath.slice("package/".length)), "utf8")).toBe("long");
    expect(await readFile(path.join(destination, "short.md"), "utf8")).toBe("short");
  });

  it("applies a PAX path (type x) to the next entry only, and ignores global headers (type g)", async () => {
    const longPath = `package/references/${"b".repeat(150)}.md`;
    const { tarball, destination } = await layout(tgz(
      tarEntry("pax_global_header", { type: "g", body: paxRecord("comment", "ignored") }),
      tarEntry("PaxHeader/x", { type: "x", body: paxRecord("mtime", "1") + paxRecord("path", longPath) }),
      tarEntry("package/truncated-name", { body: "pax" }),
      tarEntry("package/after.md", { body: "after" }),
    ));
    await extractNpmTarball(tarball, destination, LIMITS);
    expect(await readFile(path.join(destination, longPath.slice("package/".length)), "utf8")).toBe("pax");
    expect(await readFile(path.join(destination, "after.md"), "utf8")).toBe("after");
    await expect(stat(path.join(destination, "truncated-name"))).rejects.toThrow();
  });

  it("checks long names and PAX paths with the same path rules", async () => {
    await expectRejected(tgz(GOOD, tarEntry("././@LongLink", { type: "L", body: "package/../../evil.txt\0" }), tarEntry("package/x", { body: "x" })), /不安全的路径/);
    await expectRejected(tgz(GOOD, tarEntry("PaxHeader", { type: "x", body: paxRecord("path", "/etc/evil") }), tarEntry("package/x", { body: "x" })), /不安全的路径/);
  });
});
