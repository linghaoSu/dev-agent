import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { parseArgs } from "node:util";

const name = "reference-preparer-router";
const tlsMount = "/run/reference-ingress";
const connectPort = 8444;

function render({ base, image, "tls-secret": tlsSecret, "client-uri": clientUri, "worker-namespace": workerNamespace,
  "worker-pool": workerPool, "client-address": clientAddress }) {
  if (!base || !/@sha256:[a-f0-9]{64}$/.test(image ?? "") || !/^spiffe:\/\/[^\s]+$/.test(clientUri ?? "")) {
    throw new Error("Provide --base, a digest-pinned --image and the authorized SPIFFE --client-uri");
  }
  for (const [option, value] of [["tls-secret", tlsSecret], ["worker-namespace", workerNamespace], ["worker-pool", workerPool]]) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value ?? "")) {
      throw new Error(`--${option} must be a DNS label`);
    }
  }
  const clientFamily = isIP(clientAddress ?? "");
  if (clientAddress !== undefined && (!clientFamily || clientAddress.includes("%"))) {
    throw new Error("--client-address must be the application's source IPv4 or IPv6 address");
  }
  const deployment = JSON.parse(readFileSync(base, "utf8"));
  const namespace = deployment.metadata?.namespace;
  const spec = deployment.spec;
  const pod = spec?.template;
  const router = pod?.spec?.containers?.find(container => container.name === "atenet-router");
  const envoy = pod?.spec?.containers?.find(container => container.name === "envoy");
  if (deployment.kind !== "Deployment" || !namespace || !router?.args || !envoy?.volumeMounts || !pod.spec.volumes) {
    throw new Error("The base must be the platform's Envoy-based atenet-router Deployment");
  }

  const podLabels = { app: name };
  const replaced = ["--envoy-cert-path=", "--ingress-client-ca-file=", "--ingress-client-uri-san=",
    "--ingress-client-source=", "--port-https=", "--port-connect-tls="];
  router.image = image;
  router.args = [...router.args.filter(arg => !replaced.some(flag => arg.startsWith(flag))),
    "--port-https=0", `--port-connect-tls=${connectPort}`,
    `--envoy-cert-path=${tlsMount}/serving.pem`, `--ingress-client-ca-file=${tlsMount}/ca.pem`,
    `--ingress-client-uri-san=${clientUri}`,
    ...(clientFamily ? [`--ingress-client-source=${clientAddress}`] : [])];
  pod.spec.volumes = [...pod.spec.volumes.filter(volume => volume.name !== "servicedns"),
    { name: "reference-ingress-tls", secret: { secretName: tlsSecret } }];
  envoy.volumeMounts = [...envoy.volumeMounts.filter(mount => mount.name !== "servicedns"),
    { name: "reference-ingress-tls", mountPath: tlsMount, readOnly: true }];
  // Keep the baseline's PodIdentity for the router-to-worker TLS hop.
  pod.metadata = { ...pod.metadata, labels: { ...pod.metadata?.labels, ...podLabels } };
  spec.selector = { matchLabels: podLabels };
  spec.replicas = 1;

  const clientPolicy = clientFamily ? [{
    apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: `${name}-clients`, namespace },
    spec: {
      podSelector: { matchLabels: podLabels }, policyTypes: ["Ingress"],
      ingress: [{
        from: [{ ipBlock: { cidr: `${clientAddress}/${clientFamily === 4 ? 32 : 128}` } }],
        ports: [{ protocol: "TCP", port: connectPort }],
      }],
    },
  }] : [];
  return {
    apiVersion: "v1", kind: "List", items: [
      ...clientPolicy,
      { apiVersion: "apps/v1", kind: "Deployment", metadata: { name, namespace }, spec },
      { apiVersion: "v1", kind: "Service", metadata: { name, namespace }, spec: {
        type: clientFamily ? "NodePort" : "ClusterIP",
        ...(clientFamily ? { externalTrafficPolicy: "Local" } : {}),
        selector: podLabels, ports: [{ name: "connect-tls", port: connectPort, targetPort: connectPort }],
      } },
      { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name, namespace: workerNamespace }, spec: {
        podSelector: { matchLabels: { "ate.dev/worker-pool": workerPool } },
        policyTypes: ["Ingress"],
        ingress: [{
          from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } },
            podSelector: { matchLabels: podLabels } }],
          ports: [{ protocol: "TCP", port: 443 }],
        }],
      } },
    ],
  };
}

try {
  const { values } = parseArgs({ options: {
    base: { type: "string" }, image: { type: "string" }, "tls-secret": { type: "string" },
    "client-uri": { type: "string" }, "worker-namespace": { type: "string" }, "worker-pool": { type: "string" },
    "client-address": { type: "string" },
  } });
  process.stdout.write(`${JSON.stringify(render(values), null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
