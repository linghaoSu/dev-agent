import { isIPv4 } from "node:net";
import type { Task } from "@ci-agent/shared";
import type { SubstrateEgressRule } from "@ci-agent/runner/src/substrate/control.ts";
import { parseTestEgressOrigins } from "../../project-test-egress.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import type { SubstrateReviewOptions } from "./review-config.ts";

export type ReviewTestEgress = (task: Task, review: SubstrateReviewOptions) => Promise<string[]>;

export function reviewTestEgress(read: (id: number) => Promise<string[]>, reserved: readonly string[]): ReviewTestEgress {
  return async (task, review) => {
    if (review.checkoutSource || review.model.provider !== "codex-native-oauth" ||
        review.playwright?.previewOrigin !== "http://127.0.0.1:4173" || task.agent !== "codex" ||
        task.status !== "RUNNING" || !task.mergeRequest || task.privateReviewQuestion || !isPinnedSubstrateReview(task) ||
        task.project.id !== review.project.id || task.project.pathWithNamespace !== review.project.pathWithNamespace ||
        (task.mergeRequest.sourceProject && task.mergeRequest.sourceProject.id !== review.project.id) ||
        !["MR_ASSIGNED_REVIEW", "SLASH_REVIEW", "MR_UPDATED_REVIEW"].includes(task.trigger) ||
        (task.payload as Record<string, unknown>).substrateVisualVerification !== "enabled") return [];
    // No project policy in the webhook, prompt, repository or cached task can grant network access.
    const origins = parseTestEgressOrigins(await read(review.project.id), reserved, review.testEgressCidrs);
    return origins?.sort() ?? [];
  };
}

export function testEgressRule(origin: string): SubstrateEgressRule[] {
  const all = origin.endsWith(":*");
  const url = new URL(all ? origin.slice(0, -2) : origin);
  // Literal destinations are served only through signed, lease-checked intake.
  if (isIPv4(url.hostname)) return [];
  const port = Number(url.port || (url.protocol === "https:" ? "443" : "80"));
  const hosts = { hostnames: [url.hostname], ports: all ? { all: {} } : { numbers: [port] } };
  return [url.protocol === "https:" ? { tlsPassthrough: hosts } : { http: hosts }];
}
