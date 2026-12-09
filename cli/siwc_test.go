package main

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type siwcTestTransport func(*http.Request) (*http.Response, error)

func (f siwcTestTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func syntheticSIWCJSON(t *testing.T, data any) []byte {
	t.Helper()
	encoded, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

func signSyntheticSIWC(t *testing.T, key *rsa.PrivateKey, claims any) string {
	t.Helper()
	b64 := base64.RawURLEncoding.EncodeToString
	header := syntheticSIWCJSON(t, map[string]string{"alg": "RS256", "kid": "fixture-key"})
	input := b64(header) + "." + b64(syntheticSIWCJSON(t, claims))
	sum := sha256.Sum256([]byte(input))
	signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	return input + "." + b64(signature)
}

func TestSIWCGrantUsesIssuedClientAndOwnsProtectedFile(t *testing.T) {
	const hostID = "urn:uuid:844da512-1c40-4d6f-94a1-a3867cf89402"
	const issuedID = "oaiapp_fixture"
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	b64 := base64.RawURLEncoding.EncodeToString
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	var auth url.Values
	browser := func(ctx context.Context, endpoint string) error {
		u, err := url.Parse(endpoint)
		if err != nil || u.Scheme+"://"+u.Host != siwcIssuer || u.Path != "/api/accounts/authorize" {
			t.Fatal("unexpected authorization endpoint")
		}
		auth = u.Query()
		callback, err := url.Parse(auth.Get("redirect_uri"))
		if err != nil || callback.Scheme != "http" || callback.Hostname() != "127.0.0.1" ||
			callback.Port() == "" || callback.Path != siwcCallbackPath {
			t.Fatal("expected a local ephemeral callback")
		}
		if auth.Get("client_id") != siwcDynamicID || auth.Get("agent_name_hint") != "Dev Agent" ||
			auth.Get("ext_agent_host_id") != hostID || auth.Get("response_type") != "code" ||
			auth.Get("resource") != siwcResource || auth.Get("scope") != siwcScopes ||
			auth.Get("code_challenge_method") != "S256" || auth.Get("nonce") == "" ||
			auth.Get("state") == "" || auth.Get("nonce") == auth.Get("state") {
			t.Fatal("unexpected authorization parameters")
		}
		for _, attempt := range []struct {
			state  string
			status int
		}{
			{"wrong-state", http.StatusBadRequest},
			{auth.Get("state"), http.StatusOK},
			{auth.Get("state"), http.StatusConflict},
		} {
			callback.RawQuery = url.Values{"state": {attempt.state}, "code": {"synthetic-code"}, "client_id": {issuedID}}.Encode()
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, callback.String(), nil)
			if err != nil {
				return err
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				return err
			}
			body, readErr := io.ReadAll(resp.Body)
			resp.Body.Close()
			if resp.StatusCode != attempt.status || readErr != nil || strings.Contains(string(body), "synthetic-code") ||
				resp.Header.Get("Cache-Control") != "no-store" || resp.Header.Get("Referrer-Policy") != "no-referrer" {
				t.Fatalf("callback returned %d, want %d with safe response", resp.StatusCode, attempt.status)
			}
		}
		return nil
	}

	claims := map[string]any{"iss": siwcIssuer, "sub": "fixture-user", "aud": issuedID,
		"exp": time.Now().Add(time.Minute).Unix(), "email": "owner@example.test", "email_verified": true}
	client := &http.Client{Transport: siwcTestTransport(func(req *http.Request) (*http.Response, error) {
		if req.URL.Scheme+"://"+req.URL.Host != siwcIssuer {
			t.Fatal("provider endpoint must use the fixed HTTPS issuer")
		}
		var body []byte
		switch req.URL.Path {
		case "/api/accounts/oauth/token":
			if err := req.ParseForm(); err != nil {
				t.Fatal(err)
			}
			verifier := req.PostForm.Get("code_verifier")
			digest := sha256.Sum256([]byte(verifier))
			if req.Method != http.MethodPost || req.PostForm.Get("grant_type") != "authorization_code" ||
				req.PostForm.Get("client_id") != issuedID || req.PostForm.Get("code") != "synthetic-code" ||
				req.PostForm.Get("redirect_uri") != auth.Get("redirect_uri") ||
				req.PostForm.Get("resource") != siwcResource || req.PostForm.Has("client_secret") ||
				len(verifier) < 43 || b64(digest[:]) != auth.Get("code_challenge") {
				t.Fatal("unexpected code-exchange parameters")
			}
			claims["nonce"] = auth.Get("nonce")
			body = syntheticSIWCJSON(t, map[string]any{
				"access_token": "fixture-access", "refresh_token": "fixture-refresh", "token_type": "Bearer",
				"expires_in": 3600, "scope": siwcScopes, "id_token": signSyntheticSIWC(t, key, claims),
			})
		case "/.well-known/jwks.json":
			body = syntheticSIWCJSON(t, map[string]any{"keys": []map[string]string{{
				"kid": "fixture-key", "kty": "RSA", "alg": "RS256", "use": "sig",
				"n": b64(key.N.Bytes()), "e": b64(big.NewInt(int64(key.E)).Bytes()),
			}}})
		default:
			t.Fatal("unexpected provider request")
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(string(body)))}, nil
	})}
	grant, err := newSIWCGrant(ctx, hostID, browser, client)
	if err != nil {
		t.Fatal(err)
	}
	if grant.Version != 1 || grant.ClientID != issuedID || grant.HostID != hostID || grant.Subject != "fixture-user" ||
		grant.AccessToken != "fixture-access" || grant.RefreshToken != "fixture-refresh" || grant.Issuer != siwcIssuer ||
		grant.Email != "owner@example.test" || grant.IDToken == "" || !grant.ExpiresAt.After(time.Now()) {
		t.Fatal("grant did not retain the expected validated data")
	}
	for name, changes := range map[string]map[string]any{
		"issuer":   {"iss": "https://wrong.example.test"},
		"audience": {"aud": []string{issuedID, "another-client"}},
		"expiry":   {"exp": time.Now().Add(-time.Minute).Unix()},
		"nonce":    {"nonce": "another-attempt"},
	} {
		t.Run(name, func(t *testing.T) {
			invalid := make(map[string]any)
			for k, v := range claims {
				invalid[k] = v
			}
			for k, v := range changes {
				invalid[k] = v
			}
			if _, err := validateSIWCIDToken(ctx, client, signSyntheticSIWC(t, key, invalid), issuedID, auth.Get("nonce"), time.Now()); err == nil {
				t.Fatal("accepted an ID token with invalid claims")
			}
		})
	}

	path := filepath.Join(t.TempDir(), "chatgpt-grant.json")
	if err := writeSIWCGrant(path, grant); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatal("expected an owner-only grant file")
	}
	grant.AccessToken = "should-not-overwrite"
	if err := writeSIWCGrant(path, grant); err == nil {
		t.Fatal("overwrote an existing grant")
	}
	var saved siwcGrant
	data, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(data, &saved) != nil || saved.AccessToken != "fixture-access" {
		t.Fatal("original grant did not survive")
	}
}

func TestSIWCInvalidDestinationDoesNotOpenBrowser(t *testing.T) {
	app := application{out: io.Discard, browser: func(context.Context, string) error {
		t.Fatal("invalid destination should fail before browser launch")
		return nil
	}}
	if err := app.run(context.Background(), strings.Fields("siwc authorize --host-id missing --output -")); err == nil {
		t.Fatal("missing destination host ID unexpectedly accepted")
	}
}

func TestSIWCProviderErrorDoesNotEchoResponse(t *testing.T) {
	client := &http.Client{Transport: siwcTestTransport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusUnauthorized, Body: io.NopCloser(strings.NewReader("synthetic-sensitive-body"))}, nil
	})}
	err := fetchSIWCJSON(context.Background(), client, "/api/accounts/oauth/token", url.Values{"code": {"synthetic-code"}}, nil)
	if fmt.Sprint(err) != "provider HTTP status 401" {
		t.Fatal("provider error must report only the status")
	}
}
