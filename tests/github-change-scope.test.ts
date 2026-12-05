import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const classifier = fileURLToPath(new URL("../scripts/github-change-scope.py", import.meta.url));

it("classifies complete tested trees and runs both scopes when evidence is uncertain", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "github-change-scope-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const file = (...parts: string[]) => path.join(cwd, ...parts);
  function commit(message: string) {
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  function classify(eventName: string, event: object, head: string) {
    const eventPath = file(".git", "event.json");
    const outputPath = file(".git", "outputs");
    writeFileSync(eventPath, JSON.stringify(event));
    writeFileSync(outputPath, "");
    execFileSync("python3", [classifier], {
      cwd,
      env: { ...process.env, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath, GITHUB_SHA: head, GITHUB_OUTPUT: outputPath },
    });
    return readFileSync(outputPath, "utf8");
  }
  function publicationStatus(source: string) {
    const outputPath = file(".git", "publication");
    writeFileSync(outputPath, "");
    execFileSync("python3", [classifier, "--publication-source", source], {
      cwd,
      env: { ...process.env, GITHUB_OUTPUT: outputPath },
    });
    return readFileSync(outputPath, "utf8");
  }
  try {
    git("init", "-q");
    git("config", "user.name", "CI fixture");
    git("config", "user.email", "fixture@example.test");
    writeFileSync(file("runtime.ts"), "export {};\n");
    const base = commit("base");

    git("switch", "-qc", "docs");
    mkdirSync(file("docs"));
    writeFileSync(file("docs", "page\nwith newline.md"), "# New documentation\n");
    const docs = commit("docs-only");
    expect(classify("push", { before: base, after: docs }, docs)).toBe("product=false\ndocs=true\n");
    expect(classify("push", { before: "0".repeat(40), after: docs }, docs)).toBe("product=true\ndocs=true\n");
    expect(classify("release", {}, docs)).toBe("product=true\ndocs=true\n");

    git("switch", "-qc", "base-advanced", base);
    writeFileSync(file("other.ts"), "export {};\n");
    const advanced = commit("base advances in product code");
    expect(classify("push", { before: base, after: advanced }, advanced)).toBe("product=true\ndocs=false\n");
    git("merge", "--no-ff", "-qm", "GitHub test merge", docs);
    const merged = git("rev-parse", "HEAD");
    const prEvent = { pull_request: { base: { sha: advanced }, head: { sha: docs } } };
    expect(classify("pull_request", prEvent, merged)).toBe("product=false\ndocs=true\n");

    expect(publicationStatus(docs)).toBe("current=true\n");

    renameSync(file("runtime.ts"), file("docs", "moved.md"));
    const moved = commit("product rename into docs");
    expect(publicationStatus(merged)).toBe("current=false\n");
    expect(publicationStatus(moved)).toBe("current=true\n");
    expect(classify("push", { before: merged, after: moved }, moved)).toBe("product=true\ndocs=true\n");
    writeFileSync(file("pnpm-lock.yaml"), "# Strictly a fixture\n");
    writeFileSync(file("README.md"), "# Readme\n");
    const mixed = commit("root documentation and dependency changes");
    expect(classify("push", { before: moved, after: mixed }, mixed)).toBe("product=true\ndocs=true\n");

    expect(classify("push", { before: "f".repeat(40), after: mixed }, mixed)).toBe("product=true\ndocs=true\n");
    expect(classify("pull_request", prEvent, mixed)).toBe("product=true\ndocs=true\n");

    mkdirSync(file("scripts"));
    writeFileSync(file("scripts", "verify-published-docs.py"), "# Site-only fixture\n");
    const verifier = commit("change only the documentation verifier");
    expect(classify("push", { before: mixed, after: verifier }, verifier)).toBe("product=false\ndocs=true\n");

    writeFileSync(file("AGENTS.md"), "# Contributor instructions\n");
    const guidance = commit("change only agent guidance");
    expect(classify("push", { before: verifier, after: guidance }, guidance)).toBe("product=false\ndocs=false\n");
    expect(publicationStatus(verifier)).toBe("current=true\n");

    writeFileSync(file("other.ts"), "export const active = true;\n");
    const productAndGuidance = commit("combine product changes with agent guidance");
    expect(classify("push", { before: verifier, after: productAndGuidance }, productAndGuidance)).toBe("product=true\ndocs=false\n");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
