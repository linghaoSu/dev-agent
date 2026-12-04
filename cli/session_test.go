package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestSessionResizeGatesInputAndSerializesWindowChanges(t *testing.T) {
	initial, changed, allowInitial, allowChanged := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{})
	firstInput := make(chan struct{})
	var reads, restored atomic.Int32
	var geometry atomic.Int32
	geometry.Store(0)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("terminalResize") != "1" {
			t.Error("resize was not explicitly negotiated")
			w.WriteHeader(400)
			return
		}
		connection, err := (&websocket.Upgrader{Subprotocols: []string{sessionProtocol}}).Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer connection.Close()
		if connection.WriteJSON(map[string]any{"type": "ready", "resize": true}) != nil {
			return
		}
		for _, expected := range []sessionGeometry{{1, 189, 64}, {2, 140, 50}} {
			kind, body, err := connection.ReadMessage()
			if err != nil {
				t.Error(err)
				return
			}
			var packet struct {
				Type string `json:"type"`
				sessionGeometry
			}
			if kind != websocket.TextMessage || json.Unmarshal(body, &packet) != nil || packet.Type != "resize" || packet.sessionGeometry != expected {
				t.Errorf("invalid resize frame: %s", body)
				return
			}
			if expected.Sequence == 1 {
				close(initial)
				<-allowInitial
			} else {
				close(changed)
				<-allowChanged
			}
			if connection.WriteJSON(struct {
				Type string `json:"type"`
				sessionGeometry
			}{"resized", expected}) != nil {
				return
			}
			kind, body, err = connection.ReadMessage()
			if err != nil {
				t.Error(err)
				return
			}
			want := "first"
			if expected.Sequence == 2 {
				want = "second"
			}
			if kind != websocket.BinaryMessage || string(body) != want {
				t.Errorf("input crossed resize barrier: %s", body)
				return
			}
			if expected.Sequence == 1 {
				close(firstInput)
			}
		}
		connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, "done"), time.Now().Add(time.Second))
	}))
	defer server.Close()
	app, _, _ := testApplication()
	reader, writer := io.Pipe()
	defer writer.Close()
	app.input = func() (io.ReadCloser, error) { return &countedSessionInput{reader, &reads}, nil }
	app.prepareTerminal = func(io.ReadCloser) (func() error, error) { return func() error { restored.Add(1); return nil }, nil }
	app.sessionSize = func(io.ReadCloser) (int, int, error) {
		if geometry.Load() == 0 {
			return 189, 64, nil
		}
		return 140, 50, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- app.run(ctx, []string{"attach", "task-1", "--server", server.URL, "--token", "synthetic-session-token"})
	}()
	select {
	case <-initial:
	case <-ctx.Done():
		t.Fatal("no initial resize")
	}
	if reads.Load() != 0 {
		t.Fatal("input was read before resize confirmation")
	}
	close(allowInitial)
	writer.Write([]byte("first"))
	select {
	case <-firstInput:
	case <-ctx.Done():
		t.Fatal("no first input")
	}
	geometry.Store(1)
	if err := syscall.Kill(os.Getpid(), syscall.SIGWINCH); err != nil {
		t.Fatal(err)
	}
	select {
	case <-changed:
	case <-ctx.Done():
		t.Fatal("no window resize")
	}
	close(allowChanged)
	writer.Write([]byte("second"))
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if restored.Load() != 1 {
		t.Fatal("terminal configuration was not restored")
	}
}

type countedSessionInput struct {
	io.ReadCloser
	reads *atomic.Int32
}

func (r *countedSessionInput) Read(data []byte) (int, error) {
	r.reads.Add(1)
	return r.ReadCloser.Read(data)
}

func TestSessionResizeRejectsChangedAckWithoutReadingInput(t *testing.T) {
	for name, ack := range map[string]map[string]any{
		"different size": {"type": "resized", "sequence": 1, "cols": 189, "rows": 63},
		"unknown field":  {"type": "resized", "sequence": 1, "cols": 189, "rows": 64, "unexpected": true},
	} {
		t.Run(name, func(t *testing.T) {
			var reads, restored atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				connection, err := (&websocket.Upgrader{Subprotocols: []string{sessionProtocol}}).Upgrade(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer connection.Close()
				connection.WriteJSON(map[string]any{"type": "ready", "resize": true})
				if _, _, err := connection.ReadMessage(); err != nil {
					t.Error(err)
					return
				}
				connection.WriteJSON(ack)
				if _, _, err := connection.ReadMessage(); err == nil {
					t.Error("input was delivered after an invalid ack")
				}
			}))
			defer server.Close()
			app, _, _ := testApplication()
			app.input = func() (io.ReadCloser, error) {
				return &countedSessionInput{io.NopCloser(strings.NewReader("must not send")), &reads}, nil
			}
			app.prepareTerminal = func(io.ReadCloser) (func() error, error) { return func() error { restored.Add(1); return nil }, nil }
			app.sessionSize = func(io.ReadCloser) (int, int, error) { return 189, 64, nil }
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			err := app.run(ctx, []string{"attach", "task-1", "--server", server.URL, "--token", "synthetic-session-token"})
			if err == nil || !strings.Contains(err.Error(), "acknowledgment changed") || reads.Load() != 0 || restored.Load() != 1 {
				t.Fatal("invalid ack did not fence input and restore the terminal")
			}
		})
	}
}

func TestSessionPipedInputKeepsBinaryProtocolWithoutResize(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("terminalResize") {
			t.Error("piped input negotiated terminal dimensions")
		}
		connection, err := (&websocket.Upgrader{Subprotocols: []string{sessionProtocol}}).Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer connection.Close()
		connection.WriteJSON(map[string]any{"type": "ready", "resize": true})
		kind, data, err := connection.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage || string(data) != "piped input" {
			t.Error("piped input did not retain its binary protocol")
		}
		connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, "done"), time.Now().Add(time.Second))
	}))
	defer server.Close()
	app, _, _ := testApplication()
	app.input = func() (io.ReadCloser, error) { return io.NopCloser(strings.NewReader("piped input")), nil }
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := app.run(ctx, []string{"attach", "task-1", "--server", server.URL, "--token", "synthetic-session-token"}); err != nil {
		t.Fatal(err)
	}
}

type gatedSessionInput struct {
	gate   <-chan struct{}
	reader io.Reader
	reads  *atomic.Int32
}

func (r *gatedSessionInput) Read(data []byte) (int, error) {
	<-r.gate
	r.reads.Add(1)
	return r.reader.Read(data)
}
func (r *gatedSessionInput) Close() error { return nil }

type sessionOutput struct {
	bytes.Buffer
	gate chan struct{}
	once sync.Once
}

func (w *sessionOutput) Write(data []byte) (int, error) {
	n, err := w.Buffer.Write(data)
	w.once.Do(func() { close(w.gate) })
	return n, err
}
func (w *sessionOutput) WriteString(value string) (int, error) { return w.Write([]byte(value)) }

func TestSessionAttachReadyGatesInputAndCtrlBracketOnlyDetaches(t *testing.T) {
	handshake, ready, closed := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var opened, reads, prepared, restored, forbidden atomic.Int32
	var received []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/api/tasks/task-1/session" || r.URL.Query().Has("token") || r.Header.Get("Authorization") != "Bearer synthetic-session-token" {
			forbidden.Add(1)
			w.WriteHeader(400)
			return
		}
		upgrader := websocket.Upgrader{Subprotocols: []string{sessionProtocol}}
		connection, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error("fixture upgrade failed")
			return
		}
		defer connection.Close()
		defer close(closed)
		close(handshake)
		<-ready
		if connection.WriteJSON(map[string]string{"type": "ready"}) != nil {
			return
		}
		if connection.WriteJSON(map[string]string{"type": "data", "data": "\x1b[31moriginal TTY\x1b[0m\r\n{\"type\":\"ready\"}\r"}) != nil {
			return
		}
		for {
			kind, data, err := connection.ReadMessage()
			if err != nil {
				break
			}
			if kind != websocket.BinaryMessage {
				t.Error("Session input was not raw binary")
			}
			received = append(received, data...)
		}
	}))
	defer server.Close()
	app, _, errOut := testApplication()
	output := &sessionOutput{gate: make(chan struct{})}
	app.out = output
	app.input = func() (io.ReadCloser, error) {
		opened.Add(1)
		return &gatedSessionInput{output.gate, strings.NewReader("actual input\x1dnever send"), &reads}, nil
	}
	app.prepareTerminal = func(io.ReadCloser) (func() error, error) {
		prepared.Add(1)
		return func() error { restored.Add(1); return nil }, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- app.run(ctx, []string{"attach", "task-1", "--server", server.URL, "--token", "synthetic-session-token"})
	}()
	select {
	case <-handshake:
	case <-ctx.Done():
		t.Fatal("no fixture handshake")
	}
	if opened.Load() != 0 || reads.Load() != 0 || prepared.Load() != 0 {
		t.Fatal("input/terminal touched before Ready")
	}
	close(ready)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	select {
	case <-closed:
	case <-ctx.Done():
		t.Fatal("socket was not detached")
	}
	if string(received) != "actual input" || opened.Load() != 1 || prepared.Load() != 1 || restored.Load() != 1 || forbidden.Load() != 0 {
		t.Fatal("Session detach changed input or lifecycle")
	}
	if output.String() != "\x1b[31moriginal TTY\x1b[0m\r\n{\"type\":\"ready\"}\r" {
		t.Fatal("TTY data was interpreted as a control packet or sanitized")
	}
	if strings.Contains(errOut.String(), "synthetic-session-token") {
		t.Fatal("Session token leaked")
	}
}

func TestSessionFailureNeverReadsBeforeReadyAndNeverPrintsTokenOrCloseReason(t *testing.T) {
	for _, mode := range []string{"unnegotiated", "before-ready", "auth-close", "bad-json", "bad-resize-null", "bad-resize-string", "ready-then-close"} {
		t.Run(mode, func(t *testing.T) {
			var opened, restored atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upgrader := websocket.Upgrader{}
				if mode != "unnegotiated" {
					upgrader.Subprotocols = []string{sessionProtocol}
				}
				connection, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer connection.Close()
				switch mode {
				case "before-ready":
					connection.WriteJSON(map[string]string{"type": "data", "data": "synthetic-session-token"})
				case "bad-json":
					connection.WriteMessage(websocket.TextMessage, []byte("synthetic-session-token"))
				case "bad-resize-null":
					connection.WriteJSON(map[string]any{"type": "ready", "resize": nil})
				case "bad-resize-string":
					connection.WriteJSON(map[string]any{"type": "ready", "resize": "true"})
				case "ready-then-close":
					connection.WriteJSON(map[string]string{"type": "ready"})
					connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4401, "synthetic-session-token private server detail"), time.Now().Add(time.Second))
				default:
					connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4401, "synthetic-session-token private server detail"), time.Now().Add(time.Second))
				}
				connection.ReadMessage()
			}))
			defer server.Close()
			app, out, errOut := testApplication()
			app.input = func() (io.ReadCloser, error) { opened.Add(1); return io.NopCloser(strings.NewReader("")), nil }
			app.prepareTerminal = func(io.ReadCloser) (func() error, error) { return func() error { restored.Add(1); return nil }, nil }
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			err := app.run(ctx, []string{"attach", "task-1", "--url", strings.Replace(server.URL, "http:", "ws:", 1) + "/api/tasks/task-1/session", "--token", "synthetic-session-token"})
			if err == nil || strings.Contains(err.Error(), "synthetic-session-token") || strings.Contains(err.Error(), "private server detail") || strings.Contains(out.String()+errOut.String(), "synthetic-session-token") {
				t.Fatal("Session failure leaked detail or appeared successful")
			}
			want := int32(0)
			if mode == "ready-then-close" {
				want = 1
			}
			if opened.Load() != want || restored.Load() != want {
				t.Fatal("terminal input/restoration did not follow Ready")
			}
		})
	}
}

func TestSessionURLAndCLIRejectCrossTaskOrControlMixing(t *testing.T) {
	for _, args := range [][]string{
		{"connect", "task-1", "--server", "https://example.test", "--token", "synthetic"},
		{"attach", "task-1", "--server", "https://example.test", "--token", "synthetic", "--once"},
		{"attach", "task-1", "--url", "wss://example.test/api/tasks/other/session", "--token", "synthetic"},
		{"attach", "task-1", "--url", "wss://example.test?token=private-token", "--token", "synthetic"},
		{"attach", "task-1", "--url", "wss://user:private-token@example.test", "--token", "synthetic"},
		{"attach", "task-1", "--url", "wss://example.test", "--server", "https://example.test", "--token", "synthetic"},
	} {
		app, _, _ := testApplication()
		if err := app.run(context.Background(), args); err == nil || strings.Contains(err.Error(), "private-token") {
			t.Fatal("invalid Session arguments accepted or credential echoed")
		}
	}
}

func TestSessionTerminalModesTrackLatestRemoteOutputAcrossFrames(t *testing.T) {
	for _, example := range []struct{ name, data, reset string }{
		{"mouse", "\x1b[?1000h\x1b[?1003h", "\x1b[?1003l"},
		{"mouse disabled", "\x1b[?1003h\x1b[?1000l", ""},
		{"mouse encoding", "\x1b[?1005;1006;1015;1016h", "\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l"},
		{"alt scroll paste focus", "\x1b[?1007;2004;1004h", "\x1b[?1007l\x1b[?2004l\x1b[?1004l"},
		{"paste remains", "\x1b[?1004;2004h\x1b[?1004l", "\x1b[?2004l"},
		{"alt enter", "\x1b[?1049h", "\x1b[?1049l"},
		{"alt latest disabled", "\x1b[?1049h\x1b[?1049l", ""},
		{"alt alias disabled", "\x1b[?1049h\x1b[?47l", ""},
		{"alt latest enabled", "\x1b[?1049l\x1b[?1049h", "\x1b[?1049l"},
		{"alt alias enabled", "\x1b[?47h\x1b[?1047h", "\x1b[?1047l"},
		{"cursor hidden", "\x1b[?25l", "\x1b[?25h"},
		{"cursor already shown", "\x1b[?25l\x1b[?25h", ""},
		{"cursor latest hidden", "\x1b[?25h\x1b[?25l", "\x1b[?25h"},
		{"cursor RIS reset", "\x1b[?25l\x1bc", ""},
		{"SGR color", "\x1b[31mred", "\x1b[0m"},
		{"SGR defaults", "\x1b[31m\x1b[39m\x1b[1;2m\x1b[22m", ""},
		{"SGR reset then enable", "\x1b[0;31m", "\x1b[0m"},
		{"SGR enable then reset", "\x1b[31;0m", ""},
		{"SGR black RGB", "\x1b[38;2;0;0;0m", "\x1b[0m"},
		{"SGR black palette", "\x1b[38;5;0m", "\x1b[0m"},
		{"SGR colon RGB", "\x1b[38:2::0:0:0m", "\x1b[0m"},
		{"SGR underline disabled", "\x1b[4:3m\x1b[4:0m", ""},
		{"SGR other defaults", "\x1b[12;20;51;53;58;5;0;60;73m\x1b[10;23;54;55;59;65;75m", ""},
		{"SGR default font", "\x1b[10m", ""},
		{"OSC plain content is opaque", "\x1b]0;[?1049h[31m\x1b\\\x1b[?2004h", "\x1b[?2004l"},
		{"unfinished OSC new escape", "\x1b]unfinished\x1b[?1003h", "\x1b[?1003l"},
		{"unfinished DCS new escape", "\x1bPunfinished\x1b[?1003h\x1b\\", "\x1b[?1003l"},
		{"C1 modes", "\u009b?1003;1006h\u009b?25l", "\x1b[?1003l\x1b[?1006l\x1b[?25h"},
		{"C1 SGR", "\u009b31m", "\x1b[0m"},
		{"C1 OSC termination", "\u009dtitle[?1003h\u009c\u009b?2004h", "\x1b[?2004l"},
		{"C1 cancels opaque string", "\u0090unfinished\u009b?1003h", "\x1b[?1003l"},
		{"ordinary Unicode is not C1", "工作帛 snow ☃", ""},
		{"keyboard extensions unknown", "\x1b[>1u\x1b[>4;2m", ""},
		{"invalid private mode", "\x1b[?1000;invalidh", ""},
		{"bounded CSI", "\x1b[?" + strings.Repeat("1000;", 200) + "1000h", ""},
		{"RIS already reset", "\x1b[?1049;2004h\x1b[31m\x1bc", ""},
		{"partial CSI", "\x1b[?1000h\x1b[?1006", "\x18\x1b[?1000l"},
		{"partial OSC", "\x1b[?2004h\x1b]unfinished", "\x1b\\\x1b[?2004l"},
	} {
		t.Run(example.name, func(t *testing.T) {
			var modes sessionTerminalModes
			for _, character := range example.data {
				modes.observe(string(character)) // Unicode packet frames, split inside ESC/CSI/ST.
			}
			var output bytes.Buffer
			if err := modes.cleanup(sessionTerminalOutput{&output, true}); err != nil || output.String() != example.reset {
				t.Fatalf("local reset = %q, want %q, error %v", output.String(), example.reset, err)
			}
			if len(modes.parameters) > 512 {
				t.Fatal("control sequence memory was unbounded")
			}
			output.Reset()
			if err := modes.cleanup(sessionTerminalOutput{&output, false}); err != nil || output.Len() != 0 {
				t.Fatal("non-TTY output received terminal repair bytes")
			}
		})
	}
}

type cleanupSessionOutput struct {
	bytes.Buffer
	observed    chan struct{}
	expected    string
	once        sync.Once
	failData    bool
	failReset   bool
	partialData bool
}

func (w *cleanupSessionOutput) Write(data []byte) (int, error) {
	if w.failReset && w.Buffer.Len() >= len(w.expected) {
		return 0, errors.New("synthetic private writer detail")
	}
	partial := w.partialData && w.Buffer.Len() == 0
	if partial {
		data = data[:len(w.expected)]
	}
	n, err := w.Buffer.Write(data)
	if w.Buffer.Len() >= len(w.expected) {
		w.once.Do(func() { close(w.observed) })
		if w.failData && w.Buffer.Len() == len(w.expected) {
			return n, errors.New("synthetic private writer detail")
		}
	}
	if partial {
		return n, nil // Exercise a short writer even without its own error.
	}
	return n, err
}

func (w *cleanupSessionOutput) WriteString(value string) (int, error) { return w.Write([]byte(value)) }

func TestSessionDisconnectRepairsOnlyLocalTerminalAndAlwaysRestoresTermios(t *testing.T) {
	const remoteData = "\x1b[?1000h\x1b[?1006;1007;1049;2004;1004h\x1b[?25l\x1b[31mremote nonce"
	const localReset = "\x1b[?1000l\x1b[?1006l\x1b[?1007l\x1b[?2004l\x1b[?1004l\x1b[?1049l\x1b[0m\x1b[?25h"
	for _, scenario := range []string{"detach", "socket-close", "socket-error", "packet-error", "cancel", "write-error", "partial-write", "repair-error", "restore-error", "non-TTY", "opaque-escape", "C1-UTF8"} {
		t.Run(scenario, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			data, reset := remoteData, localReset
			if scenario == "opaque-escape" {
				data, reset = "\x1b]unfinished\x1b[?1003h\x1b[?25l", "\x1b[?1003l\x1b[?25h"
			} else if scenario == "C1-UTF8" {
				data, reset = "帛\u009b?1003h\u009b?25l", "\x1b[?1003l\x1b[?25h"
			}
			output := &cleanupSessionOutput{observed: make(chan struct{}), expected: data, failData: scenario == "write-error", failReset: scenario == "repair-error"}
			if scenario == "partial-write" {
				output.expected, output.partialData = remoteData[:8], true
			}
			remoteReceipt := make(chan string, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upgrader := websocket.Upgrader{Subprotocols: []string{sessionProtocol}}
				connection, err := upgrader.Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer connection.Close()
				connection.SetReadDeadline(time.Now().Add(5 * time.Second))
				connection.WriteJSON(map[string]string{"type": "ready"})
				for _, frame := range []string{data[:9], data[9:]} {
					if connection.WriteJSON(map[string]string{"type": "data", "data": frame}) != nil {
						return
					}
				}
				select {
				case <-output.observed:
				case <-ctx.Done():
					return
				}
				switch scenario {
				case "socket-close", "repair-error", "restore-error", "non-TTY", "opaque-escape", "C1-UTF8":
					connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, "fixture done"), time.Now().Add(time.Second))
				case "socket-error":
					connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4401, "synthetic private server detail"), time.Now().Add(time.Second))
				case "packet-error":
					connection.WriteJSON(map[string]string{"type": "invalid"})
				case "cancel":
					cancel()
				}
				var inputs strings.Builder
				for {
					kind, data, err := connection.ReadMessage()
					if err != nil {
						break
					}
					if kind != websocket.BinaryMessage {
						t.Error("fixture received nonbinary application input")
					}
					inputs.Write(data)
				}
				remoteReceipt <- inputs.String()
			}))
			defer server.Close()
			app, _, errOut := testApplication()
			var restored, preparedOutput atomic.Int32
			input := ""
			if scenario == "detach" {
				input = "typed input\x1dnever resend"
			}
			app.input = func() (io.ReadCloser, error) {
				var reads atomic.Int32
				return &gatedSessionInput{output.observed, strings.NewReader(input), &reads}, nil
			}
			app.prepareTerminal = func(io.ReadCloser) (func() error, error) {
				return func() error {
					restored.Add(1)
					if scenario == "restore-error" {
						return errors.New("synthetic private termios detail")
					}
					return nil
				}, nil
			}
			// A synthetic terminal sink exercises the real WebSocket/Ready/exit
			// path. Production determines TTY status only from an actual os.File.
			err := app.attachSessionTerminal(ctx, options{taskID: "task-1", server: server.URL, token: "synthetic-session-token"}, func() sessionTerminalOutput {
				preparedOutput.Add(1)
				return sessionTerminalOutput{output, scenario != "non-TTY"}
			})
			wantError := scenario == "socket-error" || scenario == "packet-error" || scenario == "write-error" || scenario == "partial-write" || scenario == "repair-error" || scenario == "restore-error"
			if (err != nil) != wantError || err != nil && strings.Contains(err.Error(), "private") {
				t.Fatalf("disconnect error = %v", err)
			}
			wantOutput := data + reset
			if scenario == "non-TTY" || scenario == "repair-error" {
				wantOutput = remoteData
			}
			if scenario == "partial-write" {
				wantOutput = remoteData[:8] + "\x1b[?1000l"
			}
			if output.String() != wantOutput || restored.Load() != 1 || preparedOutput.Load() != 1 {
				t.Fatalf("local repair/restoration mismatch: output %q, restored %d", output.String(), restored.Load())
			}
			select {
			case received := <-remoteReceipt:
				wantInput := ""
				if scenario == "detach" {
					wantInput = "typed input"
				}
				if received != wantInput {
					t.Fatalf("local repair leaked to remote input: %q", received)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("fixture socket did not close")
			}
			if strings.Contains(errOut.String(), "synthetic-session-token") {
				t.Fatal("Session token leaked")
			}
		})
	}
}

func TestSessionBeforeReadyNeverPreparesOrRepairsLocalOutput(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{Subprotocols: []string{sessionProtocol}}
		connection, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer connection.Close()
		connection.WriteJSON(map[string]string{"type": "data", "data": "\x1b[?1003;1049h"})
		connection.SetReadDeadline(time.Now().Add(5 * time.Second))
		connection.ReadMessage()
	}))
	defer server.Close()
	app, output, _ := testApplication()
	var outputPrepared, inputOpened atomic.Int32
	app.input = func() (io.ReadCloser, error) { inputOpened.Add(1); return nil, errors.New("unexpected") }
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := app.attachSessionTerminal(ctx, options{taskID: "task-1", server: server.URL, token: "synthetic-session-token"}, func() sessionTerminalOutput {
		outputPrepared.Add(1)
		return sessionTerminalOutput{output, true}
	})
	if err == nil || outputPrepared.Load() != 0 || inputOpened.Load() != 0 || output.Len() != 0 {
		t.Fatal("terminal output or input touched before Ready")
	}
}

func TestSessionFileOutputNeverReceivesCleanupEscapes(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "terminal-output")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	output := localSessionTerminalOutput(file)
	if output.tty {
		t.Fatal("regular file was considered a terminal")
	}
	var modes sessionTerminalModes
	modes.observe("\x1b[?1003;1006;1049;2004h\x1b[31m")
	if err := modes.cleanup(output); err != nil {
		t.Fatal(err)
	}
	stat, err := file.Stat()
	if err != nil || stat.Size() != 0 {
		t.Fatal("file output acquired terminal cleanup bytes")
	}
}
