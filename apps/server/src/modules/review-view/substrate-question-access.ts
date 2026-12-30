import { privateQuestionRequest, questionReads, reviewResponse } from "./question-reads.ts";
import { questionModelFailure, type QuestionFailureReason } from "./ask-store.ts";
import type { createLiveAnswerBridge, LiveAnswerBinding } from "../../runtime/substrate/live-answer-bridge.ts";
import { createHash } from "node:crypto";
import { CODEX_EVIDENCE_MODEL } from "@ci-agent/runner/src/agents/codex.ts";

import type { NativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
import type { ModelUpstream } from "../../outbound-http.ts";
import type { PrivateReviewQuestionPromptInput, ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import { questionMessage } from "../../review-question-images.ts";
import { buildPrivateReviewQuestionPrompt } from "../../review-question-prompt.ts";
import type { AgentCredentialRecord, TaskStore } from "../../store.ts";
import { normalizePrivateQuestionStream, type ProjectionFailure } from "./substrate-question-stream.ts";
import { createPrivateQuestionApiKeyAccess, type PrivateQuestionApiKeyDeps } from "./question-api-key.ts";
import { readAuthorizedPrivateQuestionEvidence, type PrivateQuestionEvidenceAccess } from "./question-evidence.ts";

export interface PrivateQuestionAccessDeps extends PrivateQuestionApiKeyDeps,
  Pick<PrivateQuestionEvidenceAccess, "projectAccess" | "activitySnapshot" | "integrationParamPrefixes" | "blobMaxBytes"> {
  store: PrivateQuestionApiKeyDeps["store"] & Pick<TaskStore, "getTask">;
  getAuthorization(credential: AgentCredentialRecord): Promise<NativeCodexModelAuthorization | undefined>;
  modelUpstream: Pick<ModelUpstream, "fetch">;
}

export type PrivateResponseFailure = ProjectionFailure | "cancelled" | "expired" | "redirect" | "body_missing" |
  "upstream_request" | "upstream_auth" | "upstream_limit" | "upstream_server" | "mime";
type ModelFailure = (reason: QuestionFailureReason) => Promise<unknown>;

type Binding = ReviewBinding | LiveAnswerBinding;
interface ReviewBinding extends PrivateReviewQuestionPromptInput {
  taskId: string;
  runOwner: string;
  gitlabUserId: number;
  selection: ReviewViewAskSelection;
  credentialId: string;
  credentialBindingId?: string;
  credentialOwnerGitlabUserId?: number;
  method: "oauth" | "apikey";
  model: string;
  inputSha256: string | null;
  deadline: string;
}

function live(binding: Binding, signal: AbortSignal) {
  return !signal.aborted && Date.parse(binding.deadline) > Date.now();
}

function owner(binding: Binding) {
  const { gitlabUserId, credentialId } = binding;
  if ("kind" in binding) return { gitlabUserId, credentialId, projectId: binding.projectId };
  return { gitlabUserId, credentialId, projectId: binding.selection.projectId,
    credentialBindingId: binding.credentialBindingId, credentialOwnerGitlabUserId: binding.credentialOwnerGitlabUserId };
}

/** Every model request needs a fresh owner-authorized snapshot and its own
 * single-use grant. Only confirmed owner directions can extend the initial input. */
export function createSubstrateQuestionAccess(deps: PrivateQuestionAccessDeps, turns?: ReturnType<typeof createLiveAnswerBridge>) {
  const keys = createPrivateQuestionApiKeyAccess(deps);
  const access = { ...deps, userAuth: { authenticateUserId: keys.authenticate } };

  async function authorize(binding: Binding, current: () => Promise<boolean>, signal: AbortSignal) {
    if (!live(binding, signal) || (binding.method === "oauth" ? binding.model !== CODEX_EVIDENCE_MODEL
      : binding.method !== "apikey" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(binding.model))) return;
    if ("kind" in binding) {
      if (!turns || binding.method !== "oauth") return;
      const credential = await keys.ownerCredential(owner(binding), signal, "oauth");
      if (!credential || !await current()) return;
      const input = await turns.input(binding);
      if (!input || !await current() || !live(binding, signal)) return;
      return { ...input, credential };
    }
    const task = await deps.store.getTask(binding.taskId);
    if (!task?.privateReviewQuestion || task.status !== "RUNNING" || task.runOwner !== binding.runOwner) return;
    const evidence = await readAuthorizedPrivateQuestionEvidence(access, {
      task, prompt: binding, gitlabUserId: binding.gitlabUserId, selection: binding.selection, signal, stillCurrent: current,
    });
    if (evidence === undefined) return;
    const text = buildPrivateReviewQuestionPrompt(binding, evidence);
    if (Buffer.byteLength(text) > 128 * 1024) return;
    const inputSha256 = createHash("sha256").update(text).digest("hex");
    if (binding.inputSha256 !== null && binding.inputSha256 !== inputSha256) return;
    const credential = await keys.ownerCredential(owner(binding), signal, binding.method);
    if (!credential || !await current() || !live(binding, signal)) return;
    return { prompt: text, inputSha256, credential };
  }

  async function prompt(binding: Binding, current: () => Promise<boolean>, signal: AbortSignal) {
    const input = await authorize(binding, current, signal);
    return input && { prompt: input.prompt, inputSha256: input.inputSha256 };
  }

  async function responses(binding: Binding, body: unknown, current: () => Promise<boolean>,
    consume: () => Promise<boolean>, signal: AbortSignal, refused?: (reason: PrivateResponseFailure) => void, record?: ModelFailure) {
    if (!binding.inputSha256 || !body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 3 || !("model" in body) || body.model !== binding.model ||
        !("store" in body) || body.store !== false || !("input" in body) || typeof body.input !== "string") return;
    return relay(binding, current, signal, refused, { input: body.input, consume }, record);
  }

  async function directedResponses(binding: ReviewBinding, current: () => Promise<boolean>,
    consume: () => Promise<string[] | undefined>, signal: AbortSignal, refused?: (reason: PrivateResponseFailure) => void, record?: ModelFailure) {
    if ("kind" in binding || !binding.inputSha256) return;
    return relay(binding, current, signal, refused, { consume }, record);
  }

  async function relay(binding: Binding, current: () => Promise<boolean>, signal: AbortSignal,
    refused: ((reason: PrivateResponseFailure) => void) | undefined,
    grant: { input: string; consume(): Promise<boolean> } | { consume(): Promise<string[] | undefined> }, record?: ModelFailure) {
    const input = await authorize(binding, current, signal);
    if (!input || ("input" in grant && grant.input !== input.prompt)) return;

    const headers = new Headers({ "content-type": "application/json" });
    const oauth = binding.method === "oauth";
    if (oauth) {
      const auth = await deps.getAuthorization(input.credential);
      const renewed = auth && await keys.ownerCredential(owner(binding), signal, "oauth");
      if (!auth || !renewed || renewed.storageDir !== input.credential.storageDir) return;
      headers.set("authorization", "Bearer " + auth.bearer);
      if (auth.accountId) headers.set("chatgpt-account-id", auth.accountId);
    } else {
      const authorization = await keys.authorize(owner(binding), signal);
      if (!authorization) return;
      headers.set("authorization", authorization);
    }
    const contentType = oauth ? "text/event-stream" : "application/json";
    headers.set("accept", contentType);
    // Never forward actor headers, opaque continuation state, tools or arbitrary model options.
    if (!await current() || !live(binding, signal)) return;
    const consumed = await grant.consume();
    if (!consumed) return;
    const directions = Array.isArray(consumed) ? consumed : [];
    const images = "kind" in binding ? [] : binding.images ?? [];
    const reads = "kind" in binding ? undefined : questionReads(access, binding,
      () => deps.store.getTask(binding.taskId), current, binding);
    function payload(prompt: string) {
      if (!("kind" in binding)) return privateQuestionRequest(binding.model, prompt, images, oauth, directions);
      return {
        model: binding.model, store: false, stream: true, tools: [],
        instructions: "Answer the public question using only the approved evidence. Never quote terminal contents. Return only the answer.",
        input: [questionMessage(prompt), ...directions.map(text => questionMessage(text))],
      };
    }
    // A consumed OAuth grant can be diagnosed at most once. Never log a request,
    // an upstream field, an exception or an identifier, even on parse failure.
    let failure: PrivateResponseFailure | undefined = "transport";
    let rejected: QuestionFailureReason | undefined;
    try {
      if (!live(binding, signal)) return;
      let prompt = input.prompt;
      for (;;) {
        const response = await deps.modelUpstream.fetch(oauth ? "https://chatgpt.com/backend-api/codex/responses"
          : "https://api.openai.com/v1/responses", {
          method: "POST", redirect: "error", signal, headers, body: JSON.stringify(payload(prompt)),
        });
        const media = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        let stream = response.body;
        if (oauth && response.ok && !response.redirected && response.body && live(binding, signal) &&
            ["", "text/plain", "application/octet-stream"].includes(media)) {
          stream = await normalizePrivateQuestionStream(response.body, signal, headers, reason => { failure = reason; }) ?? null;
          if (!stream || !live(binding, signal)) return;
        } else if (!response.ok || response.redirected || !response.body || !live(binding, signal) || media !== contentType) {
          if (response.redirected || (response.status >= 300 && response.status < 400)) failure = "redirect";
          else if (response.status === 401 || response.status === 403) failure = "upstream_auth";
          else if (response.status === 429) failure = "upstream_limit";
          else if (response.status >= 500) failure = "upstream_server";
          else if (!response.ok) failure = "upstream_request";
          else failure = !response.body ? "body_missing" : "mime";
          rejected = await questionModelFailure(response, oauth, signal);
          await response.body?.cancel().catch(() => undefined);
          return;
        }
        if (!stream) return;
        const result = reads ? await reviewResponse(stream, oauth, reads, signal) : { stream };
        if (result.stream) {
          failure = undefined;
          return { contentType, stream: result.stream };
        }
        // A fresh authorization is required before forwarding each service-built continuation.
        const fresh = await authorize(binding, current, signal);
        if (!fresh || fresh.inputSha256 !== input.inputSha256 || fresh.credential.storageDir !== input.credential.storageDir) return;
        prompt = result.prompt!;
      }
    } finally {
      if (oauth && failure) {
        const reason = signal.aborted ? "cancelled" : !live(binding, signal) ? "expired" : failure;
        try { refused?.(reason); } catch { /* Diagnostics cannot alter the private reply. */ }
      }
      if (rejected && !signal.aborted) await record?.(rejected);
      else if (failure && signal.aborted && signal.reason?.name === "TimeoutError") await record?.("timeout");
    }
  }

  return { prompt, responses, directedResponses };
}
