// project-tool-host is copied or mounted as a static executable. It never runs
// the image entrypoint and does not require Node, Git or a shell for direct argv.
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const (
	maxFiles   = 50_000
	maxBytes   = 48 << 20
	maxPacket  = maxBytes + 1<<20
	maxOutput  = 512 << 10
	maxCommand = 64 << 10
	work       = "/work"
	home       = "/.dev-agent-home"
)

var invalid = errors.New("invalid project tool request")

type verification struct {
	Verify string   `json:"verify"`
	Tools  []string `json:"tools"`
}

type proof struct {
	Digests map[string]string `json:"digests"`
}

type limitedBuffer struct {
	data     bytes.Buffer
	overflow bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	n := len(p)
	if room := maxOutput - b.data.Len(); n > room {
		p = p[:room]
		b.overflow = true
	}
	_, err := b.data.Write(p)
	return n, err
}

func decode(r io.Reader, v any) error {
	data, err := io.ReadAll(io.LimitReader(r, maxPacket+1))
	if err != nil || len(data) > maxPacket {
		return invalid
	}
	return json.Unmarshal(data, v)
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, 24*time.Hour)
	defer cancel()
	if len(os.Args) != 2 || dispatch(ctx, os.Args[1]) != nil {
		// Never send a path, a script, environment variables or raw parser errors.
		os.Exit(1)
	}
}

func dispatch(ctx context.Context, mode string) error {
	encode := json.NewEncoder(os.Stdout).Encode
	switch mode {
	case "hold":
		<-ctx.Done()
		return nil
	case "serve":
		return serve(ctx)
	case "verify":
		var req verification
		if err := decode(os.Stdin, &req); err != nil {
			return err
		}
		result, err := verify(ctx, req)
		if err != nil {
			return err
		}
		return encode(result)
	case "run":
		var req request
		if err := decode(os.Stdin, &req); err != nil {
			return encode(notStarted("Invalid project tool request"))
		}
		result, err := run(ctx, work, req)
		if err != nil {
			return err
		}
		return encode(result)
	}
	return invalid
}

func userID() (int, int) {
	if os.Geteuid() == 0 {
		return 1000, 1000
	}
	return os.Geteuid(), os.Getegid()
}

// The project user owns this directory, but cannot replace it in its parent.
func userDirectory(path string) error {
	if err := os.Mkdir(path, 0700); err != nil && !os.IsExist(err) {
		return err
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	if os.Geteuid() == 0 {
		return f.Chown(userID())
	}
	return nil
}

func command(ctx context.Context, dir string, argv []string, root bool) (*exec.Cmd, error) {
	if len(argv) == 0 || argv[0] == "" {
		return nil, invalid
	}
	size := 0
	for _, arg := range argv {
		size += len(arg) + 1
		if size > maxCommand || strings.ContainsRune(arg, 0) {
			return nil, invalid
		}
	}
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Dir = dir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if !root {
		projectHome := filepath.Join(filepath.Dir(dir), ".dev-agent-home")
		if os.Geteuid() != 0 && dir == "/" {
			projectHome = os.Getenv("HOME")
		}
		if err := userDirectory(projectHome); err != nil {
			return nil, err
		}
		if os.Geteuid() == 0 {
			uid, gid := userID()
			cmd.SysProcAttr.Credential = &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid)}
		}
		cmd.Env = append(os.Environ(), "HOME="+projectHome, "USER=project", "LOGNAME=project", "PWD="+dir)
	}
	cmd.Cancel = func() error {
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	cmd.WaitDelay = 2 * time.Second
	return cmd, nil
}

func execute(cmd *exec.Cmd) (bool, error) {
	if err := cmd.Start(); err != nil {
		return false, err
	}
	err := cmd.Wait()
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	return true, err
}

func script(ctx context.Context, dir, body string, root bool) error {
	if body == "" {
		return nil
	}
	cmd, err := command(ctx, dir, []string{"/bin/sh", "-ec", body}, root)
	if err != nil {
		return err
	}
	_, err = execute(cmd)
	return err
}

func verify(ctx context.Context, req verification) (proof, error) {
	result := proof{Digests: map[string]string{}}
	if len(req.Tools) > 64 || script(ctx, "/", req.Verify, false) != nil {
		return proof{}, invalid
	}
	for _, name := range req.Tools {
		if name == "" || len(name) > 64 || strings.ContainsAny(name, "/\\") {
			return proof{}, invalid
		}
		path, err := exec.LookPath(name)
		if err != nil || !filepath.IsAbs(path) {
			return proof{}, invalid
		}
		digest, err := toolDigest(path)
		if err != nil {
			return proof{}, err
		}
		result.Digests[name] = digest
	}
	return result, nil
}

func toolDigest(path string) (string, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return "", invalid
	}
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
