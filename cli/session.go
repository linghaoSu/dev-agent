package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/term"
)

const sessionProtocol = "ci-agent-terminal.v1"

// sessionReadyTimeout bounds the wait for the first frame. AX cold starts can
// exceed a minute before Ready, so it matches the web proxy's 15m read timeout.
var sessionReadyTimeout = 15 * time.Minute

// This is an output-side boundary: input raw mode alone does not make a pipe or
// file a terminal. The explicit boundary also lets fixtures simulate a terminal
// without borrowing the user's TTY.
type sessionTerminalOutput struct {
	writer io.Writer
	tty    bool
}

func localSessionTerminalOutput(writer io.Writer) sessionTerminalOutput {
	file, ok := writer.(*os.File)
	return sessionTerminalOutput{writer, ok && term.IsTerminal(int(file.Fd()))}
}

// Observe only bytes successfully written after Ready. This is deliberately not
// a terminal emulator: keyboard protocol stacks (for example Kitty CSI u and
// modifyOtherKeys), saved cursor state and pre-existing local modes are unknown.
// ponytail: Extend the mode inventory only when a supported agent needs another
// protocol. Only restore an observed hidden cursor; never enable modes or send
// these local repairs over the WebSocket.
type sessionTerminalModes struct {
	state        byte
	osc          bool
	parameters   []byte
	overflow     bool
	enabled      map[int]bool
	attributes   uint32
	cursorHidden bool
}

var sessionResetModes = [...]int{9, 1000, 1001, 1002, 1003, 1005, 1006, 1015, 1016, 1007, 2004, 1004, 47, 1047, 1049}

func (m *sessionTerminalModes) observe(data string) {
	for _, b := range data {
		// Packet data is Unicode. Recognize UTF-8 C1 controls without treating
		// the same byte inside an ordinary multibyte character as a control.
		switch b {
		case 0x9b:
			m.state, m.parameters, m.overflow = 2, m.parameters[:0], false
			continue
		case 0x90, 0x98, 0x9d, 0x9e, 0x9f:
			m.state, m.osc = 3, b == 0x9d
			continue
		case 0x9c:
			m.state = 0
			continue
		}
		if m.state == 4 {
			m.state = 1 // ESC cancels the old string and starts a fresh escape.
		}
		switch m.state {
		case 0:
			if b == 0x1b {
				m.state = 1
			}
		case 1:
			switch b {
			case '[':
				m.state, m.parameters, m.overflow = 2, m.parameters[:0], false
			case ']', 'P', 'X', '^', '_':
				m.state, m.osc = 3, b == ']'
			case 'c': // RIS already restored these modes on the local terminal.
				m.state, m.enabled, m.attributes, m.cursorHidden = 0, nil, 0, false
			case 0x1b:
			default:
				m.state = 0
			}
		case 2:
			switch {
			case b == 0x1b:
				m.state = 1
			case b == 0x18 || b == 0x1a:
				m.state = 0
			case b >= 0x40 && b <= 0x7e:
				if !m.overflow {
					m.sequence(string(m.parameters), byte(b))
				}
				m.state = 0
			case b >= 0x20 && b <= 0x3f:
				if len(m.parameters) < 512 {
					m.parameters = append(m.parameters, byte(b))
				} else {
					m.overflow = true
				}
			}
		case 3: // Content stays opaque until termination or a new ESC sequence.
			if b == 0x1b {
				m.state = 4
			} else if b == 0x18 || b == 0x1a || m.osc && b == 7 {
				m.state = 0
			}
		}
	}
}

func (m *sessionTerminalModes) sequence(parameters string, final byte) {
	if final == 'm' && !strings.HasPrefix(parameters, "?") {
		m.sgr(parameters)
		return
	}
	if (final != 'h' && final != 'l') || !strings.HasPrefix(parameters, "?") {
		return
	}
	parts := strings.Split(parameters[1:], ";")
	values := make([]int, len(parts))
	for i, part := range parts {
		if part == "" || strings.IndexFunc(part, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
			return
		}
		n, err := strconv.Atoi(part)
		if err != nil {
			return
		}
		values[i] = n
	}
	if m.enabled == nil {
		m.enabled = make(map[int]bool)
	}
	for _, n := range values {
		if n == 25 {
			m.cursorHidden = final == 'l'
			continue
		}
		for _, known := range sessionResetModes {
			if n != known {
				continue
			}
			// These select one buffer/tracking protocol, rather than independent
			// flags. A later reset returns to normal even using another alias.
			if n == 47 || n == 1047 || n == 1049 {
				delete(m.enabled, 47)
				delete(m.enabled, 1047)
				delete(m.enabled, 1049)
			}
			if n == 9 || n >= 1000 && n <= 1003 {
				for _, tracking := range []int{9, 1000, 1001, 1002, 1003} {
					delete(m.enabled, tracking)
				}
			}
			m.enabled[n] = final == 'h'
		}
	}
}

func (m *sessionTerminalModes) sgr(parameters string) {
	parts := strings.Split(parameters, ";")
	for i := 0; i < len(parts); i++ {
		part := strings.Split(parts[i], ":")
		n := 0
		if part[0] != "" {
			var err error
			n, err = strconv.Atoi(part[0])
			if err != nil || n < 0 {
				return
			}
		}
		switch {
		case n == 0:
			m.attributes = 0
		case n >= 1 && n <= 9:
			if n == 4 && len(part) > 1 && part[1] == "0" {
				m.attributes &^= 1 << 3
			} else {
				m.attributes |= 1 << (n - 1)
			}
		case n == 21:
			m.attributes |= 1 << 3
		case n == 10:
			m.attributes &^= 1 << 11
		case n >= 11 && n <= 19:
			m.attributes |= 1 << 11
		case n == 20:
			m.attributes |= 1 << 2
		case n == 22:
			m.attributes &^= 3
		case n == 23:
			m.attributes &^= 1 << 2
		case n == 24:
			m.attributes &^= 1 << 3
		case n == 25:
			m.attributes &^= 3 << 4
		case n >= 27 && n <= 29:
			m.attributes &^= 1 << (n - 21)
		case n >= 30 && n <= 38 || n >= 90 && n <= 97:
			m.attributes |= 1 << 9
		case n == 39:
			m.attributes &^= 1 << 9
		case n >= 40 && n <= 48 || n >= 100 && n <= 107:
			m.attributes |= 1 << 10
		case n == 49:
			m.attributes &^= 1 << 10
		case n == 51 || n == 52:
			m.attributes |= 1 << 12
		case n == 54:
			m.attributes &^= 1 << 12
		case n == 53:
			m.attributes |= 1 << 13
		case n == 55:
			m.attributes &^= 1 << 13
		case n == 58:
			m.attributes |= 1 << 14
		case n == 59:
			m.attributes &^= 1 << 14
		case n >= 60 && n <= 64:
			m.attributes |= 1 << 15
		case n == 65:
			m.attributes &^= 1 << 15
		case n == 73 || n == 74:
			m.attributes |= 1 << 16
		case n == 75:
			m.attributes &^= 1 << 16
		}
		if (n == 38 || n == 48 || n == 58) && len(part) == 1 && i+1 < len(parts) {
			// RGB zeroes and palette indexes are colors, not SGR reset codes.
			if parts[i+1] == "2" {
				i += 4
			} else if parts[i+1] == "5" {
				i += 2
			}
		}
	}
}

func (m *sessionTerminalModes) cleanup(output sessionTerminalOutput) error {
	if !output.tty {
		return nil
	}
	var reset strings.Builder
	// Finish a remote-owned partial control string before issuing local repairs.
	// Otherwise an OSC/DCS could swallow the reset and the next shell prompt.
	if m.state == 3 || m.state == 4 {
		reset.WriteString("\x1b\\")
	} else if m.state != 0 {
		reset.WriteByte(0x18)
	}
	for _, n := range sessionResetModes {
		if m.enabled[n] {
			fmt.Fprintf(&reset, "\x1b[?%dl", n)
		}
	}
	if m.attributes != 0 {
		reset.WriteString("\x1b[0m")
	}
	if m.cursorHidden {
		reset.WriteString("\x1b[?25h")
	}
	if reset.Len() == 0 {
		return nil
	}
	n, err := io.WriteString(output.writer, reset.String())
	if err == nil && n != reset.Len() {
		return io.ErrShortWrite
	}
	return err
}

func sessionWebSocketURL(opts options) (string, error) {
	if !validSecret(opts.token) {
		return "", errors.New("invalid Session token")
	}
	var base *url.URL
	if opts.sessionURL != "" {
		parsed, err := url.Parse(opts.sessionURL)
		if err != nil || parsed == nil || (parsed.Scheme != "ws" && parsed.Scheme != "wss") || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Opaque != "" {
			return "", errors.New("--url must be an absolute WS(S) URL without credentials, query or fragment")
		}
		if parsed.RawPath != "" || strings.Contains(parsed.Path, "//") || strings.Contains(parsed.Path, "..") || (parsed.Path != "" && parsed.Path != "/" && !strings.HasSuffix(parsed.Path, "/api/tasks/"+opts.taskID+"/session")) {
			return "", errors.New("Session URL must refer to this task")
		}
		base = parsed
	} else {
		client, err := newAPIClient(opts.server)
		if err != nil {
			return "", err
		}
		copy := *client.base
		base = &copy
		if base.Scheme == "https" {
			base.Scheme = "wss"
		} else {
			base.Scheme = "ws"
		}
	}
	// This matches the Session route advertised by the console and Node client.
	if opts.sessionURL == "" || base.Path == "" || base.Path == "/" {
		base.Path = strings.TrimRight(base.Path, "/") + "/api/tasks/" + opts.taskID + "/session"
	}
	base.RawPath = ""
	// The token goes in the Authorization header (sessionAttachHeader), never
	// the URL, which proxies and server access logs record.
	base.RawQuery = ""
	return base.String(), nil
}

// The one-time attach token as `Authorization: Bearer`. The server accepts it
// there (and still in `?token=` for browser links and older clients).
func sessionAttachHeader(token string) http.Header {
	return http.Header{"Authorization": {"Bearer " + token}}
}

func prepareSessionTerminal(input io.ReadCloser) (func() error, error) {
	file, ok := input.(*os.File)
	if !ok || !term.IsTerminal(int(file.Fd())) {
		return func() error { return nil }, nil
	}
	fd := int(file.Fd())
	state, err := term.MakeRaw(fd)
	if err != nil {
		return nil, errors.New("cannot enter raw terminal mode")
	}
	if err := flushSessionInput(fd); err != nil {
		term.Restore(fd, state)
		return nil, errors.New("cannot discard terminal input queued before Ready")
	}
	return func() error { return term.Restore(fd, state) }, nil
}

func sessionCloseError(err error) error {
	var closeError *websocket.CloseError
	if errors.As(err, &closeError) {
		if closeError.Code == websocket.CloseNormalClosure || closeError.Code == websocket.CloseGoingAway {
			return nil
		}
		return fmt.Errorf("Session disconnected (code %d); generate a new token to reconnect", closeError.Code)
	}
	return errors.New("Session connection ended unexpectedly; generate a new token to reconnect")
}

func (a *application) attachSession(ctx context.Context, opts options) (returned error) {
	return a.attachSessionTerminal(ctx, opts, func() sessionTerminalOutput { return localSessionTerminalOutput(a.out) })
}

func (a *application) attachSessionTerminal(ctx context.Context, opts options, prepareOutput func() sessionTerminalOutput) (returned error) {
	address, err := sessionWebSocketURL(opts)
	if err != nil {
		return err
	}
	wantResize := (localSessionTerminalOutput(a.out).tty && term.IsTerminal(int(os.Stdin.Fd()))) || a.sessionSize != nil
	if wantResize {
		parsed, err := url.Parse(address)
		if err != nil {
			return errors.New("invalid Session address")
		}
		query := parsed.Query()
		query.Set("terminalResize", "1")
		parsed.RawQuery = query.Encode()
		address = parsed.String()
	}
	dialer := websocket.Dialer{HandshakeTimeout: 15 * time.Second, Subprotocols: []string{sessionProtocol}}
	connection, response, err := dialer.DialContext(ctx, address, sessionAttachHeader(opts.token))
	if err != nil {
		if response != nil && response.Body != nil {
			response.Body.Close()
		}
		// Neither the URL, token, server close reason nor a raw transport error is printed.
		return errors.New("Session connection failed; confirm the server address and generate a new token")
	}
	defer connection.Close()
	if connection.Subprotocol() != sessionProtocol {
		return errors.New("server does not confirm Session readiness; update the deployment before reconnecting")
	}
	connection.SetReadLimit(8 * 1024 * 1024)
	connection.SetReadDeadline(time.Now().Add(sessionReadyTimeout))
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() { <-ctx.Done(); connection.Close() }()
	fmt.Fprintln(a.errOut, "Preparing Session terminal; input is disabled until Ready.")
	ready := false
	var modes sessionTerminalModes
	var output sessionTerminalOutput
	inputErrors := make(chan error, 1)
	var resizeEnabled bool
	var pendingMutex sync.Mutex
	var pendingResize *sessionGeometry
	resizeAcknowledged := make(chan struct{}, 1)
	var writerDone chan struct{}
	for {
		kind, body, err := connection.ReadMessage()
		if err != nil {
			select {
			case inputErr := <-inputErrors:
				return inputErr
			default:
			}
			if ctx.Err() != nil {
				return nil
			}
			return sessionCloseError(err)
		}
		var packet struct {
			Type     string          `json:"type"`
			Data     *string         `json:"data"`
			Resize   json.RawMessage `json:"resize"`
			Sequence uint64          `json:"sequence"`
			Cols     int             `json:"cols"`
			Rows     int             `json:"rows"`
		}
		if kind != websocket.TextMessage || json.Unmarshal(body, &packet) != nil {
			return errors.New("invalid Session terminal packet")
		}
		if !ready {
			if packet.Type != "ready" || packet.Data != nil || (len(packet.Resize) != 0 && string(packet.Resize) != "true" && string(packet.Resize) != "false") {
				return errors.New("Session output arrived before Ready")
			}
			ready = true
			resizeEnabled = wantResize && string(packet.Resize) == "true"
			connection.SetReadDeadline(time.Time{})
			open := a.input
			if open == nil {
				open = openStdinCopy
			}
			input, err := open()
			if err != nil || input == nil {
				return errors.New("cannot open Session terminal input")
			}
			defer input.Close()
			prepare := a.prepareTerminal
			if prepare == nil {
				prepare = prepareSessionTerminal
			}
			restore, err := prepare(input)
			if err != nil {
				return err
			}
			output = prepareOutput()
			defer func() {
				cancel()
				connection.Close()
				if writerDone != nil {
					<-writerDone
				}
				if err := modes.cleanup(output); err != nil && returned == nil {
					returned = errors.New("cannot restore local terminal display modes")
				}
				if err := restore(); err != nil && returned == nil {
					returned = errors.New("cannot restore local terminal mode")
				}
			}()
			resizeSignals := make(chan os.Signal, 1)
			if resizeEnabled {
				signal.Notify(resizeSignals, syscall.SIGWINCH)
				defer signal.Stop(resizeSignals)
			}
			if !resizeEnabled {
				fmt.Fprintln(a.errOut, "Session ready. Ctrl-] detaches without stopping its process.")
			}
			writerDone = make(chan struct{})
			go func() {
				defer close(writerDone)
				fail := func(message string) {
					select {
					case inputErrors <- errors.New(message):
					default:
					}
					connection.Close()
				}
				size := a.sessionSize
				if size == nil {
					size = func(reader io.ReadCloser) (int, int, error) {
						file, ok := reader.(*os.File)
						if !ok {
							return 0, 0, errors.New("input is not a terminal")
						}
						return term.GetSize(int(file.Fd()))
					}
				}
				var last sessionGeometry
				resize := func() bool {
					cols, rows, err := size(input)
					if err != nil || cols < 2 || cols > 500 || rows < 2 || rows > 400 {
						fail("Cannot confirm local terminal dimensions; reconnect after resizing the window")
						return false
					}
					if last.Cols == cols && last.Rows == rows {
						return true
					}
					geometry := sessionGeometry{Sequence: last.Sequence + 1, Cols: cols, Rows: rows}
					pendingMutex.Lock()
					pendingResize = &geometry
					pendingMutex.Unlock()
					connection.SetWriteDeadline(time.Now().Add(10 * time.Second))
					if err := connection.WriteJSON(struct {
						Type string `json:"type"`
						sessionGeometry
					}{"resize", geometry}); err != nil {
						fail("Session resize delivery was not confirmed; it is not resent")
						return false
					}
					timer := time.NewTimer(30 * time.Second)
					defer timer.Stop()
					select {
					case <-resizeAcknowledged:
						last = geometry
						return true
					case <-ctx.Done():
						return false
					case <-timer.C:
						fail("Session resize was not confirmed; reconnect before entering input")
						return false
					}
				}
				if resizeEnabled && !resize() {
					return
				}
				if resizeEnabled {
					if file, ok := input.(*os.File); ok && term.IsTerminal(int(file.Fd())) {
						if err := flushSessionInput(int(file.Fd())); err != nil {
							fail("Cannot discard input queued before terminal resize confirmation")
							return
						}
					}
				}
				chunks := make(chan []byte)
				readErrors := make(chan error, 1)
				go func() {
					buffer := make([]byte, 4096)
					for {
						n, readErr := input.Read(buffer)
						if ctx.Err() != nil {
							return
						}
						if n > 0 {
							select {
							case chunks <- bytes.Clone(buffer[:n]):
							case <-ctx.Done():
								return
							}
						}
						if readErr != nil {
							readErrors <- readErr
							return
						}
					}
				}()
				for {
					var chunk []byte
					select {
					case <-ctx.Done():
						return
					case <-resizeSignals:
						if !resize() {
							return
						}
						continue
					case readErr := <-readErrors:
						if readErr != io.EOF {
							fail("Session input unavailable")
							return
						}
						readErrors = nil // EOF leaves the output and resize observation active.
						continue
					case chunk = <-chunks:
					}
					// A queued window change precedes the next terminal input frame.
					select {
					case <-resizeSignals:
						if !resize() {
							return
						}
					default:
					}
					n := len(chunk)
					if n > 0 {
						detach := bytes.IndexByte(chunk, 0x1d)
						if detach >= 0 {
							chunk = chunk[:detach]
						}
						if len(chunk) > 0 {
							connection.SetWriteDeadline(time.Now().Add(10 * time.Second))
							if err := connection.WriteMessage(websocket.BinaryMessage, chunk); err != nil {
								inputErrors <- errors.New("Session input delivery was not confirmed; input is not resent")
								connection.Close()
								return
							}
						}
						if detach >= 0 {
							inputErrors <- nil
							connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, "Client detached"), time.Now().Add(time.Second))
							connection.Close()
							return
						}
					}
				}
			}()
			continue
		}
		if packet.Type == "resized" {
			var fields map[string]json.RawMessage
			if json.Unmarshal(body, &fields) != nil || len(fields) != 4 {
				return errors.New("Session resize acknowledgment changed; reconnect before entering input")
			}
			pendingMutex.Lock()
			valid := resizeEnabled && packet.Data == nil && pendingResize != nil &&
				packet.Sequence == pendingResize.Sequence && packet.Cols == pendingResize.Cols && packet.Rows == pendingResize.Rows
			if valid {
				pendingResize = nil
			}
			pendingMutex.Unlock()
			if !valid {
				return errors.New("Session resize acknowledgment changed; input is not resent")
			}
			if packet.Sequence == 1 {
				fmt.Fprintln(a.errOut, "Session ready. Ctrl-] detaches without stopping its process.")
			}
			resizeAcknowledged <- struct{}{}
			continue
		}
		if packet.Type != "data" || packet.Data == nil {
			return errors.New("invalid Session terminal packet")
		}
		n, err := io.WriteString(output.writer, *packet.Data)
		if output.tty && n > 0 && n <= len(*packet.Data) {
			modes.observe((*packet.Data)[:n])
		}
		if err != nil || n != len(*packet.Data) {
			return errors.New("cannot write Session terminal output")
		}
	}
}

type sessionGeometry struct {
	Sequence uint64 `json:"sequence"`
	Cols     int    `json:"cols"`
	Rows     int    `json:"rows"`
}
