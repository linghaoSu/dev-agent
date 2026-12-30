package supervisor

import (
	"slices"
	"strings"
	"testing"
)

func TestClaudeReviewUsesScopedGatewayAndPinnedExecutable(t *testing.T) {
	t.Setenv("ANTHROPIC_API_KEY", "unrelated-test-credential")
	t.Setenv("ANTHROPIC_BASE_URL", "https://unrelated.test")
	runner, err := NewClaudeReview("/workspace", "/run/ci-agent-output", "https://ci.test:8443", "claude-sonnet-4-6", "medium")
	if err != nil {
		t.Fatal(err)
	}
	cmd := runner.agentCommand()
	if !slices.Equal(cmd.Args, []string{"/usr/local/bin/ci-agent-claude-review", "/run/ci-agent-output/answer/final.txt", "claude-sonnet-4-6", "medium"}) {
		t.Fatal("unexpected Claude launch")
	}
	if !slices.Contains(cmd.Env, "ANTHROPIC_BASE_URL=https://ci.test:8443/internal/substrate/claude") ||
		!slices.Contains(cmd.Env, "ANTHROPIC_AUTH_TOKEN=substrate-egress-placeholder") ||
		strings.Contains(strings.Join(cmd.Env, " "), "unrelated") {
		t.Fatal("unexpected Claude environment")
	}
}

func TestClaudeReviewRequiresTrustedOriginAndModel(t *testing.T) {
	for _, candidate := range []struct{ origin, model string }{
		{"", "claude-4"}, {"http://ci.test", "claude-4"}, {"https://user@ci.test", "claude-4"},
		{"https://ci.test/v1", "claude-4"}, {"https://ci.test", ""}, {"https://ci.test", "a b"},
	} {
		if _, err := NewClaudeReview("/workspace", "/run/ci-agent-output", candidate.origin, candidate.model, ""); err == nil {
			t.Fatalf("accepted invalid Claude review config: %v", candidate)
		}
	}
}

func TestAgyReviewPassesOnlyOAuthMode(t *testing.T) {
	t.Setenv("CI_AGENT_AGY_OAUTH", "1")
	t.Setenv("GEMINI_API_KEY", "unrelated")
	runner, err := NewClaudeReview("/workspace", "/run/ci-agent-output", "https://ci.test", "agy-default", "")
	if err != nil {
		t.Fatal(err)
	}
	env := runner.agentCommand().Env
	if !slices.Contains(env, "CI_AGENT_AGY_OAUTH=1") || strings.Contains(strings.Join(env, " "), "unrelated") {
		t.Fatal("unexpected AGY environment")
	}
	if slices.Contains(env, "DEV_AGENT_AGY_ISSUE_PLAN=1") {
		t.Fatal("ordinary AGY reviews must keep their review mode")
	}
	t.Setenv("DEV_AGENT_AGY_ISSUE_PLAN", "1")
	if !slices.Contains(runner.agentCommand().Env, "DEV_AGENT_AGY_ISSUE_PLAN=1") {
		t.Fatal("missing AGY Issue planning mode")
	}
}
