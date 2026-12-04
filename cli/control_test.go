package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type controlFixture struct {
	mu             sync.Mutex
	server         *httptest.Server
	counts         map[string]int
	intents        []controlIntent
	mode           string
	epoch          int
	authorized     bool
	connectionID   string
	scope          string
	postFailure    string
	pollFailure    bool
	observePending bool
	observePhase   string
	operationReply func(map[string]any)
	// HTTP statuses returned, in order, before the operation or post-intent
	// state reads succeed.
	observeFailures []int
	stateFailures   []int
	interruptOnly   bool
	stateWrong      bool
	texts           []string
	notices         chan string
	posted          chan struct{}
	pairGate        chan struct{}
}

func newControlFixture(t *testing.T) (*controlFixture, controlCallbacks) {
	t.Helper()
	f := &controlFixture{counts: map[string]int{}, mode: "AUTO", authorized: true, scope: "task:control", notices: make(chan string, 100), posted: make(chan struct{}, 100)}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.counts[r.Method+" "+r.URL.Path]++
		if r.URL.RawQuery != "" && r.URL.Path != "/api/tasks/task-1/watch" || strings.Contains(r.URL.String(), "private-") {
			t.Error("control authorization was put in a URL")
		}
		if r.URL.Path == "/api/tasks/task-1/watch" {
			sequence := fmt.Sprint(f.counts["GET /api/tasks/task-1/watch"])
			f.mu.Unlock()
			writeJSON(t, w, pageJSON("RUNNING", sequence, false, watchLog{ID: "watch-" + sequence, Sequence: sequence, Stream: "stdout", Message: "watch-nonce-" + sequence + "\n"}))
			return
		}
		if r.URL.Path == "/api/cli/control-pairings" {
			gate := f.pairGate
			f.mu.Unlock()
			if r.Header.Get("Authorization") != "" {
				t.Error("control pairing borrowed existing authorization")
			}
			io.Copy(io.Discard, r.Body)
			if gate != nil {
				select {
				case <-gate:
				case <-r.Context().Done():
					return
				}
			}
			writeJSON(t, w, pairingJSON(f.server.URL))
			return
		}
		defer f.mu.Unlock()
		if r.URL.Path == "/api/cli/control-pairings/pairing-1/poll" {
			if r.Header.Get("Authorization") != "Bearer private-poll-secret" {
				t.Error("control approval must use its own poll secret")
			}
			if f.pollFailure {
				w.WriteHeader(503)
				fmt.Fprint(w, "private-poll-secret")
				return
			}
			writeJSON(t, w, map[string]any{"status": "approved", "controlGrant": "private-control-grant", "scope": f.scope, "taskId": "task-1", "expiresAt": testNow.Add(time.Hour).Format(time.RFC3339)})
			return
		}
		if r.Header.Get("Authorization") != "Bearer private-control-grant" {
			t.Error("control request did not use independent control authorization")
		}
		if r.Method == http.MethodGet && r.URL.Path == "/api/tasks/task-1/control" {
			if len(r.Header.Get("X-CI-Agent-Connection-Id")) != 64 {
				t.Error("state read omitted the connection identity")
			}
			if len(f.intents) > 0 && len(f.stateFailures) > 0 {
				w.WriteHeader(f.stateFailures[0])
				f.stateFailures = f.stateFailures[1:]
				return
			}
			taskID := "task-1"
			if f.stateWrong {
				taskID = "other-task"
			}
			authorized := f.authorized && (f.mode == "AUTO" || f.connectionID == "" || r.Header.Get("X-CI-Agent-Connection-Id") == f.connectionID)
			writeJSON(t, w, map[string]any{"taskId": taskID, "control": map[string]any{"mode": f.mode, "epoch": f.epoch, "connection": map[string]bool{"authorized": authorized}}})
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/api/tasks/task-1/control" {
			if f.postFailure == "HTTP409" {
				w.WriteHeader(409)
				fmt.Fprint(w, "private-control-grant")
				return
			}
			var intent controlIntent
			var raw map[string]json.RawMessage
			body, _ := io.ReadAll(r.Body)
			if json.Unmarshal(body, &intent) != nil || json.Unmarshal(body, &raw) != nil {
				t.Error("invalid control request")
			}
			if intent.Kind == "return" && raw["text"] != nil {
				t.Error("return operation included text")
			}
			if f.mode != "AUTO" && f.connectionID != "" && f.connectionID != intent.ConnectionID {
				w.WriteHeader(409)
				return
			}
			f.connectionID = intent.ConnectionID
			f.intents = append(f.intents, intent)
			if intent.Kind == "input" && f.mode == "AUTO" {
				f.epoch++
			}
			if intent.Kind == "return" {
				f.mode = "AUTO"
			} else {
				f.mode = "HUMAN"
			}
			if f.interruptOnly {
				f.mode = "REQUESTING"
			}
			f.posted <- struct{}{}
			switch f.postFailure {
			case "truncated":
				w.Header().Set("Content-Length", "9999")
				fmt.Fprint(w, `{"private-control-grant":`)
			case "malformed":
				fmt.Fprint(w, "private-control-grant: invalid JSON")
			case "HTTP503":
				w.WriteHeader(503)
				fmt.Fprint(w, "private-control-grant")
			default:
				kind := "input"
				if len(f.intents) == 1 {
					kind = "takeover"
				}
				if intent.Kind == "return" {
					kind = "return"
				}
				writeJSON(t, w, map[string]any{"taskId": "task-1", "opId": intent.OpID, "operation": map[string]string{"kind": kind, "phase": "QUEUED"}, "control": map[string]any{"mode": f.mode, "epoch": f.epoch}})
			}
			return
		}
		if strings.HasPrefix(r.URL.Path, "/api/tasks/task-1/control/operations/") {
			if len(f.observeFailures) > 0 {
				w.WriteHeader(f.observeFailures[0])
				f.observeFailures = f.observeFailures[1:]
				return
			}
			last := f.intents[len(f.intents)-1]
			kind := "input"
			if len(f.intents) == 1 {
				kind = "takeover"
			}
			if last.Kind == "return" {
				kind = "return"
			}
			phase := "ACKNOWLEDGED"
			if f.observePending {
				phase = "UNKNOWN"
			}
			if f.observePhase != "" {
				phase = f.observePhase
			}
			if f.interruptOnly && f.counts[r.Method+" "+r.URL.Path] >= 2 {
				f.mode = "HUMAN"
			}
			reply := map[string]any{"taskId": "task-1", "opId": strings.TrimPrefix(r.URL.Path, "/api/tasks/task-1/control/operations/"), "operation": map[string]any{"kind": kind, "phase": phase, "epoch": f.epoch}}
			if f.operationReply != nil {
				f.operationReply(reply)
			}
			writeJSON(t, w, reply)
			return
		}
		t.Errorf("forbidden control route: %s %s", r.Method, r.URL.Path)
		w.WriteHeader(400)
	}))
	t.Cleanup(f.server.Close)
	client, err := newAPIClient(f.server.URL)
	if err != nil {
		t.Fatal(err)
	}
	h := controlHTTP{client: client, taskID: "task-1", noBrowser: true, now: func() time.Time { return testNow }, wait: func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		public: func(message string) {
			f.mu.Lock()
			f.texts = append(f.texts, message)
			f.mu.Unlock()
			f.notices <- message
		}}
	return f, controlCallbacks{pair: h.pair, state: h.state, post: h.post, observe: h.observe, now: h.now, wait: h.wait, notice: h.public}
}

func runInputForTest(t *testing.T, callbacks controlCallbacks) (chan controlLine, <-chan error, context.Context, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	lines, done := make(chan controlLine), make(chan error, 1)
	go func() { done <- runControlInput(ctx, "task-1", lines, callbacks) }()
	return lines, done, ctx, cancel
}

func awaitControlNotice(t *testing.T, ctx context.Context, notices <-chan string, prefix string) {
	t.Helper()
	for {
		select {
		case message := <-notices:
			if strings.HasPrefix(message, prefix) {
				return
			}
		case <-ctx.Done():
			t.Fatal("control notice not observed: " + prefix)
		}
	}
}

func TestControlNoInputAndBlankEOFKeepActualWatchProgress(t *testing.T) {
	for _, blank := range []bool{false, true} {
		t.Run(fmt.Sprint(blank), func(t *testing.T) {
			f, callbacks := newControlFixture(t)
			lines, done, ctx, cancel := runInputForTest(t, callbacks)
			if blank {
				lines <- controlLine{text: " \t\u3000\ufeff"}
				close(lines)
				if err := <-done; err != nil {
					t.Fatal(err)
				}
			}
			// Synchronize on two actual HTTP log pages, not elapsed time, before
			// asserting the absence of control side effects.
			app, out, _ := testApplication()
			app.client, _ = newAPIClient(f.server.URL)
			pageNumber := 0
			app.wait = func(context.Context, time.Duration) error {
				pageNumber++
				if pageNumber == 2 {
					return context.Canceled
				}
				return nil
			}
			if err := app.watch(ctx, options{taskID: "task-1"}, watchGrant{}); !errors.Is(err, context.Canceled) {
				t.Fatalf("watch did not positively progress: %v", err)
			}
			if out.String() != "watch-nonce-1\nwatch-nonce-2\n" {
				t.Fatal("latest watched output was not visible")
			}
			cancel()
			if !blank && !errors.Is(<-done, context.Canceled) {
				t.Fatal("no-input worker did not detach on cancellation")
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.counts) != 1 || f.counts["GET /api/tasks/task-1/watch"] != 2 || len(f.intents) != 0 || f.mode != "AUTO" {
				t.Fatalf("no-input watch changed control: %v", f.counts)
			}
		})
	}
}

func TestControlFirstInputThenSameControllerAndExplicitReturn(t *testing.T) {
	f, callbacks := newControlFixture(t)
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	for _, input := range []string{"human first line", "human next line", "/return"} {
		lines <- controlLine{text: input}
		prefix := "Human input acknowledged"
		if input == "/return" {
			prefix = "Control returned"
		}
		awaitControlNotice(t, ctx, f.notices, prefix)
	}
	lines <- controlLine{text: "/detach"}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.counts["POST /api/cli/control-pairings"] != 1 || len(f.intents) != 3 || f.mode != "AUTO" {
		t.Fatal("control was not separately paired once and explicitly returned")
	}
	ids := make(map[string]bool)
	for i, intent := range f.intents {
		if len(intent.ConnectionID) != 64 || intent.ConnectionID != f.intents[0].ConnectionID || len(intent.OpID) != 64 || ids[intent.OpID] {
			t.Fatal("operation identity or controller changed")
		}
		ids[intent.OpID] = true
		if i == 0 && intent.ObservedEpoch != 0 || i > 0 && intent.ObservedEpoch != 1 {
			t.Fatal("control used a stale epoch")
		}
	}
	if f.intents[2].Kind != "return" || f.intents[2].Text != nil {
		t.Fatal("return reused human input text")
	}
	if strings.Contains(strings.Join(f.texts, "\n"), "private-") || strings.Contains(strings.Join(f.texts, "\n"), "human first") {
		t.Fatal("control authorization or input was displayed")
	}
}

func TestControlConfirmedReturnRemainsSuccessfulWhenFurtherInputIsUnavailable(t *testing.T) {
	f, callbacks := newControlFixture(t)
	readState := callbacks.state
	callbacks.state = func(ctx context.Context, grant controlGrant, connectionID string) (controlState, error) {
		state, err := readState(ctx, grant, connectionID)
		f.mu.Lock()
		returned := len(f.intents) == 2 && f.intents[1].Kind == "return"
		f.mu.Unlock()
		if returned {
			state.authorized = false
		}
		return state, err
	}
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "inspect this task"}
	awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
	lines <- controlLine{text: "/return"}
	awaitControlNotice(t, ctx, f.notices, "Control returned")
	lines <- controlLine{text: "/detach"}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.intents) != 2 || f.mode != "AUTO" {
		t.Fatal("confirmed return was resent or lost")
	}
}

func TestControlEOFAndDetachNeverAutomaticallyReturn(t *testing.T) {
	for _, ending := range []string{"EOF", "/detach", "cancel"} {
		t.Run(ending, func(t *testing.T) {
			f, callbacks := newControlFixture(t)
			lines, done, ctx, cancel := runInputForTest(t, callbacks)
			lines <- controlLine{text: "one explicit input"}
			awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
			switch ending {
			case "EOF":
				close(lines)
			case "/detach":
				lines <- controlLine{text: ending}
			default:
				cancel()
			}
			err := <-done
			if ending != "cancel" && err != nil || ending == "cancel" && !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.intents) != 1 || f.intents[0].Kind != "input" || f.mode != "HUMAN" {
				t.Fatal("input ending sent automatic continuation")
			}
		})
	}
}

func TestControlUncertainPOSTOnlyObservesTheOriginalOperation(t *testing.T) {
	for _, failure := range []string{"truncated", "malformed", "HTTP503"} {
		t.Run(failure, func(t *testing.T) {
			f, callbacks := newControlFixture(t)
			f.postFailure, f.interruptOnly = failure, true
			lines, done, ctx, _ := runInputForTest(t, callbacks)
			lines <- controlLine{text: "private-human-input"}
			awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
			close(lines)
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.intents) != 1 || f.counts["GET /api/tasks/task-1/control/operations/"+f.intents[0].OpID] != 2 || f.counts["GET /api/tasks/task-1/control"] != 3 {
				t.Fatalf("unknown POST was repeated or interrupt ACK treated as complete: %v", f.counts)
			}
			if strings.Contains(strings.Join(f.texts, "\n"), "private-") {
				t.Fatal("unknown response disclosed input or grant")
			}
		})
	}
}

func TestControlPendingAuthorizationKeepsWatchingAndCanDetach(t *testing.T) {
	f, callbacks := newControlFixture(t)
	f.pairGate = make(chan struct{})
	started := make(chan struct{})
	callbackPair := callbacks.pair
	callbacks.pair = func(ctx context.Context) (controlGrant, error) { close(started); return callbackPair(ctx) }
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "explicit input"}
	<-started
	app, out, _ := testApplication()
	app.client, _ = newAPIClient(f.server.URL)
	if err := app.watch(ctx, options{taskID: "task-1", once: true}, watchGrant{}); err != nil || !strings.Contains(out.String(), "watch-nonce-1") {
		t.Fatal("waiting control authorization blocked live output")
	}
	lines <- controlLine{text: "/detach"}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.intents) != 0 || f.mode != "AUTO" {
		t.Fatal("detaching during authorization changed the original task")
	}
}

func TestControlUnknownOperationDoesNotQueueOrReplayInput(t *testing.T) {
	f, callbacks := newControlFixture(t)
	f.observePending = true
	observed := make(chan struct{})
	resume := make(chan struct{})
	var once sync.Once
	callbacks.wait = func(ctx context.Context, _ time.Duration) error {
		once.Do(func() { close(observed) })
		select {
		case <-resume:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "first line"}
	<-observed
	// A positive HTTP output page also arrives while native acknowledgement
	// remains UNKNOWN. Input work cannot hold the independent watcher.
	app, out, _ := testApplication()
	app.client, _ = newAPIClient(f.server.URL)
	if err := app.watch(ctx, options{taskID: "task-1", once: true}, watchGrant{}); err != nil || out.String() != "watch-nonce-1\n" {
		t.Fatal("unknown native acknowledgement blocked latest watched output")
	}
	lines <- controlLine{text: "do not queue this line"}
	awaitControlNotice(t, ctx, f.notices, "Control is pending")
	lines <- controlLine{text: "/return"}
	awaitControlNotice(t, ctx, f.notices, "Control is pending")
	lines <- controlLine{text: "/detach"}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.intents) != 1 || f.intents[0].Text == nil || *f.intents[0].Text != "first line" {
		t.Fatal("unknown input was queued or automatically returned")
	}
}

func TestControlEOFImmediatelyAfterExplicitInputStillLeavesHumanControl(t *testing.T) {
	f, callbacks := newControlFixture(t)
	lines, done, _, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "one explicit line before EOF"}
	close(lines)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.intents) != 1 || f.intents[0].Kind != "input" || f.mode != "HUMAN" {
		t.Fatal("EOF cancelled explicit input or returned control automatically")
	}
}

func TestControlDefiniteRejectionAndUncertainPairingAreNotRetried(t *testing.T) {
	for _, problem := range []string{"HTTP409", "unknown-poll"} {
		t.Run(problem, func(t *testing.T) {
			f, callbacks := newControlFixture(t)
			f.postFailure = problem
			f.pollFailure = problem == "unknown-poll"
			lines, done, _, _ := runInputForTest(t, callbacks)
			lines <- controlLine{text: "explicit input"}
			if err := <-done; err == nil || strings.Contains(err.Error(), "private-") {
				t.Fatal("uncertain pairing/rejected input succeeded or exposed a secret")
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if f.counts["POST /api/cli/control-pairings/pairing-1/poll"] != 1 || len(f.intents) != 0 {
				t.Fatal("consuming poll or rejected intent was repeated")
			}
			for path := range f.counts {
				if strings.Contains(path, "/operations/") {
					t.Fatal("definitely rejected/unpaired intent was observed as committed")
				}
			}
		})
	}
}

func TestControlDefiniteRejectionClearsPendingForNextInput(t *testing.T) {
	f, callbacks := newControlFixture(t)
	callbacks.store = controlStoreForTest(t, f)
	f.postFailure = "HTTP409"
	lines, done, _, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "rejected input"}
	if err := <-done; err == nil {
		t.Fatal("rejected input succeeded")
	}
	rejected, _ := readControlMetadata(t, callbacks.store)
	if rejected.Pending != nil || rejected.ConnectionID == "" {
		t.Fatal("definitely rejected operation stayed pending or lost its connection")
	}
	f.mu.Lock()
	f.postFailure = ""
	f.mu.Unlock()
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "next input"}
	awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
	close(lines)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.intents) != 1 || f.intents[0].Text == nil || *f.intents[0].Text != "next input" || f.intents[0].ConnectionID != rejected.ConnectionID {
		t.Fatal("next input did not post a fresh intent on the original connection")
	}
}

func TestControlAuthorizationAndBindingRejectBeforeWriting(t *testing.T) {
	for _, problem := range []string{"watch-scope", "other-controller", "wrong-task"} {
		t.Run(problem, func(t *testing.T) {
			f, callbacks := newControlFixture(t)
			switch problem {
			case "watch-scope":
				f.scope = "task:watch"
			case "other-controller":
				f.authorized = false
			case "wrong-task":
				f.stateWrong = true
			}
			lines, done, _, _ := runInputForTest(t, callbacks)
			lines <- controlLine{text: "human input"}
			if err := <-done; err == nil || strings.Contains(err.Error(), "private-") {
				t.Fatal("invalid authorization was accepted or disclosed")
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.intents) != 0 {
				t.Fatal("invalid authorization wrote an input")
			}
		})
	}
}

func TestControlReturnBeforeInputDoesNotPairOrWrite(t *testing.T) {
	f, callbacks := newControlFixture(t)
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: " /return "}
	awaitControlNotice(t, ctx, f.notices, "This connection has no human control")
	close(lines)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.counts) != 0 {
		t.Fatal("return before human input initiated authorization")
	}
}

func TestControlTextBytesAndReaderLimits(t *testing.T) {
	for _, input := range []string{strings.Repeat("x", 8193), strings.Repeat("界", 2731), "bad\x00input", "bad\x1binput", string([]byte{255})} {
		f, callbacks := newControlFixture(t)
		lines, done, _, _ := runInputForTest(t, callbacks)
		lines <- controlLine{text: input}
		if err := <-done; err == nil {
			t.Fatal("invalid UTF-8 or oversized/control input accepted")
		}
		f.mu.Lock()
		if len(f.counts) != 0 {
			t.Fatal("invalid input requested control authorization")
		}
		f.mu.Unlock()
	}
	for _, suffix := range []string{"", "\n", "\r\n"} {
		output := make(chan controlLine, 2)
		readControlLines(context.Background(), strings.NewReader(strings.Repeat("x", 8192)+suffix), output)
		line := <-output
		if line.err != nil || len(line.text) != 8192 || !validControlText(line.text) {
			t.Fatal("exact 8 KiB line was rejected")
		}
		if _, open := <-output; open {
			t.Fatal("reader did not finish at EOF")
		}
	}
	output := make(chan controlLine, 2)
	readControlLines(context.Background(), strings.NewReader(strings.Repeat("x", 8195)), output)
	if line := <-output; line.err == nil || strings.Contains(line.err.Error(), strings.Repeat("x", 20)) {
		t.Fatal("reader failed to bound or redact an oversized line")
	}
}

// !323 review: an overlong line used to end the reader, so every later line,
// including /return and /detach, was silently dropped for the session.
func TestControlReaderKeepsReadingAfterAnOverlongLine(t *testing.T) {
	for _, terminator := range []string{"\n", "\r\n"} {
		input := strings.Repeat("x", 3*maxControlTextBytes) + terminator + "next line" + terminator + "/detach" + terminator
		output := make(chan controlLine, 4)
		readControlLines(context.Background(), strings.NewReader(input), output)
		first := <-output
		if first.err == nil || strings.Contains(first.err.Error(), "xxxxxxxxxx") {
			t.Fatalf("overlong line was not reported as a bounded error: %+v", first)
		}
		for _, want := range []string{"next line", "/detach"} {
			if line := <-output; line.err != nil || line.text != want {
				t.Fatalf("line after the overlong one = %+v, want %q", line, want)
			}
		}
		if _, open := <-output; open {
			t.Fatal("reader did not finish at EOF")
		}
	}
	// An overlong unterminated tail is reported, then the reader ends at EOF.
	output := make(chan controlLine, 3)
	readControlLines(context.Background(), strings.NewReader("ok\n"+strings.Repeat("y", maxControlTextBytes+3)), output)
	if line := <-output; line.err != nil || line.text != "ok" {
		t.Fatalf("first line = %+v", line)
	}
	if line := <-output; line.err == nil {
		t.Fatal("overlong unterminated tail was not reported")
	}
	if _, open := <-output; open {
		t.Fatal("reader did not finish at EOF")
	}
}

func TestControlCallbackErrorsNeverPrintSecrets(t *testing.T) {
	f, callbacks := newControlFixture(t)
	callbacks.pair = func(context.Context) (controlGrant, error) {
		return controlGrant{}, errors.New("private-grant?poll=private-secret")
	}
	lines, done, _, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "private-user-input"}
	err := <-done
	if err == nil || strings.Contains(err.Error(), "private-") || len(f.texts) != 0 {
		t.Fatal("callback error leaked secret or plaintext input")
	}
}

func TestControlNoLiveMainWiring(t *testing.T) {
	// The existing public application still ignores this new internal adapter.
	f, _ := newControlFixture(t)
	app, out, _ := testApplication()
	if err := app.run(context.Background(), []string{"attach", "task-1", "--server", f.server.URL, "--once"}); err != nil || !bytes.Contains(out.Bytes(), []byte("watch-nonce-1")) {
		t.Fatal("phase1 watcher changed")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.counts) != 1 || f.counts["GET /api/tasks/task-1/watch"] != 1 {
		t.Fatal("public watcher exposed control prematurely")
	}
}

func controlStoreForTest(t *testing.T, f *controlFixture) *controlLocalStore {
	t.Helper()
	// macOS /var is a system symlink; use the actual private temporary path.
	directory, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(f.server.URL)
	if err != nil {
		t.Fatal(err)
	}
	return newControlLocalStore(u, "task-1", filepath.Join(directory, "control"))
}

func readControlMetadata(t *testing.T, store *controlLocalStore) (controlLocalState, []byte) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(store.directory, store.scope+".json"))
	if err != nil {
		t.Fatal(err)
	}
	var state controlLocalState
	if json.Unmarshal(data, &state) != nil || !validControlLocalState(state) {
		t.Fatal("invalid persisted control metadata")
	}
	return state, data
}

func TestControlRestartHumanUsesOriginalConnectionAndFreshPairForReturn(t *testing.T) {
	f, callbacks := newControlFixture(t)
	callbacks.store = controlStoreForTest(t, f)
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "private-user-input-only-in-memory"}
	awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
	lines <- controlLine{text: "/detach"}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	before, _ := readControlMetadata(t, callbacks.store)
	if before.Pending != nil {
		t.Fatal("confirmed operation was left pending")
	}
	lines, done, ctx, _ = runInputForTest(t, callbacks)
	lines <- controlLine{text: "/return"}
	awaitControlNotice(t, ctx, f.notices, "Control returned")
	close(lines)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	after, _ := readControlMetadata(t, callbacks.store)
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.counts["POST /api/cli/control-pairings"] != 2 || len(f.intents) != 2 || f.mode != "AUTO" || f.intents[1].Kind != "return" || f.intents[1].Text != nil {
		t.Fatal("restarted CLI did not freshly authorize and explicitly return")
	}
	if before.ConnectionID != after.ConnectionID || after.Pending != nil || f.intents[0].ConnectionID != after.ConnectionID || f.intents[1].ConnectionID != after.ConnectionID {
		t.Fatal("restarted CLI replaced the original controller identity")
	}
	for _, name := range []string{callbacks.store.directory, filepath.Join(callbacks.store.directory, callbacks.store.scope+".json"), filepath.Join(callbacks.store.directory, callbacks.store.scope+".lock")} {
		info, err := os.Lstat(name)
		if err != nil || !privateControlFile(info, name == callbacks.store.directory) {
			t.Fatal("control recovery metadata was not private")
		}
	}
	entries, err := os.ReadDir(callbacks.store.directory)
	if err != nil || len(entries) != 2 {
		t.Fatal("atomic control save leaked temporary files")
	}
	for _, entry := range entries {
		data, err := os.ReadFile(filepath.Join(callbacks.store.directory, entry.Name()))
		if err != nil || bytes.Contains(data, []byte("private-")) || bytes.Contains(data, []byte("token")) || bytes.Contains(data, []byte("text")) {
			t.Fatal("authorization or plaintext was persisted locally")
		}
	}
}

func TestControlRestartUnknownOnlyObservesDurableOriginalOperation(t *testing.T) {
	f, callbacks := newControlFixture(t)
	callbacks.store = controlStoreForTest(t, f)
	f.postFailure, f.observePending = "HTTP503", true
	posted := callbacks.post
	callbacks.post = func(ctx context.Context, grant controlGrant, intent controlIntent) error {
		data, err := os.ReadFile(filepath.Join(callbacks.store.directory, callbacks.store.scope+".json"))
		var metadata controlLocalState
		encoded, _ := json.Marshal(intent)
		hash := sha256.Sum256(encoded)
		if err != nil || json.Unmarshal(data, &metadata) != nil || metadata.Pending == nil || metadata.Pending.OpID != intent.OpID || metadata.Pending.Kind != "takeover" || metadata.Pending.Epoch != 1 || metadata.Pending.PayloadHash != hex.EncodeToString(hash[:]) || bytes.Contains(data, []byte(*intent.Text)) || bytes.Contains(data, []byte(grant.token)) {
			return errors.New("pending metadata was not durable before POST")
		}
		return posted(ctx, grant, intent)
	}
	observed := make(chan struct{})
	var once sync.Once
	callbacks.wait = func(ctx context.Context, _ time.Duration) error {
		once.Do(func() { close(observed) })
		<-ctx.Done()
		return ctx.Err()
	}
	lines, done, _, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "private-first-input-never-replayed"}
	<-observed
	lines <- controlLine{text: "/detach"}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	before, _ := readControlMetadata(t, callbacks.store)
	if before.Pending == nil {
		t.Fatal("uncertain POST lost the original operation identity")
	}
	opID := before.Pending.OpID
	callbacks.post = posted
	recovered, resume := make(chan struct{}), make(chan struct{})
	once = sync.Once{}
	callbacks.wait = func(ctx context.Context, _ time.Duration) error {
		once.Do(func() { close(recovered) })
		select {
		case <-resume:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "private-new-line-must-not-be-sent-during-recovery"}
	<-recovered
	f.mu.Lock()
	if len(f.intents) != 1 || f.counts["POST /api/cli/control-pairings"] != 2 || f.counts["GET /api/tasks/task-1/control/operations/"+opID] != 2 {
		t.Fatal("restart replayed a POST or did not observe its original operation")
	}
	f.observePending, f.postFailure = false, ""
	f.mu.Unlock()
	close(resume)
	awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
	after, _ := readControlMetadata(t, callbacks.store)
	if after.Pending != nil || after.ConnectionID != before.ConnectionID {
		t.Fatal("original ACK did not clear pending metadata and retain the connection")
	}
	lines <- controlLine{text: "/return"}
	awaitControlNotice(t, ctx, f.notices, "Control returned")
	close(lines)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.intents) != 2 || f.intents[0].OpID != opID || f.intents[1].OpID == opID || f.intents[1].Kind != "return" || f.intents[1].ConnectionID != before.ConnectionID {
		t.Fatal("recovered operation implicitly sent new text or returned without explicit input")
	}
}

func TestControlExistingRecoveryStateNoInputHasNoControlSideEffects(t *testing.T) {
	for _, ending := range []string{"blank-EOF", "cancel", "/detach"} {
		t.Run(ending, func(t *testing.T) {
			f, callbacks := newControlFixture(t)
			callbacks.store = controlStoreForTest(t, f)
			if err := os.Mkdir(callbacks.store.directory, 0o700); err != nil {
				t.Fatal(err)
			}
			// Corrupt state proves an idle watcher does not even activate recovery.
			file := filepath.Join(callbacks.store.directory, callbacks.store.scope+".json")
			if err := os.WriteFile(file, []byte("corrupt-state-is-not-read"), 0o600); err != nil {
				t.Fatal(err)
			}
			lines, done, ctx, cancel := runInputForTest(t, callbacks)
			app, out, _ := testApplication()
			app.client, _ = newAPIClient(f.server.URL)
			if err := app.watch(ctx, options{taskID: "task-1", once: true}, watchGrant{}); err != nil || out.String() != "watch-nonce-1\n" {
				t.Fatal("local control state blocked visible original task output")
			}
			switch ending {
			case "blank-EOF":
				lines <- controlLine{text: " \t\ufeff"}
				close(lines)
			case "/detach":
				lines <- controlLine{text: ending}
			default:
				cancel()
			}
			err := <-done
			if ending == "cancel" && !errors.Is(err, context.Canceled) || ending != "cancel" && err != nil {
				t.Fatal(err)
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.counts) != 1 || f.counts["GET /api/tasks/task-1/watch"] != 1 {
				t.Fatal("idle recovery contacted a control endpoint")
			}
			entries, err := os.ReadDir(callbacks.store.directory)
			if err != nil || len(entries) != 1 {
				t.Fatal("idle recovery created local connection/lock metadata")
			}
		})
	}
}

func TestControlReturnWithoutLocalIdentityDoesNotCreateStateOrPair(t *testing.T) {
	f, callbacks := newControlFixture(t)
	callbacks.store = controlStoreForTest(t, f)
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "/return"}
	awaitControlNotice(t, ctx, f.notices, "This connection has no human control")
	close(lines)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(callbacks.store.directory); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("return without an identity created local recovery state")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.counts) != 0 {
		t.Fatal("return without an identity paired or contacted control")
	}
}

func TestControlLocalConnectionBusyKeepsWatchAndDoesNotReplaceIdentity(t *testing.T) {
	f, callbacks := newControlFixture(t)
	callbacks.store = controlStoreForTest(t, f)
	first, firstDone, ctx, _ := runInputForTest(t, callbacks)
	first <- controlLine{text: "first controller input"}
	awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
	before, _ := readControlMetadata(t, callbacks.store)
	second, secondDone, secondCtx, _ := runInputForTest(t, callbacks)
	second <- controlLine{text: "concurrent input must not be sent"}
	awaitControlNotice(t, secondCtx, f.notices, "Another local CLI is using")
	app, out, _ := testApplication()
	app.client, _ = newAPIClient(f.server.URL)
	if err := app.watch(secondCtx, options{taskID: "task-1", once: true}, watchGrant{}); err != nil || out.String() != "watch-nonce-1\n" {
		t.Fatal("another local control session blocked independent watch")
	}
	close(second)
	if err := <-secondDone; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	if len(f.intents) != 1 || f.counts["POST /api/cli/control-pairings"] != 1 {
		t.Fatal("local busy session paired, posted, or replaced its identity")
	}
	f.mu.Unlock()
	first <- controlLine{text: "/detach"}
	if err := <-firstDone; err != nil {
		t.Fatal(err)
	}
	third, thirdDone, thirdCtx, _ := runInputForTest(t, callbacks)
	third <- controlLine{text: "/return"}
	awaitControlNotice(t, thirdCtx, f.notices, "Control returned")
	close(third)
	if err := <-thirdDone; err != nil {
		t.Fatal(err)
	}
	after, _ := readControlMetadata(t, callbacks.store)
	if after.ConnectionID != before.ConnectionID {
		t.Fatal("releasing the local lock replaced the original connection")
	}
}

func TestControlLocalStoreScopeNormalizesServerAndSeparatesTask(t *testing.T) {
	parse := func(raw string) *url.URL {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		return u
	}
	first := newControlLocalStore(parse("https://EXAMPLE.com:443/prefix/"), "task-1", "/private/unused")
	second := newControlLocalStore(parse("https://example.com/prefix"), "task-1", "/private/unused")
	if first.scope != second.scope || !validControlID(first.scope) {
		t.Fatal("equivalent selected servers did not share a stable scope")
	}
	for _, other := range []*controlLocalStore{newControlLocalStore(parse("https://example.com/prefix"), "task-2", "/private/unused"), newControlLocalStore(parse("https://example.com:444/prefix"), "task-1", "/private/unused"), newControlLocalStore(parse("https://example.com/other"), "task-1", "/private/unused")} {
		if other.scope == first.scope {
			t.Fatal("server or task crossed the local connection scope")
		}
	}
}

func TestControlRecoveryCorruptionPermissionsAndLinksFailBeforePair(t *testing.T) {
	for _, problem := range []string{"invalid-json", "extra-secret-field", "duplicate-key", "pending-null", "bad-kind", "bad-hash", "bad-epoch", "pending-extra-text", "oversize", "file-mode", "directory-mode", "state-symlink", "directory-symlink", "lock-symlink", "hardlink", "state-is-directory"} {
		t.Run(problem, func(t *testing.T) {
			f, callbacks := newControlFixture(t)
			callbacks.store = controlStoreForTest(t, f)
			store := callbacks.store
			if err := os.Mkdir(store.directory, 0o700); err != nil {
				t.Fatal(err)
			}
			connection := strings.Repeat("a", 64)
			metadata := controlLocalState{Version: 1, ConnectionID: connection}
			data, _ := json.Marshal(metadata)
			file := filepath.Join(store.directory, store.scope+".json")
			outside := filepath.Join(filepath.Dir(store.directory), "untouched-sentinel")
			if err := os.WriteFile(outside, []byte("untouched-owned-synthetic-sentinel"), 0o600); err != nil {
				t.Fatal(err)
			}
			switch problem {
			case "invalid-json":
				data = []byte("{broken")
			case "extra-secret-field":
				data = []byte(fmt.Sprintf(`{"version":1,"connectionId":%q,"token":"not-an-authorization-cache"}`, connection))
			case "duplicate-key":
				data = []byte(fmt.Sprintf(`{"version":1,"connectionId":%q,"connectionId":%q}`, connection, connection))
			case "pending-null":
				data = []byte(fmt.Sprintf(`{"version":1,"connectionId":%q,"pending":null}`, connection))
			case "bad-kind", "bad-hash", "bad-epoch", "pending-extra-text":
				pending := controlLocalPending{OpID: strings.Repeat("b", 64), Kind: "takeover", Epoch: 1, PayloadHash: strings.Repeat("c", 64)}
				if problem == "bad-kind" {
					pending.Kind = "resume"
				} else if problem == "bad-hash" {
					pending.PayloadHash = "not-a-hash"
				} else if problem == "bad-epoch" {
					pending.Epoch = -1
				}
				metadata.Pending = &pending
				data, _ = json.Marshal(metadata)
				if problem == "pending-extra-text" {
					data = bytes.Replace(data, []byte(`"payloadHash":`), []byte(`"text":"must-not-be-accepted","payloadHash":`), 1)
				}
			case "oversize":
				data = bytes.Repeat([]byte("x"), 4097)
			}
			if err := os.WriteFile(file, data, 0o600); err != nil {
				t.Fatal(err)
			}
			switch problem {
			case "file-mode":
				if err := os.Chmod(file, 0o644); err != nil {
					t.Fatal(err)
				}
			case "directory-mode":
				if err := os.Chmod(store.directory, 0o755); err != nil {
					t.Fatal(err)
				}
			case "state-symlink", "hardlink", "state-is-directory":
				if err := os.Remove(file); err != nil {
					t.Fatal(err)
				}
				var err error
				if problem == "hardlink" {
					err = os.Link(outside, file)
				} else if problem == "state-is-directory" {
					err = os.Mkdir(file, 0o700)
				} else {
					err = os.Symlink(outside, file)
				}
				if err != nil {
					t.Fatal(err)
				}
			case "directory-symlink":
				actual := store.directory + "-actual"
				if err := os.Rename(store.directory, actual); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(actual, store.directory); err != nil {
					t.Fatal(err)
				}
			case "lock-symlink":
				if err := os.Symlink(outside, filepath.Join(store.directory, store.scope+".lock")); err != nil {
					t.Fatal(err)
				}
			}
			lines, done, _, _ := runInputForTest(t, callbacks)
			lines <- controlLine{text: "/return"}
			if err := <-done; err == nil || strings.Contains(err.Error(), "untouched") {
				t.Fatal("unsafe recovery state was accepted or disclosed file contents")
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.counts) != 0 {
				t.Fatal("unsafe recovery state requested authorization or control")
			}
			sentinel, err := os.ReadFile(outside)
			if err != nil || string(sentinel) != "untouched-owned-synthetic-sentinel" {
				t.Fatal("unsafe recovery followed a link or changed another file")
			}
		})
	}
}

func TestControlRecoveryServerRejectionDoesNotReplaceConnection(t *testing.T) {
	f, callbacks := newControlFixture(t)
	callbacks.store = controlStoreForTest(t, f)
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "original controller input"}
	awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
	lines <- controlLine{text: "/detach"}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	state, _ := readControlMetadata(t, callbacks.store)
	// A different valid local identity cannot replace the actual server owner.
	state.ConnectionID = strings.Repeat("d", 64)
	data, _ := json.Marshal(state)
	if err := os.WriteFile(filepath.Join(callbacks.store.directory, callbacks.store.scope+".json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	ids := 0
	callbacks.newID = func() (string, error) { ids++; return randomControlID() }
	lines, done, _, _ = runInputForTest(t, callbacks)
	lines <- controlLine{text: "/return"}
	if err := <-done; err == nil || !strings.Contains(err.Error(), "another connection") {
		t.Fatal("different server controller was not rejected")
	}
	after, _ := readControlMetadata(t, callbacks.store)
	f.mu.Lock()
	defer f.mu.Unlock()
	if ids != 0 || after.ConnectionID != state.ConnectionID || len(f.intents) != 1 || f.counts["POST /api/cli/control-pairings"] != 2 || f.mode != "HUMAN" {
		t.Fatal("server rejection generated/replaced a connection or returned control")
	}
}

func TestControlStateChangedAfterAuthorizationRejectsBeforePOST(t *testing.T) {
	for _, change := range []string{"corrupt", "directory-permissions", "state-symlink", "different-connection"} {
		t.Run(change, func(t *testing.T) {
			f, callbacks := newControlFixture(t)
			callbacks.store = controlStoreForTest(t, f)
			stateCallback := callbacks.state
			callbacks.state = func(ctx context.Context, grant controlGrant, connection string) (controlState, error) {
				state, err := stateCallback(ctx, grant, connection)
				file := filepath.Join(callbacks.store.directory, callbacks.store.scope+".json")
				switch change {
				case "corrupt":
					if writeErr := os.WriteFile(file, []byte("invalid-after-pair"), 0o600); writeErr != nil {
						return controlState{}, writeErr
					}
				case "directory-permissions":
					if chmodErr := os.Chmod(callbacks.store.directory, 0o755); chmodErr != nil {
						return controlState{}, chmodErr
					}
				case "state-symlink":
					if removeErr := os.Remove(file); removeErr != nil {
						return controlState{}, removeErr
					}
					if linkErr := os.Symlink("does-not-exist", file); linkErr != nil {
						return controlState{}, linkErr
					}
				case "different-connection":
					data, _ := json.Marshal(controlLocalState{Version: 1, ConnectionID: strings.Repeat("e", 64)})
					if writeErr := os.WriteFile(file, data, 0o600); writeErr != nil {
						return controlState{}, writeErr
					}
				}
				return state, err
			}
			lines, done, _, _ := runInputForTest(t, callbacks)
			lines <- controlLine{text: "input-must-not-post-after-local-state-change"}
			if err := <-done; err == nil {
				t.Fatal("local state mutation after authorization was silently overwritten")
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.intents) != 0 || f.counts["POST /api/tasks/task-1/control"] != 0 {
				t.Fatal("changed local recovery state was followed by POST")
			}
		})
	}
}

func TestControlRestartPendingReturnObservesWithoutSecondReturnPOST(t *testing.T) {
	f, callbacks := newControlFixture(t)
	callbacks.store = controlStoreForTest(t, f)
	observed := make(chan struct{})
	var once sync.Once
	callbacks.wait = func(ctx context.Context, _ time.Duration) error {
		once.Do(func() { close(observed) })
		<-ctx.Done()
		return ctx.Err()
	}
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "first input before an explicit return"}
	awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
	f.mu.Lock()
	f.observePending, f.postFailure = true, "HTTP503"
	f.mu.Unlock()
	lines <- controlLine{text: "/return"}
	<-observed
	lines <- controlLine{text: "/detach"}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	before, _ := readControlMetadata(t, callbacks.store)
	if before.Pending == nil || before.Pending.Kind != "return" {
		t.Fatal("uncertain return lost its durable operation metadata")
	}
	f.mu.Lock()
	f.observePending, f.postFailure = false, ""
	f.mu.Unlock()
	lines, done, ctx, _ = runInputForTest(t, callbacks)
	lines <- controlLine{text: "/return"}
	awaitControlNotice(t, ctx, f.notices, "Control returned")
	close(lines)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	after, _ := readControlMetadata(t, callbacks.store)
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.intents) != 2 || f.intents[1].OpID != before.Pending.OpID || f.counts["POST /api/cli/control-pairings"] != 2 || f.counts["GET /api/tasks/task-1/control/operations/"+before.Pending.OpID] != 2 || after.Pending != nil || after.ConnectionID != before.ConnectionID {
		t.Fatal("restart replayed an uncertain return instead of observing the original ACK")
	}
}

func TestControlMissingExistingStateCannotGenerateReplacementIdentity(t *testing.T) {
	f, callbacks := newControlFixture(t)
	callbacks.store = controlStoreForTest(t, f)
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "original human control"}
	awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
	lines <- controlLine{text: "/detach"}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(callbacks.store.directory, callbacks.store.scope+".json")); err != nil {
		t.Fatal(err)
	}
	ids := 0
	callbacks.newID = func() (string, error) { ids++; return randomControlID() }
	lines, done, _, _ = runInputForTest(t, callbacks)
	lines <- controlLine{text: "must-not-replace-missing-controller"}
	if err := <-done; err == nil || !strings.Contains(err.Error(), "identity is missing") {
		t.Fatal("orphaned existing scope was treated as a fresh connection")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if ids != 0 || len(f.intents) != 1 || f.counts["POST /api/cli/control-pairings"] != 1 || f.mode != "HUMAN" {
		t.Fatal("missing metadata replaced or reauthorized the server controller")
	}
}

func TestControlPairFailureKeepsOnlyIdentityAndRequiresFreshAuthorization(t *testing.T) {
	f, callbacks := newControlFixture(t)
	callbacks.store = controlStoreForTest(t, f)
	pair := callbacks.pair
	callbacks.pair = func(context.Context) (controlGrant, error) {
		return controlGrant{}, errors.New("private-control-auth-failure")
	}
	lines, done, _, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "private-input-before-rejected-pair"}
	if err := <-done; err == nil || strings.Contains(err.Error(), "private-") {
		t.Fatal("failed authorization was accepted or disclosed")
	}
	before, data := readControlMetadata(t, callbacks.store)
	if before.Pending != nil || bytes.Contains(data, []byte("private-")) {
		t.Fatal("pair failure stored an operation, token or plaintext")
	}
	callbacks.pair = pair
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "/return"}
	awaitControlNotice(t, ctx, f.notices, "The original task already has automatic control")
	close(lines)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	after, _ := readControlMetadata(t, callbacks.store)
	f.mu.Lock()
	defer f.mu.Unlock()
	if after.ConnectionID != before.ConnectionID || f.counts["POST /api/cli/control-pairings"] != 1 || len(f.intents) != 0 || f.mode != "AUTO" {
		t.Fatal("nonsecret saved identity bypassed fresh pairing or caused a control POST")
	}
}

func repeatedStatuses(statuses ...int) []int {
	var result []int
	for _, status := range statuses {
		for range 4 {
			result = append(result, status)
		}
	}
	return result
}

func countTexts(texts []string, value string) int {
	count := 0
	for _, text := range texts {
		if text == value {
			count++
		}
	}
	return count
}

func TestControlTakeoverWaitsThroughConflictAndUnavailableReads(t *testing.T) {
	f, callbacks := newControlFixture(t)
	f.observeFailures = repeatedStatuses(409, 503, 404)
	f.stateFailures = []int{409, 503}
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "take over"}
	awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
	close(lines)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.intents) != 1 || f.counts["GET /api/tasks/task-1/control/operations/"+f.intents[0].OpID] != 15 {
		t.Fatalf("conflicts were not polled through without resending: %v", f.counts)
	}
	if countTexts(f.texts, "等待服务端确认接管…") != 1 || strings.Contains(strings.Join(f.texts, "\n"), "uncertain") {
		t.Fatalf("waiting was not reported once every ten polls: %q", f.texts)
	}
}

func TestControlReturnWaitsThroughConflictUntilAcknowledged(t *testing.T) {
	f, callbacks := newControlFixture(t)
	lines, done, ctx, _ := runInputForTest(t, callbacks)
	lines <- controlLine{text: "take over"}
	awaitControlNotice(t, ctx, f.notices, "Human input acknowledged")
	f.mu.Lock()
	f.observeFailures = repeatedStatuses(409, 503, 409)
	f.mu.Unlock()
	lines <- controlLine{text: "/return"}
	awaitControlNotice(t, ctx, f.notices, "Control returned")
	close(lines)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.intents) != 2 || f.intents[1].Kind != "return" || f.mode != "AUTO" {
		t.Fatal("return was resent or not acknowledged")
	}
	if countTexts(f.texts, "等待服务端确认交还…") != 1 || countTexts(f.texts, "等待服务端确认接管…") != 0 {
		t.Fatalf("return waiting notice was missing or named the wrong operation: %q", f.texts)
	}
}

func TestControlObservationEndsOnlyWhenAuthorizationIsLost(t *testing.T) {
	for _, status := range []int{401, 403} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			f, callbacks := newControlFixture(t)
			f.observeFailures = []int{409, 503, status}
			lines, done, _, _ := runInputForTest(t, callbacks)
			lines <- controlLine{text: "take over"}
			err := <-done
			if err == nil || !strings.Contains(err.Error(), "授权已过期") || !strings.Contains(err.Error(), "connect") {
				t.Fatalf("lost authorization did not end with a reconnect hint: %v", err)
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.intents) != 1 || f.counts["GET /api/tasks/task-1/control/operations/"+f.intents[0].OpID] != 3 {
				t.Fatalf("observation stopped early or resent input: %v", f.counts)
			}
		})
	}
}
