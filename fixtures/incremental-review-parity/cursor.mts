import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { writeCredentialMaterial } from "../../apps/server/src/credential-storage.ts";
import { providerResolvedFromTask } from "../../apps/server/src/provider-config.ts";
import type { TaskStore } from "../../apps/server/src/store.ts";
import { finalAssistantMessage, parseAgentTranscript } from "../../packages/shared/src/agent-transcript.ts";
import { parseReviewMessage } from "../../packages/shared/src/review-payload.ts";
import type { AgentLog, Task } from "../../packages/shared/src/types.ts";

export async function prepareStockCursorReview(input: {
  image: string;
  source: string;
  credentials: string;
  store: TaskStore;
  projectId: number;
  model?: string;
  credentialFile?: string;
}) {
  const { image, source, credentials, store, projectId, model, credentialFile } = input;
  assert(model && credentialFile, "Cursor requires an approved model and an existing private API-key file");
  const version = execFileSync("docker", ["run", "--rm", "--pull", "never", "--network", "none", "--entrypoint", "agent", image, "--version"],
    { timeout: 8_000, maxBuffer: 65_536, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert(version.includes("2026.09.18-9a7762b"), "The fixture must use the pinned stock Cursor CLI");

  const evidenceFile = "review-evidence.txt";
  const challenge = randomUUID();
  await writeFile(join(source, evidenceFile), challenge + "\n");
  const id = "operator-review-cursor";
  await writeCredentialMaterial(join(credentials, id), "cursor", "apiKey", (await readFile(credentialFile, "utf8")).trim());
  await store.createCredential({ id, agent: "cursor", method: "apikey", storageDir: id,
    label: "Operator fixture Cursor binding", ownerGitlabUserId: 1, ownerUsername: "fixture" });
  await store.createCredentialBinding({ credentialId: id, runnerAgent: "cursor", targetKind: "project",
    targetRef: String(projectId), boundByUserId: 1 });
  await store.upsertRunPreference({ scopeKind: "project", scopeRef: String(projectId) }, { perAgent: { cursor: { model } } });

  return {
    reviewFocus: "The calculation must preserve its input. " +
      `Read ${evidenceFile} from the checked-out repository. Report exactly one inline issue on src/calculate.ts line 2 ` +
      `explaining why multiplying the input breaks that contract. Include the exact contents of ${evidenceFile} in the finding body.`,
    assertStockCursorReview(task: Task, logs: AgentLog[]) {
      const provider = providerResolvedFromTask(task);
      assert(task.agent === "cursor" && provider?.nativeMethod === "apiKey" && provider.credentialId === id && provider.model === model);
      const transcript = parseAgentTranscript(logs);
      assert(transcript.some(item => item.kind === "tool" && item.status === "succeeded" && item.output.includes(challenge)),
        "The successful Cursor tool output must contain the checkout-only value");
      const reply = finalAssistantMessage(transcript);
      const comments = reply ? parseReviewMessage(reply)?.payload.comments : undefined;
      const finding = comments?.[0];
      assert(!task.reviewParseFailure && task.reviewExtractionFunnel?.parsedBlocks);
      assert(comments?.length === 1 && finding?.path === "src/calculate.ts" && finding.line === 2 && finding.body.includes(challenge),
        "The structured Cursor review must report one commit-pinned finding with the checkout-only value");
      return finding;
    },
  };
}
