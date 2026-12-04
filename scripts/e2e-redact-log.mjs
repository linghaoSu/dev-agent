#!/usr/bin/env node
// Redacts secrets from an e2e server log before it reaches the job log or a
// job artifact (scripts/e2e-collect-server-logs.sh). The server's own logger
// does not redact: credential redaction in apps/server only covers task
// output, not the process's stdout. Two passes:
//   1. the literal values of the CI variables the e2e stack is started with
//      (tokens, webhook secret, operator token, database password);
//   2. token shapes and `key: value` / URL-credential forms, for anything the
//      stack derived or received at runtime.
// Over-redaction is acceptable here; a leaked token is not.
//
//   node scripts/e2e-redact-log.mjs < raw.log > redacted.log

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const SECRET_ENV_NAMES = [
  "GITLAB_FE_PR_TOKEN",
  "E2E_DRIVER_TOKEN",
  "E2E_GUEST_TOKEN",
  "OPERATOR_AUTH_TOKEN_E2E",
  "GITLAB_WEBHOOK_SECRET_E2E",
  "POSTGRES_PASSWORD_E2E",
  "DEPLOY_PASSWORD",
  "REGISTRY_PASSWORD",
];

const MASK = "[REDACTED]";

const PATTERNS = [
  // GitLab tokens (personal/project/group access, OAuth, CI job, runner, ...).
  [/\bgl[a-z]{2,6}-[A-Za-z0-9_-]{10,}/g, MASK],
  // JWTs and similar base64url blobs.
  [/\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)*/g, MASK],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, MASK],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK],
  // user:password@ in URLs (postgresql://, https://oauth2:token@...).
  [/(\/\/[^\s/:@]+:)[^\s/@]+@/g, `$1${MASK}@`],
  // Header / key-value forms: PRIVATE-TOKEN: x, Authorization: Bearer x,
  // "password":"x", token=x, X-Gitlab-Token: x, api_key=x ...
  [
    /((?:private[-_]?token|x-gitlab-token|authorization|password|passwd|secret|access[-_]?token|refresh[-_]?token|api[-_]?key|token)["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token)\s+)?[^\s"',;&}]+/gi,
    `$1${MASK}`,
  ],
];

export function redactLog(text, env = process.env) {
  let result = text;
  const literals = SECRET_ENV_NAMES
    .map((name) => env[name])
    .filter((value) => typeof value === "string" && value.length >= 6)
    // Longest first, so a secret that prefixes another leaves no tail behind.
    .sort((a, b) => b.length - a.length);
  for (const literal of literals) {
    result = result.split(literal).join(MASK);
  }
  for (const [pattern, replacement] of PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const chunks = [];
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => {
    process.stdout.write(redactLog(Buffer.concat(chunks).toString("utf8")));
  });
}
