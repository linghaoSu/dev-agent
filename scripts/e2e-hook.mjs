#!/usr/bin/env node
// Manage the GitLab webhook on the e2e sandbox project (issue #65).
//
// Usage:
//   node scripts/e2e-hook.mjs ensure
//   node scripts/e2e-hook.mjs remove
//   node scripts/e2e-hook.mjs events [--iid N] [--kind K] [--since ISO] [--pages N]
//
// Required env:
//   GITLAB_URL              e.g. https://gitlab.com
//   E2E_DRIVER_TOKEN        non-bot personal access token, Maintainer+ on the project
//   E2E_GITLAB_PROJECT_ID   e.g. 1002
//   E2E_WEBHOOK_URL         e.g. http://127.0.0.1:18787/gitlab/webhook
//   GITLAB_WEBHOOK_SECRET   webhook secret token (only needed for `ensure`)
//   E2E_HOOK_ID             hook id for `events` when .e2e/hook.json is absent
//                           (it is written on the deploy host, not the runner)
//
// State: writes/reads .e2e/hook.json (relative to the repo root, i.e. CWD)
// containing { "id": <hookId>, "url": "...", "projectId": "..." } so `remove`
// only ever deletes the hook this tool created (never a hook created by
// someone else).

import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";

const MANIFEST_DIR = ".e2e";
const MANIFEST_PATH = path.join(MANIFEST_DIR, "hook.json");

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function apiBase() {
  const gitlabUrl = requireEnv("GITLAB_URL").replace(/\/+$/, "");
  return `${gitlabUrl}/api/v4`;
}

async function gitlabFetch(method, apiPath, token, body) {
  const url = `${apiBase()}${apiPath}`;
  const res = await fetch(url, {
    method,
    headers: {
      "PRIVATE-TOKEN": token,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    throw new Error(`GitLab API ${method} ${apiPath} failed: ${res.status} ${res.statusText} ${text}`);
  }
  return json;
}

async function readManifest() {
  try {
    const raw = await readFile(MANIFEST_PATH, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function writeManifest(data) {
  await mkdir(MANIFEST_DIR, { recursive: true });
  await writeFile(MANIFEST_PATH, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

async function ensureHook() {
  const token = requireEnv("E2E_DRIVER_TOKEN");
  const projectId = requireEnv("E2E_GITLAB_PROJECT_ID");
  const webhookUrl = requireEnv("E2E_WEBHOOK_URL");
  const webhookSecret = requireEnv("GITLAB_WEBHOOK_SECRET");

  const hooks = (await gitlabFetch("GET", `/projects/${projectId}/hooks`, token)) ?? [];
  const existing = Array.isArray(hooks) ? hooks.find((h) => h.url === webhookUrl) : undefined;

  const desiredConfig = {
    url: webhookUrl,
    token: webhookSecret,
    merge_requests_events: true,
    issues_events: true,
    note_events: true,
    pipeline_events: true,
    push_events: false,
  };

  let hook;
  if (existing) {
    hook = await gitlabFetch("PUT", `/projects/${projectId}/hooks/${existing.id}`, token, desiredConfig);
    console.log(`Updated existing hook id=${hook.id} url=${webhookUrl}`);
  } else {
    hook = await gitlabFetch("POST", `/projects/${projectId}/hooks`, token, desiredConfig);
    console.log(`Created hook id=${hook.id} url=${webhookUrl}`);
  }

  await writeManifest({ id: hook.id, url: webhookUrl, projectId: String(projectId) });
  console.log(`Manifest written to ${MANIFEST_PATH}`);
}

async function removeHook() {
  const manifest = await readManifest();
  if (!manifest || !manifest.id) {
    console.log("No managed hook manifest found; nothing to remove.");
    return;
  }
  const token = requireEnv("E2E_DRIVER_TOKEN");
  const projectId = manifest.projectId || requireEnv("E2E_GITLAB_PROJECT_ID");

  try {
    await gitlabFetch("DELETE", `/projects/${projectId}/hooks/${manifest.id}`, token);
    console.log(`Removed hook id=${manifest.id} from project ${projectId}`);
  } catch (err) {
    // If it's already gone (e.g. 404), don't fail the teardown.
    if (String(err.message).includes(" 404 ")) {
      console.log(`Hook id=${manifest.id} already absent; ignoring.`);
    } else {
      throw err;
    }
  }

  await rm(MANIFEST_PATH, { force: true });
}

// Print recent webhook deliveries, redacted, newest first.
//
// Answers one question: "which delivery advanced updated_at past closedAt and
// reopened the lifecycle?" Only `merge_request` deliveries can do that --
// lifecycleEventTime reaches reserveMergeRequestReviewTask from exactly one
// call site (queueAssignedMergeRequestReview in
// apps/server/src/http/merge-request-review.ts), so note and
// pipeline deliveries carry a post-close updated_at without being able to
// reopen anything. A bare {"status":"ignored"} (no `reason`) is likewise proof
// the delivery never reached the reserve: every return after it carries a
// `reason`, so such a delivery fell through app.ts:547/823 instead.
//
// GitLab pins per_page=20 but paginates deeply (~2 days of history), so this is
// a pull-on-demand query, not a capture step -- nothing races a ring buffer.
// One scenario is ~20-30 of its own deliveries inside a window carrying 50-90
// project-wide, so page 1 alone is under one scenario: --pages is what matters.
//
// Redaction is structural: request_headers/response_headers are never read (the
// webhook secret lives there), and only scalars are projected -- no title,
// description, note body, commit message, diff, project or repository object.
function mergeRequestIidOf(data) {
  // object_attributes.iid is the MR iid only for merge_request deliveries; for
  // pipeline it is the *pipeline* iid (adjacent integer range -- it collides),
  // and for note it is absent. Both carry the MR under `merge_request`.
  if (data.object_kind === "merge_request") {
    return data.object_attributes?.iid;
  }
  return data.merge_request?.iid;
}

function summarizeEvent(event) {
  const data = event.request_data ?? {};
  const attrs = data.object_attributes ?? {};
  const body = typeof event.response_body === "string" ? event.response_body : "";
  const reachedReserve = data.object_kind === "merge_request"
    && attrs.state !== "closed"
    && body !== "" && !/^\{"status":"ignored"\}\s*$/.test(body);
  return {
    deliveredAt: event.created_at,
    trigger: event.trigger,
    objectKind: data.object_kind,
    mergeRequestIid: mergeRequestIidOf(data),
    state: attrs.state,
    action: attrs.action,
    updatedAt: attrs.updated_at,
    headSha: typeof data.object_attributes?.last_commit?.id === "string"
      ? data.object_attributes.last_commit.id.slice(0, 8)
      : undefined,
    // response_status is a string ("200"), not a number.
    responseStatus: event.response_status,
    // Our own server's verdict. Passed through redactPlanArtifactSecret's rule
    // since an echoed error string could carry a `?token=` query param.
    responseBody: body.slice(0, 120).replace(/([?&]token=)[^&\s)"]+/g, "$1[redacted]"),
    // Necessary conditions for reopening, per lifecycleForReservation
    // (store.ts:2648). Still not sufficient: compare updatedAt against the
    // lifecycle's real closedAt yourself.
    couldReopen: reachedReserve || undefined,
  };
}

function parseIntFlag(args, name, fallback) {
  if (!(name in args)) return fallback;
  const value = Number(args[name]);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`--${name} expects a positive number, got: ${String(args[name])}`);
  }
  return value;
}

async function listEvents(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`${argv[i]} expects a value`);
    }
    args[argv[i].slice(2)] = next;
    i += 1;
  }
  const pages = parseIntFlag(args, "pages", 5);
  const iid = parseIntFlag(args, "iid", undefined);
  let since;
  if (args.since !== undefined) {
    since = new Date(args.since).getTime();
    if (!Number.isFinite(since)) {
      throw new Error(`--since expects an ISO timestamp, got: ${args.since}`);
    }
  }

  const token = requireEnv("E2E_DRIVER_TOKEN");
  const manifest = await readManifest();
  const projectId = manifest?.projectId || requireEnv("E2E_GITLAB_PROJECT_ID");
  const hookId = manifest?.id || requireEnv("E2E_HOOK_ID");

  const rows = [];
  for (let page = 1; page <= pages; page += 1) {
    const batch = await gitlabFetch("GET", `/projects/${projectId}/hooks/${hookId}/events?page=${page}`, token);
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const event of batch) {
      if (since !== undefined && new Date(event.created_at).getTime() < since) continue;
      const row = summarizeEvent(event);
      if (iid !== undefined && row.mergeRequestIid !== iid) continue;
      if (args.kind !== undefined && row.objectKind !== args.kind) continue;
      rows.push(row);
    }
  }
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  console.error(`${rows.length} deliveries (scanned up to ${pages} pages of 20)`);
}

async function main() {
  const command = process.argv[2];
  if (command === "ensure") {
    await ensureHook();
  } else if (command === "remove") {
    await removeHook();
  } else if (command === "events") {
    await listEvents(process.argv.slice(3));
  } else {
    console.error("Usage: node scripts/e2e-hook.mjs ensure|remove|events");
    process.exitCode = 1;
    return;
  }
}

main().catch((err) => {
  // Piping to `head` closes stdout early; that is not a diagnostic failure.
  if (err && err.code === "EPIPE") return;
  console.error(err.stack || err.message || err);
  process.exitCode = 1;
});
