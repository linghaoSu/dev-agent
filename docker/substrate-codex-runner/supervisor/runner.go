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
	MRScope         string           `json:"mrScope,omitempty"`
	RetryMR         bool             `json:"retryMr,omitempty"`
	Workspace       *MRWorkspace     `json:"mrWorkspace,omitempty"`
	TaskEnvironment *TaskEnvironment `json:"taskEnvironment,omitempty"`
	Glab            *GlabConfig      `json:"glab,omitempty"`
	Prompt          string           `json:"prompt"`
	TargetSHA       string           `json:"targetSha"`
	Implementation  bool             `json:"implementation,omitempty"`
	Commits         bool             `json:"commits,omitempty"`
	BaseSHA         string           `json:"baseSha,omitempty"`
	CommitsRebase   bool             `json:"commitsRebase,omitempty"`
	GitIdentity     *GitIdentity     `json:"gitIdentity,omitempty"`
}

type Receipt struct {
	MRScope                    string        `json:"mrScope,omitempty"`
	ProcessGroup               int           `json:"processGroup,omitempty"`
	Interrupted                *Receipt      `json:"interrupted,omitempty"`
	WorkspaceDigest            string        `json:"workspaceDigest,omitempty"`
	ProjectEnvironmentRevision string        `json:"projectEnvironmentRevision,omitempty"`
	RunID                      string        `json:"runId"`
	TargetSHA                  string        `json:"targetSha"`
	PromptDigest               string        `json:"promptDigest"`
	State                      string        `json:"state"`
	ExitCode                   *int          `json:"exitCode,omitempty"`
	Signal                     string        `json:"signal,omitempty"`
	Error                      string        `json:"error,omitempty"`
	Implementation             bool          `json:"implementation,omitempty"`
	Commits                    bool          `json:"commits,omitempty"`
	BaseSHA                    string        `json:"baseSha,omitempty"`
	CommitsRebase              bool          `json:"commitsRebase,omitempty"`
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
		if r.current.MRScope != "" && r.current.Interrupted != nil && r.current.ProcessGroup > 0 &&
			syscall.Kill(-r.current.ProcessGroup, 0) == syscall.ESRCH {
			r.current.WorkspaceDigest = r.saveMRWorkspace(r.current.TargetSHA)
		}
		return r.persist()
	}
	return nil
}

func childAttributes() *syscall.SysProcAttr {
	attr := &syscall.SysProcAttr{Setpgid: true}
	// gVisor can deny setgroups even for the current identity. Only inherit
	// the configured UID/GID when there are no other group memberships.
	groups, err := os.Getgroups()
	if err == nil && os.Getuid() == agentID && os.Geteuid() == agentID && os.Getgid() == agentID && os.Getegid() == agentID &&
		(len(groups) == 0 || len(groups) == 1 && groups[0] == agentID) {
		return attr
	}
	attr.Credential = &syscall.Credential{Uid: agentID, Gid: agentID}
	return attr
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
	if input.MRScope != "" && (!input.Implementation || input.Commits || len(input.MRScope) != 64) {
		return Conflict
	}
	if input.MRScope == "" && (input.RetryMR || input.Workspace != nil) {
		return Conflict
	}
	var interrupted *Receipt
	if r.current != nil {
		if r.current.MRScope == input.MRScope && r.current.ProjectEnvironmentRevision == input.TaskEnvironment.revision() && r.current.RunID == id && r.current.TargetSHA == input.TargetSHA && r.current.PromptDigest == hash && r.current.Implementation == input.Implementation && r.current.Commits == input.Commits && r.current.BaseSHA == input.BaseSHA && r.current.CommitsRebase == input.CommitsRebase {
			if !input.RetryMR || r.current.Interrupted != nil {
				return AlreadyStarted
			}
			// The original process group must be absent even if only the supervisor was restarted.
			old := r.current
			if old.State != "failed" || old.Error != "runner_restarted" || old.Candidate != nil || r.stopping ||
				old.ProcessGroup <= 0 || r.process != nil || syscall.Kill(-old.ProcessGroup, 0) != syscall.ESRCH {
				return Conflict
			}
			if _, err := os.Lstat(filepath.Join(r.output, "git-candidate.bundle")); !os.IsNotExist(err) {
				return Conflict
			}
			interrupted = old
		} else {
			return Conflict
		}
	} else if input.RetryMR {
		return Conflict
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if input.Implementation && input.Commits {
		return InvalidHead
	}
	if input.Implementation && (r.reference != "" || r.claude != nil || !gitCandidateSHA.MatchString(input.TargetSHA)) {
		return InvalidHead
	}
	if input.Commits && (r.reference != "" || r.claude != nil || !gitCandidateSHA.MatchString(input.TargetSHA) || !gitCandidateSHA.MatchString(input.BaseSHA) || !validGitIdentity(input.GitIdentity)) {
		return InvalidHead
	}
	if !input.Commits && (input.BaseSHA != "" || input.CommitsRebase || input.GitIdentity != nil) {
		return InvalidHead
	}
	if !r.verifyHead(ctx, input.TargetSHA) {
		return InvalidHead
	}
	cmd := r.agentCommand()
	if input.Glab != nil {
		if !validGlabConfig(input.Glab) {
			return Conflict
		}
		glabDir, err := writeGlabConfig("/home/node", input.Glab)
		if err != nil {
			return StartFailed
		}
		cmd.Env = append(cmd.Env,
			"GLAB_CONFIG_DIR="+glabDir,
			"CI_AGENT_GLAB_PROXY=1",
			"GLAB_NO_PROMPT=true",
			"GITLAB_HOST="+input.Glab.Host,
			"GL_HOST="+input.Glab.Host,
		)
	}
	if input.Commits && input.GitIdentity != nil {
		cmd.Env = append(cmd.Env,
			"GIT_AUTHOR_NAME="+input.GitIdentity.Name,
			"GIT_AUTHOR_EMAIL="+input.GitIdentity.Email,
			"GIT_COMMITTER_NAME="+input.GitIdentity.Name,
			"GIT_COMMITTER_EMAIL="+input.GitIdentity.Email,
		)
	}
	if env := input.TaskEnvironment; env != nil {
		if input.Implementation || input.Commits || r.reference != "" || r.claude != nil || !env.apply(cmd) {
			return Conflict
		}
	}
	if r.browserEnabled && !browserReady() {
		return BrowserPending
	}
	if interrupted != nil {
		if err := os.Remove(filepath.Join(r.output, "answer", "final.txt")); err != nil && !os.IsNotExist(err) {
			return StartFailed
		}
	} else if input.Workspace != nil && !r.importMRWorkspace(input.TargetSHA, input.Workspace) {
		return InvalidHead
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
	r.current = &Receipt{MRScope: input.MRScope, Interrupted: interrupted, ProjectEnvironmentRevision: input.TaskEnvironment.revision(), RunID: id, TargetSHA: input.TargetSHA, PromptDigest: hash, State: "running", Implementation: input.Implementation, Commits: input.Commits, BaseSHA: input.BaseSHA, CommitsRebase: input.CommitsRebase}
	if err := r.persist(); err != nil {
		stdout.Close()
		stderr.Close()
		r.current.State, r.current.Error = "failed", "result_unavailable"
		return StartFailed
	}
	// Only the restored browser review mounts this package volume. The wrapper
	// stays in the supervised process group and execs the original Codex argv.
	if r.browserEnabled && !input.Implementation && !input.Commits && r.claude == nil && r.reference == "" {
		// The wrapper closes the optional status descriptor for pnpm and Codex.
		const volume = "/run/ci-agent-vue-cache"
		status, err := os.OpenFile(filepath.Join(r.output, "review-store.status"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0640)
		if err == nil {
			defer status.Close()
		}
		// The preparer leaves the volume owned by UID 1000 with mode 0700.
		// The wrapper checks the store and restores dependencies as UID 0.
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
	if input.MRScope != "" {
		r.current.ProcessGroup = cmd.Process.Pid
		if err := r.persist(); err != nil {
			r.stop()
		}
	}
	go r.wait(cmd, stdout, stderr, input.GitIdentity, input.Prompt)
	return Started
}

func (r *Runner) commitsExplicitlyDeclined() bool {
	data, err := os.ReadFile(filepath.Join(r.output, "answer", "final.txt"))
	if err != nil {
		return false
	}
	trimmed := strings.TrimSpace(string(data))
	return strings.HasPrefix(trimmed, "无法安全整理提交:") || strings.HasPrefix(trimmed, "无法安全整理提交：")
}

func (r *Runner) wait(cmd *exec.Cmd, stdout, stderr *os.File, gitIdentity *GitIdentity, originalPrompt string) {
	const maxCommitsCorrections = 2
	defer close(r.done)

	for attempt := 0; ; attempt++ {
		waitErr := cmd.Wait()
		r.mu.Lock()
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		r.process = nil
		var sig string
		var exitCode *int
		if cmd.ProcessState != nil {
			if status, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok {
				switch {
				case status.Signaled():
					sig = status.Signal().String()
				case status.Exited():
					code := status.ExitStatus()
					exitCode = &code
				}
			}
		}
		nextState := "exited"
		nextErr := ""
		var exitError *exec.ExitError
		if waitErr != nil && !errors.As(waitErr, &exitError) {
			nextState, nextErr = "failed", "agent_wait_failed"
		}
		if r.stopping {
			nextState = "cancelled"
		}

		isCommitsSuccess := r.current.Commits && nextState == "exited" && exitCode != nil && *exitCode == 0
		targetSHA, baseSHA, commitsRebase := r.current.TargetSHA, r.current.BaseSHA, r.current.CommitsRebase
		if !isCommitsSuccess {
			r.current.Signal, r.current.ExitCode = sig, exitCode
			r.current.State, r.current.Error = nextState, nextErr
			if err := errors.Join(stdout.Sync(), stdout.Close(), stderr.Sync(), stderr.Close()); err != nil {
				r.current.State, r.current.Error = "failed", "output_unavailable"
			}
			if r.current.MRScope != "" {
				r.current.WorkspaceDigest = r.saveMRWorkspace(r.current.TargetSHA)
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
			r.mu.Unlock()
			go reapOrphans()
			return
		}
		// Keep r.current.State == "running" while verifying/correcting commits
		// so the Manager never observes a premature "exited" state before result.json
		// and git-candidate.bundle are durably written.
		r.mu.Unlock()

		if r.commitsExplicitlyDeclined() {
			r.mu.Lock()
			r.current.Signal, r.current.ExitCode = sig, exitCode
			r.current.State = "exited"
			if err := errors.Join(stdout.Sync(), stdout.Close(), stderr.Sync(), stderr.Close()); err != nil {
				r.current.State, r.current.Error = "failed", "output_unavailable"
			}
			if err := r.persist(); err != nil {
				r.current.State, r.current.Error = "failed", "result_unavailable"
				log.Print("could not persist agent exit result")
			}
			r.mu.Unlock()
			go reapOrphans()
			return
		}

		candidate, diagnostic, exportErr := r.exportCommitsCandidate(targetSHA, baseSHA, commitsRebase)
		if exportErr == nil {
			r.mu.Lock()
			r.current.Signal, r.current.ExitCode = sig, exitCode
			r.current.State = "exited"
			r.current.Candidate = candidate
			if err := errors.Join(stdout.Sync(), stdout.Close(), stderr.Sync(), stderr.Close()); err != nil {
				r.current.State, r.current.Error = "failed", "output_unavailable"
			}
			if err := r.persist(); err != nil {
				r.current.State, r.current.Error = "failed", "result_unavailable"
				log.Print("could not persist agent exit result")
			}
			r.mu.Unlock()
			go reapOrphans()
			return
		}

		log.Printf("commits verification attempt %d failed: %v", attempt+1, exportErr)
		if diagnostic == "" || attempt >= maxCommitsCorrections {
			r.mu.Lock()
			r.current.Signal, r.current.ExitCode = sig, exitCode
			r.current.State, r.current.Error = "failed", "candidate_unavailable"
			if err := errors.Join(stdout.Sync(), stdout.Close(), stderr.Sync(), stderr.Close()); err != nil {
				r.current.State, r.current.Error = "failed", "output_unavailable"
			}
			if err := r.persist(); err != nil {
				r.current.State, r.current.Error = "failed", "result_unavailable"
				log.Print("could not persist agent exit result")
			}
			r.mu.Unlock()
			go reapOrphans()
			return
		}

		correctionPrompt := fmt.Sprintf(
			"%s\n\nPost-run git verification failed (attempt %d/%d):\n%s\n\nFix this issue directly in /workspace using git, verify your worktree is clean and history is linear, ensure commit messages pass project commit rules (you may use `git commit --no-verify` once commit messages are valid), and do NOT run git push.",
			originalPrompt, attempt+1, maxCommitsCorrections, diagnostic,
		)
		nextCmd := r.agentCommand()
		if gitIdentity != nil {
			nextCmd.Env = append(nextCmd.Env,
				"GIT_AUTHOR_NAME="+gitIdentity.Name,
				"GIT_AUTHOR_EMAIL="+gitIdentity.Email,
				"GIT_COMMITTER_NAME="+gitIdentity.Name,
				"GIT_COMMITTER_EMAIL="+gitIdentity.Email,
			)
		}
		nextCmd.Dir, nextCmd.SysProcAttr = r.workdir, childAttributes()
		nextCmd.Stdin, nextCmd.Stdout, nextCmd.Stderr = strings.NewReader(correctionPrompt), stdout, stderr

		r.mu.Lock()
		if r.stopping {
			r.current.State = "cancelled"
			_ = errors.Join(stdout.Sync(), stdout.Close(), stderr.Sync(), stderr.Close())
			_ = r.persist()
			r.mu.Unlock()
			go reapOrphans()
			return
		}
		if err := nextCmd.Start(); err != nil {
			r.current.State, r.current.Error = "failed", "agent_start_failed"
			_ = errors.Join(stdout.Sync(), stdout.Close(), stderr.Sync(), stderr.Close())
			_ = r.persist()
			r.mu.Unlock()
			go reapOrphans()
			return
		}
		r.current.State = "running"
		r.process = nextCmd.Process
		cmd = nextCmd
		r.mu.Unlock()
	}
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
	if r.stopping {
		return
	}
	r.stopping = true
	p := r.process
	if p == nil {
		// Verification runs between agent processes. Keep cancellation set for the next launch.
		return
	}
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
