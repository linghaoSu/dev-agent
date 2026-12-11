package supervisor

import (
	"bytes"
	"context"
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

func TestRebaseRequestReplayRequiresSameTargetAndSource(t *testing.T) {
	original := &RebaseRequest{BaseSHA: "abc", SourceRef: "refs/heads/topic"}
	same := &RebaseRequest{BaseSHA: "abc", SourceRef: "refs/heads/topic"}
	if !sameRebaseRequest(original, same) || !sameRebaseRequest(nil, nil) {
		t.Fatal("same rebase request should be idempotent")
	}
	if sameRebaseRequest(original, nil) ||
		sameRebaseRequest(original, &RebaseRequest{BaseSHA: "updated", SourceRef: original.SourceRef}) ||
		sameRebaseRequest(original, &RebaseRequest{BaseSHA: original.BaseSHA, SourceRef: "refs/heads/other"}) {
		t.Fatal("changing the pinned rebase request must conflict")
	}
}

func TestRebaseExportsOnlyTheCandidateRefAndHandlesAnUnchangedSource(t *testing.T) {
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
	git("checkout", "topic")
	git("commit", "--allow-empty", "-m", "Topic")
	source := git("rev-parse", "HEAD")
	request := &RebaseRequest{BaseSHA: base, SourceRef: "refs/heads/topic"}
	if !runner.validateRebaseStart(ctx, StartRequest{TargetSHA: source, Rebase: request}) {
		t.Fatal("the exact source and target should be accepted")
	}
	// A concrete new commit on the target represents the result of a prior
	// Codex process; producer also checks branch and ancestry before export.
	git("reset", "--hard", base)
	if err := os.WriteFile(filepath.Join(workdir, "change.txt"), []byte("change"), 0644); err != nil {
		t.Fatal(err)
	}
	git("add", "change.txt")
	git("commit", "-m", "Rebased topic")
	rebased := git("rev-parse", "HEAD")
	candidate, err := runner.exportRebaseCandidate(source, request)
	if err != nil {
		t.Fatal(err)
	}
	if candidate.SHA != rebased || candidate.Tree != git("rev-parse", rebased+"^{tree}") {
		t.Fatal("the candidate receipt lost its Git identity")
	}
	bundle := filepath.Join(output, "git-candidate.bundle")
	if got := git("bundle", "list-heads", bundle); got != rebased+" "+rebaseCandidateRef {
		t.Fatalf("unexpected candidate archive refs: %q", got)
	}
	if _, err := runner.exportRebaseCandidate(rebased, request); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(bundle); err != nil || len(data) != 0 {
		t.Fatalf("unchanged source must use the no-object handoff: %v", err)
	}

	if err := os.WriteFile(filepath.Join(workdir, "implementation.txt"), []byte("implementation"), 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := runner.exportImplementationCandidate(source); err == nil {
		t.Fatal("implementation cannot export a different base")
	}
	applied, err := runner.exportImplementationCandidate(rebased)
	if err != nil {
		t.Fatal(err)
	}
	if git("rev-parse", "HEAD") != rebased || git("rev-parse", applied.SHA+"^") != rebased {
		t.Fatal("implementation export must leave HEAD at the approved commit and report a candidate growing from it")
	}
	if git("show", applied.SHA+":implementation.txt") != "implementation" {
		t.Fatal("implementation candidate lost the working-tree edits")
	}
	if got := git("bundle", "list-heads", bundle); got != applied.SHA+" "+rebaseCandidateRef {
		t.Fatalf("unexpected implementation archive refs: %q", got)
	}
}
