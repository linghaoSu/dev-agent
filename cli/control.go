package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const maxControlTextBytes = 8 * 1024

// Connect runs runControlInput in a separate goroutine alongside its watcher.
// Closing input finishes only this worker; only the caller owns watch lifetime.
type controlLine struct {
	text string
	err  error
}

type controlGrant struct {
	token, scope, taskID string
	expires              time.Time
}

type controlState struct {
	taskID, mode string
	epoch        int
	authorized   bool
}

type controlIntent struct {
	Kind          string  `json:"kind"`
	OpID          string  `json:"opId"`
	ObservedEpoch int     `json:"observedEpoch"`
	ConnectionID  string  `json:"connectionId"`
	Text          *string `json:"text,omitempty"`
	withdrawal    bool
}

type controlOperation struct {
	taskID, opID, kind, phase string
	reason                    string
	epoch                     int
}

type controlCallbacks struct {
	pair    func(context.Context) (controlGrant, error)
	state   func(context.Context, controlGrant, string) (controlState, error)
	post    func(context.Context, controlGrant, controlIntent) error
	observe func(context.Context, controlGrant, string) (controlOperation, error)
	// Optional lazy local metadata; it never stores or supplies authorization.
	store *controlLocalStore
	now   func() time.Time
	wait  func(context.Context, time.Duration) error
	newID func() (string, error)
	// Notices contain fixed public messages only, never input or authorization.
	notice func(string)
	detach func()
}

// readControlLines does not spawn or close a reader. The owner must unblock its
// own reader on detach (for example by closing an owned pipe/duplicated stdin).
// This keeps an uncancellable read from holding up the watcher or coordinator.
//
// A line longer than 8 KiB is reported once as an error and its remaining
// bytes are skipped up to the next newline; reading then continues, so the
// following lines (including /return and /detach) are still delivered. Only a
// read failure ends the reader.
func readControlLines(ctx context.Context, input io.Reader, output chan<- controlLine) {
	defer close(output)
	send := func(line controlLine) bool {
		select {
		case output <- line:
			return true
		case <-ctx.Done():
			return false
		}
	}
	tooLong := controlLine{err: errors.New("control input line exceeds 8 KiB and was ignored")}
	reader := bufio.NewReader(input)
	var line []byte
	skipping := false
	for {
		chunk, err := reader.ReadSlice('\n')
		ended := len(chunk) > 0 && chunk[len(chunk)-1] == '\n'
		if !skipping {
			// Same bound as the former bufio.Scanner: 8 KiB of text plus "\r\n".
			if len(line)+len(chunk) > maxControlTextBytes+2 {
				skipping, line = true, line[:0]
			} else {
				line = append(line, chunk...)
			}
		}
		if ended || (errors.Is(err, io.EOF) && (skipping || len(line) > 0)) {
			if skipping {
				if !send(tooLong) {
					return
				}
			} else {
				text := strings.TrimSuffix(strings.TrimSuffix(string(line), "\n"), "\r")
				if !send(controlLine{text: text}) {
					return
				}
			}
			skipping, line = false, line[:0]
		}
		switch {
		case err == nil, errors.Is(err, bufio.ErrBufferFull):
			continue
		case errors.Is(err, io.EOF):
			return
		default:
			send(controlLine{err: errors.New("cannot read control input")})
			return
		}
	}
}

// runControlInput never starts authorization, reads control state, sends an
// intent, or injects continuation until an actual nonblank input line arrives.
// EOF and cancellation are detach-only. /return is the sole return operation.
// New text received while an action is pending is explicitly not queued.
func runControlInput(ctx context.Context, taskID string, lines <-chan controlLine, callbacks controlCallbacks) error {
	if !validIdentifier(taskID) || callbacks.pair == nil || callbacks.state == nil || callbacks.post == nil || callbacks.observe == nil {
		return errors.New("control input configuration unavailable")
	}
	if callbacks.now == nil {
		callbacks.now = time.Now
	}
	if callbacks.wait == nil {
		callbacks.wait = waitFor
	}
	if callbacks.newID == nil {
		callbacks.newID = randomControlID
	}
	if callbacks.notice == nil {
		callbacks.notice = func(string) {}
	}
	var notices sync.Mutex
	notice := callbacks.notice
	callbacks.notice = func(message string) { notices.Lock(); defer notices.Unlock(); notice(message) }
	workerCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	var active <-chan error
	var pendingReturn chan struct{}
	session := controlInputSession{taskID: taskID, callbacks: callbacks, usedIDs: make(map[string]bool)}
	defer func() { session.local.close() }()
	join := func() {
		cancel()
		if active != nil {
			<-active
		}
	}
	finish := func(err error) error {
		active = nil
		if err == nil && session.completionNotice != "" {
			callbacks.notice(session.completionNotice)
		}
		return err
	}
	for {
		if lines == nil && active == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			join()
			return ctx.Err()
		case err := <-active:
			if err := finish(err); err != nil {
				return err
			}
		case line, ok := <-lines:
			if ctx.Err() != nil {
				join()
				return ctx.Err()
			}
			if !ok {
				lines = nil
				continue
			}
			if line.err != nil {
				join()
				return line.err
			}
			trimmed := trimControlSpace(line.text)
			if trimmed == "" {
				continue
			}
			if trimmed == "/detach" {
				join()
				if callbacks.detach != nil {
					callbacks.detach()
				}
				return nil
			}
			// A completed acknowledgement takes precedence over the next line,
			// even when both channel receives become ready together.
			if active != nil {
				select {
				case err := <-active:
					if err := finish(err); err != nil {
						return err
					}
				default:
				}
			}
			if active != nil {
				if trimmed == "/return" {
					select {
					case pendingReturn <- struct{}{}:
						callbacks.notice("Control is pending; checking whether the original takeover can be withdrawn.")
					default:
						callbacks.notice("A return request is already waiting for the current operation.")
					}
					continue
				}
				callbacks.notice("Control is pending; this line was not sent. Enter it again after confirmation.")
				continue
			}
			if trimmed != "/return" && !validControlText(line.text) {
				return errors.New("control input must be valid UTF-8 text of at most 8 KiB without control characters")
			}
			done := make(chan error, 1)
			pendingReturn = make(chan struct{}, 1)
			active = done
			go func(text string, returns <-chan struct{}) { done <- session.handle(workerCtx, text, returns) }(line.text, pendingReturn)
		}
	}
}

type controlInputSession struct {
	taskID, connectionID string
	completionNotice     string
	grant                controlGrant
	callbacks            controlCallbacks
	usedIDs              map[string]bool
	local                *controlLocalSession
}

func (s *controlInputSession) freshID() (string, error) {
	value, err := s.callbacks.newID()
	if err != nil || !validControlID(value) || s.usedIDs[value] {
		return "", errors.New("cannot create a unique control operation identity")
	}
	s.usedIDs[value] = true
	return value, nil
}

func (s *controlInputSession) handle(ctx context.Context, text string, returns <-chan struct{}) error {
	s.completionNotice = ""
	if ctx.Err() != nil {
		return ctx.Err()
	}
	returning := trimControlSpace(text) == "/return"
	if s.local == nil && s.callbacks.store != nil {
		local, err := s.callbacks.store.open(returning)
		if errors.Is(err, errControlLocalBusy) {
			s.callbacks.notice("Another local CLI is using this task connection; this line was not sent. Watching continues.")
			return nil
		}
		if err != nil {
			return err
		}
		if local == nil {
			s.callbacks.notice("This connection has no human control to return.")
			return nil
		}
		s.local, s.connectionID = local, local.state.ConnectionID
		if s.connectionID != "" {
			s.usedIDs[s.connectionID] = true
		}
		if local.state.Pending != nil {
			s.usedIDs[local.state.Pending.OpID] = true
		}
		if s.connectionID == "" {
			id, idErr := s.freshID()
			if idErr != nil {
				return idErr
			}
			if err := local.save(controlLocalState{Version: 1, ConnectionID: id}); err != nil {
				return err
			}
			s.connectionID = id
		}
	}
	if s.grant.token == "" {
		if returning && s.connectionID == "" {
			s.callbacks.notice("This connection has no human control to return.")
			return nil
		}
		grant, err := s.callbacks.pair(ctx)
		if err != nil {
			return errors.New("control authorization was not obtained; input was not sent")
		}
		if grant.scope != "task:control" || grant.taskID != s.taskID || !validSecret(grant.token) || !s.callbacks.now().Before(grant.expires) {
			return errors.New("invalid independent task control authorization; input was not sent")
		}
		s.grant = grant
		if s.connectionID == "" {
			var idErr error
			s.connectionID, idErr = s.freshID()
			if idErr != nil {
				return idErr
			}
			if s.local != nil {
				if err := s.local.save(controlLocalState{Version: 1, ConnectionID: s.connectionID}); err != nil {
					return err
				}
			}
		}
	}
	if !s.callbacks.now().Before(s.grant.expires) {
		return errors.New("control authorization expired; input was not sent")
	}
	if s.local != nil && s.local.state.Pending != nil {
		s.callbacks.notice("A previous control acknowledgement is unresolved; observing its original operation. This line was not sent.")
		return s.observeOperation(ctx, *s.local.state.Pending, returns, returning)
	}
	state, err := s.callbacks.state(ctx, s.grant, s.connectionID)
	if err != nil || !validControlState(state, s.taskID) {
		return errors.New("control state unavailable; input was not sent")
	}
	if !state.authorized {
		return errors.New("another connection owns task control; input was not sent")
	}
	if returning && state.mode == "AUTO" {
		s.callbacks.notice("The original task already has automatic control.")
		return nil
	}
	if state.mode != "AUTO" && state.mode != "HUMAN" {
		return errors.New("a previous control operation is unresolved; input was not sent")
	}
	if state.mode == "AUTO" && !returning {
		select {
		case <-returns:
			s.callbacks.notice("Takeover canceled before the request was sent.")
			return nil
		default:
		}
	}
	opID, err := s.freshID()
	if err != nil {
		return err
	}
	intent := controlIntent{Kind: "input", OpID: opID, ObservedEpoch: state.epoch, ConnectionID: s.connectionID, Text: &text}
	kind, epoch := "input", state.epoch
	if returning {
		intent.Kind, intent.Text, kind = "return", nil, "return"
	} else if state.mode == "AUTO" {
		kind, epoch = "takeover", epoch+1
		if !validControlEpoch(epoch) {
			return errors.New("control epoch unavailable; input was not sent")
		}
	}
	encoded, _ := json.Marshal(intent)
	hash := sha256.Sum256(encoded)
	pending := controlLocalPending{OpID: opID, Kind: kind, Epoch: epoch, PayloadHash: hex.EncodeToString(hash[:])}
	if s.local != nil {
		if err := s.local.save(controlLocalState{Version: 1, ConnectionID: s.connectionID, Pending: &pending}); err != nil {
			return err
		}
	}
	if err := s.callbacks.post(ctx, s.grant, intent); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var rejection *apiError
		if errors.As(err, &rejection) && rejection.status >= 400 && rejection.status < 500 {
			// Every server-side 4xx is raised before the operation is stored, so
			// the pending record names an operation that will never exist.
			if s.local != nil {
				if err := s.local.save(controlLocalState{Version: 1, ConnectionID: s.connectionID}); err != nil {
					return err
				}
			}
			return errors.New("server rejected the control operation; input was not resent")
		}
		s.callbacks.notice("Control acknowledgement is uncertain; observing the original operation without resending input.")
	}
	return s.observeOperation(ctx, pending, returns, false)
}

// observeOperation polls the saved operation until its outcome is definite.
// Conflicts, missing receipts and unavailable reads are expected while the
// original task changes mode (a return can take about a minute), so they keep
// polling. Only an expired or revoked authorization, a REJECTED operation or
// an inconsistent receipt ends observation; the operation is never resent.
func (s *controlInputSession) observeOperation(ctx context.Context, pending controlLocalPending, returns <-chan struct{}, withdrawing bool) error {
	target := "HUMAN"
	waiting := "等待服务端确认接管…"
	switch pending.Kind {
	case "return":
		target, waiting = "AUTO", "等待服务端确认交还…"
	case "input":
		waiting = "等待服务端确认输入…"
	}
	for polls := 1; ; polls++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !s.callbacks.now().Before(s.grant.expires) {
			return errControlObservationUnauthorized
		}
		select {
		case <-returns:
			withdrawing = true
		default:
		}
		operation, err := s.callbacks.observe(ctx, s.grant, pending.OpID)
		if err != nil {
			if err := controlObservationFailure(err); err != nil {
				return err
			}
		} else {
			if operation.taskID != s.taskID || operation.opID != pending.OpID || operation.kind != pending.Kind || operation.epoch != pending.Epoch || !validControlPhase(operation.phase) {
				return errors.New("invalid control acknowledgement; the operation was not resent")
			}
			if operation.phase == "REJECTED" {
				if operation.reason == "withdrawn_by_requester" {
					return s.confirmTakeoverWithdrawal()
				}
				if s.local != nil {
					if err := s.local.save(controlLocalState{Version: 1, ConnectionID: s.connectionID}); err != nil {
						return err
					}
				}
				s.completionNotice = "Control operation was rejected; it was not acknowledged and input was not resent."
				if pending.Kind == "takeover" {
					s.completionNotice = "Takeover was rejected; this connection did not obtain human control. Input was not resent."
				}
				return nil
			}
			if operation.phase == "ACKNOWLEDGED" {
				current, readErr := s.callbacks.state(ctx, s.grant, s.connectionID)
				if readErr != nil {
					if err := controlObservationFailure(readErr); err != nil {
						return err
					}
				} else if !validControlState(current, s.taskID) || current.epoch != pending.Epoch || !current.authorized && pending.Kind != "return" {
					return errors.New("control connection changed; the operation was not resent")
				} else if current.mode == target {
					if withdrawing && pending.Kind == "takeover" {
						s.callbacks.notice("Takeover already started. Enter /return again to return human control.")
					}
					// The exact return operation can be acknowledged before the
					// original task completes. Completion disables further input,
					// but AUTO at this epoch still proves that return succeeded.
					if s.local != nil {
						if err := s.local.save(controlLocalState{Version: 1, ConnectionID: s.connectionID}); err != nil {
							return err
						}
					}
					if pending.Kind == "return" {
						s.completionNotice = "Control returned to the original task."
					} else {
						s.completionNotice = "Human input acknowledged on this task connection."
					}
					return nil
				}
			}
			if withdrawing {
				withdrawing = false
				if s.withdrawPendingTakeover(ctx, pending, operation.phase) {
					return s.confirmTakeoverWithdrawal()
				}
			}
		}
		if polls%10 == 0 {
			s.callbacks.notice(waiting)
		}
		if err := s.callbacks.wait(ctx, time.Second); err != nil {
			return errors.New("control observation stopped; the operation was not resent")
		}
	}
}

func (s *controlInputSession) withdrawPendingTakeover(ctx context.Context, pending controlLocalPending, phase string) bool {
	if pending.Kind != "takeover" || (phase != "QUEUED" && phase != "ACKNOWLEDGED") {
		s.callbacks.notice("The pending operation cannot be withdrawn. Still observing its original outcome.")
		return false
	}
	intent := controlIntent{Kind: "return", OpID: pending.OpID, ObservedEpoch: pending.Epoch, ConnectionID: s.connectionID, withdrawal: true}
	if err := s.callbacks.post(ctx, s.grant, intent); err != nil {
		s.callbacks.notice("Takeover withdrawal was not confirmed. Still observing the original operation.")
		return false
	}
	return true
}

func (s *controlInputSession) confirmTakeoverWithdrawal() error {
	if s.local != nil {
		if err := s.local.save(controlLocalState{Version: 1, ConnectionID: s.connectionID}); err != nil {
			return err
		}
	}
	s.completionNotice = "Takeover withdrawn. Human input was never sent."
	return nil
}

var errControlObservationUnauthorized = errors.New("控制授权已过期或失效，操作未重发；请重新运行 connect 查看结果")

// controlObservationFailure ends observation only for a definite 401/403 or
// a reply that does not describe this operation. Other HTTP failures,
// including 404/409/503, and transport errors are transient while the server
// settles the original operation, so observation keeps polling.
func controlObservationFailure(err error) error {
	var failure *apiError
	if !errors.As(err, &failure) {
		return errors.New("invalid control acknowledgement; the operation was not resent")
	}
	if failure.status == http.StatusUnauthorized || failure.status == http.StatusForbidden {
		return errControlObservationUnauthorized
	}
	return nil
}

func randomControlID() (string, error) {
	var value [32]byte
	if _, err := rand.Read(value[:]); err != nil {
		return "", errors.New("cannot create control operation identity")
	}
	return hex.EncodeToString(value[:]), nil
}

func validControlText(text string) bool {
	if len(text) == 0 || len(text) > maxControlTextBytes || !utf8.ValidString(text) || trimControlSpace(text) == "" {
		return false
	}
	return strings.IndexFunc(text, func(r rune) bool { return r <= 8 || r == 11 || r == 12 || r >= 14 && r <= 31 || r == 127 }) == -1
}

func trimControlSpace(text string) string {
	// JavaScript's server-side \S also treats BOM as whitespace.
	return strings.TrimFunc(text, func(r rune) bool { return unicode.IsSpace(r) || r == '\ufeff' })
}

func validControlEpoch(epoch int) bool { return epoch >= 0 && epoch <= 2147483647 }
func validControlMode(mode string) bool {
	return mode == "AUTO" || mode == "REQUESTING" || mode == "HUMAN" || mode == "RETURNING" || mode == "UNKNOWN"
}
func validControlPhase(phase string) bool {
	return phase == "QUEUED" || phase == "DISPATCHING" || phase == "ACKNOWLEDGED" || phase == "UNKNOWN" || phase == "REJECTED"
}
func validControlState(state controlState, taskID string) bool {
	return state.taskID == taskID && validControlEpoch(state.epoch) && validControlMode(state.mode)
}

// controlHTTP uses the existing validated server URL/transport but never the
// watch authorization. HTTP errors and invalid receipts contain no raw body.
type controlHTTP struct {
	client    *apiClient
	taskID    string
	noBrowser bool
	now       func() time.Time
	wait      func(context.Context, time.Duration) error
	browser   func(context.Context, string) error
	public    func(string)
}

func (a *application) controlCallbacks(opts options) controlCallbacks {
	h := controlHTTP{client: a.client, taskID: opts.taskID, noBrowser: opts.noBrowser, now: a.now, wait: a.wait, browser: a.browser,
		public: func(message string) { fmt.Fprintln(a.errOut, message) }}
	return controlCallbacks{pair: h.pair, state: h.state, post: h.post, observe: h.observe, now: a.now, wait: a.wait,
		newID: randomControlID, notice: h.public, store: newControlLocalStore(a.client.base, opts.taskID, a.controlDirectory)}
}

func (h controlHTTP) request(ctx context.Context, method, path, token, connectionID string, body, result any) error {
	u := *h.client.base
	u.Path += path
	var input io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return errors.New("cannot encode control request")
		}
		input = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), input)
	if err != nil {
		return errors.New("cannot create control request")
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if connectionID != "" {
		req.Header.Set("X-CI-Agent-Connection-Id", connectionID)
	}
	response, err := h.client.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return &apiError{temporary: true, message: "control request transport failed"}
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return &apiError{status: response.StatusCode, temporary: response.StatusCode == 429 || response.StatusCode >= 500, message: "server rejected control request"}
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, 64*1024+1))
	if err != nil {
		return &apiError{temporary: true, message: "control response transport failed"}
	}
	if len(data) > 64*1024 || json.Unmarshal(data, result) != nil {
		return errors.New("invalid control response")
	}
	return nil
}

func (h controlHTTP) pair(ctx context.Context) (controlGrant, error) {
	var pairing pairingResponse
	if err := h.request(ctx, http.MethodPost, "/api/cli/control-pairings", "", "", map[string]string{"taskId": h.taskID}, &pairing); err != nil {
		return controlGrant{}, errors.New("control pairing unavailable")
	}
	expires, err := parseExpiry(pairing.ExpiresAt, h.now())
	if err != nil || !validIdentifier(pairing.PairingID) || !validSecret(pairing.PollSecret) || !validIdentifier(pairing.UserCode) || !validInterval(pairing.IntervalSeconds) {
		return controlGrant{}, errors.New("invalid control pairing response")
	}
	verification, err := url.Parse(pairing.VerificationURI)
	decoded, decodeErr := url.PathUnescape(pairing.VerificationURI)
	if err != nil || decodeErr != nil || verification == nil || verification.Scheme != h.client.base.Scheme || verification.Host != h.client.base.Host || verification.User != nil || verification.Opaque != "" || verification.Fragment != "" || len(pairing.VerificationURI) > 4096 || strings.Contains(decoded, pairing.PollSecret) || strings.Contains(pairing.UserCode, pairing.PollSecret) {
		return controlGrant{}, errors.New("control verification URL must belong to the selected server")
	}
	h.public("Control verification URL: " + sanitizeDisplay(pairing.VerificationURI))
	h.public("Control approval code: " + pairing.UserCode)
	if !h.noBrowser {
		if err := h.browser(ctx, pairing.VerificationURI); err != nil {
			h.public("Open the control verification URL in your browser to approve this code.")
		}
	}
	interval := time.Duration(pairing.IntervalSeconds) * time.Second
	for {
		if !h.now().Before(expires) {
			return controlGrant{}, errors.New("control pairing expired")
		}
		if err := h.wait(ctx, interval); err != nil {
			return controlGrant{}, errors.New("control pairing stopped")
		}
		var poll struct {
			Status          string `json:"status"`
			IntervalSeconds int    `json:"intervalSeconds"`
			ControlGrant    string `json:"controlGrant"`
			Scope           string `json:"scope"`
			TaskID          string `json:"taskId"`
			ExpiresAt       string `json:"expiresAt"`
		}
		if err := h.request(ctx, http.MethodPost, "/api/cli/control-pairings/"+pairing.PairingID+"/poll", pairing.PollSecret, "", struct{}{}, &poll); err != nil {
			// Poll may consume authorization. An uncertain poll is never repeated.
			return controlGrant{}, errors.New("control pairing acknowledgement uncertain")
		}
		switch poll.Status {
		case "pending":
			if !validInterval(poll.IntervalSeconds) {
				return controlGrant{}, errors.New("invalid control pairing interval")
			}
			interval = time.Duration(poll.IntervalSeconds) * time.Second
		case "approved":
			grantExpiry, err := parseExpiry(poll.ExpiresAt, h.now())
			if err != nil || poll.Scope != "task:control" || poll.TaskID != h.taskID || !validSecret(poll.ControlGrant) {
				return controlGrant{}, errors.New("invalid independent task control grant")
			}
			return controlGrant{token: poll.ControlGrant, scope: poll.Scope, taskID: poll.TaskID, expires: grantExpiry}, nil
		default:
			return controlGrant{}, errors.New("control pairing was not approved")
		}
	}
}

type controlEnvelope struct {
	TaskID    string `json:"taskId"`
	OpID      string `json:"opId"`
	Operation struct {
		Kind   string `json:"kind"`
		Phase  string `json:"phase"`
		Reason string `json:"reason"`
		Epoch  *int   `json:"epoch"`
	} `json:"operation"`
	Control struct {
		Mode       string `json:"mode"`
		Epoch      *int   `json:"epoch"`
		Connection struct {
			Authorized *bool `json:"authorized"`
		} `json:"connection"`
	} `json:"control"`
}

func (h controlHTTP) state(ctx context.Context, grant controlGrant, connectionID string) (controlState, error) {
	var value controlEnvelope
	if err := h.request(ctx, http.MethodGet, "/api/tasks/"+h.taskID+"/control", grant.token, connectionID, nil, &value); err != nil {
		return controlState{}, err
	}
	if value.TaskID != h.taskID || value.Control.Epoch == nil || !validControlEpoch(*value.Control.Epoch) || !validControlMode(value.Control.Mode) || value.Control.Connection.Authorized == nil {
		return controlState{}, errors.New("invalid control state response")
	}
	return controlState{taskID: value.TaskID, mode: value.Control.Mode, epoch: *value.Control.Epoch, authorized: *value.Control.Connection.Authorized}, nil
}

func (h controlHTTP) post(ctx context.Context, grant controlGrant, intent controlIntent) error {
	var value controlEnvelope
	if err := h.request(ctx, http.MethodPost, "/api/tasks/"+h.taskID+"/control", grant.token, "", intent, &value); err != nil {
		return err
	}
	validKind := intent.Kind == "return" && value.Operation.Kind == "return" || intent.Kind == "input" && (value.Operation.Kind == "input" || value.Operation.Kind == "takeover")
	if intent.withdrawal {
		validKind = value.Operation.Kind == "takeover" && value.Operation.Phase == "REJECTED" && value.Operation.Reason == "withdrawn_by_requester" &&
			value.Control.Mode == "AUTO" && value.Control.Epoch != nil && *value.Control.Epoch == intent.ObservedEpoch
	}
	if value.TaskID != h.taskID || value.OpID != intent.OpID || value.Control.Epoch == nil || !validControlEpoch(*value.Control.Epoch) || !validControlMode(value.Control.Mode) || !validControlPhase(value.Operation.Phase) || !validKind {
		return errors.New("invalid control intent acknowledgement")
	}
	return nil
}

func (h controlHTTP) observe(ctx context.Context, grant controlGrant, opID string) (controlOperation, error) {
	var value controlEnvelope
	if err := h.request(ctx, http.MethodGet, "/api/tasks/"+h.taskID+"/control/operations/"+opID, grant.token, "", nil, &value); err != nil {
		return controlOperation{}, err
	}
	if value.TaskID != h.taskID || value.OpID != opID || value.Operation.Epoch == nil || !validControlEpoch(*value.Operation.Epoch) || !validControlPhase(value.Operation.Phase) {
		return controlOperation{}, errors.New("invalid control operation response")
	}
	if value.Operation.Reason != "" && (value.Operation.Reason != "withdrawn_by_requester" || value.Operation.Phase != "REJECTED" || value.Operation.Kind != "takeover") {
		return controlOperation{}, errors.New("invalid control operation reason")
	}
	return controlOperation{taskID: value.TaskID, opID: value.OpID, kind: value.Operation.Kind, phase: value.Operation.Phase, reason: value.Operation.Reason, epoch: *value.Operation.Epoch}, nil
}
