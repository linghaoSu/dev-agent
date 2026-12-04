import { RETAINED_CREDENTIAL_LABEL } from "./retained-credential-label.ts";

export interface RetainedContainerLabelInput {
  projectId: number;
  mergeRequestIid: number;
  generation?: number;
  workspacePath: string;
  runnerImage: string;
  /**
   * 仅 enforce 下由 worker 填。缺省时标签键完全不出现（不是空串），因此现网
   * legacy 部署建出的容器标签集合逐字不变，不会被判 mismatch 而重建。
   */
  credentialId?: string;
}

export function buildRetainedContainerLabels({
  projectId,
  mergeRequestIid,
  generation,
  workspacePath,
  runnerImage,
  credentialId,
}: RetainedContainerLabelInput): Record<string, string> {
  return {
    "ci-agent.kind": "mr",
    "ci-agent.project-id": String(projectId),
    "ci-agent.merge-request-iid": String(mergeRequestIid),
    "ci-agent.lifecycle-key": `${projectId}:${mergeRequestIid}`,
    "ci-agent.lifecycle-generation": String(generation ?? 1),
    "ci-agent.workspace-path": workspacePath,
    "ci-agent.runner-image": runnerImage,
    ...(credentialId ? { [RETAINED_CREDENTIAL_LABEL]: credentialId } : {}),
  };
}
