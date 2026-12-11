package supervisor

import (
	"slices"
	"testing"
)

func TestConfigureModelGateway(t *testing.T) {
	runner := &Runner{}
	if err := runner.ConfigureModelGateway("https://review.example.invalid:443", "fixture-model", "medium"); err != nil {
		t.Fatal(err)
	}
	for _, option := range []string{
		`model="fixture-model"`,
		`model_reasoning_effort="medium"`,
		`model_providers.ci_agent_chatgpt_oauth.base_url="https://review.example.invalid:443/internal/substrate/model/v1"`,
		`model_providers.ci_agent_chatgpt_oauth.env_key="CODEX_API_KEY"`,
		`model_providers.ci_agent_chatgpt_oauth.supports_websockets=false`,
		`sandbox_workspace_write.network_access=true`,
	} {
		if !slices.Contains(runner.gatewayArgs, option) {
			t.Errorf("missing expected option %s", option)
		}
	}
}

func TestConfigureModelGatewayRejectsUntrustedSettings(t *testing.T) {
	for _, origin := range []string{
		"http://review.example.invalid",
		"https://username:password@review.example.invalid",
		"https://review.example.invalid/unexpected",
		"https://review.example.invalid?unsafe",
		"https://review.example.invalid#unsafe",
	} {
		runner := &Runner{}
		if err := runner.ConfigureModelGateway(origin, "fixture-model", "medium"); err == nil || len(runner.gatewayArgs) != 0 {
			t.Error("accepted invalid origin", origin)
		}
	}
	runner := &Runner{}
	if err := runner.ConfigureModelGateway("", "", ""); err != nil || len(runner.gatewayArgs) != 0 {
		t.Error("unchanged launch without opt-in was rejected")
	}
}
