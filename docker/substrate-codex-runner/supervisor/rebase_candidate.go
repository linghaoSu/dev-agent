package supervisor

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const rebaseCandidateRef = "refs/ci-agent/candidate"
const rebaseBundleMaxBytes = 8 * 1024 * 1024

var rebaseSHA = regexp.MustCompile("^[a-f0-9]{40}$")

type RebaseRequest struct {
	BaseSHA   string `json:"baseSha"`
	SourceRef string `json:"sourceRef"`
}

type RebaseCandidate struct {
	SHA       string `json:"candidateSha"`
	Tree      string `json:"candidateTree"`
	BundleSHA string `json:"bundleSha256"`
}

func sameRebaseRequest(left, right *RebaseRequest) bool {
	return left == nil && right == nil || left != nil && right != nil && *left == *right
}

func (r *Runner) candidateGit(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", append([]string{
		"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
		"-c", "protocol.allow=never", "-c", "credential.helper=",
	}, args...)...)
	cmd.Dir, cmd.SysProcAttr = r.workdir, childAttributes()
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/home/node", "GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL=/dev/null", "GIT_NO_REPLACE_OBJECTS=1", "GIT_TERMINAL_PROMPT=0", "GIT_OPTIONAL_LOCKS=0"}
	return cmd
}

func (r *Runner) candidateGitRead(ctx context.Context, args ...string) (string, error) {
	var out strings.Builder
	cmd := r.candidateGit(ctx, args...)
	cmd.Stdout = &boundedWriter{writer: &out, remaining: 4096}
	if err := cmd.Run(); err != nil {
		return "", err
	}
	return strings.TrimSpace(out.String()), nil
}

func (r *Runner) validateRebaseStart(ctx context.Context, input StartRequest) bool {
	request := input.Rebase
	if request == nil || !rebaseSHA.MatchString(input.TargetSHA) || !rebaseSHA.MatchString(request.BaseSHA) ||
		len(request.SourceRef) > 266 || !strings.HasPrefix(request.SourceRef, "refs/heads/") {
		return false
	}
	if r.candidateGit(ctx, "check-ref-format", request.SourceRef).Run() != nil {
		return false
	}
	ref, err := r.candidateGitRead(ctx, "symbolic-ref", "--quiet", "HEAD")
	if err != nil || ref != request.SourceRef {
		return false
	}
	base, err := r.candidateGitRead(ctx, "rev-parse", "--verify", request.BaseSHA+"^{commit}")
	return err == nil && base == request.BaseSHA
}

func (r *Runner) exportRebaseCandidate(sourceSHA string, request *RebaseRequest) (*RebaseCandidate, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	ref, err := r.candidateGitRead(ctx, "symbolic-ref", "--quiet", "HEAD")
	if err != nil || ref != request.SourceRef {
		return nil, errors.New("candidate branch changed")
	}
	status, err := r.candidateGitRead(ctx, "status", "--porcelain", "--ignore-submodules=all")
	if err != nil || status != "" {
		return nil, errors.New("candidate workspace is not clean")
	}
	commit, err := r.candidateGitRead(ctx, "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil || !rebaseSHA.MatchString(commit) {
		return nil, errors.New("candidate commit is invalid")
	}
	tree, err := r.candidateGitRead(ctx, "rev-parse", "--verify", commit+"^{tree}")
	if err != nil || !rebaseSHA.MatchString(tree) ||
		r.candidateGit(ctx, "merge-base", "--is-ancestor", request.BaseSHA, commit).Run() != nil {
		return nil, errors.New("candidate does not contain the frozen rebase target")
	}
	if commit == sourceSHA || commit == request.BaseSHA {
		return r.persistCandidate(ctx, commit, tree)
	}
	return r.persistCandidate(ctx, commit, tree, sourceSHA, request.BaseSHA)
}

func (r *Runner) exportImplementationCandidate(base string) (*RebaseCandidate, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	head, err := r.candidateGitRead(ctx, "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil || head != base || r.candidateGit(ctx, "add", "-A", "--", ".").Run() != nil {
		return nil, errors.New("the implementation departed from its approved base")
	}
	original, err := r.candidateGitRead(ctx, "rev-parse", "--verify", base+"^{tree}")
	if err != nil {
		return nil, err
	}
	tree, err := r.candidateGitRead(ctx, "write-tree")
	if err != nil || !rebaseSHA.MatchString(tree) || original == tree {
		return nil, errors.New("the approved implementation produced no changed tree")
	}
	command := r.candidateGit(ctx, "-c", "commit.gpgsign=false", "commit-tree", tree, "-p", base, "-m", "Implementation candidate")
	command.Env = append(command.Env, "GIT_AUTHOR_NAME=CI Agent Candidate", "GIT_AUTHOR_EMAIL=ci-agent-candidate@example.invalid",
		"GIT_COMMITTER_NAME=CI Agent Candidate", "GIT_COMMITTER_EMAIL=ci-agent-candidate@example.invalid")
	var result strings.Builder
	command.Stdout = &boundedWriter{writer: &result, remaining: 128}
	if err := command.Run(); err != nil {
		return nil, err
	}
	commit := strings.TrimSpace(result.String())
	if !rebaseSHA.MatchString(commit) {
		return nil, errors.New("the implementation candidate is invalid")
	}
	return r.persistCandidate(ctx, commit, tree, base)
}

func (r *Runner) persistCandidate(ctx context.Context, commit, tree string, prerequisites ...string) (*RebaseCandidate, error) {
	file, err := os.CreateTemp(r.output, ".candidate-*")
	if err != nil {
		return nil, err
	}
	defer os.Remove(file.Name())
	hash := sha256.New()
	if len(prerequisites) > 0 {
		if err := r.candidateGit(ctx, "update-ref", rebaseCandidateRef, commit).Run(); err != nil {
			file.Close()
			return nil, err
		}
		args := []string{"bundle", "create", "-", rebaseCandidateRef}
		for _, sha := range prerequisites {
			args = append(args, "^"+sha)
		}
		cmd := r.candidateGit(ctx, args...)
		cmd.Stdout = &boundedWriter{writer: io.MultiWriter(file, hash), remaining: rebaseBundleMaxBytes}
		if err := cmd.Run(); err != nil {
			file.Close()
			return nil, err
		}
	}
	if err := errors.Join(file.Chmod(0640), file.Sync(), file.Close()); err != nil {
		return nil, err
	}
	if err := os.Rename(file.Name(), filepath.Join(r.output, "git-candidate.bundle")); err != nil {
		return nil, err
	}
	return &RebaseCandidate{SHA: commit, Tree: tree, BundleSHA: fmt.Sprintf("%x", hash.Sum(nil))}, nil
}

type boundedWriter struct {
	writer    io.Writer
	remaining int
}

func (out *boundedWriter) Write(bytes []byte) (int, error) {
	if len(bytes) > out.remaining {
		return 0, errors.New("candidate output exceeds its limit")
	}
	written, err := out.writer.Write(bytes)
	out.remaining -= written
	return written, err
}
