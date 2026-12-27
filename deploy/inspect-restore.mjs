// Run with the verified Server image as a library. No app entry point, database or queue.
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { groupPathsOf } from "./src/credential-resolver.ts";
import { isPinnedSubstrateReview, savedRunnerRoute } from "./src/runner-route.ts";
import { nativeApprovalBinding } from "./src/runtime/substrate/approved-implementation.ts";
import { readPublishedSubstrateApprovedMr } from "./src/runtime/substrate/approved-mr-publication.ts";

const [projectId, projectPath, iid, source, target, archiveDigest] = process.argv.slice(1);
const sha = /^[0-9a-f]{40}$/;
const positive = value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
if (!positive(projectId) || !positive(iid) || !projectPath || source === target) throw new Error("Invalid scope");

// Only operator-supplied refs in the read-only bare snapshot. Never use a path or URL from a row.
function git(...args) {
  return execFileSync("git", ["-c", "safe.directory=/mirror", "-c", "protocol.allow=never", "--git-dir=/mirror", ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15000,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}
if (git("rev-parse", "--is-bare-repository") !== "true") throw new Error("Expected bare snapshot");
function branchHead(branch) {
  const ref = `refs/heads/${branch}`;
  git("check-ref-format", ref);
  try {
    const head = git("show-ref", "--hash", "--verify", "--", ref);
    if (sha.test(head) && git("cat-file", "-t", head) === "commit") return head;
  } catch { /* A missing ref or object is inconclusive. */ }
  return null;
}
const mirrorHead = branchHead(source);
const targetHead = branchHead(target);

// Read only ordinary pg_dump COPY records. Never evaluate SQL, psql commands, schema or functions.
const escapes = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\" };
function decode(raw) {
  return raw === "\\N" ? null : raw?.replace(/\\([bfnrtv\\])/g, (_, key) => escapes[key]);
}
const tasks = [];
const plans = [];
const planSources = new Map();
const groups = groupPathsOf(projectPath);
const bindings = new Map();
let bindingScopeKnown = false;
let copy;
const tables = new Set();
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!copy) {
    const header = /^COPY public\."(Task|MergeRequestPlanArtifact|CredentialBinding)" \(([^)]+)\) FROM stdin;$/.exec(line);
    if (!header) continue;
    const [, table, columns] = header;
    if (tables.has(table)) throw new Error("Duplicate table");
    tables.add(table);
    copy = { table, columns: columns.replaceAll('"', "").split(", ") };
    if (table === "CredentialBinding") {
      bindingScopeKnown = copy.columns.includes("targetKind") && copy.columns.includes("targetRef");
    }
    continue;
  }
  if (line === "\\.") { copy = undefined; continue; }
  const values = line.split("\t");
  if (values.length !== copy.columns.length) throw new Error("Incomplete COPY row");
  const field = key => decode(values[copy.columns.indexOf(key)]);
  if (copy.table === "CredentialBinding") {
    // Count candidate scopes only. Do not reconstruct a credential, its identity or active authorization.
    const scope = field("targetKind"), ref = field("targetRef");
    if (!bindingScopeKnown || !((scope === "project" && ref === projectId) ||
        (scope === "group" && groups.includes(ref)) || (scope === "system" && ref === null))) continue;
    const agent = field("runnerAgent");
    const runner = ["codex", "claude", "opencode"].includes(agent) ? agent : "other_or_unspecified";
    const key = scope + "/" + runner;
    const summary = bindings.get(key) ?? { scope, runner, count: 0 };
    summary.count++;
    bindings.set(key, summary);
    continue;
  }
  if (field("projectId") !== projectId || field("mergeRequestIid") !== iid) continue;
  const task = copy.table === "Task";
  if (task && field("projectPath") !== projectPath) continue;
  if (task && field("trigger") !== "MR_FIX_PLAN_APPROVED_IMPLEMENTATION") {
    if (["MR_FIX_PLAN", "MR_FIX_PLAN_REVISED"].includes(field("trigger")) && field("status") === "COMPLETED" &&
        field("sourceBranch") === source && field("targetBranch") === target) {
      planSources.set(field("id"), { headSha: field("headSha"), generation: Number(field("generation")) });
    }
    continue;
  }
  const row = {
    id: field("id"), headSha: field("headSha"), generation: Number(field("generation")),
    sourceBranch: field("sourceBranch"), targetBranch: field("targetBranch"),
    approvalActor: JSON.parse(field("approvalActorJson") ?? "null"),
  };
  if (task) {
    // Prisma stores createdAt in a UTC timestamp without a timezone.
    const created = field("createdAt");
    const stamp = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?$/.test(created)
      ? Date.parse(created.replace(" ", "T") + "Z") : NaN;
    tasks.push({ ...row, createdAt: Number.isFinite(stamp) ? new Date(stamp).toISOString() : null,
      trigger: field("trigger"), payload: JSON.parse(field("payloadJson") ?? "null"),
      runnerExecution: JSON.parse(field("runnerExecutionJson") ?? "null"),
      sourceProjectId: field("sourceProjectId"), sourceProjectPath: field("sourceProjectPath"),
      mergeRequest: { sourceBranch: row.sourceBranch, targetBranch: row.targetBranch } });
  } else if (field("approvalStatus") !== "SUPERSEDED") {
    plans.push({ ...row, taskId: field("taskId"), approvalStatus: field("approvalStatus"), approvedAt: field("approvedAt"),
      approvalNoteId: field("approvalNoteId"), planHash: field("planHash"), implementationTaskId: field("implementationTaskId") });
  }
}
if (copy || !tables.has("Task")) throw new Error("Unsupported or incomplete dump");

function inspect(task) {
  const taskId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(task.id) ? task.id : null;
  const native = isPinnedSubstrateReview(task);
  const recordedRoute = native ? "substrate" : savedRunnerRoute(task) ?? "unknown";
  const entry = { taskId, createdAt: task.createdAt, recordedRoute };
  const review = reason => ({ ...entry, status: "manual_review", reason });
  if (!mirrorHead || !targetHead) return review("snapshot_incomplete");
  if (!taskId || !positive(task.generation) || !sha.test(task.headSha) ||
      task.sourceBranch !== source || task.targetBranch !== target ||
      !((task.sourceProjectId === null && task.sourceProjectPath === null) ||
        (task.sourceProjectId === projectId && task.sourceProjectPath === projectPath))) return review("scope_mismatch");

  let pin;
  try { pin = nativeApprovalBinding(task); } catch { return review("approval_missing"); }
  // An ambiguous active approval is never evidence of which task published the change.
  const active = plans.filter(plan => plan.headSha === task.headSha && plan.generation === task.generation);
  const [plan] = active;
  if (active.length !== 1 || plan.approvalStatus !== "APPROVED" || !plan.approvedAt ||
      task.payload.approvedPlan.headSha !== task.headSha || task.payload.approvedPlan.generation !== task.generation ||
      plan.sourceBranch !== source || plan.targetBranch !== target || plan.implementationTaskId !== task.id ||
      plan.id !== pin.artifactId || !/^[a-f0-9]{64}$/.test(plan.planHash) || plan.planHash !== pin.planHash ||
      plan.approvalActor?.gitlabUserId !== pin.approverUserId || plan.approvalNoteId !== pin.approvalNoteId) {
    return review("approval_unverified");
  }

  // Like retryPublishedPreview, accept only a marker for this task. Ordinary Docker tasks
  // need not have a saved route. Never infer an execution backend from an absent route.
  const marker = task.payload.fixPreviewRetry ?? task.payload.fixPreview;
  const published = native ? readPublishedSubstrateApprovedMr(task)?.headSha
    : savedRunnerRoute(task) !== "ax" && !task.payload.substrateApprovedMrPublication && marker?.taskId === task.id
      ? marker.sha : undefined;
  if (typeof published !== "string" || !sha.test(published)) return review("receipt_missing");
  if (mirrorHead !== published || mirrorHead === task.headSha) return review("head_mismatch");
  try {
    git("merge-base", "--is-ancestor", task.headSha, mirrorHead);
    if (native && git("rev-parse", "--verify", `${mirrorHead}^{tree}`) !== task.payload.substrateApprovedMrPublication.candidateTree) {
      return review("tree_mismatch");
    }
  } catch { return review("ancestry_unverified"); }
  return { ...entry, status: "history_matches", evidence: native ? "substrateApprovedMrPublication"
    : task.payload.fixPreviewRetry ? "fixPreviewRetry" : "fixPreview",
    approvedHead: task.headSha, planHash: plan.planHash };
}

// Retention can remove an implementation while its original plan remains. A comment is a
// pointer for the operator, never a substitute for that missing task or its publication receipt.
function missingTask() {
  const review = { status: "manual_review", reason: "task_missing" };
  const [plan] = plans;
  const origin = planSources.get(plan?.taskId);
  if (plans.length === 1 && origin && plan.approvalStatus === "APPROVED" && plan.approvedAt &&
      plan.sourceBranch === source && plan.targetBranch === target && positive(plan.approvalNoteId) &&
      plan.headSha === origin.headSha && plan.generation === origin.generation) {
    review.approvalNoteId = plan.approvalNoteId;
  }
  return review;
}

tasks.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
const results = tasks.length ? tasks.map(inspect) : [missingTask()];
console.log(JSON.stringify({
  archiveDigest, scope: "approved_mr_implementations", restoreExecuted: false,
  projectId: Number(projectId), mergeRequestIid: Number(iid), mirrorHead, results,
  bindingCandidates: bindingScopeKnown && (tasks.length || planSources.size) ? [...bindings.values()] : null,
  currentAuthorization: "verify_project_access", replay: false,
}));
