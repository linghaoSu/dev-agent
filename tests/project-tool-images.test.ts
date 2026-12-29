import { afterEach, expect, it, vi } from "vitest";
import { GitLabClient } from "../packages/gitlab/src/client.ts";
import { discoverToolImages, imageRepository } from "../apps/server/src/project-tool-images.ts";
import { projectToolPolicy } from "../apps/server/src/project-tools.ts";

const sha = "a".repeat(40);
afterEach(() => { vi.restoreAllMocks(); });

it("discovers included jobs and the default image only from CI Lint at the task SHA", async () => {
  const gitlab = new GitLabClient({ baseUrl: "https://gitlab.example.invalid", token: "example" });
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
    valid: true, includes: [{ type: "local", location: "helm.yml" }],
    jobs: ["go-lint", "helm-lint", "isolated", "dynamic"].map(name => ({ name })),
    merged_yaml: [
      "variables:", "  REGISTRY: registry.example.invalid:5000", "  TOOLS: $REGISTRY/team",
      "default:", "  image: '$TOOLS/go:1.24'",
      "go-lint:", "  script: make lint",
      "helm-lint:", "  variables:", "    VERSION: v3", "  image:", "    name: '$TOOLS/helm:$VERSION-$CI_COMMIT_SHORT_SHA'",
      "isolated:", "  inherit:", "    default: false",
      "dynamic:", "  image: '$TOOLS/other:$RUNTIME_ONLY'",
      ".hidden:", "  image: hidden:latest",
    ].join("\n"),
  }));
  expect(await discoverToolImages(gitlab, 42, sha)).toEqual({
    commitSha: sha, discovery: "unresolved", candidates: [
      { image: "registry.example.invalid:5000/team/go:1.24", jobs: ["go-lint"], isDefault: true },
      { image: "registry.example.invalid:5000/team/helm:v3-aaaaaaaa", jobs: ["helm-lint"], isDefault: false },
    ],
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]?.[0]).toBe("https://gitlab.example.invalid/api/v4/projects/42/ci/lint?content_ref=" + sha + "&include_jobs=true");
});

it("resolves included templates before applying global, parent and job variable precedence", async () => {
  const gitlab = { getCiLint: async () => ({
    valid: true, includes: [{ type: "local", location: "go.yml" }],
    jobs: ["lint", "explicit", "multiple", "override", "reset"].map(name => ({ name })),
    merged_yaml: [
      "variables: { TAG: '1.23' }",
      ".go:", "  image: { name: 'golang:$TAG' }", "  variables: { TAG: '1.24' }",
      ".next:", "  variables: { TAG: '1.25' }",
      "lint:", "  extends: .go", "  script: go vet ./...",
      "explicit:", "  extends: lint", "  image: 'golang:$TAG'",
      "multiple:", "  extends: [.go, .next]", "  script: go test ./...",
      "override:", "  extends: multiple", "  variables: { TAG: '1.26' }",
      "reset:", "  extends: lint", "  variables: null",
    ].join("\n"),
  }) };
  expect(await discoverToolImages(gitlab, 42, sha)).toEqual({
    commitSha: sha, discovery: "available", candidates: [
      { image: "golang:1.24", jobs: ["lint", "explicit"], isDefault: false },
      { image: "golang:1.25", jobs: ["multiple"], isDefault: false },
      { image: "golang:1.26", jobs: ["override"], isDefault: false },
      { image: "golang:1.23", jobs: ["reset"], isDefault: false },
    ],
  });
});

it("applies default and variable inheritance after extends without guessing incomplete jobs", async () => {
  const gitlab = { getCiLint: async () => ({
    valid: true, jobs: ["plain", "isolated", "allowed", "blocked", "missing", "loop", "deep"].map(name => ({ name })),
    merged_yaml: [
      "variables: { TAG: '1.24', OTHER: '3' }", "default: { image: 'golang:$TAG' }",
      ".base:", "  inherit: { default: false, variables: [TAG] }", "  script: go version",
      "plain:", "  script: go version",
      "isolated:", "  extends: .base",
      "allowed:", "  extends: .base", "  inherit: { default: [image] }",
      "blocked:", "  extends: allowed", "  image: 'helm:$OTHER'",
      "missing:", "  extends: .unknown", "  image: 'golang:$TAG'",
      "loop:", "  extends: loop",
      "deep:", "  extends: .t0",
      ...Array.from({ length: 11 }, (_, index) => ".t" + index + ": { extends: .t" + (index + 1) + " }"),
      ".t11: { image: 'unreachable:1' }",
    ].join("\n"),
  }) };
  expect(await discoverToolImages(gitlab, 42, sha)).toEqual({
    commitSha: sha, discovery: "unresolved",
    candidates: [{ image: "golang:1.24", jobs: ["plain", "allowed"], isDefault: true }],
  });
});

it("uses only the current project's GitLab registry prefix", async () => {
  const gitlab = {
    getCiLint: async () => ({ valid: true, jobs: [{ name: "lint" }], merged_yaml: "lint:\n  image: $CI_REGISTRY_IMAGE/tools:go" }),
    getProject: async () => ({ id: 42, path_with_namespace: "team/tool", container_registry_image_prefix: "registry.example.invalid/team/tool" }),
  };
  expect((await discoverToolImages(gitlab, 42, sha))?.candidates[0].image).toBe("registry.example.invalid/team/tool/tools:go");
  expect((await discoverToolImages(gitlab, 43, sha))?.candidates).toEqual([]);
});

it("does not read a branch or discover images when validation failed", async () => {
  const getCiLint = vi.fn(async () => ({ valid: false, merged_yaml: "image: forbidden:latest", jobs: [] }));
  expect(await discoverToolImages({ getCiLint }, 42, "main")).toBeUndefined();
  expect(await discoverToolImages({ getCiLint }, 42, sha)).toBeUndefined();
  expect(getCiLint).toHaveBeenCalledOnce();
  await expect(discoverToolImages({ getCiLint }, 42, sha, AbortSignal.abort())).rejects.toThrow();
});

it("checks repository scope without treating a registry port as a tag or accepting inline credentials", () => {
  const repo = "registry.example.invalid:5000/team/tool";
  expect(imageRepository(repo + ":latest@sha256:" + "e".repeat(64))).toBe(repo);
  expect(imageRepository("golang:1.24")).toBe("golang");
  for (const bad of ["user:password@" + repo, "https://" + repo, repo + "/../tool", repo + ":$VAR", "--privileged"]) {
    expect(imageRepository(bad)).toBeUndefined();
  }
});

it("limits the defaults to platform caps and accepts only preconfigured pull-side references", () => {
  expect(projectToolPolicy({})).toMatchObject({ defaultMaxBytes: 20 * 1024 ** 3, defaultIdleDays: 14 });
  expect(projectToolPolicy({
    CI_AGENT_PROJECT_TOOL_DEFAULT_MAX_BYTES: "",
    CI_AGENT_PROJECT_TOOL_MAX_BYTES: "",
    CI_AGENT_PROJECT_TOOL_DEFAULT_IDLE_DAYS: "",
    CI_AGENT_PROJECT_TOOL_MAX_IDLE_DAYS: "",
    CI_AGENT_PROJECT_TOOL_PULL_CREDENTIALS: "",
  })).toEqual(projectToolPolicy({}));
  expect(projectToolPolicy({ CI_AGENT_PROJECT_TOOL_MAX_BYTES: "4096", CI_AGENT_PROJECT_TOOL_MAX_IDLE_DAYS: "7" }))
    .toMatchObject({ defaultMaxBytes: 4096, defaultIdleDays: 7 });
  expect(() => projectToolPolicy({ CI_AGENT_PROJECT_TOOL_MAX_BYTES: "0" })).toThrow();
  expect(() => projectToolPolicy({ CI_AGENT_PROJECT_TOOL_DEFAULT_IDLE_DAYS: "31" })).toThrow();
  const ref = { id: "pull", projectId: 42, repositoryPrefix: "registry.example.invalid/team", dockerConfigDir: "/run/pull" };
  for (const entries of [[ref, ref], [{ ...ref, dockerConfigDir: "../dir" }], [{ ...ref, password: "forbidden" }]]) {
    expect(() => projectToolPolicy({ CI_AGENT_PROJECT_TOOL_PULL_CREDENTIALS: JSON.stringify(entries) }))
      .toThrow("Invalid CI_AGENT_PROJECT_TOOL_PULL_CREDENTIALS");
  }
});
