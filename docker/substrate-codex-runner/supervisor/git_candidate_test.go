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

func TestCommitsCandidateValidatesLinearTreeAndRebase(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("the Runner must launch Git with its configured unprivileged UID")
	}
	root, err := os.MkdirTemp("", "substrate-commits-candidate-")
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
	base := git("rev-parse", "HEAD")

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
	target := git("rev-parse", "HEAD")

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
