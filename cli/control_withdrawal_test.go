package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestReturnWithdrawsOnlyTheOriginalPendingTakeover(t *testing.T) {
	for _, scenario := range []struct {
		name               string
		reconnect, lostACK bool
	}{
		{name: "same connection"}, {name: "lost withdrawal acknowledgment", lostACK: true},
		{name: "reconnect with saved identity", reconnect: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			reconnect := scenario.reconnect
			f, callbacks := newControlFixture(t)
			callbacks.store = controlStoreForTest(t, f)
			var original controlIntent
			if reconnect {
				local, err := callbacks.store.open(false)
				if err != nil {
					t.Fatal(err)
				}
				original = controlIntent{Kind: "input", OpID: strings.Repeat("a", 64), ConnectionID: strings.Repeat("b", 64)}
				if err := local.save(controlLocalState{Version: 1, ConnectionID: original.ConnectionID, Pending: &controlLocalPending{
					Kind: "takeover", OpID: original.OpID, Epoch: 1, PayloadHash: strings.Repeat("c", 64),
				}}); err != nil {
					t.Fatal(err)
				}
				local.close()
			}
			var intents []controlIntent
			withdrawn := false
			callbacks.post = func(_ context.Context, _ controlGrant, intent controlIntent) error {
				intents = append(intents, intent)
				if intent.Kind == "input" {
					original = intent
				} else {
					withdrawn = true
					if scenario.lostACK {
						return errors.New("synthetic lost acknowledgment")
					}
				}
				return nil
			}
			callbacks.observe = func(context.Context, controlGrant, string) (controlOperation, error) {
				op := controlOperation{taskID: "task-1", opID: original.OpID, kind: "takeover", phase: "QUEUED", epoch: 1}
				if withdrawn {
					op.phase, op.reason = "REJECTED", "withdrawn_by_requester"
				}
				return op, nil
			}
			waiting, proceed := make(chan struct{}, 1), make(chan struct{})
			callbacks.wait = func(ctx context.Context, _ time.Duration) error {
				if original.OpID == "" || withdrawn || reconnect {
					return nil
				}
				waiting <- struct{}{}
				select {
				case <-proceed:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			lines, done, ctx, _ := runInputForTest(t, callbacks)
			if !reconnect {
				lines <- controlLine{text: "synthetic pending input"}
				<-waiting
			}
			lines <- controlLine{text: "/return"}
			if !reconnect {
				awaitControlNotice(t, ctx, f.notices, "Control is pending; checking whether the original takeover can be withdrawn")
				close(proceed)
			}
			awaitControlNotice(t, ctx, f.notices, "Takeover withdrawn. Human input was never sent.")
			close(lines)
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			expected := 2
			if reconnect {
				expected = 1
			}
			if len(intents) != expected {
				t.Fatalf("unexpected control requests: %d", len(intents))
			}
			last := intents[len(intents)-1]
			if last.Kind != "return" || last.Text != nil || last.OpID != original.OpID || last.ObservedEpoch != 1 || last.ConnectionID != original.ConnectionID {
				t.Fatal("withdrawal did not preserve the original operation or was sent as input")
			}
			if metadata, _ := readControlMetadata(t, callbacks.store); metadata.Pending != nil {
				t.Fatal("terminal rejection did not clear local pending metadata")
			}
		})
	}
}
