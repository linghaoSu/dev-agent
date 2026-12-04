import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const ATESPACE = "dev-agent-cache";
const POOL = "dev-agent-ax-cache";
const WORKER_NAMESPACE = "ate-system";
const POOL_LABEL = "ci-agent.dev/cache-validation-pool";
const WORKER_OPT_IN = "ate.dev/worker-opt-in";
const CACHE_MOUNT = "/workspace/cache";
const RUNNER_IMAGE = /^ghcr\.io\/linghaosu\/dev-agent-ax-runner@sha256:[a-f0-9]{64}$/;
const SNAPSHOT_ROOT = /^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*\/?$/;

function checkRegisteredWorkers(file) {
  if (!file) throw new Error("--workers-json is required; provide the complete ATE ListWorkers JSON or - for stdin");
  let response;
  try {
    response = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8"));
  } catch {
    throw new Error("Unable to read ATE ListWorkers JSON");
  }
  if (!response || !Array.isArray(response.workers) || response.nextPageToken) {
    throw new Error("Expected a complete ATE ListWorkers response");
  }
  const matches = response.workers.filter(worker => worker?.labels?.[POOL_LABEL] === POOL);
  const inValidationPool = worker => worker.workerNamespace === WORKER_NAMESPACE && worker.workerPool === POOL;
  if (matches.some(worker => !inValidationPool(worker))) {
    throw new Error("Cache worker selector also matches a worker outside the validation pool");
  }
  if (!matches.some(worker => worker.sandboxClass === "gvisor" &&
    worker.status?.state === "WORKER_STATE_ACTIVE" && !worker.labels[WORKER_OPT_IN])) {
    throw new Error("No active gVisor worker in ate-system/dev-agent-ax-cache has the required pool label without opt-in");
  }
}

// Produces a protojson ActorTemplate for the operator's native cache drill.
// No workspace bindings or commands belong in its static AX launch config.
function cacheActorTemplate(image, snapshotRoot) {
  if (!RUNNER_IMAGE.test(image ?? "")) {
    throw new Error("--image must identify an approved AX runner by SHA-256 digest");
  }
  if (!SNAPSHOT_ROOT.test(snapshotRoot ?? "")) {
    throw new Error("--snapshot-root must be an S3 bucket and optional prefix");
  }

  const guestTask = {
    apiVersion: "ax.io/v1alpha1",
    kind: "Task",
    metadata: { atespace: ATESPACE, name: "cache-tool" },
    spec: { debug: true },
  };
  const spec = {
    workerSelector: { matchLabels: { [POOL_LABEL]: POOL } },
    containers: [{
      name: "guest",
      image,
      command: ["/usr/local/bin/ax-task-runner"],
      env: [{ name: "AX_TASK_YAML", value: JSON.stringify(guestTask) }],
      readyz: { httpGet: { path: "/readyz", port: 80 } },
      volumeMounts: [{ name: "cache", mountPath: CACHE_MOUNT }],
    }],
    volumes: [{ name: "cache", durableDir: {} }],
    sandboxConfig: { sandboxClass: "SANDBOX_CLASS_GVISOR", configName: "gvisor-default" },
    snapshotsConfig: {
      storageLocation: `${snapshotRoot.replace(/\/$/, "")}/dev-agent-tool-cache/`,
      onPause: "SNAPSHOT_CONTENT_SCOPE_DATA",
      onCommit: "SNAPSHOT_CONTENT_SCOPE_DATA",
      onResume: { fromData: "RESUME_SOURCE_COLD_BOOT" },
    },
  };
  const identity = createHash("sha256").update(JSON.stringify({ atespace: ATESPACE, ...spec })).digest("hex").slice(0, 40);
  return { metadata: { atespace: ATESPACE, name: `tool-cache-v1-${identity}` }, ...spec };
}

try {
  const { values } = parseArgs({
    options: {
      image: { type: "string" },
      "snapshot-root": { type: "string" },
      "workers-json": { type: "string" },
    },
  });
  const template = cacheActorTemplate(values.image, values["snapshot-root"]);
  checkRegisteredWorkers(values["workers-json"]);
  process.stdout.write(`${JSON.stringify(template, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
