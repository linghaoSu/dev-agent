import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error The checkout image uses a plain ESM helper.
import { discoverCheckout } from "../docker/substrate-review/checkout-discovery.mjs";

const input = {
  runId: "df8e1254-2585-4adb-b296-583fb5a0026c",
  actorUid: "b66a98a5-fae9-470b-8a85-a37dfa43af96",
  targetSha: "a".repeat(40), baseSha: "b".repeat(40), targetBranch: "main",
  repositoryUrl: "https://gitlab.example/synthetic/project.git",
};

function stubResponse(data: object) {
  const request = vi.fn(async () => Response.json(data));
  vi.stubGlobal("fetch", request);
  return request;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Substrate checkout discovery", () => {
  it("keeps review checkout on the existing authenticated review route", async () => {
    vi.stubEnv("CI_AGENT_REVIEW_ORIGIN", "https://review.example");
    vi.stubEnv("CI_AGENT_SESSION_ORIGIN", undefined);
    const review = { ...input, runId: "review-run", prompt: "Synthetic review" };
    const request = stubResponse(review);

    await expect(discoverCheckout(AbortSignal.timeout(5000))).resolves.toEqual(review);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("https://review.example/internal/substrate/run/input",
      expect.objectContaining({ method: "GET", redirect: "error",
        headers: { authorization: "Bearer substrate-egress-placeholder" } }));
  });

  it("reads only the exact Session checkout route and accepts signed source metadata without a prompt", async () => {
    vi.stubEnv("CI_AGENT_REVIEW_ORIGIN", "https://review.example");
    vi.stubEnv("CI_AGENT_SESSION_ORIGIN", "https://session.example");
    const request = stubResponse(input);

    await expect(discoverCheckout(AbortSignal.timeout(5000))).resolves.toEqual(input);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("https://session.example/internal/substrate/session/checkout",
      expect.objectContaining({ method: "GET", redirect: "error",
        headers: { authorization: "Bearer substrate-egress-placeholder" } }));
  });

  it.each([
    { runId: "review-run" }, { actorUid: "unknown" }, { targetSha: "HEAD" }, { baseSha: "main" },
    { targetBranch: "" }, { repositoryUrl: "http://gitlab.example/synthetic/project.git" },
    { repositoryUrl: "https://gitlab.example/synthetic/project.git?other=true" },
  ])("rejects invalid Session metadata before git checkout: %o", async overrides => {
    vi.stubEnv("CI_AGENT_SESSION_ORIGIN", "https://session.example");
    const request = stubResponse({ ...input, ...overrides });

    await expect(discoverCheckout(AbortSignal.timeout(5000))).rejects.toThrow("Invalid Session checkout input");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("refuses a configured Session URL with a path without trying the review endpoint", async () => {
    vi.stubEnv("CI_AGENT_SESSION_ORIGIN", "https://session.example/arbitrary");
    vi.stubEnv("CI_AGENT_REVIEW_ORIGIN", "https://review.example");
    const request = stubResponse(input);

    await expect(discoverCheckout(AbortSignal.timeout(5000))).rejects.toThrow("Invalid Session checkout origin");
    expect(request).not.toHaveBeenCalled();
  });
});
