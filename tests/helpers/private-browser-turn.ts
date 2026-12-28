import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { expect } from "vitest";
// @ts-expect-error Production Actor entry uses plain ESM.
import { runControlledTurn } from "../../docker/substrate-private-question/controlled-turn.mjs";
import { responseStream } from "./codex-responses-fixture.mjs";

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("../../apps/web/node_modules/vite/package.json"))("esbuild") as {
  build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>;
};

const script = String.raw`
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PrivateReviewQuestions } from "./src/views/review/PrivateReviewQuestions.tsx";
const root = createRoot(document.querySelector(".rv-workspace"));
const field = () => document.querySelector("textarea");
async function wait(predicate) {
  while (!predicate()) await new Promise(resolve => requestAnimationFrame(resolve));
}
let show;
function Fixture() {
  const [items, setItems] = useState([]);
  show = setItems;
  return <PrivateReviewQuestions open {...window.fixture} files={new Map()} items={items}
    onSent={sent => setItems(current => current.filter(item => !sent.includes(item)))} />;
}
async function ask(text) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
  await wait(() => !field().form.querySelector('button[type="submit"]').disabled);
  field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
}
root.render(<Fixture />);
await wait(field);
show([{ ...window.fixture.revision, fileId: "f", label: "a.ts:1", excerpt: "selected", anchor: { hunkId: "h", side: "new", line: 1 } }]);
await wait(() => document.querySelector(".rv-chat-ref details"));
const canvas = document.createElement("canvas");
canvas.width = 3;
canvas.height = 2;
canvas.getContext("2d").fillRect(0, 0, 1, 1);
const transfer = new DataTransfer();
transfer.items.add(new File([await new Promise(resolve => canvas.toBlob(resolve))], "sample.png", { type: "image/png" }));
field().dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData: transfer }));
await wait(() => document.querySelector(".rv-private-images img")?.naturalWidth === 3);
await ask("Only my question");
await wait(() => field().value === "" && !document.querySelector(".rv-private-images"));
await wait(() => document.querySelector(".rv-dialog-head button.rv-btn:enabled") && !field().form.querySelector(".rv-chat-ref details"));
await fetch("/consumed");
await wait(() => field().form.textContent.includes("引导当前回答，不中断"));
await fetch("/model-started");
await ask("Focus on ordering");
await wait(() => document.querySelector(".rv-discussion-body")?.textContent.includes("viewer-only answer"));
if (!document.querySelector(".rv-discussion .rv-chat-target")) throw Error("sent message lost its reference");
if (document.querySelectorAll(".rv-discussion").length !== 1 || !document.body.textContent.includes("附图 1 张")) throw Error();
await fetch("/finished");
`;

type SignedSend = (kind: "responses" | "direction" | "result", data: unknown) =>
  Promise<{ statusCode: number; body: string; headers: Record<string, unknown> }>;

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

export function browserTurn(root: string) {
  let image = "", questionId = "";
  const events: string[] = [];
  let consumed = false;
  const started = deferred();
  const confirmed = deferred();
  const submitted = deferred();
  const finished = deferred();
  const controller = new AbortController();
  let modelCalls = 0;
  const operations: string[] = [];
  return {
    fail: finished.reject,
    async upstream(init?: RequestInit) {
      const body = JSON.parse(String(init?.body));
      const guided = ++modelCalls === 2;
      events.push(guided ? "model:guided" : "model:initial");
      expect(body).toMatchObject({ stream: true, store: false, tools: [] });
      expect(body.input).toHaveLength(guided ? 2 : 1);
      expect(body.input[0].content[1]).toEqual({ type: "input_image", image_url: "data:image/png;base64," + image });
      if (guided) expect(body.input[1].content).toEqual([{ type: "input_text", text: "Focus on ordering" }]);
      else { started.resolve(); await confirmed.promise; }
      return new Response(responseStream(guided ? "viewer-only answer" : "superseded", body.model, String(modelCalls)),
        { headers: { "content-type": "text/event-stream" } });
    },
    async actor(binding: { prompt: string; inputSha256: string }, send: SignedSend) {
      expect(binding.prompt).toContain(createHash("sha256").update(Buffer.from(image, "base64")).digest("hex"));
      expect(binding.prompt).not.toContain(image);
      const result = await runControlledTurn(binding, async (kind: "responses" | "direction", data: { op?: string }) => {
        const reply = await send(kind, data);
        if (data.op !== "poll") operations.push(data.op ?? kind);
        if (data.op === "confirm" && reply.statusCode === 204) {
          events.push("confirmed");
          confirmed.resolve();
        }
        return new Response(reply.statusCode === 204 ? null : reply.body, {
          status: reply.statusCode, headers: { "content-type": String(reply.headers["content-type"]) },
        });
      }, controller.signal, process.env.CODEX_CONTROLLED_BRIDGE_TEST_EXECUTABLE, path.join(root, "workspace"));
      expect(result).toEqual({ applied: 1, answer: "viewer-only answer" });
      expect((await send("result", { status: "completed", inputSha256: binding.inputSha256, ...result })).statusCode).toBe(204);
    },
    async run(app: FastifyInstance, viewId: string, revision: object, processTask: () => Promise<void>) {
      const base = "/api/review-views/" + viewId + "/questions";
      const bundle = await esbuild.build({ bundle: true, write: false, jsx: "automatic", platform: "browser", format: "esm",
        define: { "import.meta.env.DEV": "false" }, alias: { "@": path.resolve("apps/web/src") },
        stdin: { contents: script, loader: "tsx", resolveDir: path.resolve("apps/web") } });
      const server = createServer((req, res) => {
        void (async () => {
          // The panel rechecks access on pageshow and temporarily unmounts the composer.
          // Finish the initial navigation before the fixture starts pasting into it.
          if (req.url === "/") return res.writeHead(200, { "content-type": "text/html;charset=utf-8" }).end(
            '<main class="rv-workspace"></main><script>window.fixture=' + JSON.stringify({ viewId, revision }) +
            ';addEventListener("pageshow", () => import("/fixture.js").catch(() => fetch("/fixture-error")), { once: true });</script>');
          if (req.url === "/fixture-error") { finished.reject(new Error("Browser fixture script failed")); return res.end(); }
          if (req.url === "/fixture.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(bundle.outputFiles[0]!.text);
          if (req.url === "/consumed") { consumed = true; return res.end(); }
          if (req.url === "/model-started") { await started.promise; expect(consumed).toBe(true); events.push("ready"); return res.end(); }
          if (req.url === "/finished") { finished.resolve(); return res.end(); }
          if (req.url !== base && req.url !== base + "/" + questionId + "/steer") return res.writeHead(404).end();
          const post = req.method === "POST";
          if (post) expect(req.headers.origin).toBe("http://127.0.0.1:" + req.socket.localPort);
          let body = "";
          for await (const chunk of req) body += chunk;
          const first = post && req.url === base;
          if (first) {
            image = JSON.parse(body).images[0].data;
            expect(image).toMatch(/^iVBOR/);
            events.push("question");
          } else if (post) {
            expect(modelCalls).toBe(1);
            events.push("steer");
          }
          const reply = await app.inject({ method: post ? "POST" : "GET", url: req.url, headers: { viewer: "31",
            ...(post ? { origin: "https://console.example.test", "content-type": "application/json" } : {}) },
            ...(post ? { payload: body } : {}) });
          expect(reply.statusCode).toBe(post ? 202 : 200);
          if (first) { questionId = reply.json().id; submitted.resolve(); }
          if (!post && questionId) expect(reply.json().questions.map((q: { id: string }) => q.id)).toEqual([questionId]);
          res.writeHead(reply.statusCode, { "content-type": "application/json" }).end(reply.body);
        })().catch(error => { res.destroy(); finished.reject(error); });
      });
      await once(server.listen(0, "127.0.0.1"), "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Browser fixture unavailable");
      const child = spawn(process.env.WEBTTY_TEST_CHROMIUM!, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-background-networking",
        "--user-data-dir=" + path.join(root, "profile"), "http://127.0.0.1:" + addr.port], { stdio: "ignore" });
      const closed = once(child, "close");
      const timer = setTimeout(() => finished.reject(new Error("Browser timeout: " + events.join(",") + ", consumed=" + consumed)), 32000);
      try {
        await Promise.race([Promise.all([finished.promise, submitted.promise.then(processTask)]),
          closed.then(() => { throw new Error("Chrome exited before receipt"); })]);
        expect(events).toEqual(["question", "model:initial", "ready", "steer", "confirmed", "model:guided"]);
        expect(operations.sort()).toEqual(["confirm", "model", "responses", "take"]);
      } finally {
        clearTimeout(timer);
        controller.abort();
        started.resolve();
        confirmed.resolve();
        child.kill("SIGKILL");
        server.closeAllConnections();
        server.close();
        await closed.catch(() => undefined);
      }
    },
  };
}
