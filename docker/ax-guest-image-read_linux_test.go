package filesystem

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	ateenvv1alpha "github.com/agent-substrate/env/proto/ateenv/v1alpha"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestCiAgentImageReadPath(t *testing.T) {
	allowed := []string{
		"/opt/ci-agent/codex-controlled-image-pins.json",
		"/opt/ci-agent/codex-controlled-bridge.mjs",
		"/opt/ci-agent/codex-controlled-quiescence.mjs",
		"/opt/ci-agent/codex-controlled-environment.mjs",
		"/opt/ci-agent/ax-execute.mjs", "/opt/ci-agent/ax-workspace.mjs",
		"/opt/ci-agent/ax-session-pty.mjs",
		"/opt/ci-agent/ax-codex-session-server.mjs",
		"/opt/ci-agent/ax-codex-session-relay.mjs",
		"/usr/local/bin/node", "/usr/local/bin/ax-task-runner", "/usr/bin/git", "/usr/bin/stty",
	}
	for _, triple := range []string{"x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"} {
		for _, leaf := range []string{"codex/codex", "bin/codex", "bin/codex-code-mode-host"} {
			allowed = append(allowed, "/pnpm/global/5/.pnpm/package/node_modules/package/vendor/"+triple+"/"+leaf)
		}
	}
	for _, filename := range allowed {
		if !ciAgentImageReadPath(filename) {
			t.Errorf("expected image path %q to be allowed", filename)
		}
	}
	for _, filename := range []string{
		"", "usr/bin/git", "/", "/etc/passwd", "/workspace/codex",
		"/proc/1/stat", "/proc/1/environ", "/usr/bin/stty/child", "/opt/ci-agent/ax-session-pty.mjs.bak",
		"/opt/ci-agent/other.mjs", "/opt/ci-agent/codex-controlled-image-pins.json.bak",
		"/opt/ci-agent/ax-codex-session-server.mjs.bak",
		"/opt/ci-agent/ax-codex-session-relay.mjs.bak", "/opt/ci-agent/ax-codex-session-relay.mjs/child",
		"/opt/ci-agent-extra/ax-execute.mjs", "/usr/local/bin/node/child",
		"/opt/ci-agent/../ci-agent/ax-execute.mjs", "/opt/ci-agent/./ax-execute.mjs",
		"/opt//ci-agent/ax-execute.mjs", "/opt/ci-agent/ax-execute.mjs/",
		"/pnpm/global/50/vendor/x86_64-unknown-linux-musl/bin/codex",
		"/workspace/vendor/x86_64-unknown-linux-musl/bin/codex",
		"/pnpm/global/5/vendor/x86_64-unknown-linux-gnu/bin/codex",
		"/pnpm/global/5/vendor/arm-unknown-linux-musl/bin/codex",
		"/pnpm/global/5/vendor/x86_64-unknown-linux-musl/bin/other",
		"/pnpm/global/5/vendor/x86_64-unknown-linux-musl/bin/subdir/codex",
		"/pnpm/global/5/vendor/x86_64-unknown-linux-musl/bin/codex/child",
		"/pnpm/global/5/vendor/x86_64-unknown-linux-musl/codex/codex-code-mode-host",
		"/pnpm/global/5/vendor/x86_64-unknown-linux-musl/bin/codex-code-mode-host.bak",
		"/pnpm/global/5/vendor/x86_64-unknown-linux-gnu/bin/codex-code-mode-host",
		"/workspace/vendor/x86_64-unknown-linux-musl/bin/codex-code-mode-host",
		"/pnpm/global/5/package/../vendor/x86_64-unknown-linux-musl/bin/codex",
		"/pnpm/global/5/\x00/vendor/x86_64-unknown-linux-musl/bin/codex",
		"/pnpm/global/5/\n/vendor/x86_64-unknown-linux-musl/bin/codex",
		"/pnpm/global/5/\x7f/vendor/x86_64-unknown-linux-musl/bin/codex",
	} {
		if ciAgentImageReadPath(filename) {
			t.Errorf("expected path %q to be denied", filename)
		}
	}
}

func TestCiAgentPreviewFramePath(t *testing.T) {
	directory := "/workspace/.ci-agent-runtime/.ci-agent/executions/agent-" + strings.Repeat("a", 64) + "/browser-artifacts/"
	if !ciAgentPreviewFramePath(directory + ".live-frame.jpg") {
		t.Fatal("the fixed preview path must be allowed")
	}
	for _, filename := range []string{directory + "frame.jpg", directory + "../browser-artifacts/.live-frame.jpg",
		directory + ".live-frame.jpg.bak", directory + ".live-frame.pending", strings.Replace(directory+".live-frame.jpg", "agent-", "tool-", 1)} {
		if ciAgentPreviewFramePath(filename) {
			t.Fatalf("unexpected preview path %q", filename)
		}
	}
}

func TestOpenCiAgentImageReadFile(t *testing.T) {
	root := t.TempDir()
	directory := filepath.Join(root, "parent")
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	filename := filepath.Join(directory, "file")
	want := []byte{0, 1, 0xff, '\n'}
	if err := os.WriteFile(filename, want, 0600); err != nil {
		t.Fatal(err)
	}
	file, err := openCiAgentImageReadFile(filename)
	if err != nil {
		t.Fatal(err)
	}
	got, readErr := io.ReadAll(file)
	_, writeErr := file.Write([]byte("forbidden"))
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if readErr != nil || !bytes.Equal(got, want) || writeErr == nil {
		t.Fatalf("expected a read-only binary file, got %x, read error %v, write error %v", got, readErr, writeErr)
	}
	finalLink := filepath.Join(directory, "link")
	parentLink := filepath.Join(root, "linked-parent")
	if err := os.Symlink(filename, finalLink); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(directory, parentLink); err != nil {
		t.Fatal(err)
	}
	fifo := filepath.Join(directory, "fifo")
	if err := syscall.Mkfifo(fifo, 0600); err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{finalLink, filepath.Join(parentLink, "file"), directory, fifo, filepath.Join(directory, "missing"), filename + "/", "relative/file"} {
		t.Run(target, func(t *testing.T) {
			file, err := openCiAgentImageReadFile(target)
			if file != nil {
				_ = file.Close()
			}
			if err == nil {
				t.Fatalf("unsafe path %q was opened", target)
			}
		})
	}
}

func TestOpenCiAgentImageReadFileAncestorSymlinkRace(t *testing.T) {
	root := t.TempDir()
	authorized, outside := filepath.Join(root, "parent"), filepath.Join(root, "outside")
	for directory, marker := range map[string]string{authorized: "authorized", outside: "external-private"} {
		if err := os.Mkdir(directory, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(directory, "file"), []byte(marker), 0600); err != nil {
			t.Fatal(err)
		}
	}
	changes, changed := make(chan struct{}), make(chan error, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range changes {
			err := func() error {
				held := filepath.Join(root, "held")
				if err := os.Rename(authorized, held); err != nil {
					return err
				}
				if err := os.Symlink(outside, authorized); err != nil {
					return err
				}
				if err := os.Remove(authorized); err != nil {
					return err
				}
				return os.Rename(held, authorized)
			}()
			changed <- err
			if err != nil {
				return
			}
		}
	}()
	defer func() { close(changes); <-done }()
	for iteration := 0; iteration < 128; iteration++ {
		changes <- struct{}{}
		file, err := openCiAgentImageReadFile(filepath.Join(authorized, "file"))
		if err == nil {
			data, readErr := io.ReadAll(file)
			closeErr := file.Close()
			if readErr != nil || closeErr != nil || string(data) != "authorized" {
				t.Fatalf("ancestor replacement redirected read at iteration %d: %q, read error %v, close error %v", iteration, data, readErr, closeErr)
			}
		}
		if err := <-changed; err != nil {
			t.Fatal(err)
		}
	}
}

func TestCiAgentImageReadFileRPCConfinement(t *testing.T) {
	workspace := t.TempDir()
	client, cleanup := setupTestFileSystemServer(t, Config{RootDirectory: workspace, ReadBufferSize: 4096})
	defer cleanup()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	readAll := func(request *ateenvv1alpha.ReadFileRequest) ([]byte, error) {
		stream, err := client.ReadFile(ctx, request)
		if err != nil {
			return nil, err
		}
		var data []byte
		for {
			chunk, err := stream.Recv()
			if err == io.EOF {
				return data, nil
			}
			if err != nil {
				return data, err
			}
			data = append(data, chunk.Chunk...)
		}
	}
	git, err := os.ReadFile("/usr/bin/git")
	if err != nil || len(git) == 0 {
		t.Fatalf("required regular Git executable is unavailable: %v", err)
	}
	got, err := readAll(&ateenvv1alpha.ReadFileRequest{Path: "/usr/bin/git"})
	if err != nil || !bytes.Equal(got, git) {
		t.Fatalf("allowlisted image read differs from actual Git bytes: %v", err)
	}
	for _, request := range []*ateenvv1alpha.ReadFileRequest{
		{Path: "/usr/bin/git", Mode: 0600}, {Path: "/etc/passwd"},
		{Path: "/usr/bin/../bin/git"},
	} {
		got, err := readAll(request)
		if status.Code(err) != codes.PermissionDenied || len(got) != 0 {
			t.Fatalf("expected denied out-of-workspace read without bytes for %q, got %d bytes, %v", request.Path, len(got), err)
		}
	}
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, []byte("unchanged"), 0600); err != nil {
		t.Fatal(err)
	}
	write, err := client.WriteFile(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_ = write.Send(&ateenvv1alpha.WriteFileRequest{Path: outside, Chunk: []byte("forbidden"), Mode: 0600})
	if _, err := write.CloseAndRecv(); status.Code(err) != codes.PermissionDenied {
		t.Fatalf("expected out-of-workspace WriteFile to be denied, got %v", err)
	}
	if content, err := os.ReadFile(outside); err != nil || string(content) != "unchanged" {
		t.Fatalf("denied WriteFile changed the outside file: %v", err)
	}
	target := filepath.Join(workspace, "nested", "file")
	if got, err := readAll(&ateenvv1alpha.ReadFileRequest{Path: target, Mode: 0600}); err != nil || len(got) != 0 {
		t.Fatalf("workspace ReadFile with mode no longer creates an empty file: %v", err)
	}
	info, err := os.Stat(target)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		t.Fatalf("created workspace file has unexpected metadata: %v", err)
	}
	want := []byte{0, 0xff, 'o', 'k', '\n'}
	write, err = client.WriteFile(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := write.Send(&ateenvv1alpha.WriteFileRequest{Path: target, Chunk: want, Mode: 0600}); err != nil {
		t.Fatal(err)
	}
	reply, err := write.CloseAndRecv()
	if err != nil || reply.BytesWritten != int64(len(want)) {
		t.Fatalf("workspace write did not confirm the complete bytes: %v", err)
	}
	if got, err := readAll(&ateenvv1alpha.ReadFileRequest{Path: target}); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("workspace read/write changed: %v", err)
	}
}
