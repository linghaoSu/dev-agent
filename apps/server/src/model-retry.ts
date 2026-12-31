import { composeRedactors, createTaskRedactor, type SecretRedactor } from "@ci-agent/shared";
import { createProxyTaskTokenRedactor } from "./proxy-task-token.ts";

/** Retry advice the agents read (codex: Retry-After; opencode and the Anthropic SDK: retry-after-ms, then Retry-After). */
const RETRY_ADVICE_HEADERS = [
  { name: "retry-after", valid: (value: string) => /^\d{1,10}$/.test(value) || (/^[A-Za-z0-9 ,:]+$/.test(value) && !Number.isNaN(Date.parse(value))) },
  { name: "retry-after-ms", valid: (value: string) => /^\d{1,12}(?:\.\d{1,3})?$/.test(value) },
] as const;

export function retryAdvice(headers: Headers, redactor: SecretRedactor) {
  const safe: Record<string, string> = {};
  for (const { name, valid } of RETRY_ADVICE_HEADERS) {
    const value = headers.get(name)?.trim();
    // A numeric key may be echoed as an otherwise valid retry delay.
    if (value && valid(value) && redactor.redact(value) === value) safe[name] = value;
  }
  return safe;
}

/** A provider hint for this one rejected attempt. Never schedule a task from it. */
export function rateLimitRetryAt(headers: Headers, redactor: SecretRedactor): string | null {
  const advice = retryAdvice(headers, redactor);
  const now = Date.now();
  const retry = advice["retry-after"];
  const ms = advice["retry-after-ms"];
  let next = ms ? now + Math.ceil(Number(ms)) : -Infinity;
  // Respect both hints if the provider sends them together.
  if (retry && /^\d+$/.test(retry)) next = Math.max(next, now + Number(retry) * 1_000);
  else if (retry) {
    const date = new Date(retry);
    if (date.toUTCString() === retry) next = Math.max(next, date.getTime());
  }
  return next >= now ? new Date(next).toISOString() : null;
}

/**
 * Redacts what an upstream error relays: it may echo the request, including the real key this server added and the key
 * or per-task token the client presented. Both by value, every per-task token by its shape, and the generic secret shapes.
 */
export function upstreamErrorRedactor(apiKey: string, presented: string | undefined): SecretRedactor {
  const shared = composeRedactors(createTaskRedactor({ secrets: [apiKey, presented] }), createProxyTaskTokenRedactor());
  // The shared value redactor skips values shorter than its minimum length; a gateway key can be that short, and a client
  // holding only a per-task token must never read it back. So both are also replaced exactly, whatever their length.
  // Each also trimmed (fetch trims a header value before it rejects one, e.g. a key stored with an inner newline, and its
  // error message then carries that value) and in its encodeURIComponent form (an upstream may echo it inside a URL).
  const exact = [apiKey, presented].filter((value): value is string => Boolean(value))
    .flatMap((value) => [value, value.trim(), encodeURIComponent(value)].filter((form) => form.length > 0))
    .filter((form, index, forms) => forms.indexOf(form) === index)
    .sort((left, right) => right.length - left.length);
  const redact = (text: string) => exact.reduce((result, value) => result.split(value).join("[REDACTED]"), shared.redact(text));
  return { ...shared, redact, redactUnknown: (value) => typeof value === "string" ? redact(value) : shared.redactUnknown(value), active: true };
}
