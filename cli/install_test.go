package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestInstallerAtomicReplacementAndFailures(t *testing.T) {
	target := ""
	if !installerPlatform() {
		t.Skip("installer supports only darwin and linux on amd64 and arm64")
	}
	target = runtime.GOOS + "_" + runtime.GOARCH
	for _, mode := range []string{"success", "checksum", "version", "archive-path", "symlink", "hardlink"} {
		t.Run(mode, func(t *testing.T) {
			installDir := filepath.Join(t.TempDir(), "directory with spaces", "bin")
			if err := os.MkdirAll(installDir, 0700); err != nil {
				t.Fatal(err)
			}
			binaryPath := filepath.Join(installDir, "ci-agent")
			if err := os.WriteFile(binaryPath, []byte("old binary must survive failures\n"), 0700); err != nil {
				t.Fatal(err)
			}
			binaryVersion := "0.1.0"
			member := "ci-agent"
			if mode == "version" {
				binaryVersion = "9.9.9"
			}
			if mode == "archive-path" {
				member = "../../escaped"
			}
			body := []byte("#!/bin/sh\nprintf '%s\\n' 'ci-agent " + binaryVersion + "'\n")
			archive := releaseArchive(t, member, body)
			if mode == "symlink" {
				archive = releaseArchiveMember(t, member, tar.TypeSymlink, "../ci-agent", nil)
			} else if mode == "hardlink" {
				archive = releaseArchiveMember(t, member, tar.TypeLink, "../ci-agent", nil)
			}
			checksum := fmt.Sprintf("%x", sha256.Sum256(archive))
			if mode == "checksum" {
				checksum = strings.Repeat("0", 64)
			}
			filename := "ci-agent_0.1.0_" + target + ".tar.gz"
			hits := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.Header.Get("Authorization") != "" {
					t.Error("installer unexpectedly used credentials or writes")
				}
				hits++
				switch r.URL.Path {
				case "/cli/VERSION":
					fmt.Fprintln(w, "0.1.0")
				case "/cli/releases/0.1.0/SHA256SUMS":
					fmt.Fprintln(w, checksum+"  "+filename)
				case "/cli/releases/0.1.0/" + filename:
					w.Write(archive)
				default:
					t.Errorf("unexpected installer route: %s", r.URL.Path)
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, "sh", "install.sh", "--server", server.URL+"/")
			cmd.Env = replaceEnvironment(os.Environ(), "CI_AGENT_INSTALL_DIR", installDir)
			output, err := cmd.CombinedOutput()
			current, readErr := os.ReadFile(binaryPath)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if mode == "success" {
				if err != nil || !bytes.Equal(current, body) || !strings.Contains(string(output), "Installed ci-agent 0.1.0") {
					t.Fatalf("installer failed: err=%v output=%s", err, output)
				}
				info, err := os.Stat(binaryPath)
				if err != nil || info.Mode().Perm() != 0755 {
					t.Fatal("installed binary permissions are incorrect")
				}
			} else if err == nil || string(current) != "old binary must survive failures\n" {
				t.Fatalf("installer failed to retain the old binary: mode=%s err=%v output=%s", mode, err, output)
			}
			if mode != "success" {
				info, statErr := os.Stat(binaryPath)
				if statErr != nil || info.Mode().Perm() != 0700 {
					t.Fatal("failed installer modified old binary permissions")
				}
			}
			if hits != 3 {
				t.Fatalf("unexpected download count: %d", hits)
			}
			entries, err := os.ReadDir(installDir)
			if err != nil || len(entries) != 1 || entries[0].Name() != "ci-agent" {
				t.Fatal("installer left temporary resources")
			}
			if _, err := os.Stat(filepath.Join(filepath.Dir(installDir), "escaped")); !os.IsNotExist(err) {
				t.Fatal("archive wrote outside its temporary directory")
			}
		})
	}
}

func releaseArchive(t *testing.T, name string, body []byte) []byte {
	return releaseArchiveMember(t, name, tar.TypeReg, "", body)
}

func releaseArchiveMember(t *testing.T, name string, kind byte, link string, body []byte) []byte {
	t.Helper()
	var buffer bytes.Buffer
	compressed := gzip.NewWriter(&buffer)
	archive := tar.NewWriter(compressed)
	if err := archive.WriteHeader(&tar.Header{Name: name, Mode: 0755, Size: int64(len(body)), Typeflag: kind, Linkname: link}); err != nil {
		t.Fatal(err)
	}
	if _, err := archive.Write(body); err != nil {
		t.Fatal(err)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err := compressed.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

// The installer and the release cover darwin and linux on amd64 and arm64.
func installerPlatform() bool {
	return (runtime.GOOS == "darwin" || runtime.GOOS == "linux") && (runtime.GOARCH == "amd64" || runtime.GOARCH == "arm64")
}

func replaceEnvironment(environment []string, key, value string) []string {
	result := make([]string, 0, len(environment)+1)
	for _, variable := range environment {
		if !strings.HasPrefix(variable, key+"=") {
			result = append(result, variable)
		}
	}
	return append(result, key+"="+value)
}

func TestBuildRejectsUnsafeVersionBeforeBuilding(t *testing.T) {
	for _, value := range []string{"../0.1.0", "0.1.0-../../escape", "0.1.0-branch with spaces", "0.1.0\n2.0.0", "0.1.0-" + strings.Repeat("v", 65), "0.1.0-$(touch unexpected)"} {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		cmd := exec.CommandContext(ctx, "sh", "build.sh")
		cmd.Env = replaceEnvironment(os.Environ(), "CI_AGENT_VERSION", value)
		output, err := cmd.CombinedOutput()
		cancel()
		if err == nil || !strings.Contains(string(output), "safe semantic version") {
			t.Fatalf("unsafe build version was not rejected before building: %q err=%v output=%s", value, err, output)
		}
	}
}

func TestBuiltReleaseInstaller(t *testing.T) {
	releaseDir := os.Getenv("CI_AGENT_TEST_RELEASE_DIR")
	if releaseDir == "" {
		t.Skip("set CI_AGENT_TEST_RELEASE_DIR to verify a built native release")
	}
	releaseVersion := filepath.Base(filepath.Clean(releaseDir))
	if !installerPlatform() {
		t.Skip("this release supports darwin and linux on amd64 and arm64")
	}
	installer := filepath.Join(releaseDir, "install.sh")
	if _, err := os.Stat(installer); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "GET" && r.URL.Path == "/cli/VERSION" {
			fmt.Fprintln(w, releaseVersion)
			return
		}
		prefix := "/cli/releases/" + releaseVersion + "/"
		if r.Method != "GET" || !strings.HasPrefix(r.URL.Path, prefix) {
			t.Error("built installer contacted an unexpected route")
			w.WriteHeader(404)
			return
		}
		filename := strings.TrimPrefix(r.URL.Path, prefix)
		if filename != "SHA256SUMS" && filename != "ci-agent_"+releaseVersion+"_"+runtime.GOOS+"_"+runtime.GOARCH+".tar.gz" {
			t.Error("built installer requested the wrong platform or version")
			w.WriteHeader(404)
			return
		}
		http.ServeFile(w, r, filepath.Join(releaseDir, filename))
	}))
	defer server.Close()
	installDir := filepath.Join(t.TempDir(), "native install with spaces")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sh", installer, "--server", server.URL)
	cmd.Env = replaceEnvironment(os.Environ(), "CI_AGENT_INSTALL_DIR", installDir)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("built release installation failed: %v output=%s", err, output)
	}
	cmd = exec.CommandContext(ctx, filepath.Join(installDir, "ci-agent"), "--help")
	output, err = cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(output), "Attach without --token only watches output") {
		t.Fatalf("installed native binary failed: %v output=%s", err, output)
	}
}

func TestInstallerImmediatelyConnectsWithoutShellEvaluation(t *testing.T) {
	target := runtime.GOOS + "_" + runtime.GOARCH
	if !installerPlatform() {
		t.Skip("unsupported installer platform")
	}
	for _, mode := range []string{"attach", "connect", "session"} {
		t.Run(mode, func(t *testing.T) {
			// The synthetic release records its exact argv after the required version probe.
			// The Session token arrives through the environment, never argv.
			body := []byte("#!/bin/sh\nif [ \"$1\" = --version ]; then printf '%s\\n' 'ci-agent 0.1.0'; else printf '%s\\n' \"$@\" \"env=${CI_AGENT_SESSION_TOKEN:-}\"; fi\n")
			archive := releaseArchive(t, "ci-agent", body)
			filename := "ci-agent_0.1.0_" + target + ".tar.gz"
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/cli/VERSION":
					fmt.Fprintln(w, "0.1.0")
				case "/cli/releases/0.1.0/SHA256SUMS":
					fmt.Fprintf(w, "%x  %s\n", sha256.Sum256(archive), filename)
				case "/cli/releases/0.1.0/" + filename:
					w.Write(archive)
				default:
					t.Error("unexpected installer request")
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			command := mode
			if mode == "session" {
				command = "attach"
			}
			args := []string{"install.sh", "--server", server.URL, "--" + command, "existing-task"}
			expected := command + "\nexisting-task\n--server\n" + server.URL + "\nenv=\n"
			environment := replaceEnvironment(os.Environ(), "CI_AGENT_SESSION_TOKEN", "")
			if mode == "session" {
				environment = replaceEnvironment(environment, "CI_AGENT_SESSION_TOKEN", "synthetic-session-token")
				expected = command + "\nexisting-task\n--server\n" + server.URL + "\nenv=synthetic-session-token\n"
			}
			cmd := exec.Command("sh", args...)
			cmd.Env = replaceEnvironment(environment, "CI_AGENT_INSTALL_DIR", filepath.Join(t.TempDir(), "bin"))
			output, err := cmd.CombinedOutput()
			if err != nil || !strings.HasSuffix(string(output), expected) {
				t.Fatalf("installer did not execute the intended connection: %v %s", err, output)
			}
		})
	}
	for _, args := range [][]string{{"--attach", "$(touch unexpected)"}, {"--attach", "task", "--connect", "task"}, {"--connect", "../task"}, {"--connect", "task", "--token", "synthetic-token"}, {"--token", "synthetic-token"}} {
		cmd := exec.Command("sh", append([]string{"install.sh", "--server", "https://example.test"}, args...)...)
		if err := cmd.Run(); err == nil {
			t.Fatal("unsafe immediate connection accepted")
		}
	}
}
