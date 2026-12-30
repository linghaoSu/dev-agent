// One task per sandbox. Keep validating the example until the worker releases
// this guest. A task being cancelled must still be here and making progress.
import { createServer } from "node:http";

let work;
let timer;
function check() {
  const x = ++work.rounds;
  const sum = (a, b) => a + b;
  if (sum(x, 1) !== x + 1 || sum(0, -x) !== -x) throw Error("Arithmetic check failed");
}

createServer((req, res) => {
  const start = /^\/start\/([0-9a-f-]+)\/(ask|review|plan|implement|terminal)$/.exec(req.url);
  if (req.url === "/ready") return res.end("{}");
  if (start && !work) {
    const [, taskId, kind] = start;
    const summary = "The example now adds the arguments.";
    const markdown = { ask: summary, plan: "# Fix addition\n\nReturn the sum and check negative inputs.\n\n" + taskId,
      implement: "export const sum = (a, b) => a + b; // " + taskId, terminal: "terminal " + taskId };
    work = { taskId, rounds: 0, output: kind === "review" ?
      { review: { changeSummary: summary, comments: [] } } : { markdown: markdown[kind] } };
    check();
    timer = setInterval(check, 10);
  } else if (req.url === "/finish" && timer) {
    clearInterval(timer);
    timer = undefined;
  } else if (req.url !== "/progress" || !timer) {
    res.writeHead(409).end();
    return;
  }
  res.end(JSON.stringify(work));
}).listen(80, "0.0.0.0");
