import { describe, expect, it } from "vitest";
import { changedLinesOf, mapComparisonLines } from "../apps/server/src/modules/review-view/commits.ts";
import { parseUnifiedDiff } from "../apps/server/src/modules/review-view/diff.ts";
import {
  parseSubstrateViewDiffInput, parseSubstrateViewDiffResult, VIEW_DIFF_AUDIENCE,
} from "../apps/server/src/runtime/substrate/view-diff-contract.ts";
import { buildViewDiffActorTemplate } from "../apps/server/src/runtime/substrate/view-diff-template.ts";

const fromSha = "a".repeat(40);
const toSha = "b".repeat(40);
const repositoryOrigin = "https://gitlab.example.test";
const full = parseUnifiedDiff([
  "diff --git a/a.txt b/a.txt", "--- a/a.txt", "+++ b/a.txt", "@@ -1 +1 @@", "-old", "+new",
].join("\n"), { baseSha: fromSha, startSha: fromSha, headSha: toSha });
const input = { runId: "diff-7", fromSha, toSha, full, repositoryUrl: `${repositoryOrigin}/group/project.git` };
const identity = { mapLine: (path: string, line: number) => ({ path, line }), mapPath: (path: string) => path };

describe("Substrate on-demand view diff contract", () => {
  it("uses exact comparisons admitted by the original view and the selected GitLab origin", () => {
    expect(parseSubstrateViewDiffInput(input, repositoryOrigin)).toEqual(input);
    expect(parseSubstrateViewDiffInput({ ...input, fromSha: "a".repeat(7) }, repositoryOrigin)).toBeUndefined();
    expect(parseSubstrateViewDiffInput({ ...input, fromSha: "f".repeat(40) }, repositoryOrigin)).toBeUndefined();
    expect(parseSubstrateViewDiffInput({ ...input, repositoryUrl: "https://outside.example.test/project.git" }, repositoryOrigin))
      .toBeUndefined();
  });

  it("accepts only the existing diff and line map bound to this view and exact endpoints", () => {
    const map = mapComparisonLines(full, full, identity, identity);
    const hunk = full.files[0]!.hunks[0]!;
    expect(map[hunk.hunkId]).toHaveLength(changedLinesOf(hunk).length);
    const report = { headSha: full.headSha, fromSha, toSha, status: "ready", diff: full, map };
    expect(parseSubstrateViewDiffResult(report, input)).toEqual({ status: "ready", diff: full, map });
    expect(parseSubstrateViewDiffResult({ ...report, toSha: "c".repeat(40) }, input)).toBeUndefined();
    expect(parseSubstrateViewDiffResult({ ...report, map: { [hunk.hunkId]: [
      { hunkId: hunk.hunkId, index: 999 }, null,
    ] } }, input)).toBeUndefined();
  });

  it("separates the view JWT from the GitLab fetch credential in a single pinned container", () => {
    const secret = "ate-secret://k8s.io/default/fixture/gitlab/authorization";
    const { template, rules } = buildViewDiffActorTemplate({
      atespace: "ci", workerSelector: { runtime: "gvisor" },
      image: `ghcr.io/example/view-diff@sha256:${"a".repeat(64)}`,
      resources: { cpuMillicores: 500, memoryBytes: 536870912 },
      viewDiffOrigin: "https://views.example.test", repositoryOrigin, gitlabReadCredentialUri: secret,
    });
    expect(template.containers.map(container => container.name)).toEqual(["view-diff"]);
    expect(JSON.stringify(template)).not.toContain(secret);
    expect(rules[0]?.https?.effects?.replaceHeaders[0]?.actorJwt?.audiences).toEqual([VIEW_DIFF_AUDIENCE]);
    expect(rules[1]?.https?.effects?.replaceHeaders[0]?.credentialUri).toBe(secret);
  });
});
