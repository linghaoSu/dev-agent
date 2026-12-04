package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// K1 audit: `attach --token <token>` leaves the Session token in process
// listings and shell history. These pin the safer sources and their scope.
func TestSessionTokenSources(t *testing.T) {
	environment := map[string]string{}
	var errOut bytes.Buffer
	app := &application{errOut: &errOut, getenv: func(key string) string { return environment[key] }}

	file := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(file, []byte("synthetic-file-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if token, err := app.sessionToken(options{}, file); err != nil || token != "synthetic-file-token" {
		t.Fatalf("--token-file: token=%q err=%v", token, err)
	}

	environment[sessionTokenEnvironment] = "synthetic-env-token"
	if token, err := app.sessionToken(options{}, ""); err != nil || token != "synthetic-env-token" {
		t.Fatalf("environment: token=%q err=%v", token, err)
	}
	// The environment never turns a watch-only command into a Session.
	for _, opts := range []options{{connect: true}, {once: true}, {raw: true}} {
		if token, err := app.sessionToken(opts, ""); err != nil || token != "" {
			t.Fatalf("environment applied to %+v: token=%q err=%v", opts, token, err)
		}
	}
	// An explicit source wins over the environment.
	if token, _ := app.sessionToken(options{}, file); token != "synthetic-file-token" {
		t.Fatal("--token-file did not take precedence over the environment")
	}
	if errOut.Len() != 0 {
		t.Fatalf("safe token sources printed a warning: %q", errOut.String())
	}

	if token, err := app.sessionToken(options{token: "synthetic-flag-token"}, ""); err != nil || token != "synthetic-flag-token" {
		t.Fatalf("--token: token=%q err=%v", token, err)
	}
	if !strings.Contains(errOut.String(), "--token leaves the Session token") || strings.Contains(errOut.String(), "synthetic-flag-token") {
		t.Fatalf("--token warning missing or leaked the token: %q", errOut.String())
	}
	if _, err := app.sessionToken(options{token: "synthetic-flag-token"}, file); err == nil {
		t.Fatal("--token and --token-file were accepted together")
	}
}

func TestSessionTokenFileErrorsNeverEchoContents(t *testing.T) {
	app := &application{errOut: &bytes.Buffer{}, getenv: func(string) string { return "" }}
	directory := t.TempDir()
	for name, content := range map[string]string{
		"empty":     "",
		"two-lines": "synthetic-secret-one\nsynthetic-secret-two\n",
		"too-long":  strings.Repeat("s", 4097),
	} {
		path := filepath.Join(directory, name)
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := app.sessionToken(options{}, path)
		if err == nil || strings.Contains(err.Error(), "synthetic-secret") || strings.Contains(err.Error(), "sss") {
			t.Fatalf("%s: err=%v", name, err)
		}
	}
	if _, err := app.sessionToken(options{}, filepath.Join(directory, "missing")); err == nil || strings.Contains(err.Error(), directory) {
		t.Fatalf("missing file: err=%v", err)
	}
}

func TestTokenFileOnlyForAttach(t *testing.T) {
	file := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(file, []byte("synthetic-file-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	app := &application{out: &bytes.Buffer{}, errOut: &bytes.Buffer{}, getenv: func(string) string { return "" }}
	for _, args := range [][]string{
		{"connect", "task-1", "--server", "https://example.test", "--token-file", file},
		{"attach", "task-1", "--server", "https://example.test", "--token-file", file, "--once"},
	} {
		if err := app.run(t.Context(), args); err == nil || strings.Contains(err.Error(), "synthetic-file-token") {
			t.Fatalf("%v: err=%v", args, err)
		}
	}
}
