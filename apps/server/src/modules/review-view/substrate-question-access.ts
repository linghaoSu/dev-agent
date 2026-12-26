import type { createLiveAnswerBridge, LiveAnswerBinding } from "../../runtime/substrate/live-answer-bridge.ts";
import { createHash } from "node:crypto";
import { CODEX_EVIDENCE_MODEL } from "@ci-agent/runner/src/agents/codex.ts";

import type { NativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
import type { ModelUpstream } from "../../outbound-http.ts";
import type { PrivateReviewQuestionPromptInput, ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import type { ReviewQuestionImage } from "../../review-question-images.ts";
import { buildPrivateReviewQuestionPrompt } from "../../review-question-prompt.ts";
import type { AgentCredentialRecord, TaskStore } from "../../store.ts";
import { normalizePrivateQuestionStream, type ProjectionFailure } from "./substrate-question-stream.ts";
import { createPrivateQuestionApiKeyAccess, type PrivateQuestionApiKeyDeps } from "./question-api-key.ts";
import { readAuthorizedPrivateQuestionEvidence, type PrivateQuestionEvidenceAccess } from "./question-evidence.ts";

export interface PrivateQuestionAccessDeps extends PrivateQuestionApiKeyDeps {
  projectAccess: PrivateQuestionEvidenceAccess["projectAccess"];
  store: PrivateQuestionApiKeyDeps["store"] & Pick<TaskStore, "getTask">;
  getAuthorization(credential: AgentCredentialRecord): Promise<NativeCodexModelAuthorization | undefined>;
  modelUpstream: Pick<ModelUpstream, "fetch">;
}

export type PrivateResponseFailure = ProjectionFailure | "cancelled" | "expired" | "redirect" | "body_missing" |
  "upstream_request" | "upstream_auth" | "upstream_limit" | "upstream_server" | "mime";

type Binding = ReviewBinding | LiveAnswerBinding;
interface ReviewBinding extends PrivateReviewQuestionPromptInput {
  taskId: string;
  runOwner: string;
  gitlabUserId: number;
  selection: ReviewViewAskSelection;
  credentialId: string;
  method: "oauth" | "apikey";
  model: string;
  history?: string;
  images?: ReviewQuestionImage[];
  inputSha256: string | null;
  deadline: string;
}

function live(binding: Binding, signal: AbortSignal) {
  return !signal.aborted && Date.parse(binding.deadline) > Date.now();
}

function owner(binding: Binding) {
  return { gitlabUserId: binding.gitlabUserId, projectId: "kind" in binding ? binding.projectId : binding.selection.projectId, credentialId: binding.credentialId };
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
      task, gitlabUserId: binding.gitlabUserId, selection: binding.selection, signal, stillCurrent: current,
    });
    if (evidence === undefined) return;
    // The Actor signs only the prompt with ordered content digests. Raw bytes
    // stay on the server until this exact request consumes its one grant.
    const manifest = binding.images?.map(({ mimeType, sha256 }) => ({ mimeType, sha256 }));
    const text = buildPrivateReviewQuestionPrompt(binding, evidence, binding.history)
      + (manifest?.length ? "\n\nAttached review images: " + JSON.stringify(manifest) : "");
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
    consume: () => Promise<boolean>, signal: AbortSignal, refused?: (reason: PrivateResponseFailure) => void) {
    if (!binding.inputSha256 || !body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 3 || !("model" in body) || body.model !== binding.model ||
        !("store" in body) || body.store !== false || !("input" in body) || typeof body.input !== "string") return;
    return relay(binding, current, signal, refused, { input: body.input, consume });
  }

  async function directedResponses(binding: ReviewBinding, current: () => Promise<boolean>,
    consume: () => Promise<string[] | undefined>, signal: AbortSignal, refused?: (reason: PrivateResponseFailure) => void) {
    if ("kind" in binding || !binding.inputSha256) return;
    return relay(binding, current, signal, refused, { consume });
  }

  async function relay(binding: Binding, current: () => Promise<boolean>, signal: AbortSignal,
    refused: ((reason: PrivateResponseFailure) => void) | undefined,
    grant: { input: string; consume(): Promise<boolean> } | { consume(): Promise<string[] | undefined> }) {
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
    const messages = [{ type: "message", role: "user", content: [
      { type: "input_text", text: input.prompt },
      ...images.map(image => ({ type: "input_image", image_url: "data:" + image.mimeType + ";base64," + image.data })),
    ] }, ...directions.map(text => ({ type: "message", role: "user", content: [{ type: "input_text", text }] }))];
    const payload = oauth ? {
      model: binding.model, store: false, stream: true, tools: [],
      instructions: "kind" in binding
        ? "Answer the public question using only the approved evidence. Never quote terminal contents. Return only the answer."
        : "Answer the private review question using only the supplied evidence. Return only the answer.",
      input: messages,
    } : { model: binding.model, input: images.length || directions.length ? messages : input.prompt, store: false };
    // A consumed OAuth grant can be diagnosed at most once. Never log a request,
    // an upstream field, an exception or an identifier, even on parse failure.
    let failure: PrivateResponseFailure | undefined = "transport";
    try {
      if (!live(binding, signal)) return;
      const response = await deps.modelUpstream.fetch(oauth ? "https://chatgpt.com/backend-api/codex/responses"
        : "https://api.openai.com/v1/responses", {
        method: "POST", redirect: "error", signal, headers, body: JSON.stringify(payload),
      });
      const media = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      if (oauth && response.ok && !response.redirected && response.body && live(binding, signal) &&
          ["", "text/plain", "application/octet-stream"].includes(media)) {
        const stream = await normalizePrivateQuestionStream(response.body, signal, headers, reason => { failure = reason; });
        if (!stream || !live(binding, signal)) return;
        failure = undefined;
        return { contentType, stream };
      }
      if (!response.ok || response.redirected || !response.body || !live(binding, signal) || media !== contentType) {
        if (response.redirected || (response.status >= 300 && response.status < 400)) failure = "redirect";
        else if (response.status === 401 || response.status === 403) failure = "upstream_auth";
        else if (response.status === 429) failure = "upstream_limit";
        else if (response.status >= 500) failure = "upstream_server";
        else if (!response.ok) failure = "upstream_request";
        else failure = !response.body ? "body_missing" : "mime";
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      failure = undefined;
      return { contentType, stream: response.body };
    } finally {
      if (oauth && failure) {
        const reason = signal.aborted ? "cancelled" : !live(binding, signal) ? "expired" : failure;
        try { refused?.(reason); } catch { /* Diagnostics cannot alter the private reply. */ }
      }
    }
  }

  return { prompt, responses, directedResponses };
}
