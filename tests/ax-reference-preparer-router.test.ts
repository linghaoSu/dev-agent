import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("renders a separate CONNECT service and permits it to reach only the selected worker pool", () => {
  const temporary = mkdtempSync(join(tmpdir(), "reference-router-"));
  try {
    const file = join(temporary, "router.json");
    writeFileSync(file, JSON.stringify({
      kind: "Deployment", metadata: { name: "atenet-router", namespace: "ate-system" },
      spec: { template: { spec: {
        serviceAccountName: "atenet-router",
        volumes: [{ name: "servicedns" }, { name: "podidentity" }],
        containers: [
          { name: "atenet-router", args: ["router", "--port-https=8443", "--port-connect-tls=8444"] },
          { name: "envoy", volumeMounts: [{ name: "servicedns" }, { name: "podidentity" }] },
        ],
      } } },
    }));
    const image = `ghcr.io/example/atenet@sha256:${"a".repeat(64)}`;
    const render = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
      "scripts/ax-reference-preparer-router.mjs", "--base", file, "--image", image,
      "--tls-secret", "reference-tls", "--client-uri", "spiffe://example.org/dev-agent", "--worker-namespace", "validation",
      "--worker-pool", "reference-workers", ...args,
    ], { encoding: "utf8" }));
    const { items: [deployment, service, policy] } = render();
    const labels = { app: "reference-preparer-router" };
    expect(deployment.spec.selector.matchLabels).toEqual(labels);
    expect(deployment.spec.template.spec).toMatchObject({
      serviceAccountName: "atenet-router",
      volumes: [{ name: "podidentity" }, { name: "reference-ingress-tls", secret: { secretName: "reference-tls" } }],
      containers: [{ image, args: ["router", "--port-https=0", "--port-connect-tls=8444",
        "--envoy-cert-path=/run/reference-ingress/serving.pem", "--ingress-client-ca-file=/run/reference-ingress/ca.pem",
        "--ingress-client-uri-san=spiffe://example.org/dev-agent"] }, { name: "envoy" }],
    });
    expect(service.spec).toEqual({
      type: "ClusterIP", selector: labels, ports: [{ name: "connect-tls", port: 8444, targetPort: 8444 }],
    });
    expect(policy.metadata.namespace).toBe("validation");
    expect(policy.spec).toEqual({
      podSelector: { matchLabels: { "ate.dev/worker-pool": "reference-workers" } },
      policyTypes: ["Ingress"],
      ingress: [{
        from: [{
          namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "ate-system" } },
          podSelector: { matchLabels: labels },
        }],
        ports: [{ protocol: "TCP", port: 443 }],
      }],
    });
    const { items: [sourcePolicy, outsideDeployment, outsideService, workerPolicy] } = render("--client-address", "192.0.2.42");
    expect(sourcePolicy.metadata.name).toBe("reference-preparer-router-clients");
    expect(outsideDeployment.spec.template.spec.containers[0].args).toEqual([
      ...deployment.spec.template.spec.containers[0].args, "--ingress-client-source=192.0.2.42",
    ]);
    expect(workerPolicy).toEqual(policy);
    expect(outsideService.spec).toEqual({ ...service.spec, type: "NodePort", externalTrafficPolicy: "Local" });
    expect(sourcePolicy.metadata.namespace).toBe("ate-system");
    expect(sourcePolicy.spec).toEqual({
      podSelector: { matchLabels: labels }, policyTypes: ["Ingress"],
      ingress: [{ from: [{ ipBlock: { cidr: "192.0.2.42/32" } }], ports: [{ protocol: "TCP", port: 8444 }] }],
    });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
