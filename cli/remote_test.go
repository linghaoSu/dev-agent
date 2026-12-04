package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRemoteSelectionUsesOnlyReadOnlyWatch(t *testing.T) {
	hits := [2]int{}
	servers := make([]*httptest.Server, 2)
	for i := range servers {
		index := i
		servers[i] = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "GET" || r.URL.Path != "/api/tasks/task-1/watch" || r.Header.Get("Authorization") != "" {
				t.Error("remote selection invoked a non-watch operation")
			}
			hits[index]++
			writeJSON(t, w, pageJSON("COMPLETED", "0", false))
		}))
		defer servers[i].Close()
	}
	app, out, _ := testApplication()
	app.configPath = filepath.Join(t.TempDir(), "config", "remotes.json")
	for _, args := range [][]string{{"remote", "add", "test", servers[0].URL + "/"}, {"remote", "add", "other", servers[1].URL}, {"remote", "use", "test"}, {"remote", "list"}} {
		if err := app.run(context.Background(), args); err != nil {
			t.Fatal(err)
		}
	}
	if !strings.Contains(out.String(), "* test "+servers[0].URL) {
		t.Fatal("current remote was not listed")
	}
	for _, args := range [][]string{{"attach", "task-1"}, {"attach", "task-1", "--remote", "other"}, {"attach", "task-1", "--remote", "missing", "--server", servers[0].URL}} {
		if err := app.run(context.Background(), args); err != nil {
			t.Fatal(err)
		}
	}
	if hits != [2]int{2, 1} {
		t.Fatalf("wrong selected servers: %v", hits)
	}
	info, err := os.Stat(app.configPath)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("remote configuration is not private")
	}
	body, err := os.ReadFile(app.configPath)
	if err != nil || strings.Contains(string(body), "grant") || strings.Contains(string(body), "token") {
		t.Fatal("unexpected authorization in configuration")
	}
}

func TestRemotesRejectSecretsAndMalformedConfigWithoutReplacingIt(t *testing.T) {
	app, _, _ := testApplication()
	app.configPath = filepath.Join(t.TempDir(), "remotes.json")
	if err := app.run(context.Background(), []string{"remote", "add", "safe", "https://example.test"}); err != nil {
		t.Fatal(err)
	}
	before, _ := os.ReadFile(app.configPath)
	for _, args := range [][]string{{"remote", "add", "secret", "https://user:private-password@example.test"}, {"remote", "add", "secret", "https://example.test?token=private-token"}, {"remote", "add", "../bad", "https://example.test"}, {"remote", "use", "missing"}} {
		if err := app.run(context.Background(), args); err == nil || strings.Contains(err.Error(), "private-") {
			t.Fatal("unsafe remote accepted or secret echoed")
		}
		body, _ := os.ReadFile(app.configPath)
		if string(body) != string(before) {
			t.Fatal("invalid change replaced existing configuration")
		}
	}
	if err := os.WriteFile(app.configPath, []byte(`{"version":1,"current":"safe","remotes":{"safe":"https://example.test"},"watchGrant":"private-grant"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := app.run(context.Background(), []string{"remote", "list"}); err == nil {
		t.Fatal("unknown credential field accepted")
	}
	if err := os.Remove(app.configPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(t.TempDir(), "missing"), app.configPath); err != nil {
		t.Fatal(err)
	}
	if err := app.run(context.Background(), []string{"remote", "add", "safe", "https://example.test"}); err == nil {
		t.Fatal("configuration symlink accepted")
	}
}
