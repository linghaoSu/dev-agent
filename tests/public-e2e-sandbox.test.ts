import { afterEach, describe, expect, it, vi } from "vitest";
import { GitLabE2eClient } from "./e2e/support/gitlab.ts";
import { cleanup, createManifest } from "./e2e/support/manifest.ts";

const client = () => new GitLabE2eClient({
  gitlabUrl: "https://gitlab.example.com",
  projectId: 32,
  sandboxPath: "demo/automation-sandbox",
  botToken: "test-bot",
  driverToken: "test-driver",
});

afterEach(() => vi.unstubAllGlobals());

describe("public GitLab integration sandbox", () => {
  it("checks the live project identity before an attempted write", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ path_with_namespace: "demo/other-project" }));
    vi.stubGlobal("fetch", fetch);
    await expect(client().createBranch("sample", "main")).rejects.toThrow("configured disposable sandbox");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: "GET" });
  });

  it("refuses a cleanup manifest for another project before any request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(cleanup(createManifest(41), client())).rejects.toThrow("configured disposable sandbox");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("allows the configured disposable project's own fixture writes", async () => {
    const branch = { name: "sample" };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ path_with_namespace: "demo/automation-sandbox" }))
      .mockResolvedValueOnce(Response.json(branch));
    vi.stubGlobal("fetch", fetch);
    await expect(client().createBranch("sample", "main")).resolves.toEqual(branch);
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "POST"]);
  });
});
