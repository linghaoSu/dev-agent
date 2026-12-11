import { childPrompt, spawnProofChild } from "./child-turn.mjs";
import { responseStream } from "../../tests/helpers/codex-responses-fixture.mjs";

/** The gateway's outbound port rejects every destination except the synthetic expected Codex request. */
export function fixtureModel() {
  const model = "gpt-5.4";
  const stream = (content: string) => new Response(content, { headers: { "content-type": "text/event-stream" } });
  const child = Promise.withResolvers<void>();
  const evidence = { modelCalls: 0, titleCalls: 0, childSeen: false, childReleased: false };
  let mainStarted = false;
  return {
    evidence,
    releaseChild() {
      if (!evidence.childSeen || evidence.childReleased) throw new Error("No active synthetic child to release");
      evidence.childReleased = true;
      child.resolve();
    },
    boundFetch(bearer: string): typeof fetch {
      return async (url, init) => {
        if (String(url) !== "https://chatgpt.com/backend-api/codex/responses" ||
          new Headers(init?.headers).get("authorization") !== `Bearer ${bearer}`) throw new Error("Unexpected synthetic Session model route");
        const body = JSON.parse(Buffer.from(init?.body as Uint8Array).toString("utf8"));
        if (body.model !== model || !Array.isArray(body.input)) return new Response(null, { status: 400 });
        const textFormat = body.text?.format;
        evidence.modelCalls++;
        if (textFormat?.type === "json_schema" && textFormat.name === "codex_output_schema" &&
          textFormat.schema?.properties?.title?.type === "string" && textFormat.schema.required?.includes("title")) {
          evidence.titleCalls++;
          return stream(responseStream(JSON.stringify({ title: "Verify native session" }), model, "title"));
        }
        const message = (text: string) => body.input.some((item: { role?: string; content?: unknown }) =>
          item.role === "user" && JSON.stringify(item.content).includes(text));
        if (message(childPrompt)) {
          evidence.childSeen = true;
          const aborted = Promise.withResolvers<never>();
          const interrupt = () => aborted.reject(new Error("Synthetic Session child cancelled"));
          init?.signal?.throwIfAborted();
          init?.signal?.addEventListener("abort", interrupt, { once: true });
          try { await Promise.race([child.promise, aborted.promise]); }
          finally { init?.signal?.removeEventListener("abort", interrupt); }
          return stream(responseStream("Synthetic child completed", model, "child"));
        }
        if (body.input.some((item: { type?: string; call_id?: string }) =>
          item.type === "function_call_output" && item.call_id === "call_fixture_child")) {
          return stream(responseStream("Session proof reply from synthetic upstream", model, "main"));
        }
        if (mainStarted || !message("Session proof message")) return new Response(null, { status: 400 });
        mainStarted = true;
        return stream(spawnProofChild(model));
      };
    },
  };
}
