package supervisor

import (
	"bytes"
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
var gitIdentityValue = regexp.MustCompile(`^[^<>\x00-\x1f\x7f]{1,256}$`)

type GitIdentity struct {
	Name  string `json:"name"`
	Email string `json:"email"`
}

func validGitIdentity(id *GitIdentity) bool {
	return id != nil && gitIdentityValue.MatchString(id.Name) && gitIdentityValue.MatchString(id.Email)
}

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

func (r *Runner) exportCommitsCandidate(target, base string, rebase bool) (*GitCandidate, string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	for _, marker := range []string{"rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"} {
		if _, err := os.Stat(filepath.Join(r.workdir, ".git", marker)); err == nil {
			return nil, fmt.Sprintf("A git operation (%s) is still in progress. Complete or abort it and leave a clean working tree.", marker),
				errors.New("git operation in progress")
		}
	}
	status, err := r.candidateGitRead(ctx, "status", "--porcelain")
	if err != nil {
		return nil, "", err
	}
	if status != "" {
		return nil, "Working tree is not clean. Commit, restore, or remove all uncommitted/untracked changes:\n" + status,
			errors.New("commits working tree is not clean")
	}

	head, err := r.candidateGitRead(ctx, "rev-parse", "--verify", "HEAD^{commit}")
	if err != nil || !gitCandidateSHA.MatchString(head) {
		return nil, "", errors.New("commits HEAD is invalid")
	}
	tree, err := r.candidateGitRead(ctx, "rev-parse", "--verify", "HEAD^{tree}")
	if err != nil || !gitCandidateSHA.MatchString(tree) {
		return nil, "", errors.New("commits HEAD tree is invalid")
	}

	var bundleBase string
	if rebase {
		if err := r.candidateGit(ctx, "merge-base", "--is-ancestor", base, head).Run(); err != nil {
			return nil, fmt.Sprintf("HEAD (%s) is not rebased onto the frozen target commit (%s). Rebase your reorganized commits onto %s.", head, base, base),
				errors.New("commits HEAD is not rebased onto target")
		}
		bundleBase = base
	} else {
		mergeBase, err := r.candidateGitRead(ctx, "merge-base", base, target)
		if err != nil || !gitCandidateSHA.MatchString(mergeBase) {
			return nil, "", errors.New("could not determine merge-base")
		}
		if err := r.candidateGit(ctx, "merge-base", "--is-ancestor", mergeBase, head).Run(); err != nil {
			return nil, fmt.Sprintf("HEAD (%s) is not descended from the original merge-base (%s). Rebuild linear commits on top of %s.", head, mergeBase, mergeBase),
				errors.New("commits HEAD is not descended from merge-base")
		}
		expectedTree, err := r.candidateGitRead(ctx, "rev-parse", "--verify", target+"^{tree}")
		if err != nil || !gitCandidateSHA.MatchString(expectedTree) {
			return nil, "", errors.New("could not read original MR HEAD tree")
		}
		if tree != expectedTree {
			diffStat, _ := r.candidateGitRead(ctx, "diff", "--stat", target, head)
			return nil, fmt.Sprintf("Final HEAD tree differs from the original MR HEAD (%s). Restore all file contents so `git diff %s HEAD` is empty.\n%s", target, target, diffStat),
				errors.New("commits HEAD tree differs from original target tree")
		}
		bundleBase = mergeBase
	}

	if head == target {
		if head == bundleBase {
			return nil, "", errors.New("no MR commits to reorganize")
		}
		return nil, fmt.Sprintf("HEAD is still the frozen MR source %s. Inspect `git log --oneline %s..HEAD` from the merge-base with the frozen target %s. "+
			"To consolidate, use `git reset --soft %s` and commit the staged net change as one logical commit or restage by group. Follow the user's explicit count and grouping. "+
			"Verify `git diff --exit-code %s HEAD` before any requested rebase. If the history is already satisfactory and no meaningful rewrite is requested, report `无法安全整理提交:` and explain. Never create empty or timestamp-only commits.",
			target, bundleBase, base, bundleBase, target), errors.New("commits HEAD is unchanged")
	}

	merges, err := r.candidateGitRead(ctx, "rev-list", "--merges", bundleBase+".."+head)
	if err != nil {
		return nil, "", err
	}
	if merges != "" {
		return nil, fmt.Sprintf("History between %s and HEAD contains merge commits (%s). Flatten them into strictly linear commits.", bundleBase, merges),
			errors.New("commits history contains merge commits")
	}

	if rebase && head == base {
		candidate, err := r.persistEmptyCandidate(head, tree)
		return candidate, "", err
	}
	if hookDiag := r.verifyCommitMsgHook(ctx, bundleBase, head); hookDiag != "" {
		return nil, hookDiag, errors.New("commit message failed .husky/commit-msg validation")
	}
	candidate, err := r.persistCandidate(ctx, head, tree, bundleBase, target)
	return candidate, "", err
}

func (r *Runner) verifyCommitMsgHook(ctx context.Context, bundleBase, head string) string {
	hookPath := filepath.Join(r.workdir, ".husky", "commit-msg")
	info, err := os.Stat(hookPath)
	if err != nil || info.IsDir() {
		return ""
	}
	if _, err := os.Stat(filepath.Join(r.workdir, "node_modules")); err != nil {
		return ""
	}
	revsOut, err := r.candidateGitRead(ctx, "rev-list", "--reverse", bundleBase+".."+head)
	if err != nil || revsOut == "" {
		return ""
	}
	for _, rev := range strings.Split(revsOut, "\n") {
		rev = strings.TrimSpace(rev)
		if !gitCandidateSHA.MatchString(rev) {
			continue
		}
		msg, err := r.candidateGitRead(ctx, "log", "-1", "--format=%B", rev)
		if err != nil {
			continue
		}
		tmp, err := os.CreateTemp("", "ci-agent-commit-msg-*")
		if err != nil {
			return ""
		}
		_, writeErr := tmp.WriteString(msg + "\n")
		closeErr := tmp.Close()
		if writeErr != nil || closeErr != nil {
			_ = os.Remove(tmp.Name())
			return ""
		}
		hookCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		cmd := exec.CommandContext(hookCtx, "/bin/sh", hookPath, tmp.Name())
		cmd.Dir, cmd.SysProcAttr = r.workdir, childAttributes()
		cmd.Env = append(os.Environ(), "HOME=/home/node")
		var output bytes.Buffer
		cmd.Stdout = &boundedWriter{writer: &output, remaining: 4096}
		cmd.Stderr = &boundedWriter{writer: &output, remaining: 4096}
		runErr := cmd.Run()
		cancel()
		_ = os.Remove(tmp.Name())
		if runErr != nil {
			shortRev := rev
			if len(shortRev) > 12 {
				shortRev = shortRev[:12]
			}
			return fmt.Sprintf("Commit %s failed .husky/commit-msg validation:\n%s\nFix the commit message to satisfy the repository's commit rules and re-commit.", shortRev, strings.TrimSpace(output.String()))
		}
	}
	return ""
}

func (r *Runner) persistEmptyCandidate(commit, tree string) (*GitCandidate, error) {
	file, err := os.CreateTemp(r.output, ".candidate-*")
	if err != nil {
		return nil, err
	}
	defer os.Remove(file.Name())
	if err := errors.Join(file.Chmod(0640), file.Sync(), file.Close()); err != nil {
		return nil, err
	}
	if err := os.Rename(file.Name(), filepath.Join(r.output, "git-candidate.bundle")); err != nil {
		return nil, err
	}
	sum := sha256.Sum256(nil)
	return &GitCandidate{SHA: commit, Tree: tree, BundleSHA: fmt.Sprintf("%x", sum)}, nil
}

func (r *Runner) persistCandidate(ctx context.Context, commit, tree string, excludes ...string) (*GitCandidate, error) {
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
	bundleArgs := []string{"bundle", "create", "-", gitCandidateRef}
	seen := make(map[string]struct{}, len(excludes))
	for _, ex := range excludes {
		if ex == "" {
			continue
		}
		if _, ok := seen[ex]; ok {
			continue
		}
		seen[ex] = struct{}{}
		bundleArgs = append(bundleArgs, "^"+ex)
	}
	cmd := r.candidateGit(ctx, bundleArgs...)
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
