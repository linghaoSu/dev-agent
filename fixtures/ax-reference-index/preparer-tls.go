package combinedvolumes

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/agent-substrate/substrate/internal/resources"
)

// The existing fixture sends its synthetic preparation request on the returned tunnel.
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
