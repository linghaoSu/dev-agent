package supervisor

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestRestartDoesNotReplayPreviouslyStartedRun(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("production supervisor runs as root to supervise a child with a different UID")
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
