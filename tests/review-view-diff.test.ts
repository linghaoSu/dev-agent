import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  computeDiffSnapshot,
  countLines,
  diffForResponse,
  diffLineCount,
  diffManifestOf,
  isGeneratedPath,
  matchesPathGlob,
  parseGitattributesGenerated,
  parseUnifiedDiff,
  splitGitLinePaths,
  unquotePath,
} from "../apps/server/src/modules/review-view/diff.ts";

const refs = { baseSha: "base000", startSha: "start000", headSha: "head000" };

const MODIFIED = `diff --git a/src/b.ts b/src/b.ts
index 1111111..2222222 100644
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,4 +1,5 @@ export function b() {
 const one = 1;
-const two = 2;
+const two = 3;
+-- a/looks-like-a-header
 const three = 3;
 const four = 4;
@@ -20 +21 @@
-old
+new
`;

const ADDED = `diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const created = true;
+export const value = 1;
`;

const DELETED = `diff --git a/src/a-gone.ts b/src/a-gone.ts
deleted file mode 100644
index 4444444..0000000
--- a/src/a-gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-export const gone = true;
-export const value = 2;
\\ No newline at end of file
`;

const PURE_RENAME = `diff --git a/docs/old.md b/docs/new.md
similarity index 100%
rename from docs/old.md
rename to docs/new.md
`;

const RENAME_WITH_EDIT = `diff --git a/lib/before.ts b/lib/after.ts
similarity index 80%
rename from lib/before.ts
rename to lib/after.ts
index 5555555..6666666 100644
--- a/lib/before.ts
+++ b/lib/after.ts
@@ -1,2 +1,2 @@
 export const kept = 1;
-export const name = "before";
+export const name = "after";
`;

const BINARY = `diff --git a/assets/logo.png b/assets/logo.png
index 7777777..8888888 100644
Binary files a/assets/logo.png and b/assets/logo.png differ
`;

describe("parseUnifiedDiff", () => {
  it("parses a modified file with stable file and hunk ids and per-line numbers", () => {
    const snapshot = parseUnifiedDiff(MODIFIED, refs);
    expect(snapshot).toMatchObject({ ...refs, truncated: false });
    const [file] = snapshot.files;
    expect(file).toMatchObject({
      fileId: "f1",
      oldPath: "src/b.ts",
      newPath: "src/b.ts",
      change: "modified",
      binary: false,
      generated: false,
      additions: 3,
      deletions: 2,
      truncated: false,
    });
    expect(file!.hunks.map((hunk) => hunk.hunkId)).toEqual(["f1.h1", "f1.h2"]);
    expect(file!.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 4, newStart: 1, newLines: 5, header: "export function b() {" });
    expect(file!.hunks[0]!.lines).toEqual([
      { kind: "context", oldLine: 1, newLine: 1, text: "const one = 1;" },
      { kind: "del", oldLine: 2, text: "const two = 2;" },
      { kind: "add", newLine: 2, text: "const two = 3;" },
      // Counted as content, not mistaken for a `---` header.
      { kind: "add", newLine: 3, text: "-- a/looks-like-a-header" },
      { kind: "context", oldLine: 3, newLine: 4, text: "const three = 3;" },
      { kind: "context", oldLine: 4, newLine: 5, text: "const four = 4;" },
    ]);
    // Omitted counts in the @@ header mean one line.
    expect(file!.hunks[1]).toMatchObject({ oldStart: 20, oldLines: 1, newStart: 21, newLines: 1, header: "" });
  });

  it("parses an added file with a null oldPath", () => {
    const [file] = parseUnifiedDiff(ADDED, refs).files;
    expect(file).toMatchObject({ oldPath: null, newPath: "src/new.ts", change: "added", additions: 2, deletions: 0 });
    expect(file!.hunks[0]!.lines!.every((line) => line.kind === "add")).toBe(true);
  });

  it("parses a deleted file with a null newPath and ignores the no-newline marker", () => {
    const [file] = parseUnifiedDiff(DELETED, refs).files;
    expect(file).toMatchObject({ oldPath: "src/a-gone.ts", newPath: null, change: "deleted", additions: 0, deletions: 2 });
    expect(file!.hunks[0]!.lines).toHaveLength(2);
  });

  it("marks a rename without content change as renamed, hunkless and generated", () => {
    const [file] = parseUnifiedDiff(PURE_RENAME, refs).files;
    expect(file).toMatchObject({ oldPath: "docs/old.md", newPath: "docs/new.md", change: "renamed", generated: true, hunks: [] });
  });

  it("keeps the hunks of a rename with edits and does not treat it as generated", () => {
    const [file] = parseUnifiedDiff(RENAME_WITH_EDIT, refs).files;
    expect(file).toMatchObject({ oldPath: "lib/before.ts", newPath: "lib/after.ts", change: "renamed", generated: false });
    expect(file!.hunks.map((hunk) => hunk.hunkId)).toEqual(["f1.h1"]);
  });

  it("marks binary files with no hunks and no line counts", () => {
    const [file] = parseUnifiedDiff(BINARY, refs).files;
    expect(file).toMatchObject({ oldPath: "assets/logo.png", newPath: "assets/logo.png", binary: true, hunks: [], additions: 0, deletions: 0 });
  });

  it("truncates a file past maxFileLines but counts additions and deletions on the full diff", () => {
    const snapshot = parseUnifiedDiff(MODIFIED, refs, { maxFileLines: 4 });
    const [file] = snapshot.files;
    expect(snapshot.truncated).toBe(true);
    expect(file!.truncated).toBe(true);
    expect(file!.hunks).toHaveLength(1);
    expect(file!.hunks[0]!.lines).toHaveLength(4);
    expect(file).toMatchObject({ additions: 3, deletions: 2 });
  });

  it("drops whole hunks once the budget is used up exactly", () => {
    const [file] = parseUnifiedDiff(MODIFIED, refs, { maxFileLines: 6 }).files;
    expect(file!.truncated).toBe(true);
    expect(file!.hunks.map((hunk) => hunk.hunkId)).toEqual(["f1.h1"]);
  });

  it("orders files by newPath (oldPath for deletions) and numbers them afterwards", () => {
    const snapshot = parseUnifiedDiff(MODIFIED + ADDED + DELETED + PURE_RENAME + BINARY, refs);
    expect(snapshot.files.map((file) => [file.fileId, file.newPath ?? file.oldPath])).toEqual([
      ["f1", "assets/logo.png"],
      ["f2", "docs/new.md"],
      ["f3", "src/a-gone.ts"],
      ["f4", "src/b.ts"],
      ["f5", "src/new.ts"],
    ]);
    expect(snapshot.files[3]!.hunks.map((hunk) => hunk.hunkId)).toEqual(["f4.h1", "f4.h2"]);
  });

  it("decodes C-quoted paths", () => {
    const diff = `diff --git "a/docs/\\346\\226\\207.md" "b/docs/\\346\\226\\207.md"
index 1111111..2222222 100644
--- "a/docs/\\346\\226\\207.md"
+++ "b/docs/\\346\\226\\207.md"
@@ -1 +1 @@
-a
+b
`;
    expect(parseUnifiedDiff(diff, refs).files[0]).toMatchObject({ oldPath: "docs/文.md", newPath: "docs/文.md" });
    expect(splitGitLinePaths('a/docs/old.md "b/docs/\\346\\226\\207.md"')).toEqual(["docs/old.md", "docs/文.md"]);
    expect(unquotePath("\"a\\tb\\\"c\"")).toBe("a\tb\"c");
  });

  it("takes whole-file line counts from the caller, null where a side does not exist", () => {
    const lineCounts = {
      old: new Map([["src/b.ts", 30], ["src/a-gone.ts", 2], ["assets/logo.png", 9], ["docs/old.md", 5]]),
      new: new Map([["src/b.ts", 31], ["src/new.ts", 2], ["assets/logo.png", 9], ["docs/new.md", 5]]),
    };
    const snapshot = parseUnifiedDiff(MODIFIED + ADDED + DELETED + BINARY + PURE_RENAME, refs, { lineCounts });
    const counts = Object.fromEntries(snapshot.files.map((file) => [file.newPath ?? file.oldPath, [file.oldLineCount, file.newLineCount]]));
    expect(counts).toEqual({
      "src/b.ts": [30, 31],
      "src/new.ts": [null, 2],
      "src/a-gone.ts": [2, null],
      "assets/logo.png": [null, null],
      "docs/new.md": [5, 5],
    });
  });

  it("leaves line counts null when the caller passes none", () => {
    expect(parseUnifiedDiff(MODIFIED, refs).files[0]).toMatchObject({ oldLineCount: null, newLineCount: null });
  });

  it("applies the generated rules from options", () => {
    const snapshot = parseUnifiedDiff(MODIFIED + ADDED, refs, { generated: { globs: ["src/new.ts"] } });
    expect(snapshot.files.map((file) => file.generated)).toEqual([false, true]);
  });

  it("builds the line-free manifest handed to the agent", () => {
    const manifest = diffManifestOf(parseUnifiedDiff(ADDED, refs));
    expect(manifest.files[0]).toEqual({
      fileId: "f1",
      oldPath: null,
      newPath: "src/new.ts",
      change: "added",
      generated: false,
      hunks: [{ hunkId: "f1.h1", oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, header: "" }],
    });
  });

  it("leaves generated files out of the manifest (§13.1) but keeps their ids in the snapshot", () => {
    const snapshot = parseUnifiedDiff(MODIFIED + ADDED, refs, { generated: { globs: ["src/new.ts"] } });
    expect(snapshot.files.map((file) => file.fileId)).toEqual(["f1", "f2"]);
    expect(diffManifestOf(snapshot).files.map((file) => file.fileId)).toEqual(["f1"]);
  });

  it("carries the §13.3 trivia hints into the manifest", () => {
    const reindent = `diff --git a/src/c.ts b/src/c.ts
index 1111111..2222222 100644
--- a/src/c.ts
+++ b/src/c.ts
@@ -1,2 +1,2 @@
-if (a) {
-  run();
+    if (a) {
+        run();
`;
    const manifest = diffManifestOf(parseUnifiedDiff(reindent, refs));
    expect(manifest.files[0]!.hunks[0]).toEqual({
      hunkId: "f1.h1", oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, header: "", trivia: "whitespace",
    });
  });
});

describe("diffForResponse (§13.4)", () => {
  it("keeps the diff whole up to the limit and strips hunk lines above it", () => {
    const snapshot = parseUnifiedDiff(MODIFIED, refs);
    const total = diffLineCount(snapshot);
    expect(total).toBe(8);
    expect(diffForResponse(snapshot, total)).toEqual({ diff: snapshot, linesOmitted: false });
    const stripped = diffForResponse(snapshot, total - 1);
    expect(stripped.linesOmitted).toBe(true);
    expect(stripped.diff.files[0]!.hunks.every((hunk) => !("lines" in hunk))).toBe(true);
    // The stored snapshot is not touched.
    expect(snapshot.files[0]!.hunks[0]!.lines).toHaveLength(6);
  });
});

describe("countLines", () => {
  it("counts an unterminated last line, unlike wc -l", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("a\n\n")).toBe(2);
  });
});

describe("isGeneratedPath (V3)", () => {
  it("recognises lock files at any depth", () => {
    expect(isGeneratedPath("pnpm-lock.yaml")).toBe(true);
    expect(isGeneratedPath("packages/app/package-lock.json")).toBe(true);
    expect(isGeneratedPath("go.sum")).toBe(true);
    expect(isGeneratedPath("Cargo.lock")).toBe(true);
    expect(isGeneratedPath("src/lock.ts")).toBe(false);
  });

  it("matches REVIEW_VIEW_GENERATED_GLOBS", () => {
    const globs = ["src/gen/**", "*.pb.go"];
    expect(isGeneratedPath("src/gen/api-client.ts", { globs })).toBe(true);
    expect(isGeneratedPath("src/gen/deep/x.ts", { globs })).toBe(true);
    expect(isGeneratedPath("internal/api/v1/service.pb.go", { globs })).toBe(true);
    expect(isGeneratedPath("src/general.ts", { globs })).toBe(false);
  });

  it("follows linguist-generated in .gitattributes, last rule winning", () => {
    const rules = parseGitattributesGenerated([
      "# comment",
      "*.ts text eol=lf",
      "dist/** linguist-generated",
      "schema/*.graphql linguist-generated=true",
      "dist/keep.js -linguist-generated",
    ].join("\n"));
    expect(rules).toEqual([
      { pattern: "dist/**", attribute: "linguist-generated", generated: true },
      { pattern: "schema/*.graphql", attribute: "linguist-generated", generated: true },
      { pattern: "dist/keep.js", attribute: "linguist-generated", generated: false },
    ]);
    expect(isGeneratedPath("dist/bundle.js", { gitattributesGenerated: rules })).toBe(true);
    expect(isGeneratedPath("dist/keep.js", { gitattributesGenerated: rules })).toBe(false);
    expect(isGeneratedPath("schema/a.graphql", { gitattributesGenerated: rules })).toBe(true);
    expect(isGeneratedPath("schema/nested/a.graphql", { gitattributesGenerated: rules })).toBe(false);
  });

  it("treats a pure rename as generated", () => {
    expect(isGeneratedPath("src/anything.ts", { pureRename: true })).toBe(true);
  });

  it("matches gitignore-style globs", () => {
    expect(matchesPathGlob("**/fixtures/*.json", "fixtures/a.json")).toBe(true);
    expect(matchesPathGlob("**/fixtures/*.json", "a/b/fixtures/a.json")).toBe(true);
    expect(matchesPathGlob("/root.txt", "root.txt")).toBe(true);
    expect(matchesPathGlob("/root.txt", "a/root.txt")).toBe(false);
    expect(matchesPathGlob("file?.[ch]", "x/file1.c")).toBe(true);
    expect(matchesPathGlob("dir/", "dir")).toBe(false);
  });

  it("matches exactly as the regex it replaced, without backtracking (§18.2 review)", () => {
    // The regex translation matchesPathGlob used before; kept here as the oracle.
    const oracle = (pattern: string, path: string): boolean => {
      const anchored = pattern.includes("/");
      const glob = pattern.startsWith("/") ? pattern.slice(1) : pattern;
      let source = "";
      for (let index = 0; index < glob.length; index += 1) {
        const char = glob[index]!;
        if (char === "*") {
          if (glob[index + 1] === "*") {
            const slash = glob[index + 2] === "/";
            source += slash ? "(?:.*/)?" : ".*";
            index += slash ? 2 : 1;
          } else source += "[^/]*";
        } else if (char === "?") source += "[^/]";
        else if (char === "[") {
          const close = glob.indexOf("]", index + 1);
          if (close < 0) source += "\\[";
          else {
            source += `[${glob.slice(index + 1, close).replace(/^!/, "^")}]`;
            index = close;
          }
        } else source += char.replace(/[.+^${}()|\\]/g, "\\$&");
      }
      return new RegExp(`^${source}$`).test(anchored ? path : path.slice(path.lastIndexOf("/") + 1));
    };
    const patterns = [
      "*.ts", "src/**", "src/**/x.ts", "**/gen/**", "**/*.generated.ts", "a/*/c", "a/**/c", "**", "*",
      "src/***.ts", "a?c", "[ab]c.ts", "[!a]c.ts", "/top.ts", "docs/en/**", "x/**/y/**/z", "**/a**b", "a*b*c", "a/**b",
    ];
    const paths = [
      "a.ts", "src/a.ts", "src/x.ts", "src/b/x.ts", "gen/a.ts", "a/gen/b/c.ts", "x.generated.ts", "a/b/c", "a/c", "a/b/b/c",
      "abc", "ac.ts", "bc.ts", "cc.ts", "top.ts", "a/top.ts", "docs/en/guide.md", "x/y/z", "x/1/y/2/z", "a/xb", "axbyc", "a/b", "",
    ];
    for (const pattern of patterns) {
      for (const path of paths) {
        expect([pattern, path, matchesPathGlob(pattern, path)]).toEqual([pattern, path, oracle(pattern, path)]);
      }
    }
  });

  it("stays fast on patterns that make a regex backtrack, and treats a broken class as no match", () => {
    const started = Date.now();
    expect(matchesPathGlob(`${"*".repeat(40)}Z`, "apps/server/src/review-view-ignore-rules.ts")).toBe(false);
    expect(matchesPathGlob(`${"*a".repeat(60)}Z`, `src/${"a".repeat(150)}`)).toBe(false);
    expect(matchesPathGlob(`${"**/a".repeat(40)}Z`, `${"a/".repeat(100)}a`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
    expect(matchesPathGlob("[z-a].ts", "z.ts")).toBe(false);
  });
});

describe("computeDiffSnapshot", () => {
  let repo: string;
  let base: string;
  let head: string;

  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "review-view-diff-"));
    git("init", "-q", "-b", "master");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src/keep.ts"), "export const a = 1;\nexport const b = 2;\n");
    writeFileSync(join(repo, "src/remove.ts"), "export const gone = 1;\n");
    writeFileSync(join(repo, "src/move-me.ts"), Array.from({ length: 20 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n");
    writeFileSync(join(repo, "logo.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    base = git("rev-parse", "HEAD");

    writeFileSync(join(repo, ".gitattributes"), "dist/** linguist-generated\n");
    // Grows by one line and loses its trailing newline.
    writeFileSync(join(repo, "src/keep.ts"), "export const a = 1;\nexport const b = 3;\nexport const c = 4;");
    rmSync(join(repo, "src/remove.ts"));
    git("mv", "src/move-me.ts", "src/moved.ts");
    mkdirSync(join(repo, "dist"));
    writeFileSync(join(repo, "dist/bundle.js"), "console.log(1);\n");
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
    writeFileSync(join(repo, "logo.bin"), Buffer.from([0, 9, 9, 9, 0, 255]));
    git("add", "-A");
    git("commit", "-q", "-m", "head");
    head = git("rev-parse", "HEAD");
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("parses real git output for every change kind and applies the generated rules", async () => {
    const snapshot = await computeDiffSnapshot({ cwd: repo, baseSha: base, startSha: base, headSha: head, generatedGlobs: [] });
    const summary = snapshot.files.map((file) => ({
      fileId: file.fileId,
      path: file.newPath ?? file.oldPath,
      change: file.change,
      binary: file.binary,
      generated: file.generated,
      hunks: file.hunks.length,
    }));
    expect(summary).toEqual([
      { fileId: "f1", path: ".gitattributes", change: "added", binary: false, generated: false, hunks: 1 },
      { fileId: "f2", path: "dist/bundle.js", change: "added", binary: false, generated: true, hunks: 1 },
      { fileId: "f3", path: "logo.bin", change: "modified", binary: true, generated: false, hunks: 0 },
      { fileId: "f4", path: "pnpm-lock.yaml", change: "added", binary: false, generated: true, hunks: 1 },
      { fileId: "f5", path: "src/keep.ts", change: "modified", binary: false, generated: false, hunks: 1 },
      { fileId: "f6", path: "src/moved.ts", change: "renamed", binary: false, generated: true, hunks: 0 },
      { fileId: "f7", path: "src/remove.ts", change: "deleted", binary: false, generated: false, hunks: 1 },
    ]);
    expect(snapshot.files[5]!.oldPath).toBe("src/move-me.ts");
    expect(snapshot.files.map((file) => [file.newPath ?? file.oldPath, file.oldLineCount, file.newLineCount])).toEqual([
      [".gitattributes", null, 1],
      ["dist/bundle.js", null, 1],
      ["logo.bin", null, null],
      ["pnpm-lock.yaml", null, 1],
      ["src/keep.ts", 2, 3],
      ["src/moved.ts", 20, 20],
      ["src/remove.ts", 1, null],
    ]);
    expect(snapshot).toMatchObject({ baseSha: base, startSha: base, headSha: head, truncated: false });
  });
});
