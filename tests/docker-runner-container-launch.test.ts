import { describe, expect, it, vi } from "vitest";

import { DockerAgentRunner } from "../packages/runner/src/index.ts";

/**
 * #82 P2-6: `containerLaunch` now also reports the container's labels, which is
 * how the attach path learns which credential a retained container was built
 * with. "No labels" and "labels not readable" must stay distinguishable at the
 * type level, hence the optional key rather than an empty object.
 */
describe("DockerAgentRunner.containerLaunch labels", () => {
  function runnerReturning(inspection: unknown) {
    const docker = vi.fn(async () => JSON.stringify(inspection));
    return { runner: new DockerAgentRunner(docker as never), docker };
  }

  it("returns Config.Labels verbatim", async () => {
    const { runner } = runnerReturning([{
      Image: "sha256:abc",
      Config: {
        Image: "runner:latest",
        Env: ["CI_AGENT_RUNNER_AGENT=codex"],
        Labels: { "ci-agent.kind": "mr", "ci-agent.credential-id": "cred_1" },
      },
      State: { Status: "running" },
    }]);

    await expect(runner.containerLaunch("ci-agent-mr-123-45")).resolves.toEqual({
      image: "runner:latest",
      imageId: "sha256:abc",
      running: true,
      agent: "codex",
      labels: { "ci-agent.kind": "mr", "ci-agent.credential-id": "cred_1" },
    });
  });

  it("flags inherited browser settings without returning their values", async () => {
    const { runner } = runnerReturning([{
      Config: { Image: "runner:latest", Env: ["SELENIUM_REMOTE_URL=http://retired.invalid"] },
      State: { Status: "running" },
    }]);
    await expect(runner.containerLaunch("ci-agent-mr-123-45")).resolves.toEqual({
      image: "runner:latest", running: true, legacyBrowserEnv: true,
    });
  });

  it("omits the key entirely when docker reports no labels", async () => {
    for (const Labels of [null, undefined]) {
      const { runner } = runnerReturning([{
        Config: { Image: "runner:latest", ...(Labels === null ? { Labels } : {}) },
        State: { Status: "exited" },
      }]);

      const launch = await runner.containerLaunch("ci-agent-mr-123-45");
      expect(launch).not.toHaveProperty("labels");
      expect(launch).toMatchObject({ image: "runner:latest", running: false });
    }
  });

  it("still reports a missing container as undefined", async () => {
    const docker = vi.fn(async () => {
      throw new Error("Error: No such container: ci-agent-mr-123-45");
    });
    const runner = new DockerAgentRunner(docker as never);

    await expect(runner.containerLaunch("ci-agent-mr-123-45")).resolves.toBeUndefined();
  });
});

/**
 * #82 P3-3: the server probes this label to decide whether a runner image can
 * read its proxy token from a file. "Could not probe" must stay distinguishable
 * from "probed, no such label" — the first is never cached.
 */
describe("DockerAgentRunner.imageLabels", () => {
  it("parses the label map and turns docker's null into an empty map", async () => {
    const labelled = new DockerAgentRunner((vi.fn(async () => '{"io.dev-agent.runner.proxy-token-file":"1"}')) as never);
    await expect(labelled.imageLabels("runner:latest"))
      .resolves.toEqual({ "io.dev-agent.runner.proxy-token-file": "1" });

    const bare = new DockerAgentRunner((vi.fn(async () => "null\n")) as never);
    await expect(bare.imageLabels("runner:latest")).resolves.toEqual({});
  });

  it("returns undefined for an image that is not pulled, and rethrows other failures", async () => {
    const missing = new DockerAgentRunner((vi.fn(async () => {
      throw new Error("Error: No such image: runner:latest");
    })) as never);
    await expect(missing.imageLabels("runner:latest")).resolves.toBeUndefined();

    const broken = new DockerAgentRunner((vi.fn(async () => {
      throw new Error("Cannot connect to the Docker daemon");
    })) as never);
    await expect(broken.imageLabels("runner:latest")).rejects.toThrow(/Docker daemon/);
  });
});
