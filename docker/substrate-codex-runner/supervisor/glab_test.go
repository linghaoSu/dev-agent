package supervisor

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidGlabConfig(t *testing.T) {
	valid := &GlabConfig{
		Host:        "gitlab.example.com",
		APIHost:     "ci-agent.example.com:8443",
		APIProtocol: "https",
		Token:       "ci-agent-glab-1234567890abcdef",
	}
	if !validGlabConfig(valid) {
		t.Fatalf("expected valid glab config to pass")
	}

	invalidCases := []*GlabConfig{
		nil,
		{Host: "gitlab.example.com\ninjected", APIHost: "ci-agent.example.com", APIProtocol: "https", Token: "ci-agent-glab-1234567890abcdef"},
		{Host: "gitlab.example.com", APIHost: "ci-agent.example.com/path", APIProtocol: "https", Token: "ci-agent-glab-1234567890abcdef"},
		{Host: "gitlab.example.com", APIHost: "ci-agent.example.com", APIProtocol: "ftp", Token: "ci-agent-glab-1234567890abcdef"},
		{Host: "gitlab.example.com", APIHost: "ci-agent.example.com", APIProtocol: "https", Token: "short"},
	}
	for i, tc := range invalidCases {
		if validGlabConfig(tc) {
			t.Fatalf("case %d: expected invalid glab config to be rejected", i)
		}
	}
}

func TestWriteGlabConfig(t *testing.T) {
	home := t.TempDir()
	cfg := &GlabConfig{
		Host:        "gitlab.example.com",
		APIHost:     "ci-agent.example.com",
		APIProtocol: "https",
		Token:       "ci-agent-glab-1234567890abcdef",
	}
	dir, err := writeGlabConfig(home, cfg)
	if err != nil {
		t.Fatalf("writeGlabConfig failed: %v", err)
	}
	if dir != filepath.Join(home, ".config", "glab-cli") {
		t.Fatalf("unexpected config dir: %s", dir)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "config.yml"))
	if err != nil {
		t.Fatalf("failed to read config.yml: %v", err)
	}
	content := string(raw)
	for _, needle := range []string{
		"gitlab.example.com:",
		"token: ci-agent-glab-1234567890abcdef",
		"api_host: ci-agent.example.com",
		"api_protocol: https",
	} {
		if !strings.Contains(content, needle) {
			t.Fatalf("expected config.yml to contain %q, got:\n%s", needle, content)
		}
	}
}
