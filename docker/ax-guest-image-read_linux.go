package filesystem

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
)

var ciAgentFramePattern = regexp.MustCompile(`^/workspace/\.ci-agent-runtime/\.ci-agent/executions/agent-[0-9a-f]{64}/browser-artifacts/\.live-frame\.jpg$`)

func ciAgentPreviewFramePath(filename string) bool {
	return ciAgentFramePattern.MatchString(filename)
}

func ciAgentImageReadPath(filename string) bool {
	if !filepath.IsAbs(filename) || filepath.Clean(filename) != filename {
		return false
	}
	for _, char := range filename {
		if char < 0x20 || char == 0x7f {
			return false
		}
	}
	switch filename {
	case "/opt/ci-agent/codex-controlled-image-pins.json",
		"/opt/ci-agent/codex-controlled-bridge.mjs",
		"/opt/ci-agent/codex-controlled-quiescence.mjs",
		"/opt/ci-agent/codex-controlled-environment.mjs",
		"/opt/ci-agent/ax-execute.mjs",
		"/opt/ci-agent/ax-workspace.mjs",
		"/opt/ci-agent/ax-session-pty.mjs",
		"/opt/ci-agent/ax-codex-session-server.mjs",
		"/opt/ci-agent/ax-codex-session-relay.mjs",
		"/usr/local/bin/node", "/usr/local/bin/ax-task-runner", "/usr/bin/git", "/usr/bin/stty":
		return true
	}
	if !strings.HasPrefix(filename, "/pnpm/global/5/") {
		return false
	}
	for _, triple := range []string{"x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"} {
		// The resident code-mode host ships next to the bin/codex native and is pinned like it.
		for _, leaf := range []string{"codex/codex", "bin/codex", "bin/codex-code-mode-host"} {
			if strings.HasSuffix(filename, "/vendor/"+triple+"/"+leaf) {
				return true
			}
		}
	}
	return false
}

// Open every component relative to its directory fd so symlink replacement cannot redirect the read.
func openCiAgentImageReadFile(filename string) (*os.File, error) {
	if !filepath.IsAbs(filename) || filepath.Clean(filename) != filename {
		return nil, &os.PathError{Op: "open", Path: filename, Err: syscall.EINVAL}
	}
	directoryFlags := syscall.O_RDONLY | syscall.O_CLOEXEC | syscall.O_NOFOLLOW | syscall.O_DIRECTORY
	directory, err := syscall.Open("/", directoryFlags, 0)
	if err != nil {
		return nil, err
	}
	defer func() { _ = syscall.Close(directory) }()
	parts := strings.Split(strings.TrimPrefix(filename, "/"), "/")
	for _, part := range parts[:len(parts)-1] {
		next, err := syscall.Openat(directory, part, directoryFlags, 0)
		if err != nil {
			return nil, &os.PathError{Op: "open", Path: filename, Err: err}
		}
		_ = syscall.Close(directory)
		directory = next
	}
	// NONBLOCK lets the regular-file check reject a FIFO without waiting for a writer.
	fd, err := syscall.Openat(directory, parts[len(parts)-1], syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: filename, Err: err}
	}
	file := os.NewFile(uintptr(fd), filename)
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	if !info.Mode().IsRegular() {
		_ = file.Close()
		return nil, &os.PathError{Op: "open", Path: filename, Err: syscall.EINVAL}
	}
	if ciAgentPreviewFramePath(filename) {
		inode, ok := info.Sys().(*syscall.Stat_t)
		if !ok || inode.Nlink != 1 || info.Size() > 2*1024*1024 {
			_ = file.Close()
			return nil, &os.PathError{Op: "open", Path: filename, Err: syscall.EINVAL}
		}
	}
	return file, nil
}
