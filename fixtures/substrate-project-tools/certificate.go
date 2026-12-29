// Built inside the pinned upstream module, using its own E2E identity signer.
// Only the throwaway Kind cluster trusts this fixture service account.
package main

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
	"time"

	"go.ate.dev/substrate/internal/ateclient"
	"go.ate.dev/substrate/internal/podidentity"
	"k8s.io/client-go/kubernetes"
)

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	temp := os.Getenv("RUNNER_TEMP")
	cluster := os.Getenv("KUBECTL_CONTEXT")
	kubeconfig := os.Getenv("KUBECONFIG")
	if os.Getenv("GITHUB_ACTIONS") != "true" || cluster != "kind-substrate-project-tools" ||
		temp == "" || kubeconfig != filepath.Join(temp, "project-tools.kubeconfig") {
		panic("this fixture requires the disposable project tools cluster")
	}
	config, err := ateclient.LoadKubeConfig(kubeconfig, cluster)
	must(err)
	client, err := kubernetes.NewForConfig(config)
	must(err)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	cert, err := podidentity.RequestCertificate(ctx, client, "project-tools", "ate-project-tools", "tool-runner", 2*time.Minute)
	must(err)
	var chain []byte
	for _, raw := range cert.Certificate {
		chain = append(chain, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: raw})...)
	}
	private, err := x509.MarshalPKCS8PrivateKey(cert.PrivateKey)
	must(err)
	dir := filepath.Join(temp, "tool-identity")
	must(os.WriteFile(filepath.Join(dir, "client.pem"), chain, 0600))
	must(os.WriteFile(filepath.Join(dir, "client.key"), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: private}), 0600))
}
