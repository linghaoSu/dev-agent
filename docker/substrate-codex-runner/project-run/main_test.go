package main

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestProjectRun(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	if out, err := exec.Command("git", "init", "-q").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	write := func(path, content string) {
		if err := os.WriteFile(path, []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	write(".gitignore", "generated\n")
	write(".env.local", "secret")
	write("main.go", "old")
	write("remove", "x")
	if err := exec.Command("git", "add", "main.go").Run(); err != nil {
		t.Fatal(err)
	}
	write("main.go", "uncommitted")
	socket := filepath.Join(t.TempDir(), "tools.sock")
	t.Setenv("CI_AGENT_PROJECT_TOOL_SOCKET", socket)
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in request
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.Files == nil || len(*in.Files) != 3 ||
			in.Env != "go" || in.Fallback != "other" || in.Use["helm"] != "3" || len(in.Argv) != 2 || in.Argv[1] != "a b" {
			t.Errorf("unexpected scoped request: %#v %v", in, err)
			w.WriteHeader(400)
			return
		}
		input := map[string]string{}
		for _, f := range *in.Files {
			input[f.Path] = string(f.Content)
		}
		if input["main.go"] != "uncommitted" || input[".env.local"] != "" {
			t.Errorf("wrong workspace: %v", input)
		}
		code := 42
		_ = json.NewEncoder(w).Encode(result{
			ExitCode: &code, Files: []file{{"main.go", []byte("formatted"), false}, {"sub/new", []byte{}, true}, {"generated", []byte("temp"), false}},
			Deleted: []string{"remove"},
		})
	})}
	go srv.Serve(listener)
	defer srv.Close()
	code, err := run([]string{"--env", "go", "--fallback", "other", "--use", "helm=3", "--", "tool", "a b"})
	if code != 42 || err != nil {
		t.Fatalf("%v %v", code, err)
	}
	if b, _ := os.ReadFile("main.go"); string(b) != "formatted" {
		t.Fatal("did not write back")
	}
	if info, err := os.Stat("sub/new"); err != nil || info.Mode()&0111 == 0 {
		t.Fatal("executable bit lost")
	}
	for _, p := range []string{"generated", "remove"} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Errorf("unexpected %s", p)
		}
	}
}

func TestPreservesConcurrentWork(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := root.WriteFile("main", []byte("new"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := root.Symlink(".", "link"); err != nil {
		t.Fatal(err)
	}
	before := []file{{"main", []byte("old"), false}}
	for _, name := range []string{"main", ".git/config", "link/main", "../escape", "node_modules/new", ".env"} {
		err := apply(root, dir, before, result{Files: []file{{name, []byte("bad"), false}}})
		if err == nil {
			t.Errorf("accepted change to %q", name)
		}
	}
	if b, _ := root.ReadFile("main"); string(b) != "new" {
		t.Fatal("lost concurrent edit")
	}
	r, err := parse([]string{"install", "--tool", "helm", "--version", "3", "--source", "apt", "--", "apt", "install", "helm"})
	if err != nil || r.Op != "install" || len(r.Argv) != 3 || r.Files != nil {
		t.Fatal("installer must not receive the project")
	}
}
