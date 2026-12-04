package main

import (
	"bytes"
	"context"
	"fmt"
	"go/version"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

// prepareRequest names the Go modules (absolute directories holding a go.mod)
// of both sides, where rebuilt extractors live, and the vendored source to
// rebuild from.
type prepareRequest struct {
	Modules []string `json:"modules"`
	BinDir  string   `json:"binDir"`
	Src     string   `json:"src"`
}

type preparedModule struct {
	Dir string `json:"dir"`
	// GoVersion is the toolchain `go` selects in this module (GOTOOLCHAIN=auto).
	GoVersion string `json:"goVersion,omitempty"`
	// ToolchainError: the toolchain the module asks for could not be had.
	ToolchainError string `json:"toolchainError,omitempty"`
	// DownloadError: `go mod download` failed; extraction still runs offline.
	DownloadError string `json:"downloadError,omitempty"`
	Vendored      bool   `json:"vendored,omitempty"`
}

type prepareResult struct {
	// Toolchain is the newest GoVersion of the modules (never older than this binary's).
	Toolchain string `json:"toolchain"`
	// Binary is the extractor rebuilt for Toolchain; empty when this one will do.
	Binary      string           `json:"binary,omitempty"`
	BuildError  string           `json:"buildError,omitempty"`
	Modules     []preparedModule `json:"modules"`
	DurationsMs map[string]int64 `json:"timing"`
}

func runPrepare(args []string) (any, error) {
	var req prepareRequest
	if err := readJSON(args[len(args)-1], &req); err != nil {
		return nil, err
	}
	started := time.Now()
	res := prepareResult{Toolchain: runtime.Version(), DurationsMs: map[string]int64{}}
	for _, dir := range req.Modules {
		res.Modules = append(res.Modules, prepareModule(dir))
	}
	for _, m := range res.Modules {
		if m.GoVersion != "" && newerToolchain(m.GoVersion, res.Toolchain) {
			res.Toolchain = m.GoVersion
		}
	}
	res.DurationsMs["downloadMs"] = time.Since(started).Milliseconds()
	if newerToolchain(res.Toolchain, runtime.Version()) {
		buildStarted := time.Now()
		bin, err := buildExtractor(req.Src, req.BinDir, res.Toolchain)
		if err != nil {
			res.BuildError = err.Error()
		} else {
			res.Binary = bin
		}
		res.DurationsMs["buildMs"] = time.Since(buildStarted).Milliseconds()
	}
	return res, nil
}

func prepareModule(dir string) preparedModule {
	m := preparedModule{Dir: dir}
	// `go env` switches to the toolchain go.mod asks for, downloading it if needed.
	out, err := goCommand(dir, nil, 5*time.Minute, "env", "GOVERSION")
	if err != nil {
		m.ToolchainError = "Go 工具链下载失败：" + lastLine(out, err)
		return m
	}
	m.GoVersion = strings.TrimSpace(out)
	if _, err := os.Stat(filepath.Join(dir, "vendor", "modules.txt")); err == nil {
		m.Vendored = true
		return m
	}
	download := func() (string, error) { return goCommand(dir, nil, 10*time.Minute, "mod", "download") }
	if out, err := retryTransient(download, downloadBackoff, time.Sleep); err != nil {
		m.DownloadError = "Go 依赖下载失败：" + lastLine(out, err)
	}
	return m
}

// downloadBackoff is the wait before each retry of `go mod download`: a
// transient failure (one huge module zip cut short by the proxy, a reset
// connection, a 5xx) is retried this many times. Modules already in the
// cache are not fetched again, so a retry costs only what failed.
var downloadBackoff = []time.Duration{3 * time.Second, 10 * time.Second}

// transientDownload matches the network failures worth another attempt;
// a 404/410, a checksum mismatch or a bad go.mod fail the same way again.
var transientDownload = regexp.MustCompile(`(?i)unexpected EOF|connection reset|connection refused|broken pipe|i/o timeout|TLS handshake timeout|timeout awaiting response headers|context deadline exceeded|stream error|server misbehaving|temporary failure in name resolution|no such host|\b(?:500|502|503|504) (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b`)

// isTransientDownload reports whether a failed download's output names only
// failures another attempt may not repeat.
func isTransientDownload(output string) bool {
	return transientDownload.MatchString(output) && !permanentDownload.MatchString(output)
}

var permanentDownload = regexp.MustCompile(`(?i)\b(?:404|410) Not Found\b|\b410 Gone\b|SECURITY ERROR|checksum mismatch|verifying .*: .*mismatch|invalid version|unknown revision|malformed module path`)

// retryTransient runs fn, again after each wait in backoff while it fails
// transiently; it returns the last attempt's output and error.
func retryTransient(fn func() (string, error), backoff []time.Duration, sleep func(time.Duration)) (string, error) {
	out, err := fn()
	for _, wait := range backoff {
		if err == nil || !isTransientDownload(out) {
			break
		}
		sleep(wait)
		out, err = fn()
	}
	return out, err
}

// newerToolchain reports whether a is a newer Go toolchain than b ("go1.27.1").
func newerToolchain(a, b string) bool {
	if !version.IsValid(a) {
		return false
	}
	if !version.IsValid(b) {
		return true
	}
	return version.Compare(a, b) > 0
}

// ExtractorBinaryName is where a rebuilt extractor for toolchain lives inside binDir.
func extractorBinaryName(toolchain string) string {
	return "ci-agent-goindex-" + toolchain
}

// buildExtractor compiles the vendored source with `toolchain`, offline
// (-mod=vendor), into binDir; an existing binary is reused.
func buildExtractor(src, binDir, toolchain string) (string, error) {
	if src == "" || binDir == "" {
		return "", fmt.Errorf("没有提取器源码，无法用 %s 重新编译", toolchain)
	}
	bin := filepath.Join(binDir, extractorBinaryName(toolchain))
	if info, err := os.Stat(bin); err == nil && info.Mode().IsRegular() {
		return bin, nil
	}
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		return "", err
	}
	temp := fmt.Sprintf("%s.tmp-%d", bin, os.Getpid())
	out, err := goCommand(src, []string{"GOTOOLCHAIN=" + toolchain, "GOFLAGS=-mod=vendor"}, 10*time.Minute, "build", "-trimpath", "-o", temp, ".")
	if err != nil {
		_ = os.Remove(temp)
		return "", fmt.Errorf("提取器无法用 %s 编译：%s", toolchain, lastLine(out, err))
	}
	if err := os.Rename(temp, bin); err != nil {
		return "", err
	}
	return bin, nil
}

// goCommand runs `go args...` in dir with the container's environment plus extra.
func goCommand(dir string, extra []string, timeout time.Duration, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "go", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), extra...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err != nil {
		return stderr.String() + stdout.String(), err
	}
	return stdout.String(), nil
}

// lastLine is the last non-empty line of a command's output, else the error, cut to 300 bytes.
func lastLine(output string, err error) string {
	lines := strings.Split(strings.TrimSpace(output), "\n")
	line := strings.TrimSpace(lines[len(lines)-1])
	if line == "" && err != nil {
		line = err.Error()
	}
	return truncate(line, 300)
}
