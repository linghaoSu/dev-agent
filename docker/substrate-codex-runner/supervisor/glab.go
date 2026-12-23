package supervisor

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
)

type GlabConfig struct {
	Host        string `json:"host"`
	APIHost     string `json:"apiHost"`
	APIProtocol string `json:"apiProtocol"`
	Token       string `json:"token"`
}

var (
	glabHostPattern  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,254}$`)
	glabTokenPattern = regexp.MustCompile(`^[A-Za-z0-9_.:-]+$`)
)

func validGlabConfig(cfg *GlabConfig) bool {
	if cfg == nil {
		return false
	}
	if !glabHostPattern.MatchString(cfg.Host) || !glabHostPattern.MatchString(cfg.APIHost) {
		return false
	}
	if cfg.APIProtocol != "http" && cfg.APIProtocol != "https" {
		return false
	}
	return len(cfg.Token) >= 16 && len(cfg.Token) <= 4096 && glabTokenPattern.MatchString(cfg.Token)
}

func writeGlabConfig(homeDir string, cfg *GlabConfig) (string, error) {
	configDir := filepath.Join(homeDir, ".config", "glab-cli")
	if err := os.MkdirAll(configDir, 0700); err != nil {
		return "", err
	}
	_ = os.Chown(filepath.Join(homeDir, ".config"), agentID, agentID)
	_ = os.Chown(configDir, agentID, agentID)

	content := fmt.Sprintf(
		"git_protocol: https\ncheck_update: false\ndisplay_hyperlinks: false\nhosts:\n  %s:\n    token: %s\n    api_host: %s\n    api_protocol: %s\n    git_protocol: https\n",
		cfg.Host, cfg.Token, cfg.APIHost, cfg.APIProtocol,
	)
	configPath := filepath.Join(configDir, "config.yml")
	if err := os.WriteFile(configPath, []byte(content), 0600); err != nil {
		return "", err
	}
	if err := os.Chown(configPath, agentID, agentID); err != nil {
		return "", err
	}
	return configDir, nil
}
