// Only the Manager and the server know how to reach a provisioned IPv4 API.
// The slot is its index in the complete immutable template, including DNS entries.
const requestFields = new Set([
  "accept", "accept-language", "content-type", "authorization", "if-match", "if-none-match", "x-requested-with",
]);
const responseFields = new Set([
  "content-type", "content-language", "etag", "access-control-allow-origin", "access-control-allow-credentials",
  "access-control-allow-methods", "access-control-allow-headers", "access-control-expose-headers", "access-control-max-age",
]);

export function ipApiUrl(target, index) {
  if (!Number.isInteger(index) || index < 0 || index > 7 || target.pathname.startsWith("//")) {
    throw new Error("Invalid API slot or path");
  }
  const slot = new URL("http://127.0.0.1:" + (18440 + index));
  slot.pathname = target.pathname;
  slot.search = target.search;
  return slot;
}

export function validateIpRequest(headers, body, preview) {
  if (headers.origin !== preview || (headers["sec-fetch-mode"] && headers["sec-fetch-mode"] !== "cors") ||
      (body?.length ?? 0) > 512 * 1024) throw new Error("Invalid test API request");
  for (const [name, value] of Object.entries(headers)) {
    if (/^(?:sec-|host$|connection$|origin$|referer$|accept-encoding$|user-agent$|content-length$)/i.test(name)) continue;
    if (!requestFields.has(name) || (name === "authorization" && !/^(?:Bearer|Basic) [a-zA-Z0-9._~+\/-]+=*$/i.test(value))) {
      throw new Error("Invalid test API header");
    }
  }
}

export function filterIpResponse(headers) {
  return Object.fromEntries([...headers].filter(([name]) => responseFields.has(name)));
}
