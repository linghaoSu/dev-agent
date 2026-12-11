package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	workspace = "/workspace"
	outputDir = "/run/ci-agent-output"
	tokenFile = "/run/ci-agent-control/token"
	agentID   = 1000
)

var (
	runPattern   = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	shaPattern   = regexp.MustCompile(`^([a-f0-9]{40}|[a-f0-9]{64})$`)
	tokenPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

type startRequest struct {
	Prompt    string `json:"prompt"`
	TargetSHA string `json:"targetSha"`
}

type receipt struct {
	RunID        string `json:"runId"`
	TargetSHA    string `json:"targetSha"`
	PromptDigest string `json:"promptDigest"`
	State        string `json:"state"`
	ExitCode     *int   `json:"exitCode,omitempty"`
	Signal       string `json:"signal,omitempty"`
	Error        string `json:"error,omitempty"`
}

type runner struct {
	mu       sync.Mutex
	workdir  string
	output   string
	token    string
	codex    string
	current  *receipt
	process  *os.Process
	done     chan struct{}
	stopping bool
	closing  bool
}

func (r *runner) persist() error {
	tmp, err := os.CreateTemp(r.output, ".result-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	err = errors.Join(tmp.Chmod(0640), json.NewEncoder(tmp).Encode(r.current), tmp.Sync(), tmp.Close())
	if err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), filepath.Join(r.output, "result.json")); err != nil {
		return err
	}
	dir, err := os.Open(r.output)
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}

func (r *runner) prepare() error {
	if err := os.MkdirAll(r.output, 0750); err != nil {
		return err
	}
	if err := os.Chown(r.output, 0, agentID); err != nil {
		return err
	}
	if err := os.Chmod(r.output, os.ModeSetgid|0750); err != nil {
		return err
	}
	answerDir := filepath.Join(r.output, "answer")
	if err := os.MkdirAll(answerDir, 0750); err != nil {
		return err
	}
	if err := os.Chown(answerDir, agentID, agentID); err != nil {
		return err
	}
	data, err := os.ReadFile(filepath.Join(r.output, "result.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, &r.current); err != nil {
		return err
	}
	if r.current == nil {
		return errors.New("empty saved Runner result")
	}
	if r.current.State == "running" {
		r.current.State, r.current.Error = "failed", "runner_restarted"
		return r.persist()
	}
	return nil
}

func childAttributes() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		Setpgid:    true,
		Credential: &syscall.Credential{Uid: agentID, Gid: agentID},
	}
}

func (r *runner) start(id string, input startRequest) int {
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte(input.Prompt)))
	if r.current != nil {
		if r.current.RunID == id && r.current.TargetSHA == input.TargetSHA && r.current.PromptDigest == hash {
			return http.StatusOK
		}
		return http.StatusConflict
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	git := exec.CommandContext(ctx, "git", "rev-parse", "--verify", "HEAD")
	git.Dir, git.SysProcAttr = r.workdir, childAttributes()
	head, err := git.Output()
	if err != nil || strings.TrimSpace(string(head)) != input.TargetSHA {
		return http.StatusUnprocessableEntity
	}
	stdout, err := os.OpenFile(filepath.Join(r.output, "stdout.jsonl"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0640)
	if err != nil {
		return http.StatusInternalServerError
	}
	stderr, err := os.OpenFile(filepath.Join(r.output, "stderr.log"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0640)
	if err != nil {
		stdout.Close()
		return http.StatusInternalServerError
	}
	r.current = &receipt{RunID: id, TargetSHA: input.TargetSHA, PromptDigest: hash, State: "running"}
	if err := r.persist(); err != nil {
		stdout.Close()
		stderr.Close()
		r.current.State, r.current.Error = "failed", "result_unavailable"
		return http.StatusInternalServerError
	}
	cmd := exec.Command(r.codex, "-a", "never", "exec", "--sandbox", "workspace-write", "--json",
		"--output-last-message", filepath.Join(r.output, "answer", "final.txt"), "-")
	cmd.Dir, cmd.SysProcAttr = r.workdir, childAttributes()
	cmd.Stdin, cmd.Stdout, cmd.Stderr = strings.NewReader(input.Prompt), stdout, stderr
	cmd.Env = append(os.Environ(), "HOME=/home/node")
	if err := cmd.Start(); err != nil {
		stdout.Close()
		stderr.Close()
		r.current.State, r.current.Error = "failed", "agent_start_failed"
		if err := r.persist(); err != nil {
			log.Print("could not persist agent startup result")
		}
		return http.StatusInternalServerError
	}
	r.process, r.done = cmd.Process, make(chan struct{})
	go r.wait(cmd, stdout, stderr)
	return http.StatusAccepted
}

func (r *runner) wait(cmd *exec.Cmd, stdout, stderr *os.File) {
	waitErr := cmd.Wait()
	r.mu.Lock()
	defer r.mu.Unlock()
	defer close(r.done)
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	r.process = nil
	if cmd.ProcessState != nil {
		if status, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok {
			switch {
			case status.Signaled():
				r.current.Signal = status.Signal().String()
			case status.Exited():
				code := status.ExitStatus()
				r.current.ExitCode = &code
			}
		}
	}
	r.current.State = "exited"
	var exitError *exec.ExitError
	if waitErr != nil && !errors.As(waitErr, &exitError) {
		r.current.State, r.current.Error = "failed", "agent_wait_failed"
	}
	if r.stopping {
		r.current.State = "cancelled"
	}
	if err := errors.Join(stdout.Sync(), stdout.Close(), stderr.Sync(), stderr.Close()); err != nil {
		r.current.State, r.current.Error = "failed", "output_unavailable"
	}
	if err := r.persist(); err != nil {
		r.current.State, r.current.Error = "failed", "result_unavailable"
		log.Print("could not persist agent exit result")
	}
	// Wait never races the direct child: it was reaped by exec.Cmd above.
	go reapOrphans()
}

func reapOrphans() {
	for {
		pid, err := syscall.Wait4(-1, nil, syscall.WNOHANG, nil)
		if err != nil {
			return
		}
		if pid == 0 {
			time.Sleep(100 * time.Millisecond)
		}
	}
}

// The caller holds mu until cancellation was requested and the process group
// was captured. The timer checks that the same process is still pending.
func (r *runner) stop() {
	if r.process == nil || r.stopping {
		return
	}
	r.stopping = true
	p := r.process
	_ = syscall.Kill(-p.Pid, syscall.SIGTERM)
	time.AfterFunc(5*time.Second, func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.process == p {
			_ = syscall.Kill(-p.Pid, syscall.SIGKILL)
		}
	})
}

func (r *runner) controlToken() string {
	file, err := os.Open(r.token)
	if err != nil {
		return ""
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0400 || info.Sys().(*syscall.Stat_t).Uid != 0 {
		return ""
	}
	data, err := io.ReadAll(io.LimitReader(file, 66))
	token := strings.TrimSuffix(string(data), "\n")
	if err != nil || !tokenPattern.MatchString(token) {
		return ""
	}
	return token
}

func (r *runner) serve(w http.ResponseWriter, req *http.Request) {
	token := r.controlToken()
	if token == "" {
		http.Error(w, "Runner is waiting for its control credential", http.StatusServiceUnavailable)
		return
	}
	if req.Method == http.MethodGet && req.URL.Path == "/healthz" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if subtle.ConstantTimeCompare([]byte(req.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
		http.Error(w, "Unauthenticated", http.StatusUnauthorized)
		return
	}
	id := strings.TrimPrefix(req.URL.Path, "/runs/")
	if id == req.URL.Path || !runPattern.MatchString(id) {
		http.NotFound(w, req)
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closing {
		http.Error(w, "Runner is stopping", http.StatusServiceUnavailable)
		return
	}
	if req.Method == http.MethodPut {
		var input startRequest
		decoder := json.NewDecoder(http.MaxBytesReader(w, req.Body, 1<<20))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF || len(input.Prompt) == 0 || !shaPattern.MatchString(input.TargetSHA) {
			http.Error(w, "Invalid run input", http.StatusBadRequest)
			return
		}
		status := r.start(id, input)
		if status >= 400 {
			http.Error(w, http.StatusText(status), status)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
	} else {
		if r.current == nil || r.current.RunID != id {
			http.NotFound(w, req)
			return
		}
		switch req.Method {
		case http.MethodGet:
			w.Header().Set("Content-Type", "application/json")
		case http.MethodDelete:
			r.stop()
			w.WriteHeader(http.StatusAccepted)
		default:
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
	}
	_ = json.NewEncoder(w).Encode(r.current)
}

func main() {
	r := &runner{workdir: workspace, output: outputDir, token: tokenFile, codex: "/usr/local/bin/codex"}
	if err := r.prepare(); err != nil {
		log.Fatal("could not prepare Runner output")
	}
	server := &http.Server{Addr: "127.0.0.1:8091", Handler: http.HandlerFunc(r.serve), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()
	go func() {
		if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			log.Fatal("Runner listener failed")
		}
	}()
	<-ctx.Done()
	r.mu.Lock()
	r.closing = true
	r.stop()
	done := r.done
	r.mu.Unlock()
	if done != nil {
		select {
		case <-done:
		case <-time.After(8 * time.Second):
			log.Print("Runner stopped before result was confirmed")
		}
	}
	_ = server.Close()
}
