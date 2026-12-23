package supervisor

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const agentID = 0

type StartStatus uint8

const (
	Started StartStatus = iota
	AlreadyStarted
	Conflict
	InvalidHead
	StartFailed
	Closed
	BrowserPending
)

type StartRequest struct {
	TaskEnvironment *TaskEnvironment `json:"taskEnvironment,omitempty"`
	Prompt          string           `json:"prompt"`
	TargetSHA       string           `json:"targetSha"`
	Implementation  bool             `json:"implementation,omitempty"`
}

type Receipt struct {
	ProjectEnvironmentRevision string        `json:"projectEnvironmentRevision,omitempty"`
	RunID                      string        `json:"runId"`
	TargetSHA                  string        `json:"targetSha"`
	PromptDigest               string        `json:"promptDigest"`
	State                      string        `json:"state"`
	ExitCode                   *int          `json:"exitCode,omitempty"`
	Signal                     string        `json:"signal,omitempty"`
	Error                      string        `json:"error,omitempty"`
	Implementation             bool          `json:"implementation,omitempty"`
	Candidate                  *GitCandidate `json:"candidate,omitempty"`
}

type Runner struct {
	mu             sync.Mutex
	workdir        string
	reference      string
	output         string
	executable     string
	claude         *claudeReview
	gatewayArgs    []string
	browserEnabled bool
	current        *Receipt
	process        *os.Process
	done           chan struct{}
	stopping       bool
	closing        bool
}

func (r *Runner) persist() error {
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

func (r *Runner) Prepare() error {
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

// UseProjectReference is configured by the trusted ActorTemplate before serving traffic.
func (r *Runner) UseProjectReference() {
	r.reference = "/run/ci-agent-project-reference"
}

func readOnlyRootDirectory(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir() && info.Mode().Perm()&0222 == 0 && info.Sys().(*syscall.Stat_t).Uid == 0
}

func (r *Runner) verifyHead(ctx context.Context, target string) bool {
	path := r.workdir
	args := []string{"-c", "safe.directory=" + path, "rev-parse", "--verify", "HEAD"}
	if r.reference != "" {
		path = r.reference
		if !readOnlyRootDirectory(path) || !readOnlyRootDirectory(filepath.Join(path, ".git")) {
			return false
		}
		args = append([]string{"-c", "safe.directory=" + path}, args...)
	}
	git := exec.CommandContext(ctx, "git", args...)
	git.Dir, git.SysProcAttr = path, childAttributes()
	if r.reference != "" {
		git.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=/home/node", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null"}
	}
	head, err := git.Output()
	return err == nil && strings.TrimSpace(string(head)) == target
}

func (r *Runner) agentCommand() *exec.Cmd {
	answer := filepath.Join(r.output, "answer", "final.txt")
	if r.claude != nil {
		return r.claude.command(r.executable, answer)
	}
	args := append([]string{"-a", "never"}, r.gatewayArgs...)
	args = append(args, "exec")
	if r.reference != "" {
		// start verifies the separate read-only reference before launching in scratch.
		args = append(args, "--skip-git-repo-check")
	}
	// The outer task sandbox isolates the process; allow task-local filesystem writes.
	args = append(args, "--sandbox", "danger-full-access", "--json", "--output-last-message", answer, "-")
	cmd := exec.Command(r.executable, args...)
	cmd.Env = append(os.Environ(), "HOME=/home/node")
	return cmd
}

func (r *Runner) start(id string, input StartRequest) StartStatus {
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte(input.Prompt)))
	if r.current != nil {
		if r.current.ProjectEnvironmentRevision == input.TaskEnvironment.revision() && r.current.RunID == id && r.current.TargetSHA == input.TargetSHA && r.current.PromptDigest == hash && r.current.Implementation == input.Implementation {
			return AlreadyStarted
		}
		return Conflict
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if input.Implementation && (r.reference != "" || r.claude != nil || !gitCandidateSHA.MatchString(input.TargetSHA)) {
		return InvalidHead
	}
	if !r.verifyHead(ctx, input.TargetSHA) {
		return InvalidHead
	}
	cmd := r.agentCommand()
	if env := input.TaskEnvironment; env != nil {
		if input.Implementation || r.reference != "" || r.claude != nil || !env.apply(cmd) {
			return Conflict
		}
	}
	if r.browserEnabled && !browserReady() {
		return BrowserPending
	}
	stdout, err := os.OpenFile(filepath.Join(r.output, "stdout.jsonl"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0640)
	if err != nil {
		return StartFailed
	}
	stderr, err := os.OpenFile(filepath.Join(r.output, "stderr.log"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0640)
	if err != nil {
		stdout.Close()
		return StartFailed
	}
	r.current = &Receipt{ProjectEnvironmentRevision: input.TaskEnvironment.revision(), RunID: id, TargetSHA: input.TargetSHA, PromptDigest: hash, State: "running", Implementation: input.Implementation}
	if err := r.persist(); err != nil {
		stdout.Close()
		stderr.Close()
		r.current.State, r.current.Error = "failed", "result_unavailable"
		return StartFailed
	}
	// Only the restored browser review mounts this package volume. The wrapper
	// stays in the supervised process group and execs the original Codex argv.
	if r.browserEnabled && !input.Implementation && r.claude == nil && r.reference == "" {
		// The root-owned output directory is read-only to the agent. Only the
		// trusted wrapper inherits this optional status descriptor.
		const volume = "/run/ci-agent-vue-cache"
		status, err := os.OpenFile(filepath.Join(r.output, "review-store.status"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0640)
		if err == nil {
			defer status.Close()
		}
		// The preparer owns this volume as uid 1000 with mode 0700.
		// The supervisor lacks DAC_OVERRIDE. Only the child can inspect its contents.
		if info, err := os.Lstat(volume); err == nil && info.IsDir() {
			if status != nil {
				cmd.ExtraFiles = []*os.File{status}
			}
			cmd.Path = "/opt/ci-agent/restore-review-store.sh"
			cmd.Args = append([]string{cmd.Path}, cmd.Args...)
		} else if status != nil {
			if os.IsNotExist(err) {
				status.WriteString("unmounted\n")
			} else {
				status.WriteString("unavailable\n")
			}
		}
	}
	cmd.Dir, cmd.SysProcAttr = r.workdir, childAttributes()
	cmd.Stdin, cmd.Stdout, cmd.Stderr = strings.NewReader(input.Prompt), stdout, stderr
	if err := cmd.Start(); err != nil {
		stdout.Close()
		stderr.Close()
		r.current.State, r.current.Error = "failed", "agent_start_failed"
		if err := r.persist(); err != nil {
			log.Print("could not persist agent startup result")
		}
		return StartFailed
	}
	r.process, r.done = cmd.Process, make(chan struct{})
	go r.wait(cmd, stdout, stderr)
	return Started
}

func (r *Runner) wait(cmd *exec.Cmd, stdout, stderr *os.File) {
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
	if r.current.Implementation && r.current.State == "exited" && r.current.ExitCode != nil && *r.current.ExitCode == 0 {
		candidate, err := r.exportImplementationCandidate(r.current.TargetSHA)
		if err != nil {
			r.current.State, r.current.Error = "failed", "candidate_unavailable"
		} else {
			r.current.Candidate = candidate
		}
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
func (r *Runner) stop() {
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

// New creates a one-run supervisor. Call Prepare before exposing its controls.
func New(workdir, output, executable string) *Runner {
	return &Runner{workdir: workdir, output: output, executable: executable}
}

func (r *Runner) Start(id string, input StartRequest) (Receipt, StartStatus) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closing {
		return Receipt{}, Closed
	}
	status := r.start(id, input)
	if status == Started || status == AlreadyStarted {
		return *r.current, status
	}
	return Receipt{}, status
}

func (r *Runner) Lookup(id string) (Receipt, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.current == nil || r.current.RunID != id {
		return Receipt{}, false
	}
	return *r.current, true
}

func (r *Runner) Cancel(id string) (Receipt, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.current == nil || r.current.RunID != id {
		return Receipt{}, false
	}
	r.stop()
	return *r.current, true
}

func (r *Runner) Close(ctx context.Context) error {
	r.mu.Lock()
	r.closing = true
	r.stop()
	done := r.done
	r.mu.Unlock()
	if done == nil {
		return nil
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
