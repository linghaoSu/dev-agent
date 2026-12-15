package supervisor

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// Invoked only by the hosted sandbox job against its loopback fixture.
func TestCodexShellPolicy(t *testing.T) {
	cli := os.Getenv("TEST_CODEX_EXECUTABLE")
	if cli == "" {
		t.Skip("no isolated Codex CLI fixture")
	}
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	r := New(wd, wd, cli)
	if err := r.ConfigureModelGateway(os.Getenv("CI_AGENT_CODEX_GATEWAY_ORIGIN"), "gpt-5.4", ""); err != nil {
		t.Fatal(err)
	}
	cmd := r.agentCommand()
	cmd.Env = append(os.Environ(), "HOME="+wd)
	cmd.Stdin = strings.NewReader("Review fixture with literal $QA_TOKEN. Do not print environment values.")
	var env TaskEnvironment
	if err := json.NewDecoder(os.Stdin).Decode(&env); err != nil || !env.apply(cmd) {
		t.Fatal("invalid fixture")
	}
	for _, value := range env.Values {
		if value != "" && strings.Contains(strings.Join(cmd.Args, " "), value) {
			t.Fatal("value in argv")
		}
	}
	// Never capture or publish CLI output. The HTTPS peer checks only a marker.
	if err := cmd.Run(); err != nil {
		t.Fatal("CLI command failed")
	}
}
