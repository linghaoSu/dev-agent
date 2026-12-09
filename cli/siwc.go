package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"time"
)

const (
	siwcIssuer       = "https://auth.openai.com"
	siwcResource     = "https://api.openai.com/v1"
	siwcDynamicID    = "dynamic_agent_client"
	siwcCallbackPath = "/auth/callback"
	siwcScopes       = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
	siwcUsage        = "Usage: ci-agent siwc authorize --host-id <urn:uuid:...> --output <new-file>"
)

var siwcHostID = regexp.MustCompile(`^urn:uuid:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

type siwcGrant struct {
	Version           int             `json:"version"`
	AccessToken       string          `json:"accessToken"`
	ExpiresAt         time.Time       `json:"expiresAt"`
	EarliestRefreshAt json.RawMessage `json:"earliestRefreshAt,omitempty"`
	Scopes            []string        `json:"scopes"`
	ClientID          string          `json:"clientId"`
	RefreshToken      string          `json:"refreshToken"`
	IDToken           string          `json:"idToken"`
	HostID            string          `json:"hostId"`
	Issuer            string          `json:"issuer"`
	Subject           string          `json:"subject"`
	Email             string          `json:"email,omitempty"`
}

func authorizeSIWC(ctx context.Context, args []string, browser func(context.Context, string) error, out io.Writer) error {
	if len(args) > 0 && args[0] == "authorize" {
		args = args[1:]
	} else if len(args) != 1 || (args[0] != "--help" && args[0] != "-h") {
		return errors.New(siwcUsage)
	}
	if len(args) == 1 && (args[0] == "--help" || args[0] == "-h") {
		_, err := fmt.Fprintln(out, siwcUsage)
		return err
	}
	flags := flag.NewFlagSet("siwc authorize", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	hostID := flags.String("host-id", "", "stable UUID URN assigned by the destination instance")
	path := flags.String("output", "", "new local file for the grant")
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 || !siwcHostID.MatchString(*hostID) || *path == "" || *path == "-" {
		return errors.New(siwcUsage)
	}
	if _, err := os.Lstat(*path); !errors.Is(err, os.ErrNotExist) {
		return errors.New("SIWC output must be a new file")
	}
	client := &http.Client{
		Timeout: 20 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	grant, err := newSIWCGrant(ctx, *hostID, browser, client)
	if err != nil {
		return err
	}
	if err := writeSIWCGrant(*path, grant); err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, "Saved the ChatGPT authorization to the requested owner-only file.")
	return err
}

type siwcCallback struct {
	code, clientID string
	denied         bool
}

func newSIWCGrant(ctx context.Context, hostID string, browser func(context.Context, string) error, client *http.Client) (siwcGrant, error) {
	state, nonce, verifier := rand.Text(), rand.Text(), rand.Text()+rand.Text()
	digest := sha256.Sum256([]byte(verifier))
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return siwcGrant{}, errors.New("cannot start the SIWC loopback callback")
	}
	defer listener.Close()

	host := listener.Addr().String()
	redirect := "http://" + host + siwcCallbackPath
	callback := make(chan siwcCallback, 1)
	var claimed atomic.Bool
	server := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Referrer-Policy", "no-referrer")
			q, err := url.ParseQuery(r.URL.RawQuery)
			if r.Method != http.MethodGet || r.Host != host || r.URL.Path != siwcCallbackPath ||
				err != nil || len(q["state"]) != 1 || subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(state)) != 1 {
				http.Error(w, "Invalid authorization callback.", http.StatusBadRequest)
				return
			}
			if !claimed.CompareAndSwap(false, true) {
				http.Error(w, "Authorization callback already received.", http.StatusConflict)
				return
			}
			result := siwcCallback{code: q.Get("code"), clientID: q.Get("client_id"), denied: q.Has("error")}
			if !result.denied && (len(q["code"]) != 1 || result.code == "" || len(q["client_id"]) != 1 ||
				!validIdentifier(result.clientID) || result.clientID == siwcDynamicID) {
				http.Error(w, "Incomplete authorization callback.", http.StatusBadRequest)
				result.code = ""
			} else {
				fmt.Fprintln(w, "Return to ci-agent to finish ChatGPT authorization.")
			}
			callback <- result
		}),
	}
	defer server.Close()
	go server.Serve(listener)

	params := url.Values{
		"client_id": {siwcDynamicID}, "agent_name_hint": {"Dev Agent"}, "ext_agent_host_id": {hostID},
		"response_type": {"code"}, "redirect_uri": {redirect}, "scope": {siwcScopes}, "resource": {siwcResource},
		"state": {state}, "nonce": {nonce}, "code_challenge_method": {"S256"},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(digest[:])},
	}
	if err := browser(ctx, siwcIssuer+"/api/accounts/authorize?"+params.Encode()); err != nil {
		return siwcGrant{}, errors.New("cannot open the system browser for ChatGPT authorization")
	}
	select {
	case <-ctx.Done():
		return siwcGrant{}, errors.New("timed out waiting for ChatGPT authorization")
	case result := <-callback:
		if result.denied {
			return siwcGrant{}, errors.New("ChatGPT authorization was denied")
		}
		if result.code == "" {
			return siwcGrant{}, errors.New("ChatGPT did not return a code and issued client ID")
		}
		return exchangeSIWCGrant(ctx, client, result, hostID, redirect, nonce, verifier)
	}
}

func exchangeSIWCGrant(ctx context.Context, client *http.Client, callback siwcCallback, hostID, redirect, nonce, verifier string) (siwcGrant, error) {
	form := url.Values{
		"grant_type": {"authorization_code"}, "client_id": {callback.clientID}, "code": {callback.code},
		"code_verifier": {verifier}, "redirect_uri": {redirect}, "resource": {siwcResource},
	}
	var tokens struct {
		AccessToken       string          `json:"access_token"`
		RefreshToken      string          `json:"refresh_token"`
		IDToken           string          `json:"id_token"`
		TokenType         string          `json:"token_type"`
		Scope             string          `json:"scope"`
		ExpiresIn         int64           `json:"expires_in"`
		EarliestRefreshAt json.RawMessage `json:"earliest_refresh_at"`
	}
	if err := fetchSIWCJSON(ctx, client, "/api/accounts/oauth/token", form, &tokens); err != nil {
		return siwcGrant{}, fmt.Errorf("ChatGPT authorization-code exchange failed: %w", err)
	}
	scopes := strings.Fields(tokens.Scope)
	if !slices.Contains(scopes, "chatgpt.tokens.use.direct") || !slices.Contains(scopes, "resource.invoke") {
		return siwcGrant{}, errors.New("ChatGPT did not grant plan inference access")
	}
	if tokens.AccessToken == "" || tokens.RefreshToken == "" || !strings.EqualFold(tokens.TokenType, "Bearer") ||
		tokens.ExpiresIn <= 0 || tokens.ExpiresIn > int64((24*time.Hour)/time.Second) {
		return siwcGrant{}, errors.New("ChatGPT returned incomplete credentials")
	}
	now := time.Now()
	identity, err := validateSIWCIDToken(ctx, client, tokens.IDToken, callback.clientID, nonce, now)
	if err != nil {
		return siwcGrant{}, err
	}
	return siwcGrant{
		Version: 1, AccessToken: tokens.AccessToken, ExpiresAt: now.UTC().Add(time.Duration(tokens.ExpiresIn) * time.Second),
		EarliestRefreshAt: tokens.EarliestRefreshAt,
		Scopes:            scopes, ClientID: callback.clientID, RefreshToken: tokens.RefreshToken, IDToken: tokens.IDToken,
		HostID: hostID, Issuer: identity.Issuer, Subject: identity.Subject, Email: identity.Email,
	}, nil
}

func fetchSIWCJSON(ctx context.Context, client *http.Client, path string, form url.Values, dst any) error {
	method, body := http.MethodGet, io.Reader(nil)
	if form != nil {
		method, body = http.MethodPost, strings.NewReader(form.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, method, siwcIssuer+path, body)
	if err != nil {
		return errors.New("could not prepare the provider request")
	}
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	resp, err := client.Do(req)
	if err != nil {
		return errors.New("provider connection failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("provider HTTP status %d", resp.StatusCode)
	}
	const maxJSON = 1 << 20
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxJSON+1))
	if err != nil || len(data) > maxJSON || json.Unmarshal(data, dst) != nil {
		return errors.New("invalid provider response")
	}
	return nil
}

func writeSIWCGrant(path string, grant siwcGrant) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".siwc-grant-*")
	if err != nil {
		return errors.New("cannot create the owner-only SIWC output file")
	}
	defer os.Remove(file.Name())
	writeErr := json.NewEncoder(file).Encode(grant)
	closeErr := file.Close()
	if writeErr != nil || closeErr != nil || os.Link(file.Name(), path) != nil {
		return errors.New("cannot publish the SIWC grant to the requested new file")
	}
	return nil
}
