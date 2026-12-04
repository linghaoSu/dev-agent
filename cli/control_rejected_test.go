package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestControlHTTPRecognizesRejectedOperationWithoutAcknowledgingInput(t *testing.T) {
	opID := strings.Repeat("a", 64)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer private-control-grant" || r.URL.RawQuery != "" {
			t.Error("operation did not use its independent header authorization")
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /api/tasks/task-1/control":
			writeJSON(t, w, map[string]any{"taskId": "task-1", "opId": opID, "operation": map[string]string{"kind": "takeover", "phase": "REJECTED"}, "control": map[string]any{"mode": "AUTO", "epoch": 1}})
		case "GET /api/tasks/task-1/control/operations/" + opID:
			writeJSON(t, w, map[string]any{"taskId": "task-1", "opId": opID, "operation": map[string]any{"kind": "takeover", "phase": "REJECTED", "epoch": 1}})
		default:
			t.Error("unexpected control request")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	client, err := newAPIClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	h := controlHTTP{client: client, taskID: "task-1"}
	grant := controlGrant{token: "private-control-grant"}
	text := "private-input"
	if err := h.post(context.Background(), grant, controlIntent{Kind: "input", OpID: opID, ConnectionID: strings.Repeat("b", 64), Text: &text}); err != nil {
		t.Fatal("explicit rejection was mistaken for an unknown HTTP reply")
	}
	operation, err := h.observe(context.Background(), grant, opID)
	if err != nil || operation.taskID != "task-1" || operation.opID != opID || operation.kind != "takeover" || operation.epoch != 1 || operation.phase != "REJECTED" {
		t.Fatal("rejected operation was not parsed with its original binding")
	}
}

func TestControlRestartRejectedClearsOnlyExactlyBoundPendingOperation(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(map[string]any)
	}{
		{name: "exact"},
		{name: "other-task", mutate: func(reply map[string]any) { reply["taskId"] = "other-task" }},
		{name: "other-operation", mutate: func(reply map[string]any) { reply["opId"] = strings.Repeat("f", 64) }},
		{name: "other-kind", mutate: func(reply map[string]any) { reply["operation"].(map[string]any)["kind"] = "return" }},
		{name: "other-epoch", mutate: func(reply map[string]any) { reply["operation"].(map[string]any)["epoch"] = 2 }},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			f, callbacks := newControlFixture(t)
			callbacks.store = controlStoreForTest(t, f)
			f.postFailure, f.observePending = "HTTP503", true
			observed := make(chan struct{})
			var once sync.Once
			callbacks.wait = func(ctx context.Context, _ time.Duration) error {
				// A real GET returned UNKNOWN before detach. Persisted metadata
				// must survive that positive observation and lost POST ACK.
				once.Do(func() { close(observed) })
				<-ctx.Done()
				return ctx.Err()
			}
			lines, done, _, _ := runInputForTest(t, callbacks)
			lines <- controlLine{text: "private-original-input-must-not-be-replayed"}
			<-observed
			lines <- controlLine{text: "/detach"}
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			before, _ := readControlMetadata(t, callbacks.store)
			if before.Pending == nil || before.Pending.Kind != "takeover" {
				t.Fatal("unknown takeover lost its pending identity")
			}
			f.mu.Lock()
			f.observePhase, f.observePending, f.mode = "REJECTED", false, "AUTO"
			f.operationReply = test.mutate
			f.mu.Unlock()
			callbacks.wait = func(ctx context.Context, _ time.Duration) error { return ctx.Err() }
			lines, done, ctx, _ := runInputForTest(t, callbacks)
			// This reconnect line triggers only an observation of the saved
			// operation; rejection cannot automatically dispatch this text.
			lines <- controlLine{text: "private-reconnect-line-must-not-be-sent"}
			if test.mutate == nil {
				awaitControlNotice(t, ctx, f.notices, "Takeover was rejected")
				close(lines)
				if err := <-done; err != nil {
					t.Fatal(err)
				}
			} else if err := <-done; err == nil {
				t.Fatal("mismatched rejection was accepted as this operation's terminal receipt")
			}
			after, data := readControlMetadata(t, callbacks.store)
			if after.ConnectionID != before.ConnectionID {
				t.Fatal("rejection replaced the original connection")
			}
			if test.mutate == nil {
				if after.Pending != nil {
					t.Fatal("exact rejection left the operation pending forever")
				}
			} else if after.Pending == nil || *after.Pending != *before.Pending {
				t.Fatal("mismatched rejection erased the unresolved operation")
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.intents) != 1 || f.counts["POST /api/tasks/task-1/control"] != 1 || f.counts["GET /api/tasks/task-1/control/operations/"+before.Pending.OpID] != 2 || f.counts["GET /api/tasks/task-1/control"] != 1 || f.mode != "AUTO" {
				t.Fatal("rejection recovery resent input, returned control, or invented a state acknowledgement")
			}
			output := strings.Join(f.texts, "\n") + string(data)
			if strings.Contains(output, "Human input acknowledged") || strings.Contains(output, "Control returned") || strings.Contains(output, "private-") {
				t.Fatal("rejection was reported as success or exposed private input/authorization")
			}
		})
	}
}
