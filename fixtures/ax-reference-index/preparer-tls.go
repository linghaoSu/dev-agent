package combinedvolumes

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/agent-substrate/substrate/internal/e2e"
	"github.com/agent-substrate/substrate/internal/resources"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
)

func allowReferencePreparerRouter(ctx context.Context, t *testing.T, clients *e2e.Clients, namespace, workerPool string) {
	t.Helper()
	// The WorkerPool policy admits only the default router. Permit the
	// dedicated router on this fixture's worker TLS port independently.
	protocol := corev1.ProtocolTCP
	port := intstr.FromInt(443)
	_, err := clients.K8s.NetworkingV1().NetworkPolicies(namespace).Create(ctx, &networkingv1.NetworkPolicy{
		ObjectMeta: metav1.ObjectMeta{Name: "reference-preparer-router"},
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{MatchLabels: map[string]string{"ate.dev/worker-pool": workerPool}},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress},
			Ingress: []networkingv1.NetworkPolicyIngressRule{{
				From: []networkingv1.NetworkPolicyPeer{{
					NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": "ate-system"}},
					PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"app": "reference-preparer-router"}},
				}},
				Ports: []networkingv1.NetworkPolicyPort{{Protocol: &protocol, Port: &port}},
			}},
		},
	}, metav1.CreateOptions{})
	if err != nil {
		t.Fatal("install fixture-only preparer ingress policy:", err)
	}
}

func runReferenceGuestPreparation(ctx context.Context, t *testing.T, ref resources.ActorRef) {
	t.Helper()
	tunnel := authenticatedPreparerTunnel(ctx, t, ref)
	defer tunnel.Close()
	ready := &http.Request{Method: http.MethodGet, URL: &url.URL{Path: "/readyz"}, Host: ref.Name,
		Header: http.Header{"Ate-Target-Actor": {ref.String()}}}
	if err := ready.Write(tunnel); err != nil {
		t.Fatal("write preparer readiness request:", err)
	}
	response, err := http.ReadResponse(bufio.NewReader(tunnel), ready)
	if err != nil {
		t.Fatal("read preparer readiness response:", err)
	}
	if response.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(response.Body, 256))
		response.Body.Close()
		t.Fatalf("authenticated preparer readiness returned %s: %s", response.Status, body)
	}
	response.Body.Close()
	tunnel.Close()
	t.Log("preparer Guest readiness verified through the authenticated route")
	root := os.Getenv("GITHUB_WORKSPACE")
	if root == "" {
		t.Fatal("fixture requires the GitHub Actions checkout")
	}
	command := exec.CommandContext(ctx, "pnpm", "exec", "tsx", "fixtures/ax-reference-index/preparer-guest.mts",
		ref.Atespace, ref.Name, "prepared by a separate container")
	command.Dir = root
	output, err := command.CombinedOutput()
	t.Logf("%s", output)
	if err != nil || !strings.Contains(string(output), "real AX preparer Guest seeded the reference over the authenticated tunnel") {
		t.Fatalf("reference preparation did not produce a Guest result: %v", err)
	}
	t.Log("trusted fixture reached the distinct preparer route")
}

func authenticatedPreparerTunnel(ctx context.Context, t *testing.T, ref resources.ActorRef) net.Conn {
	t.Helper()
	directory := os.Getenv("AX_PREPARER_TLS_DIR")
	address := os.Getenv("AX_PREPARER_TLS_ADDRESS")
	ca, err := os.ReadFile(filepath.Join(directory, "ca.pem"))
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		t.Fatal("fixture ingress CA is invalid")
	}
	connect := func(name string) (net.Conn, error) {
		config := &tls.Config{RootCAs: roots, ServerName: "reference-preparer.example.invalid", MinVersion: tls.VersionTLS12}
		if name != "accepted" {
			// Require the peer's authentication alert during the handshake. With
			// TLS 1.3, the port-forward can close after our first write and hide it.
			config.MaxVersion = tls.VersionTLS12
		}
		if name != "" {
			certificate, err := tls.LoadX509KeyPair(filepath.Join(directory, name+".pem"), filepath.Join(directory, name+".key"))
			if err != nil {
				t.Fatal(err)
			}
			config.Certificates = []tls.Certificate{certificate}
		}
		attempt, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		conn, err := (&tls.Dialer{Config: config}).DialContext(attempt, "tcp", address)
		if err != nil {
			return nil, err
		}
		connectOK := false
		defer func() {
			if !connectOK {
				conn.Close()
			}
		}()
		if err := conn.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
			return nil, err
		}
		destination := net.JoinHostPort(ref.Name, "18081")
		request := &http.Request{Method: http.MethodConnect, URL: &url.URL{Host: destination}, Host: destination,
			Header: http.Header{"Ate-Target-Actor": {ref.String()}}}
		if err := request.Write(conn); err != nil {
			return nil, err
		}
		reader := bufio.NewReader(conn)
		response, err := http.ReadResponse(reader, request)
		if err != nil {
			return nil, err
		}
		if response.StatusCode != http.StatusOK {
			response.Body.Close()
			return nil, fmt.Errorf("fixture CONNECT returned %s", response.Status)
		}
		connectOK = true
		return &preparerReadConn{Conn: conn, reader: reader}, nil
	}
	for _, name := range []string{"", "wrong"} {
		conn, err := connect(name)
		if conn != nil {
			conn.Close()
		}
		if err == nil || !strings.Contains(err.Error(), "remote error: tls:") {
			t.Fatalf("expected remote TLS rejection for fixture client %q, got %v", name, err)
		}
	}
	conn, err := connect("accepted")
	if err != nil {
		t.Fatal("accepted fixture identity could not open preparation tunnel:", err)
	}
	t.Log("preparer ingress proved allowed identity and rejected missing or wrong identity")
	return conn
}

type preparerReadConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *preparerReadConn) Read(p []byte) (int, error) { return c.reader.Read(p) }
