import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Two races the shared CI runner hit in `review-view-hover.test.ts`, each made
 * deterministic here instead of waiting for load to line them up:
 *
 * - `gitArchive` must not decide on `git archive`'s exit before that process
 *   has closed: `tar` may close first (!386, a prior CI run).
 * - A cache hit rewrites the entry's meta file; a reader in between must not
 *   take the entry for incomplete and install it again (!382, a prior CI run).
 */
const control = vi.hoisted(() => ({
  /** When set, the next `writeFile` whose path matches empties the file, signals, and waits before writing. */
  hold: undefined as undefined | { match: (file: string) => boolean; entered: () => void; release: Promise<void> },
  /** When set, `spawn` returns fakes from here instead of real processes. */
  spawn: undefined as undefined | ((command: string) => unknown),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile: typeof actual.writeFile = async (file, data, options) => {
    const hold = control.hold;
    if (hold && typeof file === "string" && hold.match(file)) {
      control.hold = undefined;
      // What an in-place write looks like to a reader: truncated first, the new bytes later.
      await actual.writeFile(file, "");
      hold.entered();
      await hold.release;
    }
    return actual.writeFile(file, data, options);
  };
  return { ...actual, writeFile, default: { ...actual, writeFile } };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawn = ((...args: Parameters<typeof actual.spawn>) =>
    control.spawn ? control.spawn(args[0]) : actual.spawn(...args)) as typeof actual.spawn;
  return { ...actual, spawn, default: { ...actual, spawn } };
});

const { gitArchive } = await import("../apps/server/src/modules/review-view/hover.ts");
const { NodeModulesCache, readGoCacheMeta, writeGoCacheMeta } = await import("../apps/server/src/modules/review-view/hover-cache.ts");

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
}

function gate() {
  let entered!: () => void;
  let release!: () => void;
  const inside = new Promise<void>((resolve) => (entered = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  return { inside, entered, released, release };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "hover-races-"));
});
afterEach(async () => {
  control.hold = undefined;
  control.spawn = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe("gitArchive (review-view-design §18.8.5 export)", () => {
  /** Starts `gitArchive` against two fake processes and hands them back once both are spawned. */
  async function archiveWithFakes(): Promise<{ done: Promise<void>; git: FakeChild; tar: FakeChild }> {
    const children: Array<{ command: string; child: FakeChild }> = [];
    let spawned!: () => void;
    const both = new Promise<void>((resolve) => (spawned = resolve));
    control.spawn = (command) => {
      const child = new FakeChild();
      children.push({ command, child });
      if (children.length === 2) spawned();
      return child;
    };
    const done = gitArchive(dir, "a".repeat(40), path.join(dir, "out"));
    done.catch(() => undefined);
    await both;
    control.spawn = undefined;
    const git = children.find((entry) => entry.command === "git")!.child;
    const tar = children.find((entry) => entry.command === "tar")!.child;
    return { done, git, tar };
  }

  it("succeeds when tar closes before git, both with exit 0", async () => {
    const { done, git, tar } = await archiveWithFakes();
    tar.emit("close", 0);
    git.emit("close", 0);
    await expect(done).resolves.toBeUndefined();
  });

  it("succeeds when git closes before tar, both with exit 0", async () => {
    const { done, git, tar } = await archiveWithFakes();
    git.emit("close", 0);
    tar.emit("close", 0);
    await expect(done).resolves.toBeUndefined();
  });

  it("names git, its exit code and its stderr when only git fails", async () => {
    const { done, git, tar } = await archiveWithFakes();
    git.stderr.emit("data", Buffer.from("fatal: not a tree object: aaaaaaaa\n"));
    tar.emit("close", 0);
    git.emit("close", 128);
    await expect(done).rejects.toThrow("git archive aaaaaaaa failed (git exit 128): fatal: not a tree object: aaaaaaaa");
  });

  it("names both sides with their own stderr when both fail, whichever caused it", async () => {
    const { done, git, tar } = await archiveWithFakes();
    // A full disk stops tar; git then dies of SIGPIPE (exit code null) with nothing on stderr.
    tar.stderr.emit("data", Buffer.from("tar: out: Cannot write: No space left on device\n"));
    tar.emit("close", 2);
    git.emit("close", null);
    await expect(done).rejects.toThrow("git archive aaaaaaaa failed (git exit null, tar exit 2): tar: out: Cannot write: No space left on device");
  });

  it("names tar, its exit code and its stderr when only tar fails", async () => {
    const { done, git, tar } = await archiveWithFakes();
    tar.stderr.emit("data", Buffer.from("tar: out: Cannot open: No space left on device\n"));
    git.emit("close", 0);
    tar.emit("close", 2);
    await expect(done).rejects.toThrow("git archive aaaaaaaa failed (tar exit 2): tar: out: Cannot open: No space left on device");
  });
});

describe("hover cache meta writes (review-view-design §18.8.5 cache)", () => {
  const root = { dir: "", manager: "pnpm" as const, lockfile: "pnpm-lock.yaml", lockfileHash: "a".repeat(64) };

  it("a second ensure while a cache hit rewrites the entry's meta still sees the entry complete, so nothing installs twice", async () => {
    const checkout = path.join(dir, "checkout");
    await mkdir(checkout);
    await writeFile(path.join(checkout, "package.json"), "{}");
    await writeFile(path.join(checkout, "pnpm-lock.yaml"), "x");
    let installs = 0;
    const cache = new NodeModulesCache({
      cacheRoot: path.join(dir, "cache"),
      maxBytes: 1e9,
      minFreePercent: 15,
      installTimeoutMs: 1000,
      image: "runner:test",
      freePercent: async () => 80,
      run: async () => {
        installs += 1;
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    expect(await cache.ensure(1, checkout, root)).toMatchObject({ hit: false });
    expect(installs).toBe(1);

    // The next hit rewrites the meta (its last-used time); hold that write half done.
    const write = gate();
    control.hold = {
      match: (file) => path.basename(file).startsWith(".ci-agent-cache.json"),
      entered: write.entered,
      release: write.released,
    };
    const first = cache.ensure(1, checkout, root);
    await write.inside;
    const second = cache.ensure(1, checkout, root);
    // Give the second ensure its chance to read the half-written meta, but release the write
    // either way: a fix that serialises ensure per entry would otherwise wait on the held write
    // forever and end in a timeout instead of an assertion. The bound only decides when to
    // release, never the verdict, which is the install count below.
    await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    write.release();
    expect(await first).toMatchObject({ hit: true });
    expect(await second).toMatchObject({ hit: true });
    expect(installs).toBe(1);
  });

  it("the Go cache meta stays readable while it is being rewritten", async () => {
    const cacheRoot = path.join(dir, "cache");
    const before = { kind: "go" as const, sizeBytes: 4096, measuredAt: "2026-11-01T00:00:00.000Z", lastUsedAt: "2026-11-01T00:00:00.000Z" };
    await writeGoCacheMeta(cacheRoot, before);

    const write = gate();
    control.hold = { match: (file) => path.basename(file).startsWith("meta.json"), entered: write.entered, release: write.released };
    const writing = writeGoCacheMeta(cacheRoot, { ...before, lastUsedAt: "2026-11-02T00:00:00.000Z" });
    await write.inside;
    expect(await readGoCacheMeta(cacheRoot)).toEqual(before);
    write.release();
    await writing;
    expect(await readGoCacheMeta(cacheRoot)).toMatchObject({ lastUsedAt: "2026-11-02T00:00:00.000Z" });
    expect(JSON.parse(await readFile(path.join(cacheRoot, "go", "state", "meta.json"), "utf8"))).toMatchObject({ sizeBytes: 4096 });
  });
});
