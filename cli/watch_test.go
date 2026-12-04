package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

var testNow = time.Date(2026, 10, 5, 12, 0, 0, 0, time.UTC)

func testApplication() (*application, *bytes.Buffer, *bytes.Buffer) {
	out, errOut := new(bytes.Buffer), new(bytes.Buffer)
	return &application{out: out, errOut: errOut, now: func() time.Time { return testNow },
		wait:    func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		browser: func(context.Context, string) error { return nil }}, out, errOut
}

func pairingJSON(server string) pairingResponse {
	return pairingResponse{PairingID: "pairing-1", PollSecret: "private-poll-secret", VerificationURI: server + "/verify?code=ABCD-1234",
		UserCode: "ABCD-1234", ExpiresAt: testNow.Add(5 * time.Minute).Format(time.RFC3339), IntervalSeconds: 1}
}

func approvedJSON() pollResponse {
	return pollResponse{Status: "approved", Scope: "task:watch", TaskID: "task-1", WatchGrant: "private-watch-grant", ExpiresAt: testNow.Add(time.Hour).Format(time.RFC3339)}
}

func pageJSON(status, cursor string, more bool, logs ...watchLog) watchPage {
	page := watchPage{Status: status, Cursor: cursor, HasMore: more, Logs: logs}
	page.Control.Mode = "AUTO"
	page.Control.Capabilities.Watch = true
	return page
}

func writeJSON(t *testing.T, w http.ResponseWriter, value any) {
	t.Helper()
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(value); err != nil {
		t.Errorf("write response: %v", err)
	}
}

func TestAttachOnlyWatchesAndDrainsTerminalPages(t *testing.T) {
	var requests []string
	watchRequests := 0
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests = append(requests, r.Method+" "+r.URL.Path)
		if unauthenticatedWatch(w, r) {
			return
		}
		if strings.Contains(r.URL.RawQuery, "secret") || strings.Contains(r.URL.RawQuery, "grant") {
			t.Error("authorization appeared in a request URL")
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /api/cli/pairings":
			var payload map[string]string
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || len(payload) != 1 || payload["taskId"] != "task-1" || r.Header.Get("Authorization") != "" {
				t.Error("invalid pairing request")
			}
			writeJSON(t, w, pairingJSON(server.URL))
		case "POST /api/cli/pairings/pairing-1/poll":
			body, _ := io.ReadAll(r.Body)
			if string(body) != "{}" || r.Header.Get("Authorization") != "Bearer private-poll-secret" {
				t.Error("poll must contain no task input and use only the poll secret")
			}
			writeJSON(t, w, approvedJSON())
		case "GET /api/tasks/task-1/watch":
			if r.Header.Get("Authorization") != "Bearer private-watch-grant" || r.URL.Query().Get("limit") != "100" {
				t.Error("watch grant or page limit is incorrect")
			}
			watchRequests++
			switch watchRequests {
			case 1:
				if r.URL.Query().Get("after") != "0" {
					t.Error("first page cursor must be zero")
				}
				writeJSON(t, w, pageJSON("RUNNING", "9007199254740993", false, watchLog{ID: "a", Sequence: "9007199254740993", Stream: "stdout", Message: "still running\n"}))
			case 2:
				if r.URL.Query().Get("after") != "9007199254740993" {
					t.Error("large sequence was changed")
				}
				writeJSON(t, w, pageJSON("COMPLETED", "18446744073709551616", true, watchLog{ID: "b", Sequence: "18446744073709551616", Stream: "stdout", Message: "\x1b]52;c;payload\a\u009b31m\n"}))
			case 3:
				if r.URL.Query().Get("after") != "18446744073709551616" {
					t.Error("arbitrary precision cursor was changed")
				}
				writeJSON(t, w, pageJSON("COMPLETED", "18446744073709551618", false, watchLog{ID: "c", Sequence: "18446744073709551618", Stream: "system", Message: "finished\n"}))
			default:
				t.Error("watch did not stop after draining")
				w.WriteHeader(400)
			}
		default:
			t.Errorf("watcher used forbidden route: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(400)
		}
	}))
	defer server.Close()
	app, out, errOut := testApplication()
	// The existing automation must continue even when bytes arrive on stdin.
	oldStdin := os.Stdin
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	defer writer.Close()
	os.Stdin = reader
	defer func() { os.Stdin = oldStdin }()
	input := "do not take over\n"
	if _, err := io.WriteString(writer, input); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	if err := app.run(context.Background(), []string{"attach", "task-1", "--server", server.URL, "--no-browser"}); err != nil {
		t.Fatal(err)
	}
	remaining := make([]byte, len(input))
	if _, err := io.ReadFull(reader, remaining); err != nil || string(remaining) != input {
		t.Fatal("watcher read keyboard input")
	}
	if watchRequests != 3 || len(requests) != 6 || strings.ContainsAny(out.String(), "\x1b\a\u009b") || !strings.Contains(out.String(), "\\x1b]52;c;payload\\x07\\u009b31m") || !strings.HasSuffix(out.String(), "finished\n") {
		t.Fatalf("unexpected watch output or route count: %#v %q", requests, out.String())
	}
	if strings.Contains(errOut.String(), "private-") || !strings.Contains(errOut.String(), "read-only") {
		t.Fatal("secret leaked or watcher mode was not displayed")
	}
}

func TestPendingPairingDoesNotStartWatching(t *testing.T) {
	polls, watches, browsers := 0, 0, 0
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if unauthenticatedWatch(w, r) {
			return
		}
		switch r.URL.Path {
		case "/api/cli/pairings":
			writeJSON(t, w, pairingJSON(server.URL))
		case "/api/cli/pairings/pairing-1/poll":
			polls++
			if watches != 0 {
				t.Error("watch began before browser authorization")
			}
			if polls == 1 {
				writeJSON(t, w, pollResponse{Status: "pending", IntervalSeconds: 1})
			} else {
				writeJSON(t, w, approvedJSON())
			}
		default:
			watches++
			writeJSON(t, w, pageJSON("RUNNING", "0", false))
		}
	}))
	defer server.Close()
	app, _, _ := testApplication()
	app.browser = func(_ context.Context, u string) error {
		browsers++
		if u != server.URL+"/verify?code=ABCD-1234" {
			t.Fatal("unexpected browser URL")
		}
		return nil
	}
	if err := app.run(context.Background(), []string{"attach", "task-1", "--server", server.URL, "--once"}); err != nil || polls != 2 || watches != 1 || browsers != 1 {
		t.Fatalf("pending pairing failed: polls=%d watch=%d browser=%d err=%v", polls, watches, browsers, err)
	}
}

func TestUncertainPollIsNotRetried(t *testing.T) {
	for _, failure := range []string{"truncated", "malformed", "HTTP500"} {
		t.Run(failure, func(t *testing.T) {
			polls := 0
			var server *httptest.Server
			server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if unauthenticatedWatch(w, r) {
					return
				}
				if r.URL.Path == "/api/cli/pairings" {
					writeJSON(t, w, pairingJSON(server.URL))
					return
				}
				if r.URL.Path != "/api/cli/pairings/pairing-1/poll" {
					t.Error("watch called after unknown approval reply")
				}
				polls++
				switch failure {
				case "truncated":
					w.Header().Set("Content-Length", "9999")
					fmt.Fprint(w, `{"status":"approved"`)
				case "malformed":
					fmt.Fprint(w, "private-watch-grant: broken JSON")
				default:
					w.WriteHeader(500)
					fmt.Fprint(w, "private-poll-secret")
				}
			}))
			defer server.Close()
			app, out, errOut := testApplication()
			err := app.run(context.Background(), []string{"attach", "task-1", "--server", server.URL, "--no-browser"})
			if err == nil || polls != 1 || !strings.Contains(err.Error(), "run attach again") || strings.Contains(err.Error()+out.String()+errOut.String(), "private-") {
				t.Fatalf("unknown approval response was retried or exposed: count=%d err=%v", polls, err)
			}
		})
	}
}

func TestGrantValidation(t *testing.T) {
	for _, problem := range []string{"scope", "task", "expired", "secret"} {
		t.Run(problem, func(t *testing.T) {
			var server *httptest.Server
			server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if unauthenticatedWatch(w, r) {
					return
				}
				if r.URL.Path == "/api/cli/pairings" {
					writeJSON(t, w, pairingJSON(server.URL))
					return
				}
				if r.URL.Path != "/api/cli/pairings/pairing-1/poll" {
					t.Error("invalid grant was used to watch")
				}
				grant := approvedJSON()
				switch problem {
				case "scope":
					grant.Scope = "task:input"
				case "task":
					grant.TaskID = "another-task"
				case "expired":
					grant.ExpiresAt = testNow.Add(-time.Second).Format(time.RFC3339)
				case "secret":
					grant.WatchGrant = "invalid\nheader"
				}
				writeJSON(t, w, grant)
			}))
			defer server.Close()
			app, _, _ := testApplication()
			if err := app.run(context.Background(), []string{"attach", "task-1", "--server", server.URL, "--once", "--no-browser"}); err == nil {
				t.Fatal("accepted invalid grant")
			}
		})
	}
}

func TestVerificationOriginAndSecretsAreRejected(t *testing.T) {
	for _, problem := range []string{"other-origin", "userinfo", "secret", "encoded-secret"} {
		t.Run(problem, func(t *testing.T) {
			var server *httptest.Server
			server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if unauthenticatedWatch(w, r) {
					return
				}
				pairing := pairingJSON(server.URL)
				switch problem {
				case "other-origin":
					pairing.VerificationURI = "https://other.example/verify"
				case "userinfo":
					pairing.VerificationURI = strings.Replace(server.URL, "http://", "http://user:password@", 1) + "/verify"
				case "secret":
					pairing.VerificationURI += "&private=" + pairing.PollSecret
				case "encoded-secret":
					pairing.VerificationURI += "&private=%70rivate-poll-secret"
				}
				writeJSON(t, w, pairing)
			}))
			defer server.Close()
			app, out, errOut := testApplication()
			app.browser = func(context.Context, string) error { t.Fatal("unsafe browser launch"); return nil }
			if err := app.run(context.Background(), []string{"attach", "task-1", "--server", server.URL, "--once"}); err == nil || out.Len() != 0 || errOut.Len() != 0 {
				t.Fatal("unsafe verification URL was displayed or accepted")
			}
		})
	}
}

func TestAPIBearerRedirectIsNotFollowed(t *testing.T) {
	targetHits := 0
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { targetHits++; t.Error("redirect target contacted") }))
	defer target.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/private-watch-grant", http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	client, err := newAPIClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	var response watchPage
	err = client.request(context.Background(), http.MethodGet, "/api/tasks/task-1/watch", "private-watch-grant", nil, nil, &response)
	if err == nil || targetHits != 0 || strings.Contains(err.Error(), "private-") {
		t.Fatalf("redirect followed or leaked: %v", err)
	}
}

func TestBoundedResponsesAndRejectedBodies(t *testing.T) {
	for _, problem := range []string{"oversized", "401", "413", "second-JSON"} {
		t.Run(problem, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch problem {
				case "oversized":
					fmt.Fprint(w, strings.Repeat(" ", maxResponseBytes+1))
				case "second-JSON":
					fmt.Fprint(w, "{} {} private-watch-grant")
				case "401":
					w.WriteHeader(401)
					fmt.Fprint(w, "private-watch-grant")
				case "413":
					w.WriteHeader(413)
					fmt.Fprint(w, "private-watch-grant")
				}
			}))
			defer server.Close()
			client, err := newAPIClient(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			var response watchPage
			if err := client.request(context.Background(), http.MethodGet, "/watch", "private-watch-grant", nil, nil, &response); err == nil || strings.Contains(err.Error(), "private-") {
				t.Fatal("unsafe response accepted or raw body exposed")
			}
		})
	}
}

func TestWatchRetriesOnlyGETAndKeepsCursor(t *testing.T) {
	hits := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Query().Get("after") != "0" {
			t.Error("retry mutated task or advanced an unconfirmed cursor")
		}
		hits++
		if hits < 3 {
			w.WriteHeader(503)
			return
		}
		writeJSON(t, w, pageJSON("COMPLETED", "1", false, watchLog{ID: "one", Sequence: "1", Stream: "stdout", Message: "one\n"}))
	}))
	defer server.Close()
	app, out, _ := testApplication()
	app.client, _ = newAPIClient(server.URL)
	if err := app.watch(context.Background(), options{taskID: "task-1"}, watchGrant{token: "grant", expires: testNow.Add(time.Hour)}); err != nil || hits != 3 || out.String() != "one\n" {
		t.Fatalf("invalid read-only retry: hits=%d output=%q err=%v", hits, out.String(), err)
	}
}

func TestWatchRetryBudgetAndCancellation(t *testing.T) {
	for _, mode := range []string{"budget", "cancel"} {
		t.Run(mode, func(t *testing.T) {
			hits := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits++
				w.WriteHeader(503)
			}))
			defer server.Close()
			app, _, _ := testApplication()
			app.client, _ = newAPIClient(server.URL)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if mode == "cancel" {
				app.wait = func(ctx context.Context, _ time.Duration) error { cancel(); return ctx.Err() }
			}
			err := app.watch(ctx, options{taskID: "task-1"}, watchGrant{token: "grant", expires: testNow.Add(time.Hour)})
			want := 5
			if mode == "cancel" {
				want = 1
			}
			if err == nil || hits != want {
				t.Fatalf("retry did not stop: hits=%d err=%v", hits, err)
			}
		})
	}
}

func TestPageProtocolAndCursorValidation(t *testing.T) {
	validLog := watchLog{ID: "id", Sequence: "7", Stream: "stdout", Message: "output"}
	for _, problem := range []string{"backwards", "leading-zero", "fraction", "sequence-outside-cursor", "duplicate", "non-advancing", "unknown-status", "takeover", "missing-watch", "wrong-mode", "stream"} {
		t.Run(problem, func(t *testing.T) {
			page := pageJSON("RUNNING", "7", false, validLog)
			switch problem {
			case "backwards":
				page.Cursor = "5"
			case "leading-zero":
				page.Cursor = "07"
			case "fraction":
				page.Logs[0].Sequence = "7.0"
			case "sequence-outside-cursor":
				page.Logs[0].Sequence = "8"
			case "duplicate":
				page.Logs = append(page.Logs, validLog)
			case "non-advancing":
				page.Logs, page.Cursor, page.HasMore = nil, "6", true
			case "unknown-status":
				page.Status = "FAILED_FINAL"
			case "takeover":
				page.Control.Capabilities.Takeover = true
			case "missing-watch":
				page.Control.Capabilities.Watch = false
			case "wrong-mode":
				page.Control.Mode = "HUMAN"
			case "stream":
				page.Logs[0].Stream = "input"
			}
			if _, err := validatePage(page, "6"); err == nil {
				t.Fatal("accepted invalid watch page")
			}
		})
	}
	page := pageJSON("RUNNING", "6", false)
	if terminal, err := validatePage(page, "6"); err != nil || terminal {
		t.Fatal("tail pending must preserve cursor without closing the watcher")
	}
	page = pageJSON("RUNNING", "101", true)
	for sequence := 1; sequence <= 101; sequence++ {
		page.Logs = append(page.Logs, watchLog{ID: fmt.Sprint(sequence), Sequence: fmt.Sprint(sequence), Stream: "stdout"})
	}
	if _, err := validatePage(page, "0"); err != nil {
		t.Fatal("complete framed output may exceed the nominal 100-row page size")
	}
}

func TestHelpVersionAndURLValidation(t *testing.T) {
	for _, args := range [][]string{{"--help"}, {"--version"}} {
		app, out, _ := testApplication()
		if err := app.run(context.Background(), args); err != nil || out.Len() == 0 {
			t.Fatal("help/version failed")
		}
	}
	for _, server := range []string{"", "file:///etc/passwd", "http://user:secret@host", "https://host?secret=token", "https://host#token", "http://host/../api"} {
		if _, err := newAPIClient(server); err == nil {
			t.Fatalf("accepted unsafe server URL %q", server)
		}
	}
	client, err := newAPIClient("https://host/base/")
	if err != nil || client.base.String() != "https://host/base" {
		t.Fatal("valid base path was not preserved")
	}
	for _, value := range []string{"-1", "+1", "01", "1e2", ""} {
		if _, ok := decimalSequence(value); ok {
			t.Fatal("accepted noncanonical sequence")
		}
	}
	if actual := sanitizeDisplay("a\r\x00\u202e中\n\t"); actual != "a\\x0d\\x00\\u202e中\n\t" {
		t.Fatalf("unexpected escaped display %q", actual)
	}
}

func unauthenticatedWatch(w http.ResponseWriter, r *http.Request) bool {
	if r.Method == "GET" && strings.HasSuffix(r.URL.Path, "/watch") && r.Header.Get("Authorization") == "" {
		w.WriteHeader(http.StatusUnauthorized)
		return true
	}
	return false
}

func TestComposePublicWatchNeedsNoPairing(t *testing.T) {
	hits := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/api/tasks/task-1/watch" || r.Header.Get("Authorization") != "" {
			t.Fatal("public watch created a pairing, identity or writer operation")
		}
		hits++
		if hits == 1 {
			writeJSON(t, w, pageJSON("RUNNING", "10", false, watchLog{ID: "a", Sequence: "10", Stream: "stdout", Message: "original execution\n"}))
		} else {
			if r.URL.Query().Get("after") != "10" {
				t.Error("initial public watch page was not consumed")
			}
			writeJSON(t, w, pageJSON("COMPLETED", "20", false, watchLog{ID: "b", Sequence: "20", Stream: "stdout", Message: "finished\n"}))
		}
	}))
	defer server.Close()
	app, out, errOut := testApplication()
	app.browser = func(context.Context, string) error { t.Fatal("public watch opened a browser"); return nil }
	if err := app.run(context.Background(), []string{"attach", "task-1", "--server", server.URL}); err != nil || hits != 2 || out.String() != "original execution\nfinished\n" || strings.Contains(errOut.String(), "Approval") {
		t.Fatalf("public watch failed: hits=%d out=%q err=%v", hits, out.String(), err)
	}
}

func TestOnlyUnauthorizedProbeInitiatesPairing(t *testing.T) {
	for _, status := range []int{403, 404, 413, 500} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			hits := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" {
					t.Error("non-auth probe failure initiated pairing")
				}
				hits++
				w.WriteHeader(status)
			}))
			defer server.Close()
			app, _, _ := testApplication()
			err := app.run(context.Background(), []string{"attach", "task-1", "--server", server.URL, "--no-browser"})
			want := 1
			if status == 500 {
				want = 5
			}
			if err == nil || hits != want {
				t.Fatalf("unexpected probe outcome: hits=%d err=%v", hits, err)
			}
		})
	}
}
