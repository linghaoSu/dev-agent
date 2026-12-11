import { actorOrigin, discoverReview, poll, request } from "./actor-io.mjs";

const sha = /^[0-9a-f]{40}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export async function discoverCheckout(signal) {
  const sessionOrigin = process.env.CI_AGENT_SESSION_ORIGIN;
  if (sessionOrigin === undefined) return discoverReview(actorOrigin(), signal);

  const origin = URL.parse(sessionOrigin);
  if (!origin || origin.protocol !== "https:" || origin.origin !== sessionOrigin) {
    throw new Error("Invalid Session checkout origin");
  }
  const route = origin.origin + "/internal/substrate/session/checkout";
  const input = await poll(() => request(route, { signal, pending: [404] }), signal);
  const repo = typeof input?.repositoryUrl === "string" ? URL.parse(input.repositoryUrl) : null;
  if (typeof input?.runId !== "string" || !uuid.test(input.runId)
    || typeof input.actorUid !== "string" || !uuid.test(input.actorUid)
    || typeof input.targetSha !== "string" || !sha.test(input.targetSha)
    || typeof input.baseSha !== "string" || !sha.test(input.baseSha)
    || typeof input.targetBranch !== "string" || !input.targetBranch || input.targetBranch.length > 255
    || !repo || repo.protocol !== "https:" || repo.username || repo.password || repo.search || repo.hash) {
    throw new Error("Invalid Session checkout input");
  }
  return input;
}
