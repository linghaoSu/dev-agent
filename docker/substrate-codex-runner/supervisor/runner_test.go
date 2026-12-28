package supervisor

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestRestartDoesNotReplayPreviouslyStartedRun(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("replay check uses the production supervisor's root-owned output directory")
	}
	output := t.TempDir()
	request := StartRequest{Prompt: "synthetic", TargetSHA: "0123456789012345678901234567890123456789"}
	saved, err := json.Marshal(Receipt{
		RunID: "run-1", TargetSHA: request.TargetSHA, State: "running",
		PromptDigest: fmt.Sprintf("%x", sha256.Sum256([]byte(request.Prompt))),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(output, "result.json"), saved, 0640); err != nil {
		t.Fatal(err)
	}
	r := New("/synthetic/not-a-workspace", output, "/synthetic/never-start")
	if err := r.Prepare(); err != nil {
		t.Fatal(err)
	}
	current, status := r.Start("run-1", request)
	if status != AlreadyStarted || current.State != "failed" || current.Error != "runner_restarted" {
		t.Fatalf("got receipt %+v and status %v", current, status)
	}
	if _, status := r.Start("another-run", request); status != Conflict {
		t.Fatalf("another run returned status %v", status)
	}
}

func TestOnlyProjectReferenceUsesScratchRepoCheckOverride(t *testing.T) {
	r := New("/synthetic/scratch", "/synthetic/output", "codex")
	const flag = "--skip-git-repo-check"
	if slices.Contains(r.agentCommand().Args, flag) {
		t.Fatal("ordinary Codex tasks must retain the Git working-directory check")
	}
	r.UseProjectReference()
	args := r.agentCommand().Args
	if !slices.Contains(args, flag) || !slices.Contains(args, "danger-full-access") || r.workdir != "/synthetic/scratch" {
		t.Fatalf("unexpected fixed project reference command: %v", args)
	}
}

func TestProjectReferenceHasItsOwnRootOwnedReadOnlyHead(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("project reference verification requires a root-owned reference directory")
	}
	root, err := os.MkdirTemp("", "profile-reference-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	if err := os.Chmod(root, 0755); err != nil {
		t.Fatal(err)
	}
	reference := filepath.Join(root, "reference")
	if err := os.Mkdir(reference, 0755); err != nil {
		t.Fatal(err)
	}
	git := func(args ...string) string {
		cmd := exec.Command("git", args...)
		cmd.Dir = reference
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("fixture git %v: %v %s", args, err, output)
		}
		return strings.TrimSpace(string(output))
	}
	git("init", "--quiet")
	git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "Reference")
	head := git("rev-parse", "HEAD")
	scratch := filepath.Join(root, "scratch")
	if err := os.Mkdir(scratch, 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_DIR", filepath.Join(scratch, ".git"))
	r := New(scratch, filepath.Join(root, "result"), "/synthetic/no-codex")
	r.UseProjectReference()
	if r.reference != "/run/ci-agent-project-reference" || r.workdir != scratch {
		t.Fatal("the fixed project reference displaced the scratch directory")
	}
	r.reference = reference // point only this test at its root-owned test fixture
	ctx := context.Background()
	if r.verifyHead(ctx, head) {
		t.Fatal("accepted a writable reference")
	}
	for _, path := range []string{reference, filepath.Join(reference, ".git")} {
		if err := os.Chmod(path, 0555); err != nil {
			t.Fatal(err)
		}
	}
	if !r.verifyHead(ctx, head) || r.verifyHead(ctx, strings.Repeat("f", 40)) {
		t.Fatal("the root-owned project reference did not enforce its exact HEAD")
	}
	link := filepath.Join(root, "user-link")
	if err := os.Symlink(reference, link); err != nil {
		t.Fatal(err)
	}
	r.reference = link
	if r.verifyHead(ctx, head) {
		t.Fatal("accepted a symlink in place of the reference directory")
	}
}

func TestApprovedMRRecoveryCannotReplayOrChangeScope(t *testing.T) {
	input := StartRequest{MRScope: strings.Repeat("a", 64), Prompt: "pinned", Implementation: true, RetryMR: true}
	r := New("", "", "never")
	if r.start("run", input) != Conflict {
		t.Fatal("missing original receipt")
	}
	r.current = &Receipt{RunID: "run", MRScope: input.MRScope, Implementation: true, State: "failed", Error: "runner_restarted",
		PromptDigest: fmt.Sprintf("%x", sha256.Sum256([]byte(input.Prompt)))}
	if r.start("run", input) != Conflict {
		t.Fatal("missing stopped execution proof")
	}
	r.current.Interrupted = &Receipt{State: "failed"}
	if r.start("run", input) != AlreadyStarted {
		t.Fatal("second recovery must return the saved result")
	}
	input.MRScope = strings.Repeat("b", 64)
	if r.start("run", input) != Conflict {
		t.Fatal("wrong actor or plan")
	}
}
