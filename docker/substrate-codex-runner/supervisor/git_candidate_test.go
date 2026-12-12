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
