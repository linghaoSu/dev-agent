package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const maxResponseBytes = 10 * 1024 * 1024

var errAPIRedirect = errors.New("API redirects are refused")

type apiClient struct {
	base *url.URL
	http *http.Client
}

type apiError struct {
	status    int
	temporary bool
	message   string
}

func (e *apiError) Error() string { return e.message }

func newAPIClient(rawURL string) (*apiClient, error) {
	u, err := url.Parse(rawURL)
	if err != nil || u == nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "" {
		return nil, fmt.Errorf("--server must be an absolute HTTP(S) URL without credentials, query or fragment")
	}
	if u.RawPath != "" || strings.Contains(u.Path, "//") || strings.Contains(u.Path, "..") {
		return nil, fmt.Errorf("invalid server URL path")
	}
	u.Path = strings.TrimRight(u.Path, "/")
	return &apiClient{base: u, http: &http.Client{
		Timeout: 15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errAPIRedirect
		},
	}}, nil
}

func (c *apiClient) request(ctx context.Context, method, path, bearer string, body any, query url.Values, result any) error {
	u := *c.base
	u.Path += path
	u.RawQuery = query.Encode()
	var input io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("cannot encode request")
		}
		input = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), input)
	if err != nil {
		return fmt.Errorf("cannot create request")
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	response, err := c.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, errAPIRedirect) {
			return errAPIRedirect
		}
		// Never expose net/http errors: they can contain full request URLs.
		return &apiError{temporary: true, message: "request transport failed"}
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return &apiError{status: response.StatusCode, temporary: response.StatusCode == 429 || response.StatusCode >= 500,
			message: "server rejected request (HTTP " + strconv.Itoa(response.StatusCode) + ")"}
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes+1))
	if err != nil {
		return &apiError{temporary: true, message: "response transport failed"}
	}
	if len(data) > maxResponseBytes {
		return fmt.Errorf("response exceeds the 10 MiB limit")
	}
	if err := json.Unmarshal(data, result); err != nil {
		return fmt.Errorf("invalid JSON response")
	}
	return nil
}

type pairingResponse struct {
	PairingID       string `json:"pairingId"`
	PollSecret      string `json:"pollSecret"`
	VerificationURI string `json:"verificationUri"`
	UserCode        string `json:"userCode"`
	ExpiresAt       string `json:"expiresAt"`
	IntervalSeconds int    `json:"intervalSeconds"`
}

type pollResponse struct {
	Status          string `json:"status"`
	IntervalSeconds int    `json:"intervalSeconds"`
	WatchGrant      string `json:"watchGrant"`
	Scope           string `json:"scope"`
	TaskID          string `json:"taskId"`
	ExpiresAt       string `json:"expiresAt"`
}

type watchGrant struct {
	token   string
	expires time.Time
}

func (a *application) pair(ctx context.Context, opts options) (watchGrant, error) {
	var pairing pairingResponse
	if err := a.client.request(ctx, http.MethodPost, "/api/cli/pairings", "", map[string]string{"taskId": opts.taskID}, nil, &pairing); err != nil {
		return watchGrant{}, fmt.Errorf("pairing failed; run attach again: %w", err)
	}
	expires, err := parseExpiry(pairing.ExpiresAt, a.now())
	if err != nil || !validIdentifier(pairing.PairingID) || !validSecret(pairing.PollSecret) || !validIdentifier(pairing.UserCode) || !validInterval(pairing.IntervalSeconds) {
		return watchGrant{}, fmt.Errorf("invalid pairing response; run attach again")
	}
	verification, err := url.Parse(pairing.VerificationURI)
	decodedVerification, decodeErr := url.PathUnescape(pairing.VerificationURI)
	if err != nil || decodeErr != nil || verification == nil || verification.Scheme != a.client.base.Scheme || verification.Host != a.client.base.Host || verification.User != nil || verification.Opaque != "" || verification.Fragment != "" || len(pairing.VerificationURI) > 4096 || strings.Contains(decodedVerification, pairing.PollSecret) || strings.Contains(pairing.UserCode, pairing.PollSecret) {
		return watchGrant{}, fmt.Errorf("verification URL must belong to the selected server")
	}
	fmt.Fprintln(a.errOut, "Verification URL:", sanitizeDisplay(pairing.VerificationURI))
	fmt.Fprintln(a.errOut, "Approval code:", pairing.UserCode)
	if !opts.noBrowser {
		if err := a.browser(ctx, pairing.VerificationURI); err != nil {
			fmt.Fprintln(a.errOut, "Open the verification URL in your browser to approve this code.")
		}
	}
	interval := time.Duration(pairing.IntervalSeconds) * time.Second
	for {
		if !a.now().Before(expires) {
			return watchGrant{}, fmt.Errorf("pairing expired; run attach again")
		}
		if err := a.wait(ctx, interval); err != nil {
			return watchGrant{}, err
		}
		var poll pollResponse
		if err := a.client.request(ctx, http.MethodPost, "/api/cli/pairings/"+pairing.PairingID+"/poll", pairing.PollSecret, struct{}{}, nil, &poll); err != nil {
			// An approved poll consumes the grant. A lost reply must never be retried.
			return watchGrant{}, fmt.Errorf("pairing reply uncertain; run attach again: %w", err)
		}
		switch poll.Status {
		case "pending":
			if !validInterval(poll.IntervalSeconds) {
				return watchGrant{}, fmt.Errorf("invalid pairing interval; run attach again")
			}
			interval = time.Duration(poll.IntervalSeconds) * time.Second
		case "approved":
			grantExpiry, expiryErr := parseExpiry(poll.ExpiresAt, a.now())
			if expiryErr != nil || poll.Scope != "task:watch" || poll.TaskID != opts.taskID || !validSecret(poll.WatchGrant) {
				return watchGrant{}, fmt.Errorf("invalid task watch grant; run attach again")
			}
			return watchGrant{token: poll.WatchGrant, expires: grantExpiry}, nil
		case "expired", "rejected":
			return watchGrant{}, fmt.Errorf("pairing was not approved; run attach again")
		default:
			return watchGrant{}, fmt.Errorf("invalid pairing status; run attach again")
		}
	}
}

type watchLog struct {
	ID        string `json:"id"`
	Sequence  string `json:"sequence"`
	Stream    string `json:"stream"`
	Message   string `json:"message"`
	Timestamp string `json:"timestamp"`
}

type watchPage struct {
	Logs    []watchLog `json:"logs"`
	Cursor  string     `json:"cursor"`
	Status  string     `json:"status"`
	HasMore bool       `json:"hasMore"`
	Control struct {
		Mode         string `json:"mode"`
		Capabilities struct {
			Watch    bool `json:"watch"`
			Takeover bool `json:"takeover"`
		} `json:"capabilities"`
	} `json:"control"`
}

func (a *application) watch(ctx context.Context, opts options, grant watchGrant, initial ...watchPage) error {
	cursor := "0"
	consecutiveErrors := 0
	renderer := newLogRenderer(a.out, a.color)
	for {
		if grant.token != "" && !a.now().Before(grant.expires) {
			return fmt.Errorf("watch authorization expired; run attach again")
		}
		var page watchPage
		var err error
		if len(initial) != 0 {
			page, initial = initial[0], nil
		} else {
			err = a.client.request(ctx, http.MethodGet, "/api/tasks/"+opts.taskID+"/watch", grant.token, nil, url.Values{"after": {cursor}, "limit": {"100"}}, &page)
		}
		if err != nil {
			var failure *apiError
			if !errors.As(err, &failure) || !failure.temporary || consecutiveErrors >= 4 {
				return fmt.Errorf("watch disconnected: %w", err)
			}
			consecutiveErrors++
			fmt.Fprintln(a.errOut, "Output temporarily unavailable; retrying this read-only page.")
			if err := a.wait(ctx, time.Duration(consecutiveErrors)*time.Second); err != nil {
				return err
			}
			continue
		}
		consecutiveErrors = 0
		terminal, err := validatePage(page, cursor)
		if err != nil {
			return err
		}
		for _, log := range page.Logs {
			var err error
			if opts.raw {
				_, err = io.WriteString(a.out, sanitizeDisplay(log.Message))
			} else {
				err = renderer.render(log)
			}
			if err != nil {
				return fmt.Errorf("cannot write watched output")
			}
		}
		cursor = page.Cursor
		if opts.once || terminal && !page.HasMore {
			fmt.Fprintln(a.errOut, "Watcher disconnected; task status:", page.Status)
			return nil
		}
		if !page.HasMore {
			if err := a.wait(ctx, time.Second); err != nil {
				return err
			}
		}
	}
}

func validatePage(page watchPage, after string) (bool, error) {
	if page.Control.Mode != "AUTO" || !page.Control.Capabilities.Watch || page.Control.Capabilities.Takeover {
		return false, fmt.Errorf("invalid read-only control capabilities")
	}
	terminal, known := terminalStatus(page.Status)
	if !known {
		return false, fmt.Errorf("unknown task status")
	}
	previous, ok := decimalSequence(after)
	if !ok {
		return false, fmt.Errorf("invalid watch cursor")
	}
	next, ok := decimalSequence(page.Cursor)
	if !ok || next.Cmp(previous) < 0 || len(page.Logs) > 1024 {
		return false, fmt.Errorf("invalid watch cursor")
	}
	seen := make(map[string]bool, len(page.Logs))
	for _, log := range page.Logs {
		sequence, valid := decimalSequence(log.Sequence)
		if !valid || sequence.Cmp(previous) <= 0 || sequence.Cmp(next) > 0 || log.ID == "" || len(log.ID) > 256 || seen[log.ID] {
			return false, fmt.Errorf("invalid log sequence or identity")
		}
		if log.Stream != "stdout" && log.Stream != "stderr" && log.Stream != "system" && log.Stream != "gitlab" {
			return false, fmt.Errorf("invalid log stream")
		}
		previous = sequence
		seen[log.ID] = true
	}
	start, _ := decimalSequence(after)
	if page.HasMore && next.Cmp(start) == 0 {
		return false, fmt.Errorf("non-advancing watch cursor")
	}
	return terminal, nil
}

func decimalSequence(value string) (*big.Int, bool) {
	if len(value) == 0 || len(value) > 128 || len(value) > 1 && value[0] == '0' {
		return nil, false
	}
	for _, digit := range value {
		if digit < '0' || digit > '9' {
			return nil, false
		}
	}
	return new(big.Int).SetString(value, 10)
}

func terminalStatus(status string) (terminal, known bool) {
	switch status {
	case "PENDING", "RUNNING":
		return false, true
	case "COMPLETED", "FAILED", "CANCELLED", "BLOCKED_AUTH", "SUPERSEDED", "IGNORED", "FAILED_POLICY", "COMPLETED_WITH_POLICY_VIOLATION", "BLOCKED_CREDENTIAL_SCOPE":
		return true, true
	default:
		return false, false
	}
}

func validSecret(secret string) bool {
	if len(secret) == 0 || len(secret) > 4096 {
		return false
	}
	for _, character := range secret {
		if character < 33 || character > 126 {
			return false
		}
	}
	return true
}

func validInterval(interval int) bool { return interval >= 1 && interval <= 30 }

func parseExpiry(value string, now time.Time) (time.Time, error) {
	expires, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || !expires.After(now) {
		return time.Time{}, fmt.Errorf("expired or invalid authorization")
	}
	return expires, nil
}

func sanitizeDisplay(value string) string {
	var output strings.Builder
	for _, character := range value {
		if character == '\n' || character == '\t' {
			output.WriteRune(character)
		} else if unicode.IsControl(character) || character >= 0x202a && character <= 0x202e || character >= 0x2066 && character <= 0x2069 {
			if character <= 0x7f {
				fmt.Fprintf(&output, "\\x%02x", character)
			} else {
				fmt.Fprintf(&output, "\\u%04x", character)
			}
		} else {
			output.WriteRune(character)
		}
	}
	return output.String()
}
