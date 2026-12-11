package supervisor

import (
	"errors"
	"net/url"
	"regexp"
	"strconv"
)

var (
	modelID         = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)
	gatewayHost     = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9.-]*$`)
	reasoningEffort = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$`)
)

// ConfigureModelGateway applies only trusted template settings, before the Runner listens.
func (r *Runner) ConfigureModelGateway(origin, model, effort string) error {
	if origin == "" && model == "" && effort == "" {
		return nil
	}
	endpoint, err := url.Parse(origin)
	if err != nil || endpoint.Scheme != "https" || !gatewayHost.MatchString(endpoint.Hostname()) ||
		endpoint.User != nil || endpoint.Path != "" || endpoint.RawQuery != "" || endpoint.ForceQuery ||
		endpoint.Fragment != "" || endpoint.RawFragment != "" || !modelID.MatchString(model) ||
		(effort != "" && !reasoningEffort.MatchString(effort)) {
		return errors.New("invalid Codex gateway settings")
	}
	const provider = "ci_agent_chatgpt_oauth"
	const scope = "model_providers." + provider + "."
	args := []string{
		"-c", "model_provider=" + strconv.Quote(provider),
		"-c", "model=" + strconv.Quote(model),
		"-c", scope + "name=\"CI Agent\"",
		"-c", scope + "base_url=" + strconv.Quote(origin+"/internal/substrate/model/v1"),
		"-c", scope + "wire_api=\"responses\"",
		"-c", scope + "env_key=\"CODEX_API_KEY\"",
		"-c", scope + "requires_openai_auth=false",
		"-c", scope + "supports_websockets=false",
		"-c", "sandbox_workspace_write.network_access=true",
	}
	if effort != "" {
		args = append(args, "-c", "model_reasoning_effort="+strconv.Quote(effort))
	}
	r.gatewayArgs = args
	return nil
}
