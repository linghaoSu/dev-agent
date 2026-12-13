import { createHash } from "node:crypto";
import { CODEX_EVIDENCE_MODEL } from "@ci-agent/runner/src/agents/codex.ts";

import type { NativeCodexModelAuthorization } from "../../agents/codex/native-oauth-gateway.ts";
import type { ModelUpstream } from "../../outbound-http.ts";
import type { ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import { buildPrivateReviewQuestionPrompt } from "../../review-question-prompt.ts";
import type { AgentCredentialRecord, TaskStore } from "../../store.ts";
import { normalizePrivateQuestionStream } from "./substrate-question-stream.ts";
import { createPrivateQuestionApiKeyAccess, type PrivateQuestionApiKeyDeps } from "./question-api-key.ts";
import { readAuthorizedPrivateQuestionEvidence, type PrivateQuestionEvidenceAccess } from "./question-evidence.ts";

export interface PrivateQuestionAccessDeps extends PrivateQuestionApiKeyDeps {
  projectAccess: PrivateQuestionEvidenceAccess["projectAccess"];
  store: PrivateQuestionApiKeyDeps["store"] & Pick<TaskStore, "getTask">;
  getAuthorization(credential: AgentCredentialRecord): Promise<NativeCodexModelAuthorization | undefined>;
  modelUpstream: Pick<ModelUpstream, "fetch">;
}

interface Binding {
  taskId: string;
  runOwner: string;
  gitlabUserId: number;
  selection: ReviewViewAskSelection;
  credentialId: string;
  method: "oauth" | "apikey";
  model: string;
  question: string;
  projectPromptSnapshot: string | null;
  inputSha256: string | null;
  deadline: string;
}

function live(binding: Binding, signal: AbortSignal) {
  return !signal.aborted && Date.parse(binding.deadline) > Date.now();
}

function owner(binding: Binding) {
  return { gitlabUserId: binding.gitlabUserId, projectId: binding.selection.projectId, credentialId: binding.credentialId };
}

/** The Actor owns the client and answer extraction. Its only model capability
 * is a single exact request for a fresh, owner-authorized evidence snapshot. */
export function createSubstrateQuestionAccess(deps: PrivateQuestionAccessDeps) {
  const keys = createPrivateQuestionApiKeyAccess(deps);
  const access = { ...deps, userAuth: { authenticateUserId: keys.authenticate } };

  async function authorize(binding: Binding, current: () => Promise<boolean>, signal: AbortSignal) {
    if (!live(binding, signal) || (binding.method === "oauth" ? binding.model !== CODEX_EVIDENCE_MODEL
      : binding.method !== "apikey" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(binding.model))) return;
    const task = await deps.store.getTask(binding.taskId);
    if (!task?.privateReviewQuestion || task.status !== "RUNNING" || task.runOwner !== binding.runOwner) return;
    const evidence = await readAuthorizedPrivateQuestionEvidence(access, {
      task, gitlabUserId: binding.gitlabUserId, selection: binding.selection, signal, stillCurrent: current,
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
    consume: () => Promise<boolean>, signal: AbortSignal) {
    if (!binding.inputSha256 || !body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 3 || !("model" in body) || body.model !== binding.model ||
        !("store" in body) || body.store !== false || !("input" in body) || typeof body.input !== "string") return;
    const input = await authorize(binding, current, signal);
    if (!input || body.input !== input.prompt) return;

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
    const payload = oauth ? {
      model: binding.model, store: false, stream: true, tools: [],
      instructions: "Answer the private review question using only the supplied evidence. Return only the answer.",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: input.prompt }] }],
    } : { model: binding.model, input: input.prompt, store: false };
    if (!await current() || !live(binding, signal) || !await consume() || !live(binding, signal)) return;
    const response = await deps.modelUpstream.fetch(oauth ? "https://chatgpt.com/backend-api/codex/responses"
      : "https://api.openai.com/v1/responses", {
      method: "POST", redirect: "error", signal, headers, body: JSON.stringify(payload),
    });
    const media = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (oauth && response.ok && !response.redirected && response.body && live(binding, signal) &&
        ["", "text/plain", "application/octet-stream"].includes(media)) {
      const stream = await normalizePrivateQuestionStream(response.body, signal, headers);
      return stream && live(binding, signal) ? { contentType, stream } : undefined;
    }
    if (!response.ok || !response.body || !live(binding, signal) || media !== contentType) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }
    return { contentType, stream: response.body };
  }

  return { prompt, responses };
}
