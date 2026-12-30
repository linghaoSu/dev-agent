package supervisor

import (
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"time"
)

const browserCapabilityPath = "/run/ci-agent-browser-command/ready.json"

func (r *Runner) ConfigureBrowser(capabilityFile string) error {
	switch capabilityFile {
	case "":
		r.browserEnabled = false
	case browserCapabilityPath:
		r.browserEnabled = true
	default:
		return errors.New("invalid browser capability path")
	}
	return nil
}

func browserReady() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/local/bin/ci-agent-playwright", "status")
	cmd.SysProcAttr = childAttributes()
	cmd.Env = []string{
		"PATH=/usr/local/bin:/usr/bin:/bin",
		"CI_AGENT_PLAYWRIGHT_CAPABILITY_FILE=" + browserCapabilityPath,
	}
	output, err := cmd.Output()
	var status struct {
		Active bool `json:"active"`
	}
	return err == nil && json.Unmarshal(output, &status) == nil && status.Active
}
