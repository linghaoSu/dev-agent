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

const gitCandidateRef = "refs/ci-agent/candidate"
const gitCandidateBundleMaxBytes = 8 * 1024 * 1024

var gitCandidateSHA = regexp.MustCompile("^[a-f0-9]{40}$")

type GitCandidate struct {
	SHA       string `json:"candidateSha"`
	Tree      string `json:"candidateTree"`
	BundleSHA string `json:"bundleSha256"`
}

func (r *Runner) candidateGit(ctx context.Context, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", append([]string{
		"-c", "safe.directory=" + r.workdir, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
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

func (r *Runner) exportImplementationCandidate(base string) (*GitCandidate, error) {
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
	if err != nil || !gitCandidateSHA.MatchString(tree) || original == tree {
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
	if !gitCandidateSHA.MatchString(commit) {
		return nil, errors.New("the implementation candidate is invalid")
	}
	return r.persistCandidate(ctx, commit, tree, base)
}

func (r *Runner) persistCandidate(ctx context.Context, commit, tree, base string) (*GitCandidate, error) {
	file, err := os.CreateTemp(r.output, ".candidate-*")
	if err != nil {
		return nil, err
	}
	defer os.Remove(file.Name())
	hash := sha256.New()
	if err := r.candidateGit(ctx, "update-ref", gitCandidateRef, commit).Run(); err != nil {
		file.Close()
		return nil, err
	}
	cmd := r.candidateGit(ctx, "bundle", "create", "-", gitCandidateRef, "^"+base)
	cmd.Stdout = &boundedWriter{writer: io.MultiWriter(file, hash), remaining: gitCandidateBundleMaxBytes}
	if err := cmd.Run(); err != nil {
		file.Close()
		return nil, err
	}
	if err := errors.Join(file.Chmod(0640), file.Sync(), file.Close()); err != nil {
		return nil, err
	}
	if err := os.Rename(file.Name(), filepath.Join(r.output, "git-candidate.bundle")); err != nil {
		return nil, err
	}
	return &GitCandidate{SHA: commit, Tree: tree, BundleSHA: fmt.Sprintf("%x", hash.Sum(nil))}, nil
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
