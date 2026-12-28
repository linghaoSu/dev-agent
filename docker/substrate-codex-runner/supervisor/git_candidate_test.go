package supervisor

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBoundedCandidateOutput(t *testing.T) {
	var output bytes.Buffer
	writer := &boundedWriter{writer: &output, remaining: 4}
	if n, err := writer.Write([]byte("abc")); n != 3 || err != nil {
		t.Fatalf("unexpected initial write: size=%d err=%v", n, err)
	}
	if n, err := writer.Write([]byte("de")); n != 0 || err == nil || output.String() != "abc" {
		t.Fatalf("unexpected overflow: size=%d err=%v output=%q", n, err, output.String())
	}
	if n, err := writer.Write([]byte("d")); n != 1 || err != nil || output.String() != "abcd" {
		t.Fatalf("unexpected second write: size=%d err=%v output=%q", n, err, output.String())
	}
}

func TestImplementationCandidateExportsChangesWithoutMovingHead(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("the Runner must launch Git with its configured unprivileged UID")
	}
	root, err := os.MkdirTemp("", "substrate-git-candidate-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(root)
	if err := os.Chmod(root, 0755); err != nil {
		t.Fatal(err)
	}
	workdir, output := filepath.Join(root, "workspace"), filepath.Join(root, "output")
	for _, dir := range []string{workdir, output} {
		if err := os.Mkdir(dir, 0755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chown(workdir, agentID, agentID); err != nil {
		t.Fatal(err)
	}
	runner := New(workdir, output, "")
	if err := runner.Prepare(); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	git := func(args ...string) string {
		t.Helper()
		cmd := runner.candidateGit(ctx, args...)
		value, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, value)
		}
		return strings.TrimSpace(string(value))
	}
	git("init", "--initial-branch=main", "--template=", "--object-format=sha1")
	git("config", "user.email", "fixture@example.test")
	git("config", "user.name", "Fixture")
	git("commit", "--allow-empty", "-m", "Original")
	git("branch", "topic")
	git("commit", "--allow-empty", "-m", "Target")
	base := git("rev-parse", "HEAD")
	if _, err := runner.exportImplementationCandidate(base); err == nil {
		t.Fatal("an unchanged source must not export an implementation")
	}
	if err := os.WriteFile(filepath.Join(workdir, "implementation.txt"), []byte("implementation"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := runner.exportImplementationCandidate(strings.Repeat("a", 40)); err == nil {
		t.Fatal("implementation cannot export a different base")
	}
	checkpoint, err := runner.mrWorkspace(base)
	if err != nil || len(checkpoint.Work) == 0 || len(checkpoint.Staged) > 0 {
		t.Fatalf("expected an unstaged checkpoint: %v", err)
	}
	git("clean", "-fd")
	if !runner.importMRWorkspace(base, checkpoint) || runner.importMRWorkspace(strings.Repeat("b", 40), checkpoint) {
		t.Fatal("MR workspace was not bound to the original base")
	}
	// A restarted supervisor can continue the pinned process once, preserving both index and working tree.
	for i := 1; i < 17; i++ {
		if err := os.WriteFile(filepath.Join(workdir, fmt.Sprintf("change-%d", i)), []byte("draft"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	git("add", "change-1")
	input := StartRequest{Implementation: true, TargetSHA: base, MRScope: strings.Repeat("c", 64), RetryMR: true, Prompt: "approved"}
	runner.current = &Receipt{RunID: "original", State: "running", TargetSHA: base, Implementation: true,
		MRScope: input.MRScope, PromptDigest: fmt.Sprintf("%x", sha256.Sum256([]byte(input.Prompt))), ProcessGroup: 9999999}
	if err := runner.persist(); err != nil {
		t.Fatal(err)
	}
	resumed := New(workdir, output, "/bin/false")
	if err := resumed.Prepare(); err != nil {
		t.Fatal(err)
	}
	first, status := resumed.Start("original", input)
	if status != Started || first.Interrupted == nil || first.Interrupted.ProcessGroup != 9999999 {
		t.Fatalf("expected one replacement process, got %v", status)
	}
	<-resumed.done
	second, status := resumed.Start("original", input)
	if status != AlreadyStarted || first.ProcessGroup != second.ProcessGroup || second.WorkspaceDigest == "" ||
		git("diff", "--cached", "--name-only") != "change-1" || len(strings.Split(git("status", "--porcelain"), "\n")) != 17 {
		t.Fatalf("replayed MR lost its checkpoint or launched twice: %+v", second)
	}
	second.State, second.WorkspaceDigest = "running", ""
	resumed.current = &second
	if err := resumed.persist(); err != nil {
		t.Fatal(err)
	}
	if err := resumed.Prepare(); err != nil {
		t.Fatal(err)
	}
	if prior, status := resumed.Start("original", input); status != AlreadyStarted || prior.WorkspaceDigest == "" {
		t.Fatal("a second interruption must preserve changes for a manual retry")
	}
	applied, err := runner.exportImplementationCandidate(base)
	if err != nil {
		t.Fatal(err)
	}
	if git("rev-parse", "HEAD") != base || git("rev-parse", applied.SHA+"^") != base {
		t.Fatal("implementation export must leave HEAD at the approved commit and report a candidate growing from it")
	}
	if git("show", applied.SHA+":implementation.txt") != "implementation" {
		t.Fatal("implementation candidate lost the working-tree edits")
	}
	bundle := filepath.Join(output, "git-candidate.bundle")
	if got := git("bundle", "list-heads", bundle); got != applied.SHA+" "+gitCandidateRef {
		t.Fatalf("unexpected implementation archive refs: %q", got)
	}
}

func TestRunnerRequestCannotChangeImplementationModeOnReplay(t *testing.T) {
	input := StartRequest{TargetSHA: strings.Repeat("a", 40), Prompt: "pinned approval", Implementation: true}
	runner := New("", "", "")
	runner.current = &Receipt{RunID: "run", TargetSHA: input.TargetSHA, PromptDigest: fmt.Sprintf("%x", sha256.Sum256([]byte(input.Prompt))), Implementation: true}
	if runner.start("run", input) != AlreadyStarted {
		t.Fatal("replaying the same trusted request should be accepted")
	}
	input.Implementation = false
	if runner.start("run", input) != Conflict {
		t.Fatal("replaying the request with a different export mode must conflict")
	}
}

func TestImplementationExportIsUnavailableInProfileAndClaude(t *testing.T) {
	input := StartRequest{TargetSHA: strings.Repeat("a", 40), Prompt: "pinned approval", Implementation: true}
	profile := New("", "", "")
	profile.UseProjectReference()
	claude := New("", "", "")
	claude.claude = &claudeReview{}
	for _, runner := range []*Runner{profile, claude} {
		if runner.start("run", input) != InvalidHead || runner.current != nil {
			t.Fatal("only the ordinary Codex workspace may export an implementation candidate")
		}
	}
}

func newCommitsRunner(t *testing.T) (*Runner, func(...string) string) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("the Runner must launch Git with its configured unprivileged UID")
	}
	root, err := os.MkdirTemp("", "substrate-commits-candidate-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	if err := os.Chmod(root, 0755); err != nil {
		t.Fatal(err)
	}
	workdir, output := filepath.Join(root, "workspace"), filepath.Join(root, "output")
	for _, dir := range []string{workdir, output} {
		if err := os.Mkdir(dir, 0755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chown(workdir, agentID, agentID); err != nil {
		t.Fatal(err)
	}
	runner := New(workdir, output, "")
	if err := runner.Prepare(); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	git := func(args ...string) string {
		t.Helper()
		cmd := runner.candidateGit(ctx, args...)
		value, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, value)
		}
		return strings.TrimSpace(string(value))
	}
	git("init", "--initial-branch=main", "--template=", "--object-format=sha1")
	git("config", "user.email", "fixture@example.test")
	git("config", "user.name", "Fixture")
	if err := os.WriteFile(filepath.Join(workdir, "base.txt"), []byte("base\n"), 0644); err != nil {
		t.Fatal(err)
	}
	git("add", "base.txt")
	git("commit", "-m", "chore: initial")
	mergeBase := git("rev-parse", "HEAD")

	// Diverge main ahead of mergeBase.
	if err := os.WriteFile(filepath.Join(workdir, "upstream.txt"), []byte("upstream\n"), 0644); err != nil {
		t.Fatal(err)
	}
	git("add", "upstream.txt")
	git("commit", "-m", "feat: upstream change")

	// Create noisy MR commits on top of mergeBase (behind main).
	git("checkout", "-b", "feature", mergeBase)
	if err := os.WriteFile(filepath.Join(workdir, "a.txt"), []byte("a\n"), 0644); err != nil {
		t.Fatal(err)
	}
	git("add", "a.txt")
	git("commit", "-m", "wip 1")
	if err := os.WriteFile(filepath.Join(workdir, "b.txt"), []byte("b\n"), 0644); err != nil {
		t.Fatal(err)
	}
	git("add", "b.txt")
	git("commit", "-m", "wip 2")
	return runner, git
}

func TestCommitsCandidateValidatesLinearTreeAndRebase(t *testing.T) {
	runner, git := newCommitsRunner(t)
	workdir := runner.workdir
	target, base := git("rev-parse", "HEAD"), git("rev-parse", "main")
	mergeBase := git("merge-base", base, target)

	// Dirty worktree should return a recoverable diagnostic.
	if err := os.WriteFile(filepath.Join(workdir, "dirty.txt"), []byte("x"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, diag, err := runner.exportCommitsCandidate(target, base, false); err == nil || !strings.Contains(diag, "Working tree is not clean") {
		t.Fatalf("expected dirty worktree diagnostic, got err=%v diag=%q", err, diag)
	}
	_ = os.Remove(filepath.Join(workdir, "dirty.txt"))

	// Reorganize into 1 clean commit on top of mergeBase with identical tree.
	git("reset", "--soft", mergeBase)
	git("commit", "-m", "feat: add a and b")
	reorganized := git("rev-parse", "HEAD")

	candidate, diag, err := runner.exportCommitsCandidate(target, base, false)
	if err != nil || diag != "" {
		t.Fatalf("expected valid commits candidate, got err=%v diag=%q", err, diag)
	}
	if candidate.SHA != reorganized {
		t.Fatalf("expected candidate SHA %s, got %s", reorganized, candidate.SHA)
	}

	// Rebase mode should reject non-rebased HEAD with diagnostic, then accept after rebase onto base.
	if _, diag, err := runner.exportCommitsCandidate(target, base, true); err == nil || !strings.Contains(diag, "not rebased") {
		t.Fatalf("expected not-rebased diagnostic, got err=%v diag=%q", err, diag)
	}
	git("rebase", base)
	rebased := git("rev-parse", "HEAD")
	rebasedCandidate, diag, err := runner.exportCommitsCandidate(target, base, true)
	if err != nil || diag != "" || rebasedCandidate.SHA != rebased {
		t.Fatalf("expected valid rebased commits candidate, got candidate=%+v err=%v diag=%q", rebasedCandidate, err, diag)
	}
}

func TestCommitsRunnerCorrectsUnchangedSource(t *testing.T) {
	for _, tc := range []struct {
		name, script, state string
		runs, exitCode      int
		wantCandidate       bool
	}{
		{"consolidate on retry", `if [ "$(cat "$0.calls")" = xx ]; then
  git reset --soft "$(git merge-base main HEAD)"
  git commit -qm 'feat: combine work'
fi`, "exited", 2, 0, true},
		{"exhausted", ":", "failed", 3, 0, false},
		{"declined", `echo '无法安全整理提交: fixture' > "$(dirname "$0")/final.txt"`, "exited", 1, 0, false},
		{"agent error", "exit 7", "exited", 1, 7, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runner, git := newCommitsRunner(t)
			target, base := git("rev-parse", "HEAD"), git("rev-parse", "main")
			mergeBase := git("merge-base", base, target)
			runner.executable = filepath.Join(runner.output, "answer", "codex")
			script := "#!/bin/sh\nset -eu\ncat > \"$0.prompt\"\nprintf x >> \"$0.calls\"\n" + tc.script + "\n"
			if err := os.WriteFile(runner.executable, []byte(script), 0755); err != nil {
				t.Fatal(err)
			}
			input := StartRequest{
				Commits: true, TargetSHA: target, BaseSHA: base, Prompt: "User instruction: 合并为一个提交",
				GitIdentity: &GitIdentity{Name: "Dev", Email: "dev@example.test"},
			}
			if _, status := runner.Start("run", input); status != Started {
				t.Fatalf("start returned %v", status)
			}
			select {
			case <-runner.done:
			case <-time.After(15 * time.Second):
				runner.Cancel("run")
				t.Fatal("timed out waiting for commits runner")
			}
			result, ok := runner.Lookup("run")
			if !ok || result.State != tc.state || result.ExitCode == nil || *result.ExitCode != tc.exitCode || (result.Candidate != nil) != tc.wantCandidate {
				t.Fatalf("unexpected commits receipt %+v", result)
			}
			if calls, err := os.ReadFile(runner.executable + ".calls"); err != nil || len(calls) != tc.runs {
				t.Fatalf("expected %d runs, got %d: %v", tc.runs, len(calls), err)
			}
			bundle := filepath.Join(runner.output, "git-candidate.bundle")
			if !tc.wantCandidate {
				if _, err := os.Stat(bundle); !os.IsNotExist(err) {
					t.Fatalf("unexpected candidate bundle: %v", err)
				}
				return
			}
			prompt, err := os.ReadFile(runner.executable + ".prompt")
			if err != nil {
				t.Fatal(err)
			}
			for _, want := range []string{input.Prompt, target, base, "git reset --soft " + mergeBase, "do NOT run git push"} {
				if !strings.Contains(string(prompt), want) {
					t.Fatalf("correction prompt omitted %q", want)
				}
			}
			candidate := result.Candidate
			if candidate.SHA == target || candidate.SHA != git("rev-parse", "HEAD") || git("log", "-1", "--format=%P") != mergeBase ||
				candidate.Tree != git("rev-parse", target+"^{tree}") || candidate.Tree != git("rev-parse", "HEAD^{tree}") ||
				git("bundle", "list-heads", bundle) != candidate.SHA+" "+gitCandidateRef {
				t.Fatalf("expected one same-tree commit on the original merge-base, got %+v", candidate)
			}
		})
	}
}

func TestCommitsCancelDuringVerificationStopsCorrection(t *testing.T) {
	runner := New("", "", "")
	runner.current = &Receipt{RunID: "run", State: "running", Commits: true}
	if _, found := runner.Cancel("run"); !found || !runner.stopping {
		t.Fatal("cancellation between agent processes must prevent the next correction")
	}
}

func TestRunnerRequestCommitsValidationAndReplay(t *testing.T) {
	shaA := strings.Repeat("a", 40)
	shaB := strings.Repeat("b", 40)
	input := StartRequest{
		TargetSHA:     shaA,
		BaseSHA:       shaB,
		Prompt:        "reorganize commits",
		Commits:       true,
		CommitsRebase: true,
		GitIdentity:   &GitIdentity{Name: "Dev", Email: "dev@example.test"},
	}
	runner := New("", "", "")
	runner.current = &Receipt{
		RunID:         "run",
		TargetSHA:     shaA,
		BaseSHA:       shaB,
		PromptDigest:  fmt.Sprintf("%x", sha256.Sum256([]byte(input.Prompt))),
		Commits:       true,
		CommitsRebase: true,
	}
	if runner.start("run", input) != AlreadyStarted {
		t.Fatal("replaying the same commits request should be accepted")
	}
	input.CommitsRebase = false
	if runner.start("run", input) != Conflict {
		t.Fatal("replaying with changed commitsRebase must conflict")
	}
}
