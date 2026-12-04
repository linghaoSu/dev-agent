package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type connectionNotices struct {
	mu    sync.Mutex
	data  bytes.Buffer
	lines chan string
}

func (w *connectionNotices) Write(data []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.lines <- string(data)
	return w.data.Write(data)
}

func TestPublicConnectBlankEOFStillWatchesWithoutControl(t *testing.T) {
	f, _ := newControlFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reader, writer := io.Pipe()
	defer writer.Close()
	var out, errOut bytes.Buffer
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(base, "control")
	app := application{out: &out, errOut: &errOut, now: func() time.Time { return testNow }, controlDirectory: directory,
		input: func() (io.ReadCloser, error) { return reader, nil }, wait: func(ctx context.Context, _ time.Duration) error {
			f.mu.Lock()
			pages := f.counts["GET /api/tasks/task-1/watch"]
			f.mu.Unlock()
			if pages >= 2 {
				cancel()
			}
			return ctx.Err()
		}}
	go func() { fmt.Fprintln(writer, " \t"); writer.Close() }()
	if err := app.run(ctx, []string{"connect", "task-1", "--server", f.server.URL, "--no-browser"}); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.counts) != 1 || f.counts["GET /api/tasks/task-1/watch"] != 2 || len(f.intents) != 0 || f.mode != "AUTO" {
		t.Fatalf("idle public connect changed control: %v", f.counts)
	}
	if out.String() != "watch-nonce-1\nwatch-nonce-2\n" {
		t.Fatal("idle connect did not display continuing output")
	}
	if _, err := os.Stat(directory); !os.IsNotExist(err) {
		t.Fatal("idle connect opened local control recovery state")
	}
}

func TestPublicConnectAuthorizesFirstTextWhileWatchContinuesAndExplicitlyReturns(t *testing.T) {
	f, _ := newControlFixture(t)
	f.pairGate = make(chan struct{})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	reader, writer := io.Pipe()
	defer writer.Close()
	var out bytes.Buffer
	notices := &connectionNotices{lines: make(chan string, 100)}
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	directory := filepath.Join(base, "control")
	watchWhilePairing := make(chan struct{}, 1)
	app := application{out: &out, errOut: notices, now: func() time.Time { return testNow }, controlDirectory: directory,
		input: func() (io.ReadCloser, error) { return reader, nil }, wait: func(ctx context.Context, _ time.Duration) error {
			f.mu.Lock()
			pages, pairs := f.counts["GET /api/tasks/task-1/watch"], f.counts["POST /api/cli/control-pairings"]
			f.mu.Unlock()
			if pages >= 2 && pairs > 0 {
				select {
				case watchWhilePairing <- struct{}{}:
				default:
				}
			}
			return waitFor(ctx, 10*time.Millisecond)
		}}
	done := make(chan error, 1)
	go func() { done <- app.run(ctx, []string{"connect", "task-1", "--server", f.server.URL, "--no-browser"}) }()
	fmt.Fprintln(writer, "Please inspect the existing task")
	select {
	case <-watchWhilePairing:
	case <-ctx.Done():
		t.Fatal("pairing blocked continuing watched output")
	}
	close(f.pairGate)
	await := func(prefix string) {
		for {
			select {
			case line := <-notices.lines:
				if strings.HasPrefix(line, prefix) {
					return
				}
			case <-ctx.Done():
				t.Fatal("public connect acknowledgement missing: " + prefix)
			}
		}
	}
	await("Human input acknowledged")
	fmt.Fprintln(writer, "/return")
	await("Control returned to the original task")
	fmt.Fprintln(writer, "/detach")
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("public detach did not finish")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.intents) != 2 || f.intents[0].Kind != "input" || f.intents[1].Kind != "return" || f.intents[1].Text != nil || f.intents[0].ConnectionID != f.intents[1].ConnectionID || f.mode != "AUTO" {
		t.Fatal("public connect did not return the same original connection")
	}
	if f.counts["POST /api/cli/control-pairings"] != 1 || f.counts["GET /api/tasks/task-1/watch"] < 2 {
		t.Fatal("independent pairing or ongoing output missing")
	}
	if strings.Contains(notices.data.String(), "private-") {
		t.Fatal("public notices exposed authorization")
	}
}

func TestPublicConnectRejectsOnceWithoutAnyRequests(t *testing.T) {
	f, _ := newControlFixture(t)
	var out bytes.Buffer
	app := application{out: &out, errOut: &out}
	if app.run(context.Background(), []string{"connect", "task-1", "--server", f.server.URL, "--once"}) == nil {
		t.Fatal("connect accepted once")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.counts) != 0 {
		t.Fatal("invalid connect contacted the server")
	}
}
