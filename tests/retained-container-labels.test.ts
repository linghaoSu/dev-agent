import { describe, expect, it } from "vitest";

import { buildRetainedContainerLabels } from "../apps/server/src/retained-container.ts";

const base = {
  projectId: 123,
  mergeRequestIid: 45,
  workspacePath: "/tmp/ci-agent/123-mr-45",
  runnerImage: "runner:latest",
};

describe("buildRetainedContainerLabels", () => {
  it("omits the credential id key entirely when there is no credential", () => {
    // exact 断言：写成空串会让现网容器的标签集合改变并触发一轮重建。
    expect(buildRetainedContainerLabels(base)).toEqual({
      "ci-agent.kind": "mr",
      "ci-agent.project-id": "123",
      "ci-agent.merge-request-iid": "45",
      "ci-agent.lifecycle-key": "123:45",
      "ci-agent.lifecycle-generation": "1",
      "ci-agent.workspace-path": "/tmp/ci-agent/123-mr-45",
      "ci-agent.runner-image": "runner:latest",
    });
    expect(buildRetainedContainerLabels({ ...base, credentialId: "" }))
      .not.toHaveProperty("ci-agent.credential-id");
  });

  it("writes the credential id when one was resolved", () => {
    expect(buildRetainedContainerLabels({ ...base, credentialId: "cred_1" }))
      .toMatchObject({ "ci-agent.credential-id": "cred_1" });
  });
});
