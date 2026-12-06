import { createHash } from "node:crypto";
import { parseArgs } from "node:util";

const REFERENCE = "/mnt/ate-reference";
const WORKSPACE = "/workspace/.ci-agent-runtime";
const GUEST = "/usr/local/bin/ax-task-runner";

function guestContainer(atespace, image, name, port, mounts) {
  const task = { apiVersion: "ax.io/v1alpha1", kind: "Task", metadata: { atespace, name }, spec: { debug: true } };
  return {
    name, image, command: [GUEST], args: ["--port", String(port)],
    env: [{ name: "AX_TASK_YAML", value: JSON.stringify(task) }],
    readyz: { httpGet: { path: "/readyz", port } },
    volumeMounts: mounts,
  };
}

function renderTemplate({ atespace, image, "snapshot-root": snapshotRoot, "worker-label": workerLabel }) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(atespace ?? "")) {
    throw new Error("--atespace must be a DNS label");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(image ?? "")) {
    throw new Error("--image must identify the AX Runner by digest");
  }
  if (!/^(?:s3|gs):\/\/[a-z0-9][a-z0-9.-]+(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*\/?$/.test(snapshotRoot ?? "")) {
    throw new Error("--snapshot-root must be an S3 or GCS bucket and optional prefix");
  }
  const selector = /^([A-Za-z0-9][A-Za-z0-9_.\/-]*)=([A-Za-z0-9][A-Za-z0-9_.-]*)$/.exec(workerLabel ?? "");
  if (!selector) throw new Error("--worker-label must identify the intended worker pool as key=value");

  const spec = {
    workerSelector: { matchLabels: { [selector[1]]: selector[2] } },
    containers: [
      guestContainer(atespace, image, "preparer", 18081, [
        { name: "reference", mountPath: REFERENCE },
        { name: "preparer-state", mountPath: WORKSPACE },
      ]),
      guestContainer(atespace, image, "reader", 80, [
        { name: "reference", mountPath: REFERENCE, readOnly: true },
        { name: "output", mountPath: WORKSPACE },
      ]),
    ],
    volumes: ["reference", "preparer-state", "output"].map(name => ({ name, durableDir: {} })),
    sandboxConfig: { sandboxClass: "SANDBOX_CLASS_GVISOR", configName: "gvisor-default" },
    snapshotsConfig: {
      storageLocation: `${snapshotRoot.replace(/\/$/, "")}/dev-agent-project-reference/`,
      onPause: "SNAPSHOT_CONTENT_SCOPE_DATA",
      onCommit: "SNAPSHOT_CONTENT_SCOPE_DATA",
      onResume: { fromData: "RESUME_SOURCE_COLD_BOOT" },
    },
  };
  const identity = createHash("sha256").update(JSON.stringify({ atespace, ...spec })).digest("hex").slice(0, 40);
  return { metadata: { atespace, name: `project-ref-v1-${identity}` }, ...spec };
}

try {
  const { values } = parseArgs({ options: {
    atespace: { type: "string" }, image: { type: "string" }, "snapshot-root": { type: "string" }, "worker-label": { type: "string" },
  } });
  process.stdout.write(`${JSON.stringify(renderTemplate(values), null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
