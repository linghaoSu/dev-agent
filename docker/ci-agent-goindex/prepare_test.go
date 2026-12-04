package main

import (
	"errors"
	"testing"
	"time"
)

// What demo/sample-router's prepare reported on the test host: one huge module zip cut short by goproxy.cn.
const argoEOF = `go: github.com/argoproj/argo-cd/v3@v3.4.10: read "https://proxy.golang.org/github.com/argoproj/argo-cd/v3/@v/v3.4.10.zip": unexpected EOF`

func TestIsTransientDownload(t *testing.T) {
	cases := map[string]bool{
		argoEOF: true,
		`go: github.com/a/b@v1.0.0: Get "https://proxy.golang.org/github.com/a/b/@v/v1.0.0.zip": read tcp 10.0.0.2:5000->1.2.3.4:443: read: connection reset by peer`: true,
		`go: github.com/a/b@v1.0.0: reading https://proxy.golang.org/github.com/a/b/@v/v1.0.0.info: 502 Bad Gateway`:                                                  true,
		`go: github.com/a/b@v1.0.0: Get "https://proxy.golang.org/...": net/http: TLS handshake timeout`:                                                              true,
		`go: github.com/a/b@v1.0.0: reading https://proxy.golang.org/github.com/a/b/@v/v1.0.0.info: 404 Not Found`:                                                    false,
		`verifying github.com/a/b@v1.0.0: checksum mismatch`:                                                                                                    false,
		// One module transient, another gone for good: a retry fails again.
		argoEOF + "\ngo: github.com/a/b@v1.0.0: reading https://proxy.golang.org/github.com/a/b/@v/v1.0.0.mod: 410 Gone": false,
		`go: errors parsing go.mod: unknown directive: foo`:                                                        false,
	}
	for output, want := range cases {
		if got := isTransientDownload(output); got != want {
			t.Errorf("isTransientDownload(%q) = %v, want %v", output, got, want)
		}
	}
}

func TestRetryTransient(t *testing.T) {
	fail := errors.New("exit status 1")
	backoff := []time.Duration{time.Second, 2 * time.Second}

	t.Run("a transient failure is retried until it succeeds", func(t *testing.T) {
		var waits []time.Duration
		calls := 0
		out, err := retryTransient(func() (string, error) {
			calls++
			if calls < 3 {
				return argoEOF, fail
			}
			return "", nil
		}, backoff, func(d time.Duration) { waits = append(waits, d) })
		if err != nil || out != "" || calls != 3 || len(waits) != 2 || waits[0] != time.Second || waits[1] != 2*time.Second {
			t.Fatalf("out=%q err=%v calls=%d waits=%v", out, err, calls, waits)
		}
	})

	t.Run("a bounded number of attempts, then the last failure", func(t *testing.T) {
		calls := 0
		out, err := retryTransient(func() (string, error) { calls++; return argoEOF, fail }, backoff, func(time.Duration) {})
		if err == nil || out != argoEOF || calls != 3 {
			t.Fatalf("out=%q err=%v calls=%d", out, err, calls)
		}
	})

	t.Run("a permanent failure is not retried", func(t *testing.T) {
		calls := 0
		_, err := retryTransient(func() (string, error) {
			calls++
			return "go: x@v1: reading https://p/x/@v/v1.info: 404 Not Found", fail
		}, backoff, func(time.Duration) {
			t.Fatal("slept")
		})
		if err == nil || calls != 1 {
			t.Fatalf("err=%v calls=%d", err, calls)
		}
	})

	t.Run("success is not retried", func(t *testing.T) {
		calls := 0
		if _, err := retryTransient(func() (string, error) { calls++; return "", nil }, backoff, func(time.Duration) { t.Fatal("slept") }); err != nil || calls != 1 {
			t.Fatalf("err=%v calls=%d", err, calls)
		}
	})
}
