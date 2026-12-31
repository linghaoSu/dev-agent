package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// Let the production host drop privileges even in CI jobs started as root.
func testWorkspace(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "project-tool-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	if err := os.Chmod(dir, 0711); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(dir, "work")
}

func source(name, data string) file {
	return file{Path: name, Content: base64.StdEncoding.EncodeToString([]byte(data))}
}

func invoke(t *testing.T, dir string, req request) response {
	t.Helper()
	result, err := run(context.Background(), dir, req)
	if err != nil || result.Started != nil {
		t.Fatalf("command not completed: %v %#v", err, result)
	}
	return result
}

func TestMRAToolHostFreshInputsAndSelectiveWriteback(t *testing.T) {
	dir := testWorkspace(t)
	before := []file{source("main.go", "return 1\n"), source("obsolete", "old"), source("chart/Chart.yaml", "invalid\n")}
	after := []file{source("chart/Chart.yaml", "1.0.0\n"), source("main.go", "return 2\n")}
	initialize := `mkdir -p .cache node_modules; touch .cache/project-dependent; echo init > generated; echo pkg > node_modules/pkg`
	check := `test -f .cache/project-dependent; test -f generated; test -f node_modules/pkg; grep -q 'return 2' main.go || { echo main.go >&2; exit 1; }`
	result := invoke(t, dir, request{Files: before, Writable: true, Initialize: initialize, Argv: []string{"/bin/sh", "-ec", check}})
	if result.ExitCode != 1 || result.Stderr != "main.go\n" || len(result.Files)+len(result.Deleted) != 0 {
		t.Fatalf("real failure or initialization output misreported: %#v", result)
	}
	patch := `sed -i 's/return 1/return 2/' main.go; echo 1.0.0 > chart/Chart.yaml; rm obsolete; mkdir .git; touch .git/config .env.test; ln -s /etc/passwd leak; touch fresh; chmod +x fresh`
	result = invoke(t, dir, request{Files: before, Writable: true, Argv: []string{"/bin/sh", "-ec", patch}})
	want := []file{after[0], {Path: "fresh", Executable: true}, after[1]}
	if result.ExitCode != 0 || !reflect.DeepEqual(result.Files, want) || !reflect.DeepEqual(result.Deleted, []string{"obsolete"}) {
		t.Fatalf("unexpected changes: %#v", result)
	}
	result = invoke(t, dir, request{Files: after, Writable: true, Argv: []string{"/bin/sh", "-ec",
		"test ! -e obsolete; test ! -e fresh; test ! -e leak; test ! -e .git; " + check}})
	if result.ExitCode != 0 || len(result.Files)+len(result.Deleted) != 0 {
		t.Fatalf("stale project files or missing initialization: %#v", result)
	}
}

func TestMRBAndIssueNeverWriteBack(t *testing.T) {
	for _, task := range []string{"MR-B", "Issue"} {
		t.Run(task, func(t *testing.T) {
			dir := testWorkspace(t)
			files := []file{source("chart/Chart.yaml", "version: 1.0.0\n")}
			first := invoke(t, dir, request{Files: files, Argv: []string{"/bin/sh", "-ec", "rm chart/Chart.yaml; touch surprise"}})
			if first.ExitCode != 0 || len(first.Files)+len(first.Deleted) != 0 {
				t.Fatal("unexpected read-only writeback")
			}
			next := invoke(t, dir, request{Files: files, Argv: []string{"/bin/sh", "-ec", "test ! -e surprise; cat chart/Chart.yaml"}})
			if next.ExitCode != 0 || next.Stdout != "version: 1.0.0\n" {
				t.Fatalf("stale read-only input: %#v", next)
			}
		})
	}
}

func TestInitializeDoesNotDeleteFilesOrOverrideFreshSource(t *testing.T) {
	dir := testWorkspace(t)
	first := invoke(t, dir, request{Files: []file{source("main.go", "tracked")}, Writable: true,
		Initialize: "rm main.go; echo generated > go.sum", Argv: []string{"true"}})
	if len(first.Files)+len(first.Deleted) != 0 {
		t.Fatalf("initializer leaked into writeback: %#v", first)
	}
	next := invoke(t, dir, request{Files: []file{source("go.sum", "fresh")}, Writable: true, Argv: []string{"cat", "go.sum"}})
	if next.Stdout != "fresh" || len(next.Files)+len(next.Deleted) != 0 {
		t.Fatalf("fresh workspace did not supersede initializer: %#v", next)
	}
}

func TestHostRejectsUnsafeSnapshotsAndReportsDispatch(t *testing.T) {
	dir := testWorkspace(t)
	for _, name := range []string{"../escape", "/absolute", "a/../b", "a\\b", "a/.Git/config", ".env.local", "vendor/secret", ".ci-agent/session"} {
		result, err := run(context.Background(), dir, request{Files: []file{source(name, "x")}, Argv: []string{"true"}})
		if err != nil || result.Started == nil || *result.Started {
			t.Fatalf("unsafe path accepted: %q", name)
		}
	}
	result, err := run(context.Background(), dir, request{Initialize: "exit 1", Argv: []string{"/bin/sh", "-c", "exit 0"}})
	if err != nil || result.Started == nil || *result.Started || result.ExitCode != 125 {
		t.Fatal("initialization failure did not preserve dispatch status")
	}
	for _, body := range []string{"rm main.go; ln -s /etc/passwd main.go", "ln main.go alias", "head -c 524289 /dev/zero"} {
		result, err := run(context.Background(), dir, request{Files: []file{source("main.go", "x")}, Writable: true, Argv: []string{"/bin/sh", "-ec", body}})
		if err == nil || result.Started != nil {
			t.Fatalf("unsafe or overflowing output advertised as safe to retry: %q", body)
		}
	}
}

func TestHostNeverFollowsRetainedDependencySymlink(t *testing.T) {
	dir := testWorkspace(t)
	invoke(t, dir, request{Initialize: "ln -s /tmp retained", Argv: []string{"true"}})
	result, err := run(context.Background(), dir, request{Files: []file{source("retained/file", "x")}, Argv: []string{"true"}})
	if err != nil || result.Started == nil || *result.Started {
		t.Fatal("followed dependency symlink")
	}
}

func TestHostDigestsActualExecutables(t *testing.T) {
	path, err := exec.LookPath("sh")
	if err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(body)
	got, err := verify(context.Background(), verification{Tools: []string{"sh"}})
	if err != nil || got.Digests["sh"] != hex.EncodeToString(digest[:]) {
		t.Fatal("executable digest mismatch")
	}
	if _, err := verify(context.Background(), verification{Tools: []string{"../sh"}}); err == nil {
		t.Fatal("verified a path instead of a command")
	}
}

func TestHostBindsActorBeforeAcceptingCommands(t *testing.T) {
	host := &controller{uid: "example"}
	call := func(op, uid, token string) int {
		req := httptest.NewRequest(http.MethodPost, "/ci-agent/project-tool/"+op, strings.NewReader(`{"actorUid":"`+uid+`"}`))
		req.Header.Set("Authorization", "Bearer "+strings.Repeat(token, 43))
		rec := httptest.NewRecorder()
		host.ServeHTTP(rec, req)
		return rec.Code
	}
	if call("run", "example", "a") != 404 || call("ready", "wrong", "a") != 404 || call("ready", "example", "b") != 200 ||
		call("ready", "example", "a") != 404 || call("run", "example", "b") != 422 {
		t.Fatal("host accepted a mismatched actor, capability or unverified command")
	}
}

func TestWarmWaitPublishesOnlyTheOriginalCompletedScript(t *testing.T) {
	ctx := context.Background()
	marker := strings.Repeat("a", 64)
	job := &warmup{marker: marker, done: make(chan error, 1)}
	host := &controller{markerFile: filepath.Join(t.TempDir(), "proof"), warmed: true, warming: job}
	if _, err := host.call(ctx, "warm", packet{Marker: marker}); err == nil {
		t.Fatal("started another warmup while waiting")
	}
	job.done <- nil
	if _, err := host.call(ctx, "warm-wait", packet{}); err != nil {
		t.Fatal(err)
	}
	if _, err := host.call(ctx, "warm-wait", packet{}); err == nil {
		t.Fatal("consumed a completed warmup twice")
	}
	if err := host.consumeMarker(marker); err != nil {
		t.Fatal(err)
	}
}

func TestCancelledWarmWaitStopsTheScriptWithoutPublishing(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	done := make(chan error, 1)
	job := &warmup{done: done, cancel: func() { done <- context.Canceled }}
	host := &controller{markerFile: filepath.Join(t.TempDir(), "proof"), warmed: true, warming: job}
	if _, err := host.call(ctx, "warm-wait", packet{}); err != context.Canceled || host.warming != nil {
		t.Fatal("cancelled warmup is still pending")
	}
	if _, err := os.Stat(host.markerFile); !os.IsNotExist(err) {
		t.Fatal("published a cancelled warmup")
	}
}

func TestRootfsProofRotatesOnUpgradeAndIsConsumedBeforeWorkspace(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "proof")
	parent, child := strings.Repeat("a", 64), strings.Repeat("b", 64)
	controllerForClone := func() *controller { return &controller{markerFile: path} }
	if _, err := controllerForClone().call(ctx, "warm", packet{Marker: parent}); err != nil {
		t.Fatal(err)
	}
	if _, err := controllerForClone().call(ctx, "warm", packet{Marker: child, ParentMarker: strings.Repeat("c", 64)}); err == nil {
		t.Fatal("accepted a different parent")
	}
	if _, err := controllerForClone().call(ctx, "warm", packet{Marker: child, ParentMarker: parent}); err != nil {
		t.Fatal(err)
	}
	if _, err := controllerForClone().call(ctx, "verify", packet{Marker: parent}); err == nil {
		t.Fatal("upgraded layer still has the parent proof")
	}
	opened := controllerForClone()
	if _, err := opened.call(ctx, "verify", packet{Marker: child}); err != nil || !opened.verified {
		t.Fatal("could not open child")
	}
	if _, err := controllerForClone().call(ctx, "warm", packet{Marker: parent, ParentMarker: child}); err == nil {
		t.Fatal("a snapshot of a workspace Actor was accepted as an install source")
	}
}

func TestHostRejectsReplacedSourceDirectoryWithoutPartialWriteback(t *testing.T) {
	for _, replace := range []string{"printf replacement > src", "ln -s other src"} {
		result, err := run(context.Background(), testWorkspace(t), request{
			Files:    []file{source("other", "old"), source("src/main.go", "old")},
			Argv:     []string{"/bin/sh", "-ec", "printf changed > other; rm -r src; " + replace},
			Writable: true,
		})
		if err == nil || result.Started != nil || len(result.Files)+len(result.Deleted) != 0 {
			t.Fatalf("directory replacement returned a partial or retryable result: %#v", result)
		}
	}
}
