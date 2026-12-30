package supervisor

import (
	"errors"
	"net/url"
	"os"
	"os/exec"
)

type claudeReview struct {
	gateway string
	model   string
	effort  string
}

func NewClaudeReview(workdir, output, origin, model, effort string) (*Runner, error) {
	endpoint, err := url.Parse(origin)
	if err != nil || endpoint.Scheme != "https" || !gatewayHost.MatchString(endpoint.Hostname()) ||
		endpoint.User != nil || endpoint.Path != "" || endpoint.RawQuery != "" || endpoint.ForceQuery ||
		endpoint.Fragment != "" || endpoint.RawFragment != "" || !modelID.MatchString(model) ||
		(effort != "" && !reasoningEffort.MatchString(effort)) {
		return nil, errors.New("invalid Claude review gateway configuration")
	}
	r := New(workdir, output, "/usr/local/bin/ci-agent-claude-review")
	r.claude = &claudeReview{gateway: endpoint.String() + "/internal/substrate/claude", model: model, effort: effort}
	return r, nil
}

func (c *claudeReview) command(executable, answer string) *exec.Cmd {
	cmd := exec.Command(executable, answer, c.model, c.effort)
	cmd.Env = []string{
		"HOME=/home/node", "PATH=/usr/local/bin:/usr/bin:/bin", "IS_SANDBOX=1",
		"ANTHROPIC_BASE_URL=" + c.gateway,
		"ANTHROPIC_AUTH_TOKEN=substrate-egress-placeholder",
		"NODE_EXTRA_CA_CERTS=/run/ci-agent-trust/roots.pem",
		"SSL_CERT_FILE=/run/ci-agent-trust/roots.pem",
		"DISABLE_AUTOUPDATER=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
	}
	if os.Getenv("CI_AGENT_AGY_OAUTH") == "1" {
		cmd.Env = append(cmd.Env, "CI_AGENT_AGY_OAUTH=1")
		if os.Getenv("DEV_AGENT_AGY_ISSUE_PLAN") == "1" {
			cmd.Env = append(cmd.Env, "DEV_AGENT_AGY_ISSUE_PLAN=1")
		}
	}
	return cmd
}
