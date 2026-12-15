// pnpm 10.33.4 clears its request timer when the response headers arrive.
// Observe the already piped body without inspecting, retaining or logging data.
require("node:diagnostics_channel").subscribe("http.client.request.start", ({ request }) => {
  if (request.method !== "GET" || !/\.tgz(?:\?|$)/.test(request.path)) return;
  request.once("response", response => {
    if (response.statusCode !== 200) return;
    const idle = setTimeout(() => {
      // Leave retry, lockfile integrity checks and store writes to pnpm.
      response.destroy(Object.assign(new Error("REVIEW_TARBALL_IDLE"), { code: "ETIMEDOUT" }));
    }, 30_000).unref();
    const progress = () => idle.refresh();
    response.on("data", progress);
    response.once("close", () => {
      clearTimeout(idle);
      response.off("data", progress);
    });
  });
});
